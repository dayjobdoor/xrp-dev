import * as plain from "../codec.js";
import { CodecError } from "../errors.js";
import { lift } from "./lift.js";

export { CodecError };
export type { Definitions, TxJson } from "../codec.js";
export { XRPL_DEFINITIONS, makeDefinitions } from "../codec.js";

const fails = /* @__PURE__ */ lift(CodecError);

export const encode = /* @__PURE__ */ fails(plain.encode);
export const decode = /* @__PURE__ */ fails(plain.decode);
/** `STX\0` + the signing fields only (TxnSignature, Signers, … dropped). */
export const encodeForSigning = /* @__PURE__ */ fails(plain.encodeForSigning);
/** `SMT\0` + signing fields with SigningPubKey emptied + the signer's AccountID. */
export const encodeForMultisigning = /* @__PURE__ */ fails(plain.encodeForMultisigning);
/** `BCH\0` + what a `BatchSigner` approves of a `Batch`. See `xrp-dev/codec`. */
export const encodeForSigningBatch = /* @__PURE__ */ fails(plain.encodeForSigningBatch);
/** The accounts that must approve a `Batch` besides its own `Account`. See `xrp-dev/codec`. */
export const requiredBatchSigners = /* @__PURE__ */ fails(plain.requiredBatchSigners);
/** Merges the blobs several signers made of one transaction into the blob to submit. See `xrp-dev/codec`. */
export const combineSigners = /* @__PURE__ */ fails(plain.combineSigners);
/** A date (or Unix milliseconds) in the ledger's seconds since 2000-01-01; fails with `CodecError` outside a UInt32. */
export const toRippleTime = /* @__PURE__ */ fails(plain.toRippleTime);
/** The date of a ledger time; fails with `CodecError` for anything but a UInt32. */
export const fromRippleTime = /* @__PURE__ */ fails(plain.fromRippleTime);
/** `"12.5"` → `"12500000"`, exactly; fails with `CodecError` for a non-decimal string or a part of a drop. */
export const xrpToDrops = /* @__PURE__ */ fails(plain.xrpToDrops);
/** `"12500000"` or `12500000n` → `"12.5"`, exactly; fails with `CodecError` for a string that is not an integer. */
export const dropsToXrp = /* @__PURE__ */ fails(plain.dropsToXrp);
/** Transaction ID: sha512Half(`TXN\0` + signed blob). */
export const hashTransaction = /* @__PURE__ */ fails(plain.hashTransaction);
/** True when the blob is signed the way rippled requires and every signature verifies; fails with `CodecError` if the blob does not decode. See `xrp-dev/codec`. */
export const verifyTransaction = /* @__PURE__ */ fails(plain.verifyTransaction);
/** True when a single-signed blob's `SigningPubKey` is the master key of its `Account`; fails with `CodecError` if the blob does not decode. */
export const signerMatchesAccount = /* @__PURE__ */ fails(plain.signerMatchesAccount);
