/**
 * Checks that every chain of the Etherscan registry has an entry in
 * etherscan-api-keys.json.
 *
 * The entry is a decision: a dedicated ETHERSCAN_API_KEY_<NAME> for a chain
 * with high traffic, or the shared ETHERSCAN_API_KEY for the others. A chain
 * without an entry means that nobody made the decision.
 *
 * Run: npm run check:etherscan-keys
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export const SHARED_KEY_NAME = "ETHERSCAN_API_KEY";
// ETHERSCAN_API_KEY_<NAME>: upper case letters, digits, single underscores
const DEDICATED_KEY_PATTERN = /^ETHERSCAN_API_KEY_[A-Z0-9]+(_[A-Z0-9]+)*$/;

interface ChainEntry {
  sourcifyName: string;
  discoveredBy?: string[];
  etherscanApi?: unknown;
}

export interface ChainWithoutKey {
  chainId: number;
  name: string;
}

export interface InvalidKeyName {
  chainId: string;
  envName: string;
}

/**
 * Chains that use the Etherscan registry and have no entry in
 * etherscan-api-keys.json. A custom Etherscan-compatible explorer from
 * chain-overrides.json is not in the registry and needs no entry.
 */
export function findChainsWithoutKey(
  chains: Record<string, ChainEntry>,
  apiKeys: Record<string, string>,
): ChainWithoutKey[] {
  return Object.entries(chains)
    .filter(
      ([chainId, chain]) =>
        chain.etherscanApi !== undefined && chain.discoveredBy?.includes("etherscan") && !(chainId in apiKeys),
    )
    .map(([chainId, chain]) => ({ chainId: Number(chainId), name: chain.sourcifyName }))
    .sort((a, b) => a.chainId - b.chainId);
}

/** Entries whose value is not the shared key and not ETHERSCAN_API_KEY_<NAME>. */
export function findInvalidKeyNames(apiKeys: Record<string, string>): InvalidKeyName[] {
  return Object.entries(apiKeys)
    .filter(([, envName]) => envName !== SHARED_KEY_NAME && !DEDICATED_KEY_PATTERN.test(envName))
    .map(([chainId, envName]) => ({ chainId, envName }));
}

export function buildReport(withoutKey: ChainWithoutKey[], invalidNames: InvalidKeyName[]): string {
  const lines: string[] = [];
  if (withoutKey.length > 0) {
    lines.push(`${withoutKey.length} Etherscan chain(s) have no entry in etherscan-api-keys.json:`);
    for (const { chainId, name } of withoutKey) lines.push(`  - [${chainId}] ${name}`);
    lines.push("");
    lines.push("To fix, add one entry for each chain to etherscan-api-keys.json on main:");
    lines.push(`  - "<chainId>": "${SHARED_KEY_NAME}" for a chain with low traffic (the shared key), or`);
    lines.push('  - "<chainId>": "ETHERSCAN_API_KEY_<NAME>" for a chain with high traffic (a dedicated key).');
    lines.push("    A testnet uses the name of its mainnet. For a new name, create the API key and add it");
    lines.push("    as a secret to the Sourcify servers. Until the secret exists, the server uses the shared key.");
    lines.push("See the README section \"Etherscan API key of a chain\".");
  }
  if (invalidNames.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `Entries in etherscan-api-keys.json that are not ${SHARED_KEY_NAME} and do not follow ETHERSCAN_API_KEY_<NAME>:`,
    );
    for (const { chainId, envName } of invalidNames) lines.push(`  - "${chainId}": "${envName}"`);
  }
  return lines.join("\n");
}

function main(): void {
  const chains = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "sourcify-chains-default.json"), "utf8"),
  ) as Record<string, ChainEntry>;
  const apiKeys = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "etherscan-api-keys.json"), "utf8")) as Record<
    string,
    string
  >;

  const withoutKey = findChainsWithoutKey(chains, apiKeys);
  const invalidNames = findInvalidKeyNames(apiKeys);

  if (withoutKey.length === 0 && invalidNames.length === 0) {
    console.log("Every Etherscan chain has an entry in etherscan-api-keys.json.");
    return;
  }
  console.error(buildReport(withoutKey, invalidNames));
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
