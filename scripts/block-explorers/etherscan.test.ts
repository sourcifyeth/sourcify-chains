import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildEtherscanChains, type EtherscanResponse } from "./etherscan.js";

const entry = (chainid: string, status = 1) => ({
  chainname: `Chain ${chainid}`,
  chainid,
  blockexplorer: `https://${chainid}.example`,
  apiurl: `https://api.etherscan.io/v2/api?chainid=${chainid}`,
  status,
});

describe("buildEtherscanChains", () => {
  it("keeps active and degraded chains, and skips offline chains", () => {
    const chains = buildEtherscanChains({ totalcount: 3, result: [entry("1"), entry("8453", 2), entry("10", 0)] });
    assert.deepEqual([...chains.keys()], [1, 8453]);
  });

  it("throws when an error comes with HTTP 200 and a text as result", () => {
    const data = { status: "0", message: "NOTOK", result: "Max rate limit reached" } as unknown as EtherscanResponse;
    assert.throws(() => buildEtherscanChains(data), /no chain list.*Max rate limit reached/);
  });

  it("throws when the list is shorter than totalcount", () => {
    assert.throws(() => buildEtherscanChains({ totalcount: 55, result: [entry("1")] }), /incomplete: 1 of 55/);
  });

  it("throws when no usable chain is left", () => {
    assert.throws(() => buildEtherscanChains({ totalcount: 0, result: [] }), /no usable chain/);
    assert.throws(() => buildEtherscanChains({ totalcount: 1, result: [entry("1", 0)] }), /no usable chain/);
  });
});
