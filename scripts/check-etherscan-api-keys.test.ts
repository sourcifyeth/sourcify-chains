import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildReport, findChainsWithoutKey, findInvalidKeyNames } from "./check-etherscan-api-keys.js";

describe("findChainsWithoutKey", () => {
  const chains = {
    "1": { sourcifyName: "Ethereum Mainnet", discoveredBy: ["drpc", "etherscan"] },
    "143": { sourcifyName: "Monad Mainnet", discoveredBy: ["etherscan"] },
    "10143": { sourcifyName: "Monad Testnet", discoveredBy: ["etherscan", "quicknode"] },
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

  it("returns nothing when every Etherscan chain has an entry", () => {
    const result = findChainsWithoutKey(chains, {
      "1": "ETHERSCAN_API_KEY_MAINNET",
      "143": "ETHERSCAN_API_KEY_MONAD",
      "10143": "ETHERSCAN_API_KEY_MONAD",
    });
    assert.deepEqual(result, []);
  });

  it("ignores chains that are not in the Etherscan registry", () => {
    const result = findChainsWithoutKey(
      { "81457": chains["81457"], "999999": chains["999999"] },
      {},
    );
    assert.deepEqual(result, []);
  });
});

describe("findInvalidKeyNames", () => {
  it("accepts ETHERSCAN_API_KEY_<NAME>", () => {
    assert.deepEqual(
      findInvalidKeyNames({ "1": "ETHERSCAN_API_KEY_MAINNET", "42170": "ETHERSCAN_API_KEY_ARBITRUM_NOVA" }),
      [],
    );
  });

  it("rejects the shared key and other styles", () => {
    const result = findInvalidKeyNames({
      "1": "ETHERSCAN_API_KEY",
      "2": "ETHERSCAN_API_KEY_monad",
      "3": "MONAD_ETHERSCAN_API_KEY",
      "4": "ETHERSCAN_API_KEY__MONAD",
    });
    assert.deepEqual(
      result.map((r) => r.chainId),
      ["1", "2", "3", "4"],
    );
  });
});

describe("buildReport", () => {
  it("names the chains and the file to change", () => {
    const report = buildReport([{ chainId: 143, name: "Monad Mainnet" }], []);
    assert.ok(report.includes("[143] Monad Mainnet"));
    assert.ok(report.includes("etherscan-api-keys.json"));
  });
});
