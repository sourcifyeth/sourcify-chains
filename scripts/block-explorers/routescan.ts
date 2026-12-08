export interface RoutescanChainData {
  type: "mainnet" | "testnet";
}

interface VanityUrlItem {
  chainId: string;
  url: string;
}

export interface VanityUrlResponse {
  items: VanityUrlItem[];
}

interface BlockchainItem {
  chainId: string;
  // False for chains that Routescan shows in its explorer but does not serve
  // in its Etherscan-compatible API (e.g. Base, OP Mainnet, Arbitrum One).
  // The API answers "chain not supported" for these chains.
  publicApi?: boolean;
}

export interface BlockchainsResponse {
  items: BlockchainItem[];
}

const VANITY_URLS_URL = "https://cdn.routescan.io/api/vanity-urls";
const MAINNET_BLOCKCHAINS_URL =
  "https://api.routescan.io/v2/network/mainnet/evm/all/blockchains";
const TESTNET_BLOCKCHAINS_URL =
  "https://api.routescan.io/v2/network/testnet/evm/all/blockchains";

/**
 * Fetches the list of chains with Routescan explorers, together with their
 * network type (mainnet / testnet).
 *
 * - Chain set comes from the vanity-urls endpoint (all chains with a Routescan
 *   explorer).
 * - Network type is determined by cross-referencing the Routescan mainnet and
 *   testnet blockchain lists. Chains not found in either list are omitted
 *   because without a type we cannot construct the correct API URL.
 * - Only list items with `publicApi: true` count. The other items are chains
 *   that the Routescan API does not serve.
 *
 * Throws if any of the three requests fail, or if no chain is left (see
 * `buildRoutescanChains`).
 */
export async function fetchRoutescanChains(): Promise<
  Map<number, RoutescanChainData>
> {
  const [vanityRes, mainnetRes, testnetRes] = await Promise.all([
    fetch(VANITY_URLS_URL, { signal: AbortSignal.timeout(15_000) }),
    fetch(MAINNET_BLOCKCHAINS_URL, { signal: AbortSignal.timeout(15_000) }),
    fetch(TESTNET_BLOCKCHAINS_URL, { signal: AbortSignal.timeout(15_000) }),
  ]);

  if (!vanityRes.ok) {
    throw new Error(
      `Routescan vanity-urls API returned ${vanityRes.status}: ${await vanityRes.text()}`,
    );
  }
  if (!mainnetRes.ok) {
    throw new Error(
      `Routescan mainnet blockchains API returned ${mainnetRes.status}: ${await mainnetRes.text()}`,
    );
  }
  if (!testnetRes.ok) {
    throw new Error(
      `Routescan testnet blockchains API returned ${testnetRes.status}: ${await testnetRes.text()}`,
    );
  }

  const vanityData = (await vanityRes.json()) as VanityUrlResponse;
  const mainnetData = (await mainnetRes.json()) as BlockchainsResponse;
  const testnetData = (await testnetRes.json()) as BlockchainsResponse;

  return buildRoutescanChains(vanityData, mainnetData, testnetData);
}

/**
 * Builds the Routescan chain map from the three API responses. Kept separate
 * from the fetch so that it can be tested without network access.
 *
 * Throws if no chain is left. An empty map would make the sync remove
 * `routescanApi` from every chain, so a run that sees no chain must fail.
 */
export function buildRoutescanChains(
  vanityData: VanityUrlResponse,
  mainnetData: BlockchainsResponse,
  testnetData: BlockchainsResponse,
): Map<number, RoutescanChainData> {
  // Build type lookup: mainnet takes precedence if a chain appears in both lists
  const typeMap = new Map<number, "mainnet" | "testnet">();
  const addToTypeMap = (items: BlockchainItem[], type: "mainnet" | "testnet") => {
    for (const item of items) {
      // An item without the flag is skipped too. The server
      // (argotorg/sourcify, EtherscanVerifyApiService) keeps such items and
      // skips only `publicApi === false`. Here a chain gets `routescanApi`
      // only if Routescan says that its API serves the chain, so that issue
      // #204 cannot come back. If Routescan renames or removes the field,
      // the check for an empty result below makes the run fail.
      if (item.publicApi !== true) continue;
      const id = parseInt(item.chainId, 10);
      if (!isNaN(id)) typeMap.set(id, type);
    }
  };
  addToTypeMap(testnetData.items, "testnet");
  addToTypeMap(mainnetData.items, "mainnet");

  // Build result from the vanity-urls chain set
  const result = new Map<number, RoutescanChainData>();
  for (const item of vanityData.items) {
    const chainId = parseInt(item.chainId, 10);
    if (isNaN(chainId)) continue;

    const type = typeMap.get(chainId);
    if (!type) {
      // Not served by the API, or cannot determine network type → skip
      continue;
    }

    if (!result.has(chainId)) {
      result.set(chainId, { type });
    }
  }

  if (result.size === 0) {
    throw new Error(
      "Routescan chain lists did not contain any chain that the API serves (publicApi: true)",
    );
  }

  return result;
}
