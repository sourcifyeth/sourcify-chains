# sourcify-chains

Canonical chain configuration for [Sourcify](https://sourcify.dev) — the open-source smart contract verification service. The Sourcify server fetches [`sourcify-chains-default.json`](./sourcify-chains-default.json) from this repository at startup.

## How it works

`sourcify-chains-default.json` is **auto-generated** by a nightly CI job (and on every push to `main`) that:

1. Fetches supported chains from external APIs: **QuickNode**, **dRPC**, **Etherscan**, and **Blockscout**
2. **Probes each QuickNode and dRPC chain** to verify it is alive and detect trace support (see below)
3. Merges with manually maintained config files in this repo
4. Writes the merged result to `sourcify-chains-default.json`

A chain is **auto-included** if it appears in any of:

- QuickNode console API — and is not dead (see probing below). The API reports `chain_id: null` for every non-EVM network but also for some EVM networks (e.g. Robinhood, Monad, Ink, Soneium). Each null-chain-id network is asked for its chain id via `eth_chainId` on its QuickNode endpoint; networks that answer with a chain id are included, the rest are skipped (non-EVM, or not usable). This needs `QUICKNODE_API_KEY` + `QUICKNODE_SUBDOMAIN`; without them null-chain-id networks are skipped.
- dRPC chains config (`https://raw.githubusercontent.com/drpcorg/public/main/chains.yaml`, `type: eth` entries) — and is not dead (see probing below)
- Etherscan chainlist API
- Blockscout's own hosted instances (where `hostedBy === "blockscout"`)

### RPC liveness and trace probing

Every QuickNode and dRPC chain is probed on each run. Probing:

1. Calls `eth_getBlockByNumber("latest")` on the provider URL to get the current block number. If the provider returns an error (e.g. "Unknown network"), the chain is **dead** on that provider.
2. Verifies `eth_chainId` matches the chain id the URL is mapped to (retried a few times). If the RPC reports a **different** chain id — a provider repointed a network slug to a renumbered chain — or if `eth_chainId` can't be confirmed after retries, the chain is **dead** on that provider. Confirmed mismatches are written to `chainid-mismatches.json` and surfaced in the regenerate PR description.
3. Calls `eth_getCode` (zero address, `latest`). Sourcify needs `eth_getCode` to fetch a contract's bytecode during verification, so an RPC that does not serve it is **dead** even if it answers blocks and `eth_chainId` (e.g. QuickNode's Hyperliquid endpoints return an empty HTTP 404 for it).
4. Looks up a cached transaction hash from `tx-cache.json` (keyed by chain ID). If one exists, it is used directly and the block scan is skipped. Otherwise, scans blocks `[latest-50 .. latest-550]` (a 500-block window) looking for a transaction. Skipping the most recent 50 blocks avoids transactions whose traces may not yet be indexed. If no transaction is found in that window, the chain is treated as **inactive** (dead).
5. If a transaction is found, calls `trace_transaction` then `debug_traceTransaction` on it to detect which trace method the provider supports for that chain.

**Dead** chains (step 1–4 failed) are excluded from the provider's RPC list and do not count as a discovery source. A chain left with no live RPC is kept in the output as `supported: false` (deprecated) so it stays discoverable, rather than being removed entirely. The same applies to a chain that drops out of every discovery source (e.g. a provider stops listing a sunset network): it is carried forward from the previous output as `supported: false` rather than hard-removed. Deprecation — not removal — is the terminal state for a chain that has been generated at least once.

**Trace support** result per provider:
| Value | Meaning |
|---|---|
| `"trace_transaction"` | Provider supports Parity-style tracing for this chain |
| `"debug_traceTransaction"` | Provider supports Geth-style tracing for this chain |
| `"none"` | Chain is alive but neither trace method is available |
| `null` | Chain is dead on this provider |

QuickNode and dRPC are probed independently — they may expose different trace methods for the same chain. Each probe has a 45 s total timeout (accommodates retries across individual RPC calls).

Routescan and third-party Blockscout instances do **not** qualify a chain for inclusion on their own — they only contribute `fetchContractCreationTxUsing` data. We also make use of the [chainid.network/chains.json](https://chainid.network/chains.json) (a.k.a "chainlist") file to get the public RPCs of the chains if no paid provider RPCs are available.

Every `blockscoutApi` entry carries a `proApi` flag. It is `true` when the chain is listed in the [Blockscout PRO API chains config](https://github.com/blockscout/backend-configs/blob/main/pro-api/prod/chains-config.json), which is the list the [PRO API](https://docs.blockscout.com/devs/pro-api) gateway (`api.blockscout.com`) serves. The flag is also set on manual `blockscoutApi` overrides. Not every Blockscout-hosted instance is in that list, so `hostedBy === "blockscout"` alone is not enough to use the PRO API. Entries with `proApi: false` must use the instance `url` directly.

Beyond auto-discovery, chains can also be manually included or excluded:

- **`additional-chains.json`** — manually include chains that are not auto-discovered
- **`deprecated-chains.json`** — manually exclude chains, even if they appear in provider APIs
- **`chain-overrides.json`** — override or extend fields for any included chain (custom RPCs, trace support, etc.)

## Source files (inputs to generation)

### `chain-overrides.json`

Override or extend fields for any chain. A chain-overrides entry alone is sufficient to include a chain in the output — it does not need to be auto-discovered first. Use this for chains that need non-default configuration (e.g. custom RPCs, trace support, custom `fetchContractCreationTxUsing`).

```json
{
  "1": {
    "sourcifyName": "Ethereum Mainnet",
    "fetchContractCreationTxUsing": { "avalancheApi": true },
    "rpc": [
      {
        "type": "FetchRequest",
        "url": "https://rpc.mainnet.ethpandaops.io",
        "headers": [
          { "headerName": "CF-Access-Client-Id", "headerEnvName": "CF_ACCESS_CLIENT_ID" },
          { "headerName": "CF-Access-Client-Secret", "headerEnvName": "CF_ACCESS_CLIENT_SECRET" }
        ]
      }
    ],
    "hidden": true
  }
}
```

Allowed fields per entry:

| Field                          | Description                                                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sourcifyName`                 | Display name (overrides chainid.network name)                                                                                                                                          |
| `etherscanApi`                 | Opt into Etherscan-compatible explorer support for a chain not in the Etherscan registry: `{ "supported": true, "url": "<base-url>", "apiKeyEnvName"?: "<ENV>" }`. `apiKeyEnvName` is optional — omit it for explorers that don't require an API key. |
| `fetchContractCreationTxUsing` | Additional fetch methods (`blockscoutApi`, `avalancheApi`, etc.). A `blockscoutApi` override needs only the `url`; the `proApi` flag is set by the generator.                           |
| `rpc`                          | RPCs defined here have higher priority than auto-discovered provider RPCs                                                                                                              |
| `hidden`                       | If `true`, the chain is omitted from `GET /chains` and from `GET /v2/contract/all-chains/:address` on the Sourcify server. Verification and explicit per-`chainId` lookups still work. |

### `additional-chains.json`

Chains that are **not auto-discovered** but are still supported by Sourcify. Each entry needs only a `sourcifyName`:

```json
{
  "57": { "sourcifyName": "Syscoin Mainnet" },
  "82": { "sourcifyName": "Meter Mainnet" }
}
```

The generator injects `supported: true` and `discoveredBy: ["additional-chains"]` at output time. This file is intentionally minimal — only `sourcifyName` belongs here for easier human inspection. Typically the RPCs of these chains are imported from the [chainid.network/chains.json](https://chainid.network/chains.json) (a.k.a "chainlist") file.

A chain must not appear in `additional-chains.json` if it is already auto-discovered — the generator will throw. If a chain becomes auto-discovered over time, remove it from `additional-chains.json` (and add a `chain-overrides.json` entry if a custom name or config is still needed). A chain must also not appear in both `additional-chains.json` and `deprecated-chains.json` (the generator will throw).

### `deprecated-chains.json`

Chains that should be excluded from the output entirely, even if they appear in provider APIs or are auto-discovered. These will have `"supported": false` in the output:

```json
{
  "3": "Ethereum Ropsten Testnet",
  "4": "Ethereum Rinkeby Testnet"
}
```

### `drpc-ignore.json`

Chains whose dRPC endpoint is too unreliable to probe or use. These chains are excluded from dRPC probing entirely and will not get a dRPC RPC entry in the output, even if they appear in the dRPC chain list. They may still be discovered and served via other providers (QuickNode, Etherscan, Blockscout):

```json
{
  "1284": "Moonbeam",
  "1313161555": "Aurora Testnet"
}
```

### `avalanche-ignore.json`

Chain IDs the Avalanche Glacier API lists for an unrelated chain — usually an ephemeral AvaCloud test subnet whose chain ID collides with a different chain in our registry (e.g. Glacier serves `4114` as the test subnet `WT0615TP`, but `4114` is Citrea Mainnet here). These chains are excluded from the Glacier match, so `fetchContractCreationTxUsing.avalancheApi: true` is not set on the wrong chain:

```json
{
  "2201": "Stable Testnet",
  "4114": "Citrea Mainnet"
}
```

### `tx-cache.json`

A cache of known transaction hashes, keyed by chain ID. When a cached hash is available for a chain, the probe skips the 500-block scan entirely and uses it directly. This prevents false "chain inactive" results for low-activity chains where no transaction happens to appear in the scan window.

The cache is updated automatically after each generation run and committed alongside `sourcify-chains-default.json`. It only caches the tx hash — trace probe results are never cached; those are always re-probed fresh each run.

```json
{
  "1": "0xabc123...",
  "137": "0xdef456..."
}
```

### `etherscan-api-keys.json`

Maps the chain ID of every chain of the Etherscan registry to the environment variable name that holds its Etherscan API key. The value is a dedicated `ETHERSCAN_API_KEY_<NAME>` for a chain with high traffic, or the shared `ETHERSCAN_API_KEY` for the others. The generator also uses the shared key for a chain that is not listed, but the `etherscan-api-keys` check fails for it (see [Etherscan API key of a chain](#etherscan-api-key-of-a-chain)).

```json
{
  "1": "ETHERSCAN_API_KEY_MAINNET",
  "56": "ETHERSCAN_API_KEY_BSC",
  "137": "ETHERSCAN_API_KEY_POLYGON",
  "143": "ETHERSCAN_API_KEY"
}
```

## Output file

### `sourcify-chains-default.json`

**Do not edit this file directly** — it is auto-generated by the CI pipeline.

Each entry includes:

| Field                          | Description                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `sourcifyName`                 | Human-readable chain name                                                                       |
| `supported`                    | `true` for active chains; `false` for deprecated chains                                         |
| `discoveredBy`                 | Which sources caused this chain to be included (e.g. `["quicknode", "drpc", "etherscan"]`)      |
| `rpc`                          | Ordered list: override RPCs → dRPC (if alive) → QuickNode (if alive) → public (chainid.network) |
| `etherscanApi`                 | Etherscan API config, if the chain is on Etherscan's chainlist                                  |
| `fetchContractCreationTxUsing` | APIs used to look up contract creation transactions                                             |

Example output entry for Ethereum Mainnet:

```json
{
  "sourcifyName": "Ethereum Mainnet",
  "supported": true,
  "discoveredBy": ["quicknode", "drpc", "etherscan", "blockscout", "chain-overrides"],
  "fetchContractCreationTxUsing": {
    "avalancheApi": true,
    "etherscanApi": true,
    "blockscoutApi": { "url": "https://eth.blockscout.com/", "proApi": true }
  },
  "etherscanApi": { "supported": true, "apiKeyEnvName": "ETHERSCAN_API_KEY_MAINNET" },
  "rpc": [
    { "type": "FetchRequest", "url": "https://rpc.mainnet.ethpandaops.io", "headers": [...] },
    { "type": "APIKeyRPC", "url": "https://lb.drpc.live/ethereum/{API_KEY}", "apiKeyEnvName": "DRPC_API_KEY", "traceSupport": "trace_transaction" },
    { "type": "APIKeyRPC", "url": "https://{SUBDOMAIN}.quiknode.pro/{API_KEY}/", "apiKeyEnvName": "QUICKNODE_API_KEY", "subDomainEnvName": "QUICKNODE_SUBDOMAIN", "traceSupport": "trace_transaction" }
  ]
}
```

## RPC priority order

For each chain, the generator builds the RPC list in this priority order:

1. **Override RPCs** from `chain-overrides.json` (e.g. ethpandaops `FetchRequest` entries)
2. **dRPC** `APIKeyRPC` (if the chain is on dRPC) — preferred due to lower cost
3. **QuickNode** `APIKeyRPC` (if the chain is on QuickNode)
4. **Public RPCs** from chainid.network — only if none of the above exist

## How to add a chain

The step-by-step guide for adding a chain, including test contracts and the local test setup, is in the Sourcify docs: [Requesting Chain Support](https://docs.sourcify.dev/docs/chain-support/). The sections below are the short version.

### Chain is auto-discovered (appears on QuickNode / dRPC / Etherscan / Blockscout-hosted)

Wait for the next nightly run — it will be picked up automatically. If you need to override a field (e.g. add a custom RPC or `fetchContractCreationTxUsing`), open a PR adding an entry to `chain-overrides.json`.

### Chain is not auto-discovered

If the chain needs only a name and no custom config, add it to `additional-chains.json`:

```json
{
  "12345": { "sourcifyName": "My Chain Mainnet" }
}
```

If the chain also needs custom RPCs or other config, add it to `chain-overrides.json` instead — a chain-overrides entry alone is sufficient to include a chain.

When opening the PR, name the branch `add-chain-<chainId>` (e.g. `add-chain-42429`) so the `Test New Chain` workflow runs the integration test for just that chain. For multiple chains in one PR, separate IDs with `-` (e.g. `add-chain-1111-2222-3333` → tests chains `1111,2222,3333`). PRs on branches without the prefix don't trigger this workflow.

### Deprecating a chain

Add the chain ID and name to `deprecated-chains.json`. If the chain is also in `additional-chains.json`, remove it from there too.

### Etherscan API key of a chain

Every chain of the Etherscan registry needs an entry in `etherscan-api-keys.json`. The entry records a decision:

```json
{
  "12345": "ETHERSCAN_API_KEY_MYCHAIN",
  "12346": "ETHERSCAN_API_KEY_MYCHAIN",
  "67890": "ETHERSCAN_API_KEY"
}
```

- **Shared key** (`ETHERSCAN_API_KEY`): the default, for a chain with low traffic. All these chains share one rate limit.
- **Dedicated key** (`ETHERSCAN_API_KEY_<NAME>`, upper case): for a chain with high traffic. As a guide, a chain with more than 10,000 newly verified contracts in 30 days on [stats.sourcify.dev](https://stats.sourcify.dev/) is a candidate. A testnet uses the name of its mainnet. For a new name, create the API key and add it as a secret to the Sourcify servers. Until the secret exists, the server uses the shared key for the chain.

`npm run check:etherscan-keys` compares `sourcify-chains-default.json` with `etherscan-api-keys.json`. It fails when a chain of the Etherscan registry has no entry, or when a value is not `ETHERSCAN_API_KEY` or `ETHERSCAN_API_KEY_<NAME>`. It runs in CI on every PR. The bot's regeneration PR does not start CI, so the generate workflow sets the result as the commit status `etherscan-api-keys` on that PR. When it fails there, add the entry on `main` in a separate PR: the push starts the generate workflow, which updates the regeneration PR.

A change of an entry on `main` (for example from the shared key to a dedicated key) reaches `sourcify-chains-default.json` the same way: the push starts the generate workflow, and the regeneration PR lists the changed `apiKeyEnvName`.

When Etherscan drops a chain (the chain has no `etherscanApi` and no `etherscan` in `discoveredBy` any more), the removal of `etherscanApi` goes through the stability filter like every other removal. The same is true when Etherscan drops a chain that has already lost its RPCs. In the run that includes the removal, the sync step also removes the chain's entry from `etherscan-api-keys.json`, and the regeneration PR lists it. If no chain uses a dedicated name any more, its secret can be deleted. Keep this order: first remove the environment variable from every service that refers to it, then delete the secret. A service that refers to a deleted secret cannot start new instances.

## Stability filtering (sync step)

External APIs are flaky — dRPC sometimes drops chains, Routescan is inconsistent, trace probing returns different results across runs. Without filtering, every flake produces a noisy PR with spurious removals that revert on the next run.

`scripts/sync.ts` sits between `generate.ts` and the PR step. It applies a **consecutive-run threshold** before including reductive changes:

| Change type                                                                                                                                          | Threshold              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| New chain, new RPC, new traceSupport, new fetchUsing key, new etherscanApi, new discoveredBy source                                                  | **Immediate** (1 run)  |
| Chain removed, RPC removed, traceSupport changed/removed, fetchUsing key removed or value changed, etherscanApi removed, discoveredBy source removed | **5 consecutive runs** |
| RPC removed from `chain-overrides.json` by hand                                                                                                      | **Immediate** (1 run)  |

If a reductive change disappears between runs (API flake recovered), its counter resets and it is not included.

An RPC that was removed from `chain-overrides.json` by hand is not an API flake, so `sync.ts` removes it right away. To detect this, the state records the override RPC URLs listed in `chain-overrides.json` on the last run (`overrideRpcs`). A URL that is no longer listed is kept in `removedOverrideRpcs` until the committed file no longer contains it, so the removal stays immediate on every run until the regenerate PR is merged. If another source still provides the URL (for example a public RPC from chainid.network), it is not recorded and stays a regular RPC. An override RPC that is still listed but fails its liveness probe keeps the threshold. On the first run after this state was introduced, the URLs are only recorded, so earlier removals keep the threshold.

**State** is persisted in `change-history.json` on an orphan branch `chain-sync-state`. The workflow fetches it at the start of each run and pushes the updated counters back at the end.

**Output**: `sync.ts` overwrites `sourcify-chains-default.json` with the stabilized result (snapshot with unstable removals reverted to their baseline values) and writes `pr-description.txt` summarising what is immediately included, what is newly stabilised, and what is still pending.

## Distribution

After each merge to `main` that changes `sourcify-chains-default.json`, the release workflow (`.github/workflows/release.yml`) uploads the file to Google Cloud Storage. The canonical fetch URL for Sourcify consumers is:

```
https://storage.googleapis.com/sourcifyeth-chains/sourcify-chains-default.json
```

The GitHub raw URL (`https://raw.githubusercontent.com/sourcifyeth/sourcify-chains/main/sourcify-chains-default.json`) remains available as a fallback but GCS is preferred for uptime.

CORS is configured at the bucket level to allow `GET`/`HEAD` from any origin, so browser clients can fetch the file directly.

## CI pipeline

The generation workflow (`.github/workflows/generate.yml`) runs:

- **On push to `main`** when `chain-overrides.json`, `additional-chains.json`, `deprecated-chains.json`, `etherscan-api-keys.json`, or `scripts/**` change
- **Twice daily** at 02:00 and 14:00 UTC (to pick up new chains from provider APIs and accumulate stability-filter counts)
- **Manually** via `workflow_dispatch`

If `sourcify-chains-default.json`, `tx-cache.json` or `etherscan-api-keys.json` changes after stability filtering, the bot opens a PR from a fixed branch `chore/regenerate-chains` targeting `main`. If a PR for that branch is already open, it force-pushes the update to it instead of opening a new one. The PR body is generated from `pr-description.txt` and lists immediately included changes, newly stabilised removals, and still-pending changes. The PR must be reviewed and merged manually.

Required secrets:

| Secret                      | Purpose                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `QUICKNODE_CONSOLE_API_KEY` | Fetches the list of chains QuickNode supports (Console API, separate from RPC key) |
| `QUICKNODE_API_KEY`         | RPC key used to probe chain liveness and trace support on QuickNode                |
| `QUICKNODE_SUBDOMAIN`       | Subdomain for the QuickNode RPC endpoint                                           |
| `DRPC_API_KEY`              | RPC key used to probe chain liveness and trace support on dRPC                     |

## Running locally

```bash
npm install
QUICKNODE_CONSOLE_API_KEY=<key> \
QUICKNODE_API_KEY=<key> \
QUICKNODE_SUBDOMAIN=<subdomain> \
DRPC_API_KEY=<key> \
npm run generate
```

`QUICKNODE_CONSOLE_API_KEY` is required to fetch the chain list. The RPC keys (`QUICKNODE_API_KEY`, `QUICKNODE_SUBDOMAIN`, `DRPC_API_KEY`) are optional — without them, probing is skipped and no `traceSupport` is set on provider RPCs.

The script probes all QuickNode and dRPC chains, writes `sourcify-chains-default.json`, and prints a summary.

## Running the integration tests locally

`tests/chain-tests.test.ts` and `tests/etherscan-instances.test.ts` exercise the chain configs against a real Sourcify server running in Docker. Requires Node 22+ and Docker.

### 1. Provide secrets

Copy the template and fill in your keys:

```bash
cp .secrets.dev .secrets
```

`DRPC_API_KEY` and `QUICKNODE_API_KEY` are required (the server crashes on startup without them). `ETHERSCAN_API_KEY` is recommended; it is the fallback for every chain's Etherscan-family explorer.

### 2a. Run tests directly (faster)

Start postgres + sourcify, then run the tests from your shell:

```bash
# Load secrets into your shell so docker compose can interpolate them
set -a; source .secrets; set +a

# Start the stack
docker compose -f tests/docker-compose.yml up -d postgres
bash tests/migrate.sh
docker compose -f tests/docker-compose.yml up -d sourcify

# Run all chains (slow: ~30 min) or scope to one
npm run test:integration
NEW_CHAIN_ID=1 npm run test:integration:chain   # smoke test against Ethereum mainnet

# Clean up
docker compose -f tests/docker-compose.yml down -v
```

### 2b. Run via [act](https://github.com/nektos/act) (matches CI)

Runs the actual `integration-tests.yml` workflow locally in a containerized GitHub Actions runner. Slower but verifies the workflow itself.

```bash
act workflow_dispatch \
  -W .github/workflows/integration-tests.yml \
  -j integration \
  --container-architecture linux/amd64 \
  -P ubuntu-latest=catthehacker/ubuntu:act-latest \
  --bind \
  --secret-file .secrets \
  --env SOURCIFY_BASE_URL=http://host.docker.internal:5555
```

Notes:

- On macOS, enable **Settings → Advanced → "Allow the default Docker socket to be used"** in Docker Desktop so act can find `/var/run/docker.sock`.
- The `--env SOURCIFY_BASE_URL=http://host.docker.internal:5555` is macOS-specific: Docker Desktop's VM doesn't share a network namespace with the act runner, so `localhost` from inside the runner can't reach the sourcify container. On Linux this flag isn't needed.
- The act run does `npm ci` inside a Linux container against the bind-mounted `node_modules`, overwriting platform-specific binaries (e.g. `esbuild`). After an act run, `npm install` on the host to restore your `darwin-arm64`/`darwin-x64` binaries before invoking other npm scripts.
