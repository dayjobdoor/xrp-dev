import { expect, it } from "vite-plus/test";
import { compareDecimal } from "../src/method.js";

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
