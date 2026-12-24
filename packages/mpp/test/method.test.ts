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

it.each(["XRP", "xrp"])("parseCurrency refuses %s as an issued currency's code", (code) => {
  expect(() => parseCurrency(JSON.stringify({ currency: code, issuer: ADDRESS }))).toThrow("not an XRPL currency");
});

it.each([
  [`did:pkh:xrpl:testnet:${ADDRESS}`, ADDRESS],
  [`did:pkh:xrpl:testnet:${ADDRESS}:extra`, undefined],
])("addressFromDid(%s) is %s", (source, address) => {
  expect(addressFromDid(source)).toBe(address);
});
