/**
 * Stability-filtered chain sync script.
 *
 * Sits between `generate.ts` and the PR step in CI. Reads the raw snapshot
 * (freshly written to sourcify-chains-default.json by generate.ts), compares
 * it against the committed baseline, and applies a stability threshold:
 *
 *   - Additive changes (new chain, new RPC, new fetchUsing key, etc.) →
 *     included immediately (threshold = 1 run)
 *   - Reductive/mutating changes (chain removed, RPC removed, traceSupport
 *     changed) → included only after 5 consecutive runs showing the same change
 *
 * If a reductive change disappears between runs (API flake recovered), its
 * counter resets and it is NOT included.
 *
 * One exception: an RPC that was removed from chain-overrides.json by hand is
 * removed immediately. That is a deliberate edit, not an API flake. To detect
 * it, the history records the override RPC URLs seen in chain-overrides.json
 * on the last run. A URL that is gone from the file is kept in
 * `removedOverrideRpcs` until the committed baseline no longer contains it.
 *
 * Reads:
 *   sourcify-chains-default.json  (raw snapshot in CWD, written by generate.ts)
 *   chain-overrides.json          (current manual overrides in the repo root)
 *   --baseline <file>             (committed version before generate ran)
 *   --history  <file>             (change-history.json from chain-sync-state branch)
 *
 * Writes:
 *   sourcify-chains-default.json  (overwritten with stabilized output)
 *   change-history.json           (updated counters)
 *   pr-description.txt            (PR body markdown)
 *
 * Run via: npm run sync
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const THRESHOLD = 5; // consecutive runs required before a reductive change is included

// ---------------------------------------------------------------------------
// Types (mirrors generate.ts output format)
// ---------------------------------------------------------------------------

export type RpcEntry =
  | string
  | {
      type: "BaseRPC" | "APIKeyRPC" | "FetchRequest";
      url: string;
      apiKeyEnvName?: string;
      subDomainEnvName?: string;
      traceSupport?: string;
      headers?: Array<{ headerName: string; headerEnvName?: string; headerValue?: string }>;
    };

export interface ChainEntry {
  sourcifyName: string;
  supported: boolean;
  discoveredBy: string[];
  etherscanApi?: { supported: boolean; apiKeyEnvName: string };
  fetchContractCreationTxUsing?: Record<string, unknown>;
  rpc?: RpcEntry[];
}

export type Snapshot = Record<string, ChainEntry>;

export type ChangeType =
  | "remove-chain"
  | "remove-rpc"
  | "change-traceSupport"
  | "remove-fetchUsing"
  | "change-fetchUsing"
  | "remove-etherscanApi"
  | "remove-discoveredBy";

export interface PendingChange {
  type: ChangeType;
  chainId: number;
  consecutiveRuns: number;
  firstSeenAt: string;
  lastSeenAt: string;
  // Optional fields depending on type
  provider?: string;    // for remove-rpc, change-traceSupport
  key?: string;         // for remove-fetchUsing
  from?: string | null; // for change-traceSupport: baseline traceSupport
  to?: string | null;   // for change-traceSupport: snapshot traceSupport
}

/** Chain ID → RPC URLs. */
export type RpcUrlsByChain = Record<string, string[]>;

export interface ChangeHistory {
  lastRunAt: string;
  pendingChanges: Record<string, PendingChange>;
  /** Override RPC URLs listed in chain-overrides.json on the last run. */
  overrideRpcs?: RpcUrlsByChain;
  /** URLs removed from chain-overrides.json by hand that the baseline still has. */
  removedOverrideRpcs?: RpcUrlsByChain;
}

/** The subset of a chain-overrides.json entry that sync cares about. */
export type ChainOverrides = Record<string, { rpc?: RpcEntry[] }>;

// ---------------------------------------------------------------------------
// RPC helpers
// ---------------------------------------------------------------------------

/** JSON.stringify with keys sorted recursively so key-order differences don't
 *  produce false positives when comparing fetchContractCreationTxUsing values. */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return JSON.stringify(v);
  return (
    "{" +
    Object.keys(v as object)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + stableStringify((v as Record<string, unknown>)[k]))
      .join(",") +
    "}"
  );
}

/** Human-readable provider category for an RPC entry (used in descriptions). */
function rpcProvider(rpc: RpcEntry): string {
  if (typeof rpc === "string") return "public";
  if (rpc.type === "FetchRequest") return "override";
  if (rpc.apiKeyEnvName === "DRPC_API_KEY") return "drpc";
  if (rpc.apiKeyEnvName === "QUICKNODE_API_KEY") return "quicknode";
  return `unknown:${rpc.apiKeyEnvName ?? rpc.url}`;
}

/** Unique URL key for an RPC entry — used as the map key so multiple RPCs of
 *  the same provider category (e.g. two public string RPCs) are tracked
 *  individually rather than collapsing to the same slot. */
function rpcUrl(rpc: RpcEntry): string {
  return typeof rpc === "string" ? rpc : rpc.url;
}

/** Return the traceSupport value for an RPC entry (undefined if not set). */
function rpcTraceSupport(rpc: RpcEntry): string | undefined {
  if (typeof rpc === "string") return undefined;
  return rpc.traceSupport;
}

/** Build a map from URL → RPC entry for diffing. Keying by URL (not provider
 *  category) ensures multiple RPCs of the same category are each tracked. */
function rpcMap(rpcs: RpcEntry[] | undefined): Map<string, RpcEntry> {
  const m = new Map<string, RpcEntry>();
  for (const rpc of rpcs ?? []) {
    m.set(rpcUrl(rpc), rpc);
  }
  return m;
}

// ---------------------------------------------------------------------------
// Override RPC tracking
// ---------------------------------------------------------------------------

/** Override RPC URLs per chain, as listed in chain-overrides.json. */
export function overrideRpcUrls(overrides: ChainOverrides): RpcUrlsByChain {
  const urls: RpcUrlsByChain = {};
  for (const [chainId, override] of Object.entries(overrides)) {
    if (override.rpc?.length) urls[chainId] = override.rpc.map(rpcUrl);
  }
  return urls;
}

/**
 * Update the override tracking state for this run.
 *
 * A URL that was listed in chain-overrides.json on the last run but is not
 * listed now was removed by hand. It is recorded in `removedOverrideRpcs` and
 * stays there until the baseline no longer contains it (the removal was
 * merged) or the URL is listed again. A URL that is still in this run's
 * snapshot is not recorded either: another source (e.g. chainid.network)
 * provides it now, so it is a regular RPC and a later probe failure must keep
 * the threshold. On the first run there is no previous state, so nothing is
 * recorded and every removal keeps the threshold.
 */
export function trackOverrideRpcs(
  history: Pick<ChangeHistory, "overrideRpcs" | "removedOverrideRpcs">,
  overrides: ChainOverrides,
  baseline: Snapshot,
  snapshot: Snapshot,
): { overrideRpcs: RpcUrlsByChain; removedOverrideRpcs: RpcUrlsByChain } {
  const current = overrideRpcUrls(overrides);
  const previous = history.overrideRpcs ?? current;
  const removed: RpcUrlsByChain = {};

  const chainIds = new Set([...Object.keys(previous), ...Object.keys(history.removedOverrideRpcs ?? {})]);
  for (const chainId of chainIds) {
    const currentUrls = new Set(current[chainId] ?? []);
    const baselineUrls = new Set((baseline[chainId]?.rpc ?? []).map(rpcUrl));
    const snapshotUrls = new Set((snapshot[chainId]?.rpc ?? []).map(rpcUrl));
    const candidates = new Set([...(previous[chainId] ?? []), ...(history.removedOverrideRpcs?.[chainId] ?? [])]);
    const urls = [...candidates].filter(
      (url) => !currentUrls.has(url) && baselineUrls.has(url) && !snapshotUrls.has(url),
    );
    if (urls.length > 0) removed[chainId] = urls;
  }

  return { overrideRpcs: current, removedOverrideRpcs: removed };
}

// ---------------------------------------------------------------------------
// Diff logic
// ---------------------------------------------------------------------------

export interface AddressedChange {
  key: string;
  pending: Omit<PendingChange, "consecutiveRuns" | "firstSeenAt" | "lastSeenAt">;
}

/**
 * Diff snapshot vs baseline and return:
 *   addDescriptions: human-readable lines for additions (immediate)
 *   reductiveChanges: changes that need stability tracking
 *
 * `removedOverrideRpcs` lists the URLs that were removed from
 * chain-overrides.json by hand (see trackOverrideRpcs). Their removal is
 * deterministic, so it is included immediately instead of being tracked.
 */
export function diffSnapshots(
  baseline: Snapshot,
  snapshot: Snapshot,
  removedOverrideRpcs: RpcUrlsByChain = {},
): {
  addDescriptions: string[];
  reductiveChanges: AddressedChange[];
} {
  const addDescriptions: string[] = [];
  const reductiveChanges: AddressedChange[] = [];

  const allChainIds = new Set([...Object.keys(baseline), ...Object.keys(snapshot)]);

  for (const chainId of allChainIds) {
    const base = baseline[chainId];
    const snap = snapshot[chainId];
    const chainNum = parseInt(chainId, 10);
    const chainName = snap?.sourcifyName ?? base?.sourcifyName ?? `Chain ${chainId}`;

    if (!base && snap) {
      // New chain — additive
      addDescriptions.push(`Added chain ${chainId} (${chainName})`);
      continue;
    }

    if (base && !snap) {
      // Chain removed — reductive
      reductiveChanges.push({
        key: `remove-chain-${chainId}`,
        pending: { type: "remove-chain", chainId: chainNum },
      });
      continue;
    }

    // Both exist — diff fields

    // supported flag. It is not tracked as its own change: `supported` is
    // derived from whether the stabilized output keeps any RPC (see
    // buildStabilizedOutput). Automated deprecation on RPC loss therefore rides
    // on the already-gated `remove-rpc` changes — by the time a chain reaches
    // zero RPCs, every one has been dead for THRESHOLD consecutive runs, so a
    // single flaky probe can never deprecate a healthy chain. The lines below
    // are cosmetic PR-description hints only. Manual deprecation via
    // deprecated-chains.json (snapshot carries discoveredBy: ["deprecated"]) and
    // recovery (false→true) are both immediate.
    if (base!.supported && !snap!.supported && (snap!.discoveredBy ?? []).includes("deprecated")) {
      addDescriptions.push(`Deprecated chain ${chainId} (${chainName})`);
    } else if (!base!.supported && snap!.supported) {
      addDescriptions.push(`Re-enabled chain ${chainId} (${chainName})`);
    }

    const baseRpcs = rpcMap(base!.rpc);
    const snapRpcs = rpcMap(snap!.rpc);

    for (const [url, snapRpc] of snapRpcs) {
      const providerLabel = rpcProvider(snapRpc);
      if (!baseRpcs.has(url)) {
        addDescriptions.push(`Added ${providerLabel} RPC for chain ${chainId} (${chainName})`);
      } else {
        // Check traceSupport change
        const baseTrace = rpcTraceSupport(baseRpcs.get(url)!) ?? null;
        const snapTrace = rpcTraceSupport(snapRpc) ?? null;
        if (baseTrace !== snapTrace) {
          if (snapTrace && !baseTrace) {
            // traceSupport added — additive
            addDescriptions.push(
              `Added traceSupport (${snapTrace}) on ${providerLabel} RPC for chain ${chainId} (${chainName})`,
            );
          } else {
            // traceSupport changed or removed — reductive
            reductiveChanges.push({
              key: `change-traceSupport-${chainId}-${url}`,
              pending: {
                type: "change-traceSupport",
                chainId: chainNum,
                provider: url,
                from: baseTrace,
                to: snapTrace,
              },
            });
          }
        }
      }
    }

    const removedOverrides = new Set(removedOverrideRpcs[chainId] ?? []);
    for (const [url] of baseRpcs) {
      if (snapRpcs.has(url)) continue;
      if (removedOverrides.has(url)) {
        addDescriptions.push(
          `Removed override RPC ${url} for chain ${chainId} (${chainName}) — removed from chain-overrides.json`,
        );
      } else {
        reductiveChanges.push({
          key: `remove-rpc-${chainId}-${url}`,
          pending: { type: "remove-rpc", chainId: chainNum, provider: url },
        });
      }
    }

    // fetchContractCreationTxUsing
    const baseFetch = base!.fetchContractCreationTxUsing ?? {};
    const snapFetch = snap!.fetchContractCreationTxUsing ?? {};

    for (const key of Object.keys(snapFetch)) {
      if (!(key in baseFetch)) {
        addDescriptions.push(`Added ${key} to fetchContractCreationTxUsing for chain ${chainId} (${chainName})`);
      } else if (stableStringify(baseFetch[key]) !== stableStringify(snapFetch[key])) {
        // Key exists in both but value changed — reductive
        reductiveChanges.push({
          key: `change-fetchUsing-${chainId}-${key}`,
          pending: { type: "change-fetchUsing", chainId: chainNum, key },
        });
      }
    }
    for (const key of Object.keys(baseFetch)) {
      if (!(key in snapFetch)) {
        reductiveChanges.push({
          key: `remove-fetchUsing-${chainId}-${key}`,
          pending: { type: "remove-fetchUsing", chainId: chainNum, key },
        });
      }
    }

    // discoveredBy
    const baseDiscovered = new Set(base!.discoveredBy ?? []);
    const snapDiscovered = new Set(snap!.discoveredBy ?? []);

    for (const source of snapDiscovered) {
      if (!baseDiscovered.has(source)) {
        addDescriptions.push(`Added ${source} to discoveredBy for chain ${chainId} (${chainName})`);
      }
    }
    for (const source of baseDiscovered) {
      if (!snapDiscovered.has(source)) {
        if (source === "deprecated") {
          // Removing "deprecated" is deterministic (follows deprecated-chains.json) — apply immediately
          addDescriptions.push(`Removed deprecated from discoveredBy for chain ${chainId} (${chainName})`);
        } else {
          reductiveChanges.push({
            key: `remove-discoveredBy-${chainId}-${source}`,
            pending: { type: "remove-discoveredBy", chainId: chainNum, key: source },
          });
        }
      }
    }

    // etherscanApi
    if (!base!.etherscanApi && snap!.etherscanApi) {
      addDescriptions.push(`Added etherscanApi for chain ${chainId} (${chainName})`);
    } else if (
      base!.etherscanApi &&
      snap!.etherscanApi &&
      base!.etherscanApi.apiKeyEnvName !== snap!.etherscanApi.apiKeyEnvName
    ) {
      addDescriptions.push(
        `Changed etherscanApi.apiKeyEnvName for chain ${chainId} (${chainName}): ${base!.etherscanApi.apiKeyEnvName ?? "none"} → ${snap!.etherscanApi.apiKeyEnvName ?? "none"}`,
      );
    } else if (base!.etherscanApi && !snap!.etherscanApi) {
      reductiveChanges.push({
        key: `remove-etherscanApi-${chainId}`,
        pending: { type: "remove-etherscanApi", chainId: chainNum },
      });
    }
  }

  return { addDescriptions, reductiveChanges };
}

// ---------------------------------------------------------------------------
// History update
// ---------------------------------------------------------------------------

export function updateHistory(
  history: ChangeHistory,
  reductiveChanges: AddressedChange[],
  now: string,
): { updatedHistory: ChangeHistory; stabilized: string[]; pendingSummary: string[] } {
  const seenKeys = new Set(reductiveChanges.map((c) => c.key));
  const updated: ChangeHistory = { lastRunAt: now, pendingChanges: {} };
  const stabilized: string[] = [];
  const pendingSummary: string[] = [];

  // Increment existing pending entries that were observed this run
  for (const [key, existing] of Object.entries(history.pendingChanges)) {
    if (seenKeys.has(key)) {
      const newCount = existing.consecutiveRuns + 1;
      updated.pendingChanges[key] = { ...existing, consecutiveRuns: newCount, lastSeenAt: now };
    }
    // Keys not observed this run are dropped (counter resets)
  }

  // Add new pending entries
  for (const change of reductiveChanges) {
    if (!(change.key in updated.pendingChanges)) {
      updated.pendingChanges[change.key] = {
        ...change.pending,
        consecutiveRuns: 1,
        firstSeenAt: now,
        lastSeenAt: now,
      };
    }
  }

  // Classify: stabilized vs still-pending
  for (const [key, entry] of Object.entries(updated.pendingChanges)) {
    if (entry.consecutiveRuns >= THRESHOLD) {
      stabilized.push(key);
    } else {
      pendingSummary.push(`${key}: ${entry.consecutiveRuns}/${THRESHOLD} runs (since ${entry.firstSeenAt})`);
    }
  }

  return { updatedHistory: updated, stabilized, pendingSummary };
}

// ---------------------------------------------------------------------------
// Build stabilized output
// ---------------------------------------------------------------------------

/**
 * Start with the full snapshot (has all additions). For each pending reductive
 * change with count < THRESHOLD, revert that specific piece to the baseline value.
 */
export function buildStabilizedOutput(
  baseline: Snapshot,
  snapshot: Snapshot,
  pendingChanges: Record<string, PendingChange>,
): Snapshot {
  // Deep copy snapshot
  const output: Snapshot = JSON.parse(JSON.stringify(snapshot));

  for (const [, entry] of Object.entries(pendingChanges)) {
    if (entry.consecutiveRuns >= THRESHOLD) continue; // stabilized — keep snapshot value

    const chainId = entry.chainId.toString();

    if (entry.type === "remove-chain") {
      // Restore the chain from baseline
      if (baseline[chainId]) {
        output[chainId] = JSON.parse(JSON.stringify(baseline[chainId]));
      }
    } else if (entry.type === "remove-rpc" && entry.provider) {
      // Restore the specific RPC entry from baseline
      const baseRpc = rpcMap(baseline[chainId]?.rpc).get(entry.provider);
      if (baseRpc !== undefined && output[chainId]) {
        // Remove any existing entry for this provider from output, then re-add baseline
        output[chainId].rpc = (output[chainId].rpc ?? []).filter(
          (r) => rpcUrl(r) !== entry.provider,
        );
        output[chainId].rpc!.push(JSON.parse(JSON.stringify(baseRpc)));
        // Re-sort: override first, then drpc, then quicknode, then public
        output[chainId].rpc = sortRpcs(output[chainId].rpc!);
      }
    } else if (entry.type === "change-traceSupport" && entry.provider) {
      // Restore traceSupport on the matching RPC entry
      if (output[chainId]?.rpc) {
        for (const rpc of output[chainId].rpc!) {
          if (typeof rpc !== "string" && rpcUrl(rpc) === entry.provider) {
            if (entry.from) {
              (rpc as { traceSupport?: string }).traceSupport = entry.from;
            } else {
              delete (rpc as { traceSupport?: string }).traceSupport;
            }
          }
        }
      }
    } else if (entry.type === "remove-fetchUsing" && entry.key) {
      // Restore the fetchUsing key from baseline
      const baseFetch = baseline[chainId]?.fetchContractCreationTxUsing;
      const baseVal = baseFetch?.[entry.key];
      if (baseVal !== undefined && output[chainId]) {
        const restored: Record<string, unknown> = {
          ...(output[chainId].fetchContractCreationTxUsing ?? {}),
          [entry.key]: JSON.parse(JSON.stringify(baseVal)),
        };
        // The restored key would otherwise land last. Rebuild the object in the
        // baseline's key order (the generator's order), so a one-run outage of
        // a single explorer does not reorder the keys and undo itself next run.
        output[chainId].fetchContractCreationTxUsing = orderKeysLike(restored, baseFetch!);
      }
    } else if (entry.type === "remove-etherscanApi") {
      // Restore etherscanApi from baseline
      if (baseline[chainId]?.etherscanApi && output[chainId]) {
        output[chainId].etherscanApi = JSON.parse(JSON.stringify(baseline[chainId].etherscanApi));
      }
    } else if (entry.type === "change-fetchUsing" && entry.key) {
      // Restore the fetchUsing value from baseline
      const baseVal = baseline[chainId]?.fetchContractCreationTxUsing?.[entry.key];
      if (baseVal !== undefined && output[chainId]?.fetchContractCreationTxUsing) {
        output[chainId].fetchContractCreationTxUsing![entry.key] = JSON.parse(JSON.stringify(baseVal));
      }
    } else if (entry.type === "remove-discoveredBy" && entry.key) {
      // Restore the source to the discoveredBy array
      if (output[chainId] && !output[chainId].discoveredBy.includes(entry.key)) {
        output[chainId].discoveredBy = [...output[chainId].discoveredBy, entry.key];
      }
    }
  }

  // Normalize ordering for all chains: sort discoveredBy alphabetically, sort rpc by provider priority
  for (const entry of Object.values(output)) {
    if (entry.discoveredBy) {
      entry.discoveredBy = [...entry.discoveredBy].sort();
    }
    if (entry.rpc) {
      entry.rpc = sortRpcs(entry.rpc);
    }

    // Derive `supported` from RPC presence. A chain with no usable RPC can't be
    // verified, so it must be supported:false — and because RPC removals are
    // themselves gated (remove-rpc, THRESHOLD runs), an empty list here is
    // already stabilized evidence, never a single flaky probe. During the
    // stabilization window the removed RPCs are reverted above, so the chain
    // keeps at least one RPC and stays supported:true. Manual deprecation via
    // deprecated-chains.json is authoritative and left untouched.
    if (!(entry.discoveredBy ?? []).includes("deprecated")) {
      entry.supported = (entry.rpc?.length ?? 0) > 0;
    }
  }

  // Sort by numeric chain ID, and put each entry's keys in the same order the
  // generator writes them. The restores above add a missing key to an object
  // that already has `rpc`, so JavaScript appends it after `rpc`. Without this
  // step the key lands in the wrong place, and the next run that needs no
  // restore moves it back — a diff that changes nothing but the key order.
  const sorted: Snapshot = {};
  for (const key of Object.keys(output).sort((a, b) => parseInt(a) - parseInt(b))) {
    sorted[key] = orderChainKeys(output[key]);
  }
  return sorted;
}

/** Key order of a chain entry, as `generate.ts` emits it. */
const CHAIN_KEY_ORDER: Array<keyof ChainEntry> = [
  "sourcifyName",
  "supported",
  "discoveredBy",
  "fetchContractCreationTxUsing",
  "etherscanApi",
  "rpc",
];

/** Return a copy of `entry` with its keys in CHAIN_KEY_ORDER; unknown keys keep their place at the end. */
function orderChainKeys(entry: ChainEntry): ChainEntry {
  const source = entry as unknown as Record<string, unknown>;
  const ordered: Record<string, unknown> = {};
  for (const key of CHAIN_KEY_ORDER) {
    if (key in source) ordered[key] = source[key];
  }
  for (const [key, value] of Object.entries(source)) {
    if (!(key in ordered)) ordered[key] = value;
  }
  return ordered as unknown as ChainEntry;
}

/** Return a copy of `obj` whose keys follow the order of `reference`; keys absent from `reference` keep their place at the end. */
function orderKeysLike(obj: Record<string, unknown>, reference: Record<string, unknown>): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(reference)) {
    if (key in obj) ordered[key] = obj[key];
  }
  for (const [key, value] of Object.entries(obj)) {
    if (!(key in ordered)) ordered[key] = value;
  }
  return ordered;
}

/** Sort RPC entries: override first, then drpc, then quicknode, then public. */
function sortRpcs(rpcs: RpcEntry[]): RpcEntry[] {
  const order: Record<string, number> = { override: 0, drpc: 1, quicknode: 2, public: 3 };
  return [...rpcs].sort((a, b) => {
    const pa = order[rpcProvider(a)] ?? 99;
    const pb = order[rpcProvider(b)] ?? 99;
    return pa - pb;
  });
}

// ---------------------------------------------------------------------------
// PR description
// ---------------------------------------------------------------------------

export interface ReappearedChain {
  chainId: number;
  name: string;
  seenIn: string[];
}

export interface ChainIdMismatch {
  chainId: number;
  name: string;
  reportedChainId: number;
  source: string;
}

export interface NewEtherscanChain {
  chainId: number;
  name: string;
}

/** An entry that was removed from etherscan-api-keys.json. */
export interface DroppedEtherscanKey {
  chainId: number;
  name: string;
  envName: string;
  /** True when another entry still has this env var name. */
  envNameStillUsed: boolean;
}

export const SHARED_ETHERSCAN_KEY = "ETHERSCAN_API_KEY";

/** True when the chain has `etherscanApi`, or Etherscan lists it. */
function hasEtherscanSupport(chain: ChainEntry | undefined): boolean {
  return !!chain?.etherscanApi || !!chain?.discoveredBy?.includes("etherscan");
}

/**
 * Removes the entries of etherscan-api-keys.json for chains that Etherscan
 * dropped in this run: the baseline has `etherscanApi` or "etherscan" in
 * `discoveredBy`, and the stabilized output has neither (the chain entry can
 * also be gone). The baseline can have only "etherscan" in `discoveredBy` when
 * the chain lost its RPCs before Etherscan dropped it. A chain that only lost
 * its RPCs keeps "etherscan" in `discoveredBy`, so its entry stays. A removal
 * that is still pending keeps `etherscanApi` in the output, so its entry stays.
 * An entry for a chain that has no Etherscan support in the baseline also
 * stays: it can be an entry that was added before the chain.
 */
export function dropEtherscanKeysWithoutSupport(
  baseline: Snapshot,
  output: Snapshot,
  apiKeys: Record<string, string>,
): { apiKeys: Record<string, string>; dropped: DroppedEtherscanKey[] } {
  const kept: Record<string, string> = {};
  const removed: Array<[string, string]> = [];
  for (const [chainId, envName] of Object.entries(apiKeys)) {
    if (hasEtherscanSupport(baseline[chainId]) && !hasEtherscanSupport(output[chainId])) {
      removed.push([chainId, envName]);
    } else {
      kept[chainId] = envName;
    }
  }
  const usedNames = new Set(Object.values(kept));
  const dropped = removed.map(([chainId, envName]) => ({
    chainId: Number(chainId),
    name: baseline[chainId].sourcifyName,
    envName,
    envNameStillUsed: usedNames.has(envName),
  }));
  return { apiKeys: kept, dropped };
}

/**
 * Chains of the Etherscan registry in the output that have no entry in
 * etherscan-api-keys.json. Same rule as scripts/check-etherscan-api-keys.ts.
 */
export function findEtherscanChainsWithoutKey(
  output: Snapshot,
  apiKeys: Record<string, string>,
): NewEtherscanChain[] {
  return Object.entries(output)
    .filter(([chainId, chain]) => chain.etherscanApi && chain.discoveredBy?.includes("etherscan") && !(chainId in apiKeys))
    .map(([chainId, chain]) => ({ chainId: Number(chainId), name: chain.sourcifyName }));
}

export function buildPrDescription(
  addDescriptions: string[],
  stabilized: string[],
  pendingSummary: string[],
  pendingChanges: Record<string, PendingChange>,
  reappearedDeprecated: ReappearedChain[] = [],
  newEtherscanChains: NewEtherscanChain[] = [],
  chainNames: Map<number, string> = new Map(),
  chainIdMismatches: ChainIdMismatch[] = [],
  droppedEtherscanKeys: DroppedEtherscanKey[] = [],
): string {
  const lines: string[] = ["## Changes", ""];

  if (addDescriptions.length > 0) {
    lines.push("### Immediately included (new)");
    for (const desc of addDescriptions) lines.push(`- ${desc}`);
    lines.push("");
  }

  if (stabilized.length > 0) {
    lines.push(`### Included after stabilization (${THRESHOLD} consecutive runs)`);
    for (const key of stabilized) {
      const entry = pendingChanges[key];
      const name = chainNames.get(entry.chainId) ?? `Chain ${entry.chainId}`;
      lines.push(`- [${entry.chainId}] ${name} — ${key}: stable since ${entry.firstSeenAt}`);
    }
    lines.push("");
  }

  if (addDescriptions.length === 0 && stabilized.length === 0) {
    lines.push("_No ready changes in this run._");
    lines.push("");
  }

  if (pendingSummary.length > 0) {
    lines.push("### Pending (tracking, not yet included)");
    const stabilizedSet = new Set(stabilized);
    for (const [key, entry] of Object.entries(pendingChanges)) {
      if (!stabilizedSet.has(key)) {
        const name = chainNames.get(entry.chainId) ?? `Chain ${entry.chainId}`;
        lines.push(`- [${entry.chainId}] ${name} — ${key}: ${entry.consecutiveRuns}/${THRESHOLD} runs (since ${entry.firstSeenAt})`);
      }
    }
    lines.push("");
  }

  if (reappearedDeprecated.length > 0) {
    lines.push("### ⚠️ Deprecated chains reappeared in trusted sources");
    lines.push("These chains are in `deprecated-chains.json` but are now returned by API sources.");
    lines.push("Consider removing them from `deprecated-chains.json` if they are genuinely back.");
    for (const { chainId, name, seenIn } of reappearedDeprecated) {
      lines.push(`- [${chainId}] ${name} — seen in: ${seenIn.join(", ")}`);
    }
    lines.push("");
  }

  if (chainIdMismatches.length > 0) {
    lines.push("### ⚠️ RPC serves a different chainId than expected");
    lines.push("These RPCs passed liveness but `eth_chainId` returned a different chain id, so they were excluded.");
    lines.push("A provider likely repointed a network slug (e.g. the chain was renumbered) — verify and update config.");
    for (const { chainId, name, reportedChainId, source } of chainIdMismatches) {
      lines.push(`- [${chainId}] ${name} — ${source} RPC serves ${reportedChainId}`);
    }
    lines.push("");
  }

  if (newEtherscanChains.length > 0) {
    lines.push("### 🔑 Etherscan chains without an entry in `etherscan-api-keys.json`");
    lines.push(
      "These chains use the shared `ETHERSCAN_API_KEY` because nobody decided on their key, so the `etherscan-api-keys` check of this PR fails." +
        " Add an entry for each chain to `etherscan-api-keys.json` on `main` in a separate PR (the next generation run then updates this PR):" +
        " `ETHERSCAN_API_KEY` for a chain with low traffic, or a dedicated `ETHERSCAN_API_KEY_<NAME>` for a chain with high traffic." +
        " A new dedicated name also needs its secret on the Sourcify servers.",
    );
    for (const { chainId, name } of newEtherscanChains) {
      lines.push(`- [${chainId}] ${name}`);
    }
    lines.push("");
  }

  if (droppedEtherscanKeys.length > 0) {
    lines.push("### 🗑️ Chains without Etherscan support any more — entries removed from `etherscan-api-keys.json`");
    for (const { chainId, name, envName } of droppedEtherscanKeys) {
      lines.push(`- [${chainId}] ${name} — \`${envName}\``);
    }
    const unusedNames = [
      ...new Set(
        droppedEtherscanKeys
          .filter((k) => !k.envNameStillUsed && k.envName !== SHARED_ETHERSCAN_KEY)
          .map((k) => k.envName),
      ),
    ];
    if (unusedNames.length > 0) {
      lines.push("");
      lines.push(
        `No chain uses ${unusedNames.map((n) => `\`${n}\``).join(", ")} any more.` +
          " ⚠️ If you delete such a secret, keep this order: first remove the environment variable from every service that refers to it, then delete the secret." +
          " A service that refers to a deleted secret cannot start new instances.",
      );
    }
    lines.push("");
  }

  lines.push("🤖 Auto-generated by CI");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

function parseArgs(): { baselinePath: string; historyPath: string } {
  const args = process.argv.slice(2);
  let baselinePath = "";
  let historyPath = "";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--baseline" && args[i + 1]) {
      baselinePath = args[++i];
    } else if (args[i] === "--history" && args[i + 1]) {
      historyPath = args[++i];
    }
  }

  if (!baselinePath) {
    console.error("Error: --baseline <file> is required");
    process.exit(1);
  }
  if (!historyPath) {
    console.error("Error: --history <file> is required");
    process.exit(1);
  }
  return { baselinePath, historyPath };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { baselinePath, historyPath } = parseArgs();
  const now = new Date().toISOString();

  const snapshotPath = path.join(REPO_ROOT, "sourcify-chains-default.json");
  const outputHistoryPath = path.join(REPO_ROOT, "change-history.json");
  const outputDescPath = path.join(REPO_ROOT, "pr-description.txt");
  const outputStatusPath = path.join(REPO_ROOT, "sync-status.json");

  // Load inputs
  const snapshot: Snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  const baseline: Snapshot = JSON.parse(fs.readFileSync(baselinePath, "utf8"));

  let history: ChangeHistory = { lastRunAt: "", pendingChanges: {} };
  if (fs.existsSync(historyPath) && historyPath !== "/dev/null") {
    try {
      history = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    } catch {
      console.warn(`Warning: could not parse ${historyPath}, starting with empty history`);
    }
  }

  // Override RPCs removed from chain-overrides.json by hand are not tracked
  const overrides: ChainOverrides = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "chain-overrides.json"), "utf8"),
  );
  const overrideState = trackOverrideRpcs(history, overrides, baseline, snapshot);
  const removedCount = Object.values(overrideState.removedOverrideRpcs).reduce((n, urls) => n + urls.length, 0);
  if (!history.overrideRpcs) {
    console.log("  No override RPC state in history yet — recording chain-overrides.json for the next run");
  }
  console.log(`  ${removedCount} override RPC(s) removed from chain-overrides.json — removed immediately`);

  // Diff
  console.log("Diffing snapshot vs baseline...");
  const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot, overrideState.removedOverrideRpcs);

  console.log(`  ${addDescriptions.length} additive change(s) — included immediately`);
  console.log(`  ${reductiveChanges.length} reductive/mutating change(s) — tracking with threshold ${THRESHOLD}`);

  // Update history
  const { updatedHistory, stabilized, pendingSummary } = updateHistory(history, reductiveChanges, now);
  updatedHistory.overrideRpcs = overrideState.overrideRpcs;
  updatedHistory.removedOverrideRpcs = overrideState.removedOverrideRpcs;

  console.log(`  ${stabilized.length} stabilized (>= ${THRESHOLD} consecutive runs) — included`);
  console.log(`  ${pendingSummary.length} pending (< ${THRESHOLD} runs) — held back`);

  // Build stabilized output
  const stabilizedOutput = buildStabilizedOutput(baseline, snapshot, updatedHistory.pendingChanges);

  // Auto-deprecate chains whose removal has stabilized
  const deprecatedPath = path.join(REPO_ROOT, "deprecated-chains.json");
  const deprecated: Record<string, string> = JSON.parse(fs.readFileSync(deprecatedPath, "utf8"));
  let newlyDeprecated = 0;
  for (const key of stabilized) {
    const entry = updatedHistory.pendingChanges[key];
    if (entry.type === "remove-chain") {
      const chainId = entry.chainId.toString();
      if (!(chainId in deprecated)) {
        deprecated[chainId] = baseline[chainId]?.sourcifyName ?? `Chain ${chainId}`;
        newlyDeprecated++;
      }
    }
  }
  if (newlyDeprecated > 0) {
    const sortedDeprecated = Object.fromEntries(
      Object.entries(deprecated).sort(([a], [b]) => Number(a) - Number(b)),
    );
    fs.writeFileSync(deprecatedPath, JSON.stringify(sortedDeprecated, null, 2) + "\n");
    console.log(`Updated deprecated-chains.json (+${newlyDeprecated} chain(s))`);
  }

  // Write outputs
  fs.writeFileSync(snapshotPath, JSON.stringify(stabilizedOutput, null, 2) + "\n");
  console.log(`Wrote stabilized sourcify-chains-default.json (${Object.keys(stabilizedOutput).length} chains)`);

  fs.writeFileSync(outputHistoryPath, JSON.stringify(updatedHistory, null, 2) + "\n");
  console.log(`Wrote change-history.json (${Object.keys(updatedHistory.pendingChanges).length} pending entries)`);

  const reappearedPath = path.join(REPO_ROOT, "deprecated-reappeared.json");
  const reappearedDeprecated: ReappearedChain[] = fs.existsSync(reappearedPath)
    ? (JSON.parse(fs.readFileSync(reappearedPath, "utf8")) as ReappearedChain[])
    : [];

  const mismatchPath = path.join(REPO_ROOT, "chainid-mismatches.json");
  const chainIdMismatches: ChainIdMismatch[] = fs.existsSync(mismatchPath)
    ? (JSON.parse(fs.readFileSync(mismatchPath, "utf8")) as ChainIdMismatch[])
    : [];

  // Etherscan API keys: drop the entries of chains that lost their Etherscan
  // support, and list the Etherscan chains that have no entry yet
  const apiKeysPath = path.join(REPO_ROOT, "etherscan-api-keys.json");
  const apiKeysBefore: Record<string, string> = JSON.parse(fs.readFileSync(apiKeysPath, "utf8"));
  const { apiKeys, dropped: droppedEtherscanKeys } = dropEtherscanKeysWithoutSupport(
    baseline,
    stabilizedOutput,
    apiKeysBefore,
  );
  if (droppedEtherscanKeys.length > 0) {
    fs.writeFileSync(apiKeysPath, JSON.stringify(apiKeys, null, 2) + "\n");
    console.log(`Updated etherscan-api-keys.json (-${droppedEtherscanKeys.length} entry/entries)`);
  }
  const newEtherscanChains = findEtherscanChainsWithoutKey(stabilizedOutput, apiKeys);

  const chainNames = new Map<number, string>();
  for (const [id, chain] of Object.entries(baseline)) chainNames.set(Number(id), chain.sourcifyName);
  for (const [id, chain] of Object.entries(snapshot)) {
    if (!chainNames.has(Number(id))) chainNames.set(Number(id), chain.sourcifyName);
  }

  const prDesc = buildPrDescription(addDescriptions, stabilized, pendingSummary, updatedHistory.pendingChanges, reappearedDeprecated, newEtherscanChains, chainNames, chainIdMismatches, droppedEtherscanKeys);
  fs.writeFileSync(outputDescPath, prDesc);
  console.log(`Wrote pr-description.txt`);

  const hasReadyChanges = addDescriptions.length > 0 || stabilized.length > 0;
  fs.writeFileSync(outputStatusPath, JSON.stringify({ hasReadyChanges }, null, 2) + "\n");
  console.log(`Wrote sync-status.json (hasReadyChanges: ${hasReadyChanges})`);

  // Print pending summary for CI logs
  if (pendingSummary.length > 0) {
    console.log("\nPending changes (not included):");
    for (const s of pendingSummary) console.log(`  ${s}`);
  }
}

// Only run when invoked directly (not when imported by tests)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
