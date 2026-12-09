import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildReport, findChainsWithoutKey, findInvalidKeyNames } from "./check-etherscan-api-keys.js";

const etherscanApi = { supported: true, apiKeyEnvName: "ETHERSCAN_API_KEY" };

describe("findChainsWithoutKey", () => {
  const chains = {
    "1": { sourcifyName: "Ethereum Mainnet", discoveredBy: ["drpc", "etherscan"], etherscanApi },
    "143": { sourcifyName: "Monad Mainnet", discoveredBy: ["etherscan"], etherscanApi },
    "10143": { sourcifyName: "Monad Testnet", discoveredBy: ["etherscan", "quicknode"], etherscanApi },
    "81457": { sourcifyName: "Blast", discoveredBy: ["drpc"] },
    "999999": { sourcifyName: "Manual chain" },
  };

  it("returns the Etherscan chains that have no entry, sorted by chain id", () => {
    const result = findChainsWithoutKey(chains, { "1": "ETHERSCAN_API_KEY_MAINNET" });
    assert.deepEqual(result, [
      { chainId: 143, name: "Monad Mainnet" },
      { chainId: 10143, name: "Monad Testnet" },
    ]);
  });

  it("accepts a dedicated key and the shared key as an entry", () => {
    const result = findChainsWithoutKey(chains, {
      "1": "ETHERSCAN_API_KEY_MAINNET",
      "143": "ETHERSCAN_API_KEY",
      "10143": "ETHERSCAN_API_KEY",
    });
    assert.deepEqual(result, []);
  });

  it("ignores chains that are not in the Etherscan registry", () => {
    const result = findChainsWithoutKey({ "81457": chains["81457"], "999999": chains["999999"] }, {});
    assert.deepEqual(result, []);
  });

  it("ignores a custom Etherscan-compatible explorer from chain-overrides.json", () => {
    const result = findChainsWithoutKey(
      { "5": { sourcifyName: "Custom", discoveredBy: ["chain-overrides"], etherscanApi: { supported: true, url: "https://x" } } },
      {},
    );
    assert.deepEqual(result, []);
  });

  it("ignores a chain that Etherscan lists but that has no etherscanApi", () => {
    const result = findChainsWithoutKey({ "1284": { sourcifyName: "Moonbeam Mainnet", discoveredBy: ["etherscan"] } }, {});
    assert.deepEqual(result, []);
  });
});

describe("findInvalidKeyNames", () => {
  it("accepts the shared key and ETHERSCAN_API_KEY_<NAME>", () => {
    assert.deepEqual(
      findInvalidKeyNames({
        "1": "ETHERSCAN_API_KEY_MAINNET",
        "42170": "ETHERSCAN_API_KEY_ARBITRUM_NOVA",
        "143": "ETHERSCAN_API_KEY",
      }),
      [],
    );
  });

  it("rejects other styles", () => {
    const result = findInvalidKeyNames({
      "1": "ETHERSCAN_API_KEY_",
      "2": "ETHERSCAN_API_KEY_monad",
      "3": "MONAD_ETHERSCAN_API_KEY",
      "4": "ETHERSCAN_API_KEY__MONAD",
      "5": "",
    });
    assert.deepEqual(
      result.map((r) => r.chainId),
      ["1", "2", "3", "4", "5"],
    );
  });
});

describe("buildReport", () => {
  it("names the chains, the file to change and both possible values", () => {
    const report = buildReport([{ chainId: 143, name: "Monad Mainnet" }], []);
    assert.ok(report.includes("[143] Monad Mainnet"));
    assert.ok(report.includes("etherscan-api-keys.json"));
    assert.ok(report.includes('"<chainId>": "ETHERSCAN_API_KEY"'));
    assert.ok(report.includes("ETHERSCAN_API_KEY_<NAME>"));
  });
});
