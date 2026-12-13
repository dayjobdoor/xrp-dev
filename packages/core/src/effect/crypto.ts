import * as base58 from "../crypto/base58.js";
import * as hash from "../crypto/hash.js";
import { hexToBytes as plainHexToBytes } from "../crypto/hex.js";
import { CryptoError } from "../errors.js";
import { lift, liftTotal } from "./lift.js";

// Re-exported plain (they return values, not Effects): base58Encode, bytesToHex, concatBytes, ripemd160, and the key
// namespaces, which are already Effect modules. What can throw goes through `lift`; base58CheckEncode and the hashes cannot
// throw but are wrapped with `liftTotal`, so they return `Effect<T>` and compose in a pipeline.
export { base58Encode } from "../crypto/base58.js";
export { bytesToHex, concatBytes } from "../crypto/hex.js";
export { ripemd160 } from "@noble/hashes/legacy.js";
export * as secp256k1 from "./secp256k1.js";
export * as ed25519 from "./ed25519.js";
export { CryptoError } from "../errors.js";

const fails = /* @__PURE__ */ lift(CryptoError);

export const base58Decode = /* @__PURE__ */ fails(base58.base58Decode);
export const base58CheckEncode = /* @__PURE__ */ liftTotal(base58.base58CheckEncode);
export const base58CheckDecode = /* @__PURE__ */ fails(base58.base58CheckDecode);
export const hexToBytes = /* @__PURE__ */ fails(plainHexToBytes);
export const sha256 = /* @__PURE__ */ liftTotal(hash.sha256);
export const sha512 = /* @__PURE__ */ liftTotal(hash.sha512);
/** First 32 bytes of SHA-512: XRPL's hash for signing, transaction IDs and key derivation. */
export const sha512Half = /* @__PURE__ */ liftTotal(hash.sha512Half);
