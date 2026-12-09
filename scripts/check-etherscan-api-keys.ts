/**
 * Checks that every chain of the Etherscan registry has a dedicated API key
 * entry in etherscan-api-keys.json.
 *
 * A chain without an entry uses the shared ETHERSCAN_API_KEY, and all such
 * chains share one rate limit.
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
const KEY_NAME_PATTERN = /^ETHERSCAN_API_KEY_[A-Z0-9]+(_[A-Z0-9]+)*$/;

interface ChainEntry {
  sourcifyName: string;
  discoveredBy?: string[];
}

export interface ChainWithoutKey {
  chainId: number;
  name: string;
}

export interface InvalidKeyName {
  chainId: string;
  envName: string;
}

/** Chains of the Etherscan registry that have no entry in etherscan-api-keys.json. */
export function findChainsWithoutKey(
  chains: Record<string, ChainEntry>,
  apiKeys: Record<string, string>,
): ChainWithoutKey[] {
  return Object.entries(chains)
    .filter(([chainId, chain]) => chain.discoveredBy?.includes("etherscan") && !(chainId in apiKeys))
    .map(([chainId, chain]) => ({ chainId: Number(chainId), name: chain.sourcifyName }))
    .sort((a, b) => a.chainId - b.chainId);
}

/** Entries whose env var name does not follow ETHERSCAN_API_KEY_<NAME>. */
export function findInvalidKeyNames(apiKeys: Record<string, string>): InvalidKeyName[] {
  return Object.entries(apiKeys)
    .filter(([, envName]) => !KEY_NAME_PATTERN.test(envName))
    .map(([chainId, envName]) => ({ chainId, envName }));
}

export function buildReport(withoutKey: ChainWithoutKey[], invalidNames: InvalidKeyName[]): string {
  const lines: string[] = [];
  if (withoutKey.length > 0) {
    lines.push(
      `${withoutKey.length} Etherscan chain(s) have no entry in etherscan-api-keys.json and use the shared ${SHARED_KEY_NAME}:`,
    );
    for (const { chainId, name } of withoutKey) lines.push(`  - [${chainId}] ${name}`);
    lines.push("");
    lines.push("To fix:");
    lines.push('  1. Add "<chainId>": "ETHERSCAN_API_KEY_<NAME>" to etherscan-api-keys.json on main.');
    lines.push("     A testnet uses the name of its mainnet (see the existing entries).");
    lines.push("  2. For a new name, create the API key and add it as a secret to the Sourcify servers on GCP.");
    lines.push("     Until the secret exists, the server uses the shared key for the chain.");
    lines.push("  3. The generate workflow then writes the name to sourcify-chains-default.json.");
  }
  if (invalidNames.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Entries in etherscan-api-keys.json that do not follow ETHERSCAN_API_KEY_<NAME>:");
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
    console.log("Every Etherscan chain has a dedicated API key entry.");
    return;
  }
  console.error(buildReport(withoutKey, invalidNames));
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
