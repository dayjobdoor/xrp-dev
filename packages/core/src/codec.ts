import { decodeAccountId, deriveAccountId, encodeAccountId } from "./address.js";
import { sha512Half } from "./crypto/hash.js";
import { bytesToHex, concatBytes, hexToBytes } from "./crypto/hex.js";
import { verifySignature } from "./crypto/verify.js";
import { decodeBytes } from "./codec/decode.js";
import { type Definitions, XRPL_DEFINITIONS } from "./codec/definitions.js";
import { encodeObject } from "./codec/encode.js";
import { accountBytes, hexBytes, uint } from "./codec/values.js";
import { isRecord } from "./record.js";
import { AddressError, CodecError, CryptoError } from "./errors.js";

export { CodecError };
export type { Definitions, RawDefinitions } from "./codec/definitions.js";
export { XRPL_DEFINITIONS, makeDefinitions } from "./codec/definitions.js";

/** Transaction / ledger object in rippled's JSON form. */
export type TxJson = Record<string, unknown>;

const SIGN = Uint8Array.of(0x53, 0x54, 0x58, 0x00); // "STX\0"
const MULTISIGN = Uint8Array.of(0x53, 0x4d, 0x54, 0x00); // "SMT\0"
const TX_ID = Uint8Array.of(0x54, 0x58, 0x4e, 0x00); // "TXN\0"
const BATCH = Uint8Array.of(0x42, 0x43, 0x48, 0x00); // "BCH\0"
// Signatures beside the account's own, over the same fields. Each role has its own prefixes (since fixCleanup3_4_0), so a
// signature made in one role is none in another.
const ROLE_SIGNATURES = [
  { field: "CounterpartySignature", sign: Uint8Array.of(0x43, 0x50, 0x54, 0x00), multisign: Uint8Array.of(0x43, 0x50, 0x4d, 0x00) }, // "CPT\0", "CPM\0"
  { field: "SponsorSignature", sign: Uint8Array.of(0x53, 0x50, 0x4e, 0x00), multisign: Uint8Array.of(0x53, 0x50, 0x4d, 0x00) }, // "SPN\0", "SPM\0"
];
// rippled refuses more signers than a signer list holds; without the cap one blob buys unbounded signature checks.
const MAX_SIGNERS = 32;
// rippled's limit on the inner transactions of a Batch, capped here for the same reason.
const MAX_BATCH_TRANSACTIONS = 8;

/** Throws `CodecError` for a field or value the codec cannot serialize. */
export const encode = (json: TxJson, defs: Definitions = XRPL_DEFINITIONS): string => bytesToHex(encodeObject(json, false, defs));

/** Throws `CodecError` for bytes that are not a canonical serialization. */
export const decode = (hex: string, defs: Definitions = XRPL_DEFINITIONS): TxJson => decodeBytes(hexBytes(hex, "hex"), defs);

/** `STX\0` + the signing fields only (TxnSignature, Signers, … dropped). */
export const encodeForSigning = (json: TxJson, defs: Definitions = XRPL_DEFINITIONS): Uint8Array => concatBytes(SIGN, encodeObject(json, true, defs));

/** `SMT\0` + signing fields with SigningPubKey emptied + the signer's AccountID. */
export const encodeForMultisigning = (json: TxJson, signerAccount: string, defs: Definitions = XRPL_DEFINITIONS): Uint8Array => {
  const body = encodeObject({ ...json, SigningPubKey: "" }, true, defs);
  return concatBytes(MULTISIGN, body, accountBytes(signerAccount, "signerAccount"));
};

const innerTransactions = (json: TxJson): Record<string, unknown>[] => {
  const bad = () => new CodecError({ reason: "bad_type", message: "RawTransactions: expected an array of { RawTransaction: {...} }", field: "RawTransactions" });
  if (!Array.isArray(json.RawTransactions)) throw bad();
  return json.RawTransactions.map((entry: unknown) => {
    if (!isRecord(entry) || !isRecord(entry.RawTransaction)) throw bad();
    return entry.RawTransaction;
  });
};

/**
 * The accounts that must approve a `Batch` besides its own `Account`, in the order rippled wants their `BatchSigners`:
 * for each inner transaction its `Delegate` or else its `Account`, its `Counterparty`, and a `Sponsor` whose
 * `SponsorSignature` it names. Throws `CodecError` (`bad_type`) for inner transactions it cannot read.
 */
export const requiredBatchSigners = (json: TxJson): string[] => {
  const byId = new Map<string, string>();
  const add = (account: unknown) => {
    const id = bytesToHex(accountBytes(account, "RawTransactions"));
    if (account !== json.Account) byId.set(id, String(account));
  };
  for (const inner of innerTransactions(json)) {
    add(inner.Delegate ?? inner.Account);
    if (inner.Counterparty !== undefined) add(inner.Counterparty);
    if (inner.Sponsor !== undefined && inner.SponsorSignature !== undefined) add(inner.Sponsor);
  }
  return [...byId.keys()].sort().map((id) => byId.get(id)!);
};

/** What every approval of a Batch has in common: all of `encodeForSigningBatch` but the signer. */
const batchApproval = (json: TxJson, defs: Definitions): Uint8Array => {
  const ids = innerTransactions(json).map((inner) => sha512Half(concatBytes(TX_ID, encodeObject(inner, false, defs))));
  return concatBytes(
    BATCH,
    accountBytes(json.Account, "Account"),
    uint(json.Sequence || json.TicketSequence, 4, "Sequence"),
    uint(json.Flags ?? 0, 4, "Flags"),
    uint(ids.length, 4, "RawTransactions"),
    ...ids,
  );
};

/**
 * `BCH\0` + what a `BatchSigner` approves: the Batch's Account, Sequence (or Ticket), Flags and the IDs of its inner
 * transactions, then the signer's own AccountID. The Batch's Fee is not covered: its Account pays it. Throws `CodecError`
 * for a Batch without a Sequence or Ticket: one filled in later would void the approval.
 */
export const encodeForSigningBatch = (json: TxJson, signerAccount: string, defs: Definitions = XRPL_DEFINITIONS): Uint8Array =>
  concatBytes(batchApproval(json, defs), accountBytes(signerAccount, "signerAccount"));

/**
 * Merges the blobs several signers made of one transaction (`Wallet.sign(tx, { multisign: true })`) into the blob to
 * submit, `Signers` sorted by AccountID as rippled requires. Throws `CodecError` when the blobs are not multisigned, are of
 * different transactions, or repeat a signer. It verifies no signature (see `verifyTransaction`) and does not know the
 * account's signer list or quorum.
 */
export const combineSigners = (blobs: readonly string[], defs: Definitions = XRPL_DEFINITIONS): { tx_blob: string; hash: string } => {
  const bad = (message: string) => new CodecError({ reason: "bad_type", message, field: "Signers" });
  const signers = new Map<string, unknown>();
  let common: { json: TxJson; hex: string } | undefined;
  for (const blob of blobs) {
    const { Signers, ...json } = decode(blob, defs);
    if (json.SigningPubKey !== "" || json.TxnSignature !== undefined || !Array.isArray(Signers)) throw bad("a blob is not multisigned");
    const hex = encode(json, defs);
    if (common !== undefined && common.hex !== hex) throw bad("the blobs are of different transactions");
    common = { json, hex };
    for (const entry of Signers) {
      const id = bytesToHex(accountBytes(isRecord(entry) && isRecord(entry.Signer) ? entry.Signer.Account : undefined, "Signers"));
      if (signers.has(id)) throw bad("a signer appears twice");
      signers.set(id, entry);
    }
  }
  if (common === undefined || signers.size === 0) throw bad("no signers to combine");
  if (signers.size > MAX_SIGNERS) throw new CodecError({ reason: "out_of_range", message: `more than ${MAX_SIGNERS} signers`, field: "Signers" });
  const sorted = [...signers.keys()].sort().map((id) => signers.get(id));
  const tx_blob = encode({ ...common.json, Signers: sorted }, defs);
  return { tx_blob, hash: hashTransaction(tx_blob) };
};

// 2000-01-01T00:00:00Z in Unix seconds, where the ledger's clock starts.
const RIPPLE_EPOCH = 946_684_800;

/** A date (or Unix milliseconds) in the ledger's seconds, for `Expiration`, `CancelAfter`, `FinishAfter`; a part of a second is dropped. Throws `CodecError` (`out_of_range`) for a time a UInt32 cannot hold: before 2000 or after 2136. */
export const toRippleTime = (date: Date | number): number => {
  const seconds = Math.floor(Number(date) / 1000) - RIPPLE_EPOCH;
  if (!(seconds >= 0 && seconds <= 0xffff_ffff)) throw new CodecError({ reason: "out_of_range", message: "the ledger's clock runs from 2000 to 2136" });
  return seconds;
};

/** The date of a ledger time (`close_time`, `Expiration`, ...). Throws `CodecError` (`out_of_range`) for anything but a UInt32. */
export const fromRippleTime = (seconds: number): Date => {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 0xffff_ffff) throw new CodecError({ reason: "out_of_range", message: "a ledger time is a UInt32 of seconds since 2000-01-01" });
  return new Date((seconds + RIPPLE_EPOCH) * 1000);
};

const DROPS_PER_XRP = 1_000_000n;

/** `"12.5"` → `"12500000"`, exactly. Throws `CodecError`: `bad_type` for anything but a plain decimal string (no exponent), `out_of_range` for a part of a drop (more than 6 decimals that are not 0). */
export const xrpToDrops = (xrp: string): string => {
  const [, sign, whole, decimals = ""] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(xrp) ?? [];
  if (whole === undefined) throw new CodecError({ reason: "bad_type", message: `XRP amount must be a decimal string, not ${JSON.stringify(xrp)}` });
  const fraction = decimals.replace(/0+$/, "");
  if (fraction.length > 6) throw new CodecError({ reason: "out_of_range", message: `XRP amount ${xrp} is not a whole number of drops (0.000001 XRP)` });
  const drops = BigInt(whole) * DROPS_PER_XRP + BigInt(fraction.padEnd(6, "0"));
  return `${sign && drops !== 0n ? "-" : ""}${drops}`;
};

/** `"12500000"` or `12500000n` → `"12.5"`, exactly. Throws `CodecError` (`bad_type`) for a string that is not an integer. */
export const dropsToXrp = (drops: string | bigint): string => {
  if (typeof drops !== "bigint" && !/^-?\d+$/.test(drops)) throw new CodecError({ reason: "bad_type", message: `drops must be an integer string, not ${JSON.stringify(drops)}` });
  const n = BigInt(drops);
  const abs = n < 0n ? -n : n;
  const fraction = (abs % DROPS_PER_XRP).toString().padStart(6, "0").replace(/0+$/, "");
  return `${n < 0n ? "-" : ""}${abs / DROPS_PER_XRP}${fraction && `.${fraction}`}`;
};

/** Transaction ID: sha512Half(`TXN\0` + signed blob). */
export const hashTransaction = (blobHex: string): string => bytesToHex(sha512Half(concatBytes(TX_ID, hexBytes(blobHex, "blob"))));

// What a malformed signature, key or address becomes in a verification: no bytes, so the check is false.
const orEmpty = (f: () => Uint8Array): Uint8Array => {
  try {
    return f();
  } catch (e) {
    if (e instanceof CryptoError || e instanceof AddressError) return new Uint8Array();
    throw e;
  }
};

const bytesOrEmpty = (h: unknown): Uint8Array => (typeof h === "string" ? orEmpty(() => hexToBytes(h)) : new Uint8Array());
const isFilled = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** 1 to 32 `Signers`, strictly ascending by AccountID, none of them `owner`, each verifying over its own `data`. */
const verifySigners = (signers: unknown, owner: unknown, data: (account: string) => Uint8Array): boolean => {
  if (!Array.isArray(signers) || signers.length === 0 || signers.length > MAX_SIGNERS) return false;
  let previous = "";
  for (const entry of signers) {
    const s = isRecord(entry) && isRecord(entry.Signer) ? entry.Signer : undefined;
    if (!s || typeof s.Account !== "string") return false;
    const account = s.Account;
    if (account === owner) return false; // rippled: "The account owner may not multisign for themselves"
    const id = bytesToHex(orEmpty(() => decodeAccountId(account)));
    if (id <= previous) return false; // also rejects an undecodable (empty) account
    previous = id;
    if (!verifySignature(bytesOrEmpty(s.TxnSignature), data(account), bytesOrEmpty(s.SigningPubKey))) return false;
  }
  return true;
};

/** Signed one way, not both: with a key over `single`, or with an empty key by `Signers`, each over its own `multi`. */
const verifySigned = (s: Record<string, unknown>, owner: unknown, single: () => Uint8Array, multi: (signer: string) => Uint8Array): boolean =>
  isFilled(s.SigningPubKey)
    ? s.Signers === undefined && verifySignature(bytesOrEmpty(s.TxnSignature), single(), bytesOrEmpty(s.SigningPubKey))
    : // Not even an empty TxnSignature: rippled refuses the field itself.
      s.TxnSignature === undefined && verifySigners(s.Signers, owner, multi);

/** The counterparty's and the sponsor's signature, where the transaction carries one. */
const verifyRoleSignatures = (tx: TxJson, defs: Definitions): boolean =>
  ROLE_SIGNATURES.every(({ field, sign, multisign }) => {
    const s = tx[field];
    if (s === undefined) return true;
    if (!isRecord(s) || s.SigningPubKey === "") return false; // as for a BatchSigner below
    const body = encodeObject(tx, true, defs);
    // No owner: rippled lets any account stand in these `Signers`.
    return verifySigned(s, undefined, () => concatBytes(sign, body), (signer) => concatBytes(multisign, body, accountBytes(signer, "Signers")));
  });

/** Exactly the accounts that must approve the Batch did, in rippled's order, each with its key or its own `Signers`. */
const verifyBatchSigners = (tx: TxJson, defs: Definitions): boolean => {
  try {
    if (innerTransactions(tx).length > MAX_BATCH_TRANSACTIONS) return false;
    const required = requiredBatchSigners(tx);
    const signers = tx.BatchSigners ?? [];
    if (!Array.isArray(signers) || signers.length !== required.length) return false;
    if (required.length === 0) return true;
    const approval = batchApproval(tx, defs);
    return required.every((account, i) => {
      const entry: unknown = signers[i];
      const s = isRecord(entry) && isRecord(entry.BatchSigner) ? entry.BatchSigner : undefined;
      if (!s || s.Account !== account) return false;
      // Absent, not empty as on the transaction itself: rippled refuses an empty one here (fixCleanup3_5_0).
      if (s.SigningPubKey === "") return false;
      const data = concatBytes(approval, accountBytes(account, "BatchSigners"));
      return verifySigned(s, account, () => data, (signer) => concatBytes(data, accountBytes(signer, "Signers")));
    });
  } catch (e) {
    if (e instanceof CodecError) return false; // inner transactions that are not transactions
    throw e;
  }
};

/**
 * True when the blob is signed the way rippled requires and every signature verifies. Single-signed: non-empty
 * `SigningPubKey` and `TxnSignature`, no `Signers`. Multisigned: empty `SigningPubKey`, no `TxnSignature`, 1 to 32
 * `Signers` (rippled's limit) strictly ascending by AccountID (so unique), none of them the account they sign for (the
 * `Delegate`, or else the `Account`), and each entry verifies against its own key. A `CounterpartySignature` or
 * `SponsorSignature` must verify in the same two ways, but without a `SigningPubKey` beside its `Signers`; that one is
 * missing is not noticed. A `Batch` also needs the approval of every account in `requiredBatchSigners`, and no other.
 * Anything else is false, except a blob that does not decode, which throws `CodecError`.
 * It does not check that the key is authorised for `Account` (see `signerMatchesAccount`).
 */
export const verifyTransaction = (blob: string, defs: Definitions = XRPL_DEFINITIONS): boolean => {
  const tx = decode(blob, defs);
  // The signature is checked over the re-encoding, so a non-canonical blob would verify bytes other than the ones submitted.
  if (encode(tx, defs).toLowerCase() !== blob.toLowerCase()) return false;
  if (tx.SigningPubKey === undefined) return false; // rippled requires the field, empty when multisigned
  const signed = verifySigned(tx, tx.Delegate ?? tx.Account, () => encodeForSigning(tx, defs), (signer) => encodeForMultisigning(tx, signer, defs));
  return signed && verifyRoleSignatures(tx, defs) && (tx.TransactionType === "Batch" ? verifyBatchSigners(tx, defs) : tx.BatchSigners === undefined);
};

/** True when a single-signed blob's `SigningPubKey` is the master key of its `Account`. Throws `CodecError` if the blob does not decode. */
export const signerMatchesAccount = (blob: string, defs: Definitions = XRPL_DEFINITIONS): boolean => {
  const tx = decode(blob, defs);
  const publicKey = orEmpty(() => hexToBytes(String(tx.SigningPubKey ?? "")));
  if (publicKey.length !== 33) return false;
  let address = "";
  try {
    address = encodeAccountId(deriveAccountId(publicKey));
  } catch (e) {
    if (!(e instanceof AddressError)) throw e;
  }
  return address === tx.Account;
};
