import { CryptoError } from "../errors.js";

const HEX = "0123456789ABCDEF";

// Uint8Array.prototype.toHex / Uint8Array.fromHex (Baseline 2025; absent in Node up to 24 and older engines) run 20-100x
// faster than the loops below. TypeScript's lib does not declare them yet, hence the one cast.
const native = Uint8Array as unknown as { fromHex?: (hex: string) => Uint8Array<ArrayBuffer>; prototype: { toHex?: (this: Uint8Array) => string } };

/** Upper-case hex, the form rippled uses. */
export const bytesToHex: (bytes: Uint8Array) => string = native.prototype.toHex
  ? (bytes) => native.prototype.toHex!.call(bytes).toUpperCase()
  : (bytes) => {
      let out = "";
      for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 15]!;
      return out;
    };

const isHex = (hex: string) => hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hex);

// For hex that `isHex` already accepted.
const unsafeHexToBytes: (hex: string) => Uint8Array<ArrayBuffer> = native.fromHex
  ? (hex) => native.fromHex!(hex)
  : (hex) => {
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return out;
    };

/** Throws `CryptoError` (`bad_hex`) unless `hex` is an even-length hex string. */
export const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  if (!isHex(hex)) throw new CryptoError({ reason: "bad_hex", message: "not an even-length hex string" });
  return unsafeHexToBytes(hex);
};

export const concatBytes = (...parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
