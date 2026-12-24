import { expect, it } from "vite-plus/test";
import { addressFromDid, compareDecimal, parseCurrency } from "../src/method.js";

const ADDRESS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";

it.each([
  ["1.10", "1.1", 0],
  ["1e-7", "0.0000001", 0],
  ["10", "1E1", 0],
  ["100000000000000000", "99999999999999999.9", 1],
  ["0.000001", "0.0000011", -1],
  ["-1", "1", undefined],
])("compareDecimal(%s, %s) is %s, exactly, in plain and exponent notation", (a, b, order) => {
  expect(compareDecimal(a, b)).toBe(order);
});

it.each([
  ["XRP as an issued currency's code", { currency: "XRP", issuer: ADDRESS }],
  ["xrp as an issued currency's code", { currency: "xrp", issuer: ADDRESS }],
  // Another implementation may read it as the MPT: the two sides would mean different assets.
  ["an issued currency and an MPT at once", { currency: "USD", issuer: ADDRESS, mpt_issuance_id: "0".repeat(48) }],
])("parseCurrency refuses %s", (_, currency) => {
  expect(() => parseCurrency(JSON.stringify(currency))).toThrow("not an XRPL currency");
});

it.each([
  [`did:pkh:xrpl:testnet:${ADDRESS}`, ADDRESS],
  [`did:pkh:xrpl:testnet:${ADDRESS}:extra`, undefined],
])("addressFromDid(%s) is %s", (source, address) => {
  expect(addressFromDid(source)).toBe(address);
});
