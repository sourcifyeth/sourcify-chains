import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildRoutescanChains } from "./routescan.js";

const vanity = (...ids: string[]) => ({
  items: ids.map((chainId) => ({ chainId, url: `https://${chainId}.routescan.io` })),
});

describe("buildRoutescanChains", () => {
  it("takes the type from the list that has the chain", () => {
    const chains = buildRoutescanChains(
      vanity("1", "11155111"),
      { items: [{ chainId: "1", publicApi: true }] },
      { items: [{ chainId: "11155111", publicApi: true }] },
    );
    assert.deepEqual(chains.get(1), { type: "mainnet" });
    assert.deepEqual(chains.get(11155111), { type: "testnet" });
  });

  it("skips chains that the Routescan API does not serve", () => {
    // e.g. Base (8453) is in the mainnet list with publicApi: false, and the
    // API answers "chain not supported" for it (issue #204)
    const chains = buildRoutescanChains(
      vanity("1", "8453", "10"),
      {
        items: [
          { chainId: "1", publicApi: true },
          { chainId: "8453", publicApi: false },
          { chainId: "10" },
        ],
      },
      { items: [] },
    );
    assert.deepEqual([...chains.keys()], [1]);
  });

  it("skips chains that are in no list", () => {
    const chains = buildRoutescanChains(vanity("1", "999"), { items: [{ chainId: "1", publicApi: true }] }, { items: [] });
    assert.deepEqual([...chains.keys()], [1]);
  });

  it("prefers mainnet when a chain is in both lists", () => {
    const chains = buildRoutescanChains(
      vanity("43114"),
      { items: [{ chainId: "43114", publicApi: true }] },
      { items: [{ chainId: "43114", publicApi: true }] },
    );
    assert.deepEqual(chains.get(43114), { type: "mainnet" });
  });

  it("takes the testnet type when only the testnet item has publicApi: true", () => {
    // The filter runs before the mainnet precedence, so the mainnet item
    // without API does not win over the testnet item with API
    const chains = buildRoutescanChains(
      vanity("1", "43114"),
      {
        items: [
          { chainId: "1", publicApi: true },
          { chainId: "43114", publicApi: false },
        ],
      },
      { items: [{ chainId: "43114", publicApi: true }] },
    );
    assert.deepEqual(chains.get(43114), { type: "testnet" });
  });

  it("throws when no chain is left", () => {
    // e.g. Routescan renames the publicApi field: every item is skipped. An
    // empty map would remove routescanApi from every chain, so the run fails.
    assert.throws(
      () =>
        buildRoutescanChains(
          vanity("1", "11155111"),
          { items: [{ chainId: "1" }] },
          { items: [{ chainId: "11155111" }] },
        ),
      /did not contain any chain that the API serves/,
    );
  });
});
