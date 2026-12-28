import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  diffSnapshots,
  updateHistory,
  buildStabilizedOutput,
  buildPrDescription,
  overrideRpcUrls,
  trackOverrideRpcs,
  dropEtherscanKeysWithoutSupport,
  findEtherscanChainsWithoutKey,
  type DroppedEtherscanKey,
  type ChainOverrides,
  type Snapshot,
  type ChangeHistory,
  type PendingChange,
  type ReappearedChain,
  type NewEtherscanChain,
  type ChainIdMismatch,
} from "./sync.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DRPC_RPC = {
  type: "APIKeyRPC" as const,
  url: "https://lb.drpc.live/ethereum/{API_KEY}",
  apiKeyEnvName: "DRPC_API_KEY",
};

const DRPC_URL = DRPC_RPC.url;

const DRPC_RPC_WITH_TRACE = { ...DRPC_RPC, traceSupport: "trace_transaction" };

const QN_RPC = {
  type: "APIKeyRPC" as const,
  url: "https://{SUBDOMAIN}.quiknode.pro/{API_KEY}/",
  apiKeyEnvName: "QUICKNODE_API_KEY",
  subDomainEnvName: "QUICKNODE_SUBDOMAIN",
};

const OVERRIDE_RPC = {
  type: "FetchRequest" as const,
  url: "https://rpc.mainnet.example.io",
  headers: [{ headerName: "X-API-Key", headerEnvName: "EXAMPLE_API_KEY" }],
};

const OVERRIDE_URL = OVERRIDE_RPC.url;

const PLAIN_OVERRIDE_URL = "https://rpc.hoodi.example.io";

function chain(overrides: Partial<Snapshot[string]> = {}): Snapshot[string] {
  return {
    sourcifyName: "Test Chain",
    supported: true,
    discoveredBy: ["drpc"],
    ...overrides,
  };
}

function emptyHistory(): ChangeHistory {
  return { lastRunAt: "", pendingChanges: {} };
}

function historyWithEntry(
  key: string,
  entry: Partial<PendingChange> & { type: PendingChange["type"]; chainId: number },
  consecutiveRuns = 1,
): ChangeHistory {
  return {
    lastRunAt: "2026-01-01T00:00:00Z",
    pendingChanges: {
      [key]: {
        consecutiveRuns,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: "2026-01-01T00:00:00Z",
        ...entry,
      },
    },
  };
}

const NOW = "2026-03-18T10:00:00Z";

// ---------------------------------------------------------------------------
// diffSnapshots
// ---------------------------------------------------------------------------

describe("diffSnapshots", () => {
  it("no changes → empty results", () => {
    const snap: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(snap, snap);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 0);
  });

  it("new chain → additive", () => {
    const baseline: Snapshot = {};
    const snapshot: Snapshot = { "100": chain() };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 1);
    assert.ok(addDescriptions[0].includes("Added chain 100"));
    assert.equal(reductiveChanges.length, 0);
  });

  it("chain removed → reductive remove-chain", () => {
    const baseline: Snapshot = { "1": chain() };
    const snapshot: Snapshot = {};
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, "remove-chain-1");
    assert.equal(reductiveChanges[0].pending.type, "remove-chain");
  });

  it("supported true → false is not tracked on its own (derived from RPC presence)", () => {
    // The RPC removal is the tracked reductive change; `supported` is derived
    // from the resulting RPC list in buildStabilizedOutput, so the flip itself
    // produces no separate change entry.
    const baseline: Snapshot = { "1": chain({ supported: true, rpc: [DRPC_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ supported: false }) };
    const { reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.deepEqual(
      reductiveChanges.map((c) => c.pending.type).sort(),
      ["remove-rpc"],
      "only the RPC removal is tracked; the supported flip is derived, not a change",
    );
  });

  it("supported false → true (recovery) → additive, not reductive", () => {
    const baseline: Snapshot = { "1": chain({ supported: false }) };
    const snapshot: Snapshot = { "1": chain({ supported: true }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("Re-enabled")));
  });

  it("supported true → false via deprecated-chains.json → immediate (additive)", () => {
    const baseline: Snapshot = { "1": chain({ supported: true, discoveredBy: ["deprecated"] }) };
    const snapshot: Snapshot = { "1": chain({ supported: false, discoveredBy: ["deprecated"] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0, "manual deprecation is deterministic — apply immediately");
    assert.ok(addDescriptions.some((d) => d.includes("Deprecated")));
  });

  it("new drpc RPC added → additive", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [QN_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [QN_RPC, DRPC_RPC] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("Added drpc RPC")));
  });

  it("drpc RPC removed → reductive remove-rpc", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC, QN_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [QN_RPC] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, `remove-rpc-1-${DRPC_URL}`);
    assert.equal(reductiveChanges[0].pending.type, "remove-rpc");
    assert.equal(reductiveChanges[0].pending.provider, DRPC_URL);
  });

  it("two public RPCs both tracked independently when one is removed", () => {
    // The original keying bug: both public RPCs share the 'public' category key,
    // so the second one overwrites the first in the map, leaving only one entry.
    // Keying by URL fixes this — each public RPC is tracked by its own URL.
    const PUBLIC_RPC_A = "https://rpc.ankr.com/eth";
    const PUBLIC_RPC_B = "https://cloudflare-eth.com";
    const baseline: Snapshot = { "1": chain({ rpc: [PUBLIC_RPC_A, PUBLIC_RPC_B] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [PUBLIC_RPC_A] }) }; // B dropped
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1, "should track exactly the removed public RPC");
    assert.equal(reductiveChanges[0].key, `remove-rpc-1-${PUBLIC_RPC_B}`);
    assert.equal(reductiveChanges[0].pending.provider, PUBLIC_RPC_B);
  });

  it("two public RPCs: removing both generates two separate reductive changes", () => {
    const PUBLIC_RPC_A = "https://rpc.ankr.com/eth";
    const PUBLIC_RPC_B = "https://cloudflare-eth.com";
    const baseline: Snapshot = { "1": chain({ rpc: [PUBLIC_RPC_A, PUBLIC_RPC_B] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 2, "one entry per removed public RPC");
    const keys = reductiveChanges.map((c) => c.key);
    assert.ok(keys.includes(`remove-rpc-1-${PUBLIC_RPC_A}`));
    assert.ok(keys.includes(`remove-rpc-1-${PUBLIC_RPC_B}`));
  });

  it("traceSupport added (null → value) → additive", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC_WITH_TRACE] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("traceSupport")));
  });

  it("traceSupport removed (value → null) → reductive change-traceSupport", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC_WITH_TRACE] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, `change-traceSupport-1-${DRPC_URL}`);
    assert.equal(reductiveChanges[0].pending.type, "change-traceSupport");
    assert.equal(reductiveChanges[0].pending.from, "trace_transaction");
    assert.equal(reductiveChanges[0].pending.to, null);
  });

  it("traceSupport changed (one method to another) → reductive change-traceSupport", () => {
    const rpcDebug = { ...DRPC_RPC, traceSupport: "debug_traceTransaction" };
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC_WITH_TRACE] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [rpcDebug] }) };
    const { reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].pending.from, "trace_transaction");
    assert.equal(reductiveChanges[0].pending.to, "debug_traceTransaction");
  });

  it("fetchUsing key added → additive", () => {
    const baseline: Snapshot = { "1": chain({ fetchContractCreationTxUsing: {} }) };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: true } }),
    };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("etherscanApi")));
  });

  it("fetchUsing key removed → reductive remove-fetchUsing", () => {
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: true } }),
    };
    const snapshot: Snapshot = { "1": chain({ fetchContractCreationTxUsing: {} }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, "remove-fetchUsing-1-etherscanApi");
    assert.equal(reductiveChanges[0].pending.type, "remove-fetchUsing");
    assert.equal(reductiveChanges[0].pending.key, "etherscanApi");
  });

  it("etherscanApi added → additive", () => {
    const baseline: Snapshot = { "1": chain() };
    const snapshot: Snapshot = {
      "1": chain({ etherscanApi: { supported: true, apiKeyEnvName: "ETHERSCAN_API_KEY" } }),
    };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("etherscanApi")));
  });

  it("etherscanApi removed → reductive remove-etherscanApi", () => {
    const baseline: Snapshot = {
      "1": chain({ etherscanApi: { supported: true, apiKeyEnvName: "ETHERSCAN_API_KEY" } }),
    };
    const snapshot: Snapshot = { "1": chain() };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, "remove-etherscanApi-1");
    assert.equal(reductiveChanges[0].pending.type, "remove-etherscanApi");
  });

  it("sourcifyName changes are not tracked", () => {
    const baseline: Snapshot = { "1": chain({ sourcifyName: "Old Name" }) };
    const snapshot: Snapshot = { "1": chain({ sourcifyName: "New Name" }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 0);
  });

  it("discoveredBy source added → additive", () => {
    const baseline: Snapshot = { "1": chain({ discoveredBy: ["drpc"] }) };
    const snapshot: Snapshot = { "1": chain({ discoveredBy: ["drpc", "quicknode"] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("quicknode") && d.includes("discoveredBy")));
  });

  it("discoveredBy source removed → reductive remove-discoveredBy", () => {
    const baseline: Snapshot = { "1": chain({ discoveredBy: ["drpc", "quicknode"] }) };
    const snapshot: Snapshot = { "1": chain({ discoveredBy: ["drpc"] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, "remove-discoveredBy-1-quicknode");
    assert.equal(reductiveChanges[0].pending.type, "remove-discoveredBy");
    assert.equal(reductiveChanges[0].pending.key, "quicknode");
  });

  it("removing 'deprecated' from discoveredBy → immediate (additive), not reductive", () => {
    const baseline: Snapshot = { "1": chain({ discoveredBy: ["deprecated", "drpc"] }) };
    const snapshot: Snapshot = { "1": chain({ discoveredBy: ["drpc"] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(reductiveChanges.length, 0);
    assert.ok(addDescriptions.some((d) => d.includes("deprecated") && d.includes("discoveredBy")));
  });

  it("fetchUsing value changed (key in both) → reductive change-fetchUsing", () => {
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v1" } } }),
    };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v2" } } }),
    };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, "change-fetchUsing-1-etherscanApi");
    assert.equal(reductiveChanges[0].pending.type, "change-fetchUsing");
    assert.equal(reductiveChanges[0].pending.key, "etherscanApi");
  });

  it("fetchUsing value unchanged → no change", () => {
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v1" } } }),
    };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v1" } } }),
    };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 0);
  });

  it("RPC listed in removedOverrideRpcs → immediate, not reductive", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [OVERRIDE_RPC, DRPC_RPC, PLAIN_OVERRIDE_URL] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) };
    const removed = { "1": [OVERRIDE_URL, PLAIN_OVERRIDE_URL] };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot, removed);
    assert.equal(reductiveChanges.length, 0);
    assert.equal(addDescriptions.length, 2);
    assert.ok(addDescriptions.some((d) => d.includes(`Removed override RPC ${OVERRIDE_URL}`)));
    assert.ok(addDescriptions.some((d) => d.includes(`Removed override RPC ${PLAIN_OVERRIDE_URL}`)));
    assert.ok(addDescriptions[0].includes("chain-overrides.json"));
  });

  it("removedOverrideRpcs only applies to its own chain", () => {
    const baseline: Snapshot = {
      "1": chain({ rpc: [DRPC_RPC, PLAIN_OVERRIDE_URL] }),
      "2": chain({ rpc: [DRPC_RPC, PLAIN_OVERRIDE_URL] }),
    };
    const snapshot: Snapshot = {
      "1": chain({ rpc: [DRPC_RPC] }),
      "2": chain({ rpc: [DRPC_RPC] }),
    };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot, { "1": [PLAIN_OVERRIDE_URL] });
    assert.equal(addDescriptions.length, 1);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, `remove-rpc-2-${PLAIN_OVERRIDE_URL}`);
  });

  it("removed RPC not in removedOverrideRpcs → reductive as before", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC, PLAIN_OVERRIDE_URL] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot, {});
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
  });
});

// ---------------------------------------------------------------------------
// trackOverrideRpcs
// ---------------------------------------------------------------------------

describe("trackOverrideRpcs", () => {
  const OVERRIDES: ChainOverrides = { "1": { rpc: [OVERRIDE_RPC, PLAIN_OVERRIDE_URL] }, "2": { rpc: ["https://rpc.two.io"] } };
  const BASELINE: Snapshot = {
    "1": chain({ rpc: [OVERRIDE_RPC, DRPC_RPC, PLAIN_OVERRIDE_URL] }),
    "2": chain({ rpc: ["https://rpc.two.io"] }),
  };
  // Snapshot of a run where the plain override URL is gone
  const SNAPSHOT: Snapshot = { ...BASELINE, "1": chain({ rpc: [OVERRIDE_RPC, DRPC_RPC] }) };

  it("overrideRpcUrls → URLs per chain, chains without rpc omitted", () => {
    const urls = overrideRpcUrls({ ...OVERRIDES, "3": {}, "4": { rpc: [] } });
    assert.deepEqual(urls, { "1": [OVERRIDE_URL, PLAIN_OVERRIDE_URL], "2": ["https://rpc.two.io"] });
  });

  it("first run (no state) → records current URLs, nothing removed", () => {
    const { overrideRpcs, removedOverrideRpcs } = trackOverrideRpcs({}, OVERRIDES, BASELINE, SNAPSHOT);
    assert.deepEqual(overrideRpcs, overrideRpcUrls(OVERRIDES));
    assert.deepEqual(removedOverrideRpcs, {});
  });

  it("URL removed from chain-overrides.json since the last run → recorded as removed", () => {
    const state = { overrideRpcs: overrideRpcUrls(OVERRIDES) };
    const current: ChainOverrides = { ...OVERRIDES, "1": { rpc: [OVERRIDE_RPC] } };
    const { overrideRpcs, removedOverrideRpcs } = trackOverrideRpcs(state, current, BASELINE, SNAPSHOT);
    assert.deepEqual(removedOverrideRpcs, { "1": [PLAIN_OVERRIDE_URL] });
    assert.deepEqual(overrideRpcs["1"], [OVERRIDE_URL]);
  });

  it("whole chain entry removed → all of its URLs are recorded as removed", () => {
    const state = { overrideRpcs: overrideRpcUrls(OVERRIDES) };
    const current: ChainOverrides = { "2": OVERRIDES["2"] };
    const snapshot: Snapshot = { ...BASELINE, "1": chain({ rpc: [DRPC_RPC] }) };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, current, BASELINE, snapshot);
    assert.deepEqual(removedOverrideRpcs, { "1": [OVERRIDE_URL, PLAIN_OVERRIDE_URL] });
  });

  it("removal stays recorded on later runs while the baseline still has the URL", () => {
    const current: ChainOverrides = { ...OVERRIDES, "1": { rpc: [OVERRIDE_RPC] } };
    const state = { overrideRpcs: overrideRpcUrls(current), removedOverrideRpcs: { "1": [PLAIN_OVERRIDE_URL] } };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, current, BASELINE, SNAPSHOT);
    assert.deepEqual(removedOverrideRpcs, { "1": [PLAIN_OVERRIDE_URL] });
  });

  it("removal is dropped once the baseline no longer has the URL (PR merged)", () => {
    const current: ChainOverrides = { ...OVERRIDES, "1": { rpc: [OVERRIDE_RPC] } };
    const state = { overrideRpcs: overrideRpcUrls(current), removedOverrideRpcs: { "1": [PLAIN_OVERRIDE_URL] } };
    const merged: Snapshot = { ...BASELINE, "1": chain({ rpc: [OVERRIDE_RPC, DRPC_RPC] }) };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, current, merged, SNAPSHOT);
    assert.deepEqual(removedOverrideRpcs, {});
  });

  it("removal is dropped when the URL is listed in chain-overrides.json again", () => {
    const previous: ChainOverrides = { ...OVERRIDES, "1": { rpc: [OVERRIDE_RPC] } };
    const state = { overrideRpcs: overrideRpcUrls(previous), removedOverrideRpcs: { "1": [PLAIN_OVERRIDE_URL] } };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, OVERRIDES, BASELINE, SNAPSHOT);
    assert.deepEqual(removedOverrideRpcs, {});
  });

  it("removed URL still in the snapshot from another source → not recorded, later flake keeps threshold", () => {
    // chainid.network also lists the URL, so it stays in the output as a public RPC
    const current: ChainOverrides = { ...OVERRIDES, "1": { rpc: [OVERRIDE_RPC] } };
    const state = { overrideRpcs: overrideRpcUrls(OVERRIDES) };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, current, BASELINE, BASELINE);
    assert.deepEqual(removedOverrideRpcs, {});
    // A later run where the URL fails its probe is a regular removal
    const later = trackOverrideRpcs({ overrideRpcs: overrideRpcUrls(current), removedOverrideRpcs }, current, BASELINE, SNAPSHOT);
    assert.deepEqual(later.removedOverrideRpcs, {});
    const { addDescriptions, reductiveChanges } = diffSnapshots(BASELINE, SNAPSHOT, later.removedOverrideRpcs);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 1);
    assert.equal(reductiveChanges[0].key, `remove-rpc-1-${PLAIN_OVERRIDE_URL}`);
  });

  it("URL removed from chain-overrides.json that the baseline never had → not recorded", () => {
    const state = { overrideRpcs: { ...overrideRpcUrls(OVERRIDES), "1": [OVERRIDE_URL, PLAIN_OVERRIDE_URL, "https://never.example.io"] } };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, OVERRIDES, BASELINE, SNAPSHOT);
    assert.deepEqual(removedOverrideRpcs, {});
  });

  it("removal recorded → sync applies it, drops the stale counter, and keeps it out of the output", () => {
    const current: ChainOverrides = { ...OVERRIDES, "1": { rpc: [OVERRIDE_RPC] } };
    const state = { overrideRpcs: overrideRpcUrls(OVERRIDES) };
    const { removedOverrideRpcs } = trackOverrideRpcs(state, current, BASELINE, SNAPSHOT);
    const snapshot: Snapshot = { ...BASELINE, "1": chain({ rpc: [OVERRIDE_RPC, DRPC_RPC] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(BASELINE, snapshot, removedOverrideRpcs);
    assert.equal(addDescriptions.length, 1);
    assert.equal(reductiveChanges.length, 0);
    const history = historyWithEntry(
      `remove-rpc-1-${PLAIN_OVERRIDE_URL}`,
      { type: "remove-rpc", chainId: 1, provider: PLAIN_OVERRIDE_URL },
      3,
    );
    const { updatedHistory, pendingSummary } = updateHistory(history, reductiveChanges, NOW);
    assert.equal(Object.keys(updatedHistory.pendingChanges).length, 0);
    assert.equal(pendingSummary.length, 0);
    const output = buildStabilizedOutput(BASELINE, snapshot, updatedHistory.pendingChanges);
    assert.deepEqual(output["1"].rpc, [OVERRIDE_RPC, DRPC_RPC]);
  });
});

// ---------------------------------------------------------------------------
// updateHistory
// ---------------------------------------------------------------------------

describe("updateHistory", () => {
  it("new reductive change → consecutiveRuns = 1", () => {
    const reductiveChanges = [
      {
        key: "remove-chain-1",
        pending: { type: "remove-chain" as const, chainId: 1 },
      },
    ];
    const { updatedHistory, stabilized, pendingSummary } = updateHistory(
      emptyHistory(),
      reductiveChanges,
      NOW,
    );
    assert.equal(updatedHistory.pendingChanges["remove-chain-1"].consecutiveRuns, 1);
    assert.equal(stabilized.length, 0);
    assert.equal(pendingSummary.length, 1);
  });

  it("existing change seen again → counter incremented", () => {
    const history = historyWithEntry("remove-chain-1", { type: "remove-chain", chainId: 1 }, 3);
    const reductiveChanges = [
      { key: "remove-chain-1", pending: { type: "remove-chain" as const, chainId: 1 } },
    ];
    const { updatedHistory } = updateHistory(history, reductiveChanges, NOW);
    assert.equal(updatedHistory.pendingChanges["remove-chain-1"].consecutiveRuns, 4);
  });

  it("existing change NOT seen this run → counter deleted (reset)", () => {
    const history = historyWithEntry("remove-chain-1", { type: "remove-chain", chainId: 1 }, 3);
    const { updatedHistory } = updateHistory(history, [], NOW);
    assert.equal("remove-chain-1" in updatedHistory.pendingChanges, false);
  });

  it("change reaching threshold (5) → in stabilized list", () => {
    const history = historyWithEntry("remove-chain-1", { type: "remove-chain", chainId: 1 }, 4);
    const reductiveChanges = [
      { key: "remove-chain-1", pending: { type: "remove-chain" as const, chainId: 1 } },
    ];
    const { updatedHistory, stabilized, pendingSummary } = updateHistory(
      history,
      reductiveChanges,
      NOW,
    );
    assert.equal(updatedHistory.pendingChanges["remove-chain-1"].consecutiveRuns, 5);
    assert.ok(stabilized.includes("remove-chain-1"));
    assert.equal(pendingSummary.length, 0);
  });

  it("change above threshold stays stabilized", () => {
    const history = historyWithEntry("remove-chain-1", { type: "remove-chain", chainId: 1 }, 7);
    const reductiveChanges = [
      { key: "remove-chain-1", pending: { type: "remove-chain" as const, chainId: 1 } },
    ];
    const { stabilized } = updateHistory(history, reductiveChanges, NOW);
    assert.ok(stabilized.includes("remove-chain-1"));
  });

  it("mixed: one stabilized, one pending, one reset", () => {
    const history: ChangeHistory = {
      lastRunAt: "",
      pendingChanges: {
        "remove-chain-1": {
          type: "remove-chain",
          chainId: 1,
          consecutiveRuns: 4,
          firstSeenAt: NOW,
          lastSeenAt: NOW,
        },
        "remove-chain-2": {
          type: "remove-chain",
          chainId: 2,
          consecutiveRuns: 2,
          firstSeenAt: NOW,
          lastSeenAt: NOW,
        },
        "remove-chain-3": {
          type: "remove-chain",
          chainId: 3,
          consecutiveRuns: 1,
          firstSeenAt: NOW,
          lastSeenAt: NOW,
        },
      },
    };
    // Only chains 1 and 2 are still missing this run (chain 3 flaked back)
    const reductiveChanges = [
      { key: "remove-chain-1", pending: { type: "remove-chain" as const, chainId: 1 } },
      { key: "remove-chain-2", pending: { type: "remove-chain" as const, chainId: 2 } },
    ];
    const { updatedHistory, stabilized, pendingSummary } = updateHistory(
      history,
      reductiveChanges,
      NOW,
    );
    assert.ok(stabilized.includes("remove-chain-1")); // reached 5
    assert.ok(pendingSummary.some((s) => s.includes("remove-chain-2"))); // still pending at 3
    assert.equal("remove-chain-3" in updatedHistory.pendingChanges, false); // reset
  });
});

// ---------------------------------------------------------------------------
// buildStabilizedOutput
// ---------------------------------------------------------------------------

describe("buildStabilizedOutput", () => {
  it("no pending changes → output equals snapshot", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC, QN_RPC] }) };
    const output = buildStabilizedOutput(baseline, snapshot, {});
    assert.deepEqual(output["1"].rpc, snapshot["1"].rpc);
  });

  it("pending remove-chain (count < 5) → chain restored from baseline", () => {
    const baseline: Snapshot = { "1": chain({ sourcifyName: "Ethereum" }) };
    const snapshot: Snapshot = {};
    const pending: Record<string, PendingChange> = {
      "remove-chain-1": {
        type: "remove-chain",
        chainId: 1,
        consecutiveRuns: 3,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.ok("1" in output, "chain 1 should be restored");
    assert.equal(output["1"].sourcifyName, "Ethereum");
  });

  it("stabilized remove-chain (count >= 5) → chain absent from output", () => {
    const baseline: Snapshot = { "1": chain() };
    const snapshot: Snapshot = {};
    const pending: Record<string, PendingChange> = {
      "remove-chain-1": {
        type: "remove-chain",
        chainId: 1,
        consecutiveRuns: 5,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.equal("1" in output, false);
  });

  it("last RPC removal pending (count < 5) → RPC reverted, so supported stays true", () => {
    // generate emits the dead chain as supported:false with no RPC; while the
    // removal is unstable the RPC is reverted, so the chain must stay supported.
    const baseline: Snapshot = { "1": chain({ supported: true, rpc: [DRPC_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ supported: false }) };
    const pending = historyWithEntry(
      `remove-rpc-1-${DRPC_URL}`,
      { type: "remove-rpc", chainId: 1, provider: DRPC_URL },
      1,
    ).pendingChanges;
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.equal(output["1"].rpc?.length, 1, "RPC reverted from baseline");
    assert.equal(output["1"].supported, true, "supported stays true while an RPC is still served");
  });

  it("last RPC removal stabilized (count >= 5) → empty RPC list → supported:false immediately", () => {
    // Regression for the split-counter bug: once the RPC removal stabilizes the
    // chain has zero RPCs, so it must flip to supported:false in the same run —
    // never left supported:true with an empty RPC list.
    const baseline: Snapshot = { "1": chain({ supported: true, rpc: [DRPC_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ supported: false }) };
    const pending = historyWithEntry(
      `remove-rpc-1-${DRPC_URL}`,
      { type: "remove-rpc", chainId: 1, provider: DRPC_URL },
      5,
    ).pendingChanges;
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.equal(output["1"].rpc?.length ?? 0, 0, "RPC removal applied");
    assert.equal(output["1"].supported, false, "no RPC left → not supported");
  });

  it("manual deprecation (discoveredBy deprecated) stays supported:false even while an RPC lingers", () => {
    const baseline: Snapshot = { "1": chain({ supported: true, rpc: [DRPC_RPC], discoveredBy: ["drpc"] }) };
    const snapshot: Snapshot = { "1": chain({ supported: false, discoveredBy: ["deprecated"] }) };
    const pending = historyWithEntry(
      `remove-rpc-1-${DRPC_URL}`,
      { type: "remove-rpc", chainId: 1, provider: DRPC_URL },
      1,
    ).pendingChanges;
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.equal(output["1"].rpc?.length, 1, "RPC reverted while removal is unstable");
    assert.equal(output["1"].supported, false, "manual deprecation is authoritative, not overridden by RPC presence");
  });

  it("pending remove-rpc (count < 5) → RPC restored from baseline", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC, QN_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [QN_RPC] }) }; // drpc dropped
    const pending: Record<string, PendingChange> = {
      [`remove-rpc-1-${DRPC_URL}`]: {
        type: "remove-rpc",
        chainId: 1,
        provider: DRPC_URL,
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    const providers = output["1"].rpc!.map((r) =>
      typeof r === "string" ? "public" : r.apiKeyEnvName === "DRPC_API_KEY" ? "drpc" : "quicknode",
    );
    assert.ok(providers.includes("drpc"), "drpc RPC should be restored");
    assert.ok(providers.includes("quicknode"), "quicknode RPC should be kept");
  });

  it("stabilized remove-rpc (count >= 5) → RPC absent from output", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC, QN_RPC] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [QN_RPC] }) };
    const pending: Record<string, PendingChange> = {
      [`remove-rpc-1-${DRPC_URL}`]: {
        type: "remove-rpc",
        chainId: 1,
        provider: DRPC_URL,
        consecutiveRuns: 5,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    const hasdrpc = output["1"].rpc?.some(
      (r) => typeof r !== "string" && r.apiKeyEnvName === "DRPC_API_KEY",
    );
    assert.equal(hasdrpc, false, "drpc RPC should be absent");
  });

  it("pending remove-rpc for one of two public RPCs → only that URL is restored", () => {
    const PUBLIC_RPC_A = "https://rpc.ankr.com/eth";
    const PUBLIC_RPC_B = "https://cloudflare-eth.com";
    const baseline: Snapshot = { "1": chain({ rpc: [PUBLIC_RPC_A, PUBLIC_RPC_B] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [PUBLIC_RPC_A] }) }; // B dropped
    const pending: Record<string, PendingChange> = {
      [`remove-rpc-1-${PUBLIC_RPC_B}`]: {
        type: "remove-rpc",
        chainId: 1,
        provider: PUBLIC_RPC_B,
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    const urls = output["1"].rpc as string[];
    assert.ok(urls.includes(PUBLIC_RPC_A), "A should still be present");
    assert.ok(urls.includes(PUBLIC_RPC_B), "B should be restored");
  });

  it("pending change-traceSupport (count < 5) → old value restored", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC_WITH_TRACE] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) }; // traceSupport dropped
    const pending: Record<string, PendingChange> = {
      [`change-traceSupport-1-${DRPC_URL}`]: {
        type: "change-traceSupport",
        chainId: 1,
        provider: DRPC_URL,
        from: "trace_transaction",
        to: null,
        consecutiveRuns: 3,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    const drpcRpc = output["1"].rpc?.find(
      (r) => typeof r !== "string" && r.apiKeyEnvName === "DRPC_API_KEY",
    ) as { traceSupport?: string } | undefined;
    assert.equal(drpcRpc?.traceSupport, "trace_transaction");
  });

  it("stabilized change-traceSupport (count >= 5) → new value kept", () => {
    const baseline: Snapshot = { "1": chain({ rpc: [DRPC_RPC_WITH_TRACE] }) };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) }; // traceSupport dropped
    const pending: Record<string, PendingChange> = {
      [`change-traceSupport-1-${DRPC_URL}`]: {
        type: "change-traceSupport",
        chainId: 1,
        provider: DRPC_URL,
        from: "trace_transaction",
        to: null,
        consecutiveRuns: 5,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    const drpcRpc = output["1"].rpc?.find(
      (r) => typeof r !== "string" && r.apiKeyEnvName === "DRPC_API_KEY",
    ) as { traceSupport?: string } | undefined;
    assert.equal(drpcRpc?.traceSupport, undefined, "traceSupport should be absent (stabilized removal)");
  });

  it("pending remove-fetchUsing (count < 5) → key restored from baseline", () => {
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: true, routescanApi: { type: "mainnet" } } }),
    };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: true } }), // routescanApi dropped
    };
    const pending: Record<string, PendingChange> = {
      "remove-fetchUsing-1-routescanApi": {
        type: "remove-fetchUsing",
        chainId: 1,
        key: "routescanApi",
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.ok("routescanApi" in (output["1"].fetchContractCreationTxUsing ?? {}));
    assert.ok("etherscanApi" in (output["1"].fetchContractCreationTxUsing ?? {}));
  });

  it("pending remove-etherscanApi (count < 5) → etherscanApi restored", () => {
    const ethApi = { supported: true, apiKeyEnvName: "ETHERSCAN_API_KEY" };
    const baseline: Snapshot = { "1": chain({ etherscanApi: ethApi }) };
    const snapshot: Snapshot = { "1": chain() }; // etherscanApi dropped
    const pending: Record<string, PendingChange> = {
      "remove-etherscanApi-1": {
        type: "remove-etherscanApi",
        chainId: 1,
        consecutiveRuns: 1,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.deepEqual(output["1"].etherscanApi, ethApi);
  });

  it("restored fetchUsing and etherscanApi keys keep the generator's key order (before rpc)", () => {
    // generate.ts emits: sourcifyName, supported, discoveredBy,
    // fetchContractCreationTxUsing, etherscanApi, rpc. A restore adds the
    // missing key to an object that already has rpc, which would append it
    // after rpc and produce order-only diffs on the next run.
    const ethApi = { supported: true, apiKeyEnvName: "ETHERSCAN_API_KEY" };
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: true }, etherscanApi: ethApi, rpc: [DRPC_RPC] }),
    };
    const snapshot: Snapshot = { "1": chain({ rpc: [DRPC_RPC] }) }; // both dropped
    const pending: Record<string, PendingChange> = {
      "remove-fetchUsing-1-etherscanApi": {
        type: "remove-fetchUsing",
        chainId: 1,
        key: "etherscanApi",
        consecutiveRuns: 1,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
      "remove-etherscanApi-1": {
        type: "remove-etherscanApi",
        chainId: 1,
        consecutiveRuns: 1,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.deepEqual(Object.keys(output["1"]), [
      "sourcifyName",
      "supported",
      "discoveredBy",
      "fetchContractCreationTxUsing",
      "etherscanApi",
      "rpc",
    ]);
  });

  it("restored fetchUsing key keeps the baseline's key order inside fetchContractCreationTxUsing", () => {
    // generate.ts emits etherscanApi before blockscoutApi. If only Etherscan is
    // down for one run, the restore must not move etherscanApi after blockscoutApi.
    const baseline: Snapshot = {
      "1": chain({
        fetchContractCreationTxUsing: { etherscanApi: true, blockscoutApi: { url: "https://scan.example/" } },
      }),
    };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { blockscoutApi: { url: "https://scan.example/" } } }),
    };
    const pending: Record<string, PendingChange> = {
      "remove-fetchUsing-1-etherscanApi": {
        type: "remove-fetchUsing",
        chainId: 1,
        key: "etherscanApi",
        consecutiveRuns: 1,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.deepEqual(Object.keys(output["1"].fetchContractCreationTxUsing ?? {}), ["etherscanApi", "blockscoutApi"]);
    assert.deepEqual(output["1"].fetchContractCreationTxUsing, baseline["1"].fetchContractCreationTxUsing);
  });

  it("new chain added + pending removal on different chain → addition kept, removal reverted", () => {
    const baseline: Snapshot = { "1": chain() };
    const pending: Record<string, PendingChange> = {
      "remove-chain-1": {
        type: "remove-chain",
        chainId: 1,
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    // Actually: chain 1 is in snapshot too (not removed), so remove-chain-1 shouldn't be applied.
    // Let's make chain 1 missing from snapshot to properly test.
    const snapshotMissing1: Snapshot = { "200": chain({ sourcifyName: "New Chain" }) };
    const output = buildStabilizedOutput(baseline, snapshotMissing1, pending);
    assert.ok("1" in output, "chain 1 should be restored");
    assert.ok("200" in output, "new chain 200 should be present");
  });

  it("pending change-fetchUsing (count < 5) → old value restored", () => {
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v1" } } }),
    };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v2" } } }),
    };
    const pending: Record<string, PendingChange> = {
      "change-fetchUsing-1-etherscanApi": {
        type: "change-fetchUsing",
        chainId: 1,
        key: "etherscanApi",
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.deepEqual(output["1"].fetchContractCreationTxUsing?.["etherscanApi"], { type: "v1" });
  });

  it("stabilized change-fetchUsing (count >= 5) → new value kept", () => {
    const baseline: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v1" } } }),
    };
    const snapshot: Snapshot = {
      "1": chain({ fetchContractCreationTxUsing: { etherscanApi: { type: "v2" } } }),
    };
    const pending: Record<string, PendingChange> = {
      "change-fetchUsing-1-etherscanApi": {
        type: "change-fetchUsing",
        chainId: 1,
        key: "etherscanApi",
        consecutiveRuns: 5,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.deepEqual(output["1"].fetchContractCreationTxUsing?.["etherscanApi"], { type: "v2" });
  });

  it("pending remove-discoveredBy (count < 5) → source restored", () => {
    const baseline: Snapshot = { "1": chain({ discoveredBy: ["drpc", "quicknode"] }) };
    const snapshot: Snapshot = { "1": chain({ discoveredBy: ["drpc"] }) };
    const pending: Record<string, PendingChange> = {
      "remove-discoveredBy-1-quicknode": {
        type: "remove-discoveredBy",
        chainId: 1,
        key: "quicknode",
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.ok(output["1"].discoveredBy.includes("quicknode"), "quicknode should be restored");
    assert.ok(output["1"].discoveredBy.includes("drpc"), "drpc should still be present");
  });

  it("stabilized remove-discoveredBy (count >= 5) → source absent", () => {
    const baseline: Snapshot = { "1": chain({ discoveredBy: ["drpc", "quicknode"] }) };
    const snapshot: Snapshot = { "1": chain({ discoveredBy: ["drpc"] }) };
    const pending: Record<string, PendingChange> = {
      "remove-discoveredBy-1-quicknode": {
        type: "remove-discoveredBy",
        chainId: 1,
        key: "quicknode",
        consecutiveRuns: 5,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const output = buildStabilizedOutput(baseline, snapshot, pending);
    assert.equal(output["1"].discoveredBy.includes("quicknode"), false, "quicknode should be absent");
  });

  it("output is sorted by numeric chain ID", () => {
    const baseline: Snapshot = {};
    const snapshot: Snapshot = {
      "100": chain(),
      "10": chain(),
      "1": chain(),
    };
    const output = buildStabilizedOutput(baseline, snapshot, {});
    assert.deepEqual(Object.keys(output), ["1", "10", "100"]);
  });

  it("discoveredBy is sorted alphabetically in output", () => {
    const baseline: Snapshot = {};
    const snapshot: Snapshot = {
      "1": chain({ discoveredBy: ["quicknode", "drpc", "blockscout"] }),
    };
    const output = buildStabilizedOutput(baseline, snapshot, {});
    assert.deepEqual(output["1"].discoveredBy, ["blockscout", "drpc", "quicknode"]);
  });

  it("rpc is sorted by provider priority in output", () => {
    const baseline: Snapshot = {};
    const snapshot: Snapshot = {
      "1": chain({ rpc: [QN_RPC, DRPC_RPC] }), // quicknode before drpc — should be flipped
    };
    const output = buildStabilizedOutput(baseline, snapshot, {});
    const providers = output["1"].rpc!.map((r) =>
      typeof r === "string" ? "public" : r.apiKeyEnvName === "DRPC_API_KEY" ? "drpc" : "quicknode",
    );
    assert.deepEqual(providers, ["drpc", "quicknode"]);
  });

  it("ordering normalisation doesn't affect diffSnapshots result (same elements)", () => {
    // Baseline has chain-overrides first, snapshot has drpc first — same set, different order
    const baseline: Snapshot = { "1": chain({ discoveredBy: ["chain-overrides", "drpc"] }) };
    const snapshot: Snapshot = { "1": chain({ discoveredBy: ["drpc", "chain-overrides"] }) };
    const { addDescriptions, reductiveChanges } = diffSnapshots(baseline, snapshot);
    assert.equal(addDescriptions.length, 0);
    assert.equal(reductiveChanges.length, 0);
  });
});

// ---------------------------------------------------------------------------
// buildPrDescription
// ---------------------------------------------------------------------------

describe("buildPrDescription", () => {
  it("only additions", () => {
    const desc = buildPrDescription(["Added chain 100 (Test Chain)"], [], [], {});
    assert.ok(desc.includes("Immediately included"));
    assert.ok(desc.includes("Added chain 100"));
    assert.ok(!desc.includes("Pending"));
    assert.ok(!desc.includes("No ready changes"));
  });

  it("only stabilized removals", () => {
    const pending: Record<string, PendingChange> = {
      "remove-chain-1": {
        type: "remove-chain",
        chainId: 1,
        consecutiveRuns: 5,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: NOW,
      },
    };
    const desc = buildPrDescription([], ["remove-chain-1"], [], pending);
    assert.ok(desc.includes("stabilization"));
    assert.ok(desc.includes("remove-chain-1"));
    assert.ok(!desc.includes("No ready changes"));
  });

  it("no ready changes → shows notice", () => {
    const desc = buildPrDescription([], [], ["remove-chain-1: 2/5 runs (since ...)"], {
      "remove-chain-1": {
        type: "remove-chain",
        chainId: 1,
        consecutiveRuns: 2,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    });
    assert.ok(desc.includes("No ready changes"));
    assert.ok(desc.includes("Pending"));
  });

  it("additions + stabilized + pending", () => {
    const pending: Record<string, PendingChange> = {
      "remove-chain-1": {
        type: "remove-chain",
        chainId: 1,
        consecutiveRuns: 5,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
      [`remove-rpc-2-${DRPC_URL}`]: {
        type: "remove-rpc",
        chainId: 2,
        provider: DRPC_URL,
        consecutiveRuns: 3,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    };
    const desc = buildPrDescription(
      ["Added chain 100 (New)"],
      ["remove-chain-1"],
      [`remove-rpc-2-${DRPC_URL}: 3/5 runs (since ...)`],
      pending,
    );
    assert.ok(desc.includes("Immediately included"));
    assert.ok(desc.includes("stabilization"));
    assert.ok(desc.includes("Pending"));
    assert.ok(desc.includes("🤖"));
  });

  it("reappeared deprecated chains → warning section included", () => {
    const reappeared: ReappearedChain[] = [
      { chainId: 5, name: "Ethereum Goerli Testnet", seenIn: ["quicknode", "drpc"] },
    ];
    const desc = buildPrDescription([], [], [], {}, reappeared);
    assert.ok(desc.includes("⚠️"));
    assert.ok(desc.includes("[5] Ethereum Goerli Testnet"));
    assert.ok(desc.includes("quicknode, drpc"));
    assert.ok(desc.includes("deprecated-chains.json"));
  });

  it("no reappeared chains → no warning section", () => {
    const desc = buildPrDescription([], [], [], {}, []);
    assert.ok(!desc.includes("⚠️"));
  });

  it("chainId mismatches → warning section included", () => {
    const mismatches: ChainIdMismatch[] = [
      { chainId: 42429, name: "Tempo Testnet (Andantino)", reportedChainId: 42431, source: "quicknode" },
    ];
    const desc = buildPrDescription([], [], [], {}, [], [], new Map(), mismatches);
    assert.ok(desc.includes("different chainId"));
    assert.ok(desc.includes("[42429] Tempo Testnet (Andantino)"));
    assert.ok(desc.includes("quicknode RPC serves 42431"));
  });

  it("new etherscan chains with fallback key → key section included", () => {
    const newChains: NewEtherscanChain[] = [
      { chainId: 999, name: "Some New Chain" },
    ];
    const desc = buildPrDescription([], [], [], {}, [], newChains);
    assert.ok(desc.includes("🔑"));
    assert.ok(desc.includes("[999] Some New Chain"));
    assert.ok(desc.includes("ETHERSCAN_API_KEY"));
    assert.ok(desc.includes("etherscan-api-keys.json"));
  });

  it("no new etherscan chains → no key section", () => {
    const desc = buildPrDescription([], [], [], {}, [], []);
    assert.ok(!desc.includes("🔑"));
  });
});

// ---------------------------------------------------------------------------
// Etherscan API key entries
// ---------------------------------------------------------------------------

describe("diffSnapshots: etherscanApi.apiKeyEnvName", () => {
  const withKey = (apiKeyEnvName: string) =>
    chain({ discoveredBy: ["drpc", "etherscan"], etherscanApi: { supported: true, apiKeyEnvName } });

  it("a changed name is an immediate change", () => {
    const { addDescriptions, reductiveChanges } = diffSnapshots(
      { "1": withKey("ETHERSCAN_API_KEY") },
      { "1": withKey("ETHERSCAN_API_KEY_MAINNET") },
    );
    assert.deepEqual(addDescriptions, [
      "Changed etherscanApi.apiKeyEnvName for chain 1 (Test Chain): ETHERSCAN_API_KEY → ETHERSCAN_API_KEY_MAINNET",
    ]);
    assert.deepEqual(reductiveChanges, []);
  });

  it("the same name is no change", () => {
    const snap = { "1": withKey("ETHERSCAN_API_KEY") };
    assert.deepEqual(diffSnapshots(snap, snap).addDescriptions, []);
  });
});

describe("dropEtherscanKeysWithoutSupport", () => {
  const withEtherscan = (name: string, apiKeyEnvName: string) =>
    chain({ sourcifyName: name, discoveredBy: ["drpc", "etherscan"], etherscanApi: { supported: true, apiKeyEnvName } });
  const pendingRemoval = (consecutiveRuns: number): Record<string, PendingChange> => ({
    "remove-etherscanApi-81457": {
      type: "remove-etherscanApi",
      chainId: 81457,
      consecutiveRuns,
      firstSeenAt: "2026-01-01T00:00:00Z",
      lastSeenAt: "2026-01-01T00:00:00Z",
    },
  });
  const apiKeys = {
    "1": "ETHERSCAN_API_KEY_MAINNET",
    "81457": "ETHERSCAN_API_KEY_BLAST",
  };
  const baseline: Snapshot = {
    "1": withEtherscan("Ethereum Mainnet", "ETHERSCAN_API_KEY_MAINNET"),
    "81457": withEtherscan("Blast", "ETHERSCAN_API_KEY_BLAST"),
  };
  // Etherscan no longer lists Blast
  const snapshot: Snapshot = {
    "1": baseline["1"],
    "81457": chain({ sourcifyName: "Blast" }),
  };

  it("removal still pending → the entry stays", () => {
    const output = buildStabilizedOutput(baseline, snapshot, pendingRemoval(4));
    const result = dropEtherscanKeysWithoutSupport(baseline, output, apiKeys);
    assert.deepEqual(result.dropped, []);
    assert.deepEqual(result.apiKeys, apiKeys);
  });

  it("removal stabilized → the entry is removed", () => {
    const output = buildStabilizedOutput(baseline, snapshot, pendingRemoval(5));
    const result = dropEtherscanKeysWithoutSupport(baseline, output, apiKeys);
    assert.deepEqual(result.dropped, [
      { chainId: 81457, name: "Blast", envName: "ETHERSCAN_API_KEY_BLAST", envNameStillUsed: false },
    ]);
    assert.deepEqual(result.apiKeys, { "1": "ETHERSCAN_API_KEY_MAINNET" });
  });

  it("the chain itself is removed → the entry is removed", () => {
    const result = dropEtherscanKeysWithoutSupport(baseline, { "1": baseline["1"] }, apiKeys);
    assert.deepEqual(
      result.dropped.map((d) => d.chainId),
      [81457],
    );
  });

  it("the chain lost its RPCs but Etherscan still lists it → the entry stays", () => {
    // The generator writes a chain without a working RPC without etherscanApi
    const noRpc: Snapshot = {
      "1": baseline["1"],
      "81457": chain({ sourcifyName: "Blast", supported: false, discoveredBy: ["drpc", "etherscan"] }),
    };
    const output = buildStabilizedOutput(baseline, noRpc, pendingRemoval(5));
    assert.equal(output["81457"].etherscanApi, undefined);
    const result = dropEtherscanKeysWithoutSupport(baseline, output, apiKeys);
    assert.deepEqual(result.dropped, []);
    assert.deepEqual(result.apiKeys, apiKeys);
  });

  it("Etherscan drops a chain that lost its RPCs before → the entry is removed", () => {
    // Moonbeam (1284): the baseline has no etherscanApi, only the source
    const base: Snapshot = {
      "1": baseline["1"],
      "1284": chain({ sourcifyName: "Moonbeam Mainnet", supported: false, discoveredBy: ["etherscan"], rpc: [] }),
    };
    const snap: Snapshot = { "1": baseline["1"], "1284": { ...base["1284"], discoveredBy: [] } };
    const keys = { "1": "ETHERSCAN_API_KEY_MAINNET", "1284": "ETHERSCAN_API_KEY_MOONBEAM" };
    const pending = (consecutiveRuns: number): Record<string, PendingChange> => ({
      "remove-discoveredBy-1284-etherscan": {
        type: "remove-discoveredBy",
        chainId: 1284,
        key: "etherscan",
        consecutiveRuns,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: "2026-01-01T00:00:00Z",
      },
    });

    const held = dropEtherscanKeysWithoutSupport(base, buildStabilizedOutput(base, snap, pending(4)), keys);
    assert.deepEqual(held.apiKeys, keys);

    const done = dropEtherscanKeysWithoutSupport(base, buildStabilizedOutput(base, snap, pending(5)), keys);
    assert.deepEqual(done.apiKeys, { "1": "ETHERSCAN_API_KEY_MAINNET" });
    assert.deepEqual(
      done.dropped.map((d) => d.chainId),
      [1284],
    );
  });

  it("another chain still uses the env var name → envNameStillUsed", () => {
    const keys = { "8453": "ETHERSCAN_API_KEY_BASE", "84532": "ETHERSCAN_API_KEY_BASE" };
    const base: Snapshot = {
      "8453": withEtherscan("Base Mainnet", "ETHERSCAN_API_KEY_BASE"),
      "84532": withEtherscan("Base Sepolia Testnet", "ETHERSCAN_API_KEY_BASE"),
    };
    const output: Snapshot = { "8453": base["8453"], "84532": chain({ sourcifyName: "Base Sepolia Testnet" }) };
    const result = dropEtherscanKeysWithoutSupport(base, output, keys);
    assert.deepEqual(result.dropped, [
      { chainId: 84532, name: "Base Sepolia Testnet", envName: "ETHERSCAN_API_KEY_BASE", envNameStillUsed: true },
    ]);
  });

  it("an entry for a chain that never had etherscanApi in the baseline stays", () => {
    // An entry that a reviewer added before the chain reached the baseline
    const keys = { "777": "ETHERSCAN_API_KEY" };
    const result = dropEtherscanKeysWithoutSupport({}, {}, keys);
    assert.deepEqual(result.dropped, []);
    assert.deepEqual(result.apiKeys, keys);
  });

  it("a second run after the removal changes nothing", () => {
    const output = buildStabilizedOutput(baseline, snapshot, pendingRemoval(5));
    const first = dropEtherscanKeysWithoutSupport(baseline, output, apiKeys);
    // After the merge the output is the new baseline
    const second = dropEtherscanKeysWithoutSupport(output, output, first.apiKeys);
    assert.deepEqual(second.dropped, []);
    assert.deepEqual(second.apiKeys, first.apiKeys);
  });
});

describe("findEtherscanChainsWithoutKey", () => {
  const etherscanApi = { supported: true, apiKeyEnvName: "ETHERSCAN_API_KEY" };
  const output: Snapshot = {
    "143": chain({ sourcifyName: "Monad Mainnet", discoveredBy: ["etherscan"], etherscanApi }),
    "999": chain({ sourcifyName: "HyperEVM Mainnet", discoveredBy: ["etherscan"], etherscanApi }),
    "5": chain({ sourcifyName: "Custom explorer", discoveredBy: ["chain-overrides"], etherscanApi }),
    "7": chain({ sourcifyName: "No Etherscan" }),
  };

  it("lists the registry chains that have no entry", () => {
    assert.deepEqual(findEtherscanChainsWithoutKey(output, { "143": "ETHERSCAN_API_KEY" }), [
      { chainId: 999, name: "HyperEVM Mainnet" },
    ]);
  });

  it("an explicit shared key is an entry", () => {
    assert.deepEqual(
      findEtherscanChainsWithoutKey(output, { "143": "ETHERSCAN_API_KEY", "999": "ETHERSCAN_API_KEY" }),
      [],
    );
  });
});

describe("buildPrDescription — dropped Etherscan keys", () => {
  const describeDropped = (dropped: DroppedEtherscanKey[]) =>
    buildPrDescription([], [], [], {}, [], [], new Map(), [], dropped);

  it("lists the removed entries and warns about the order for an unused name", () => {
    const desc = describeDropped([
      { chainId: 81457, name: "Blast", envName: "ETHERSCAN_API_KEY_BLAST", envNameStillUsed: false },
    ]);
    assert.ok(desc.includes("[81457] Blast — `ETHERSCAN_API_KEY_BLAST`"));
    assert.ok(desc.includes("No chain uses `ETHERSCAN_API_KEY_BLAST` any more"));
    assert.ok(desc.includes("first remove the environment variable"));
  });

  it("no warning when the name is still used or is the shared key", () => {
    const desc = describeDropped([
      { chainId: 84532, name: "Base Sepolia Testnet", envName: "ETHERSCAN_API_KEY_BASE", envNameStillUsed: true },
      { chainId: 143, name: "Monad Mainnet", envName: "ETHERSCAN_API_KEY", envNameStillUsed: false },
    ]);
    assert.ok(desc.includes("[84532] Base Sepolia Testnet"));
    assert.ok(!desc.includes("No chain uses"));
  });

  it("nothing dropped → no section", () => {
    assert.ok(!describeDropped([]).includes("entries removed"));
  });
});
