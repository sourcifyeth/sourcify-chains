export interface EtherscanChainData {
  apiUrl: string;
  chainName: string;
  blockExplorerUrl: string;
}

interface EtherscanChainEntry {
  chainname: string;
  chainid: string;
  blockexplorer: string;
  apiurl: string;
  // 0 = offline, 1 = ok, 2 = degraded
  status: number;
}

export interface EtherscanResponse {
  totalcount: number;
  result: EtherscanChainEntry[];
}

const ETHERSCAN_CHAINLIST_URL = "https://api.etherscan.io/v2/chainlist";

/**
 * Fetches the list of chains supported by Etherscan's unified v2 API.
 * Throws if the request fails, or if the list is not usable (see
 * `buildEtherscanChains`).
 */
export async function fetchEtherscanChains(): Promise<
  Map<number, EtherscanChainData>
> {
  const response = await fetch(ETHERSCAN_CHAINLIST_URL, {
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(
      `Etherscan chainlist returned ${response.status}: ${await response.text()}`,
    );
  }

  return buildEtherscanChains((await response.json()) as EtherscanResponse);
}

/**
 * Builds the Etherscan chain map from the API response. Kept separate from the
 * fetch so that it can be tested without network access.
 *
 * Skips offline chains. A degraded chain is still supported by Etherscan, so
 * it stays.
 *
 * Throws if the list is missing, incomplete or has no usable chain. Etherscan
 * can answer an error with HTTP 200 and a text in `result`. Without this check
 * the sync would see every chain as dropped by Etherscan, and remove
 * `etherscanApi` and the entries in etherscan-api-keys.json.
 */
export function buildEtherscanChains(data: EtherscanResponse): Map<number, EtherscanChainData> {
  if (!Array.isArray(data.result)) {
    throw new Error(`Etherscan chainlist has no chain list: ${JSON.stringify(data).slice(0, 200)}`);
  }
  if (data.result.length < data.totalcount) {
    throw new Error(`Etherscan chainlist is incomplete: ${data.result.length} of ${data.totalcount} chains`);
  }

  const result = new Map<number, EtherscanChainData>();

  for (const entry of data.result) {
    if (entry.status !== 1 && entry.status !== 2) {
      continue;
    }

    const chainId = parseInt(entry.chainid, 10);
    if (isNaN(chainId)) {
      continue;
    }

    result.set(chainId, {
      apiUrl: entry.apiurl,
      chainName: entry.chainname,
      blockExplorerUrl: entry.blockexplorer,
    });
  }

  if (result.size === 0) {
    throw new Error("Etherscan chainlist has no usable chain");
  }

  return result;
}
