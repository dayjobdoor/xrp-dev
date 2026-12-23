import { AddressError, decodeSeed, deriveAccountId, encodeAccountId, encodeSeed, type Algorithm } from "xrp-dev/address";
import {
  decode,
  encode,
  encodeForMultisigning,
  encodeForSigning,
  encodeForSigningBatch,
  hashTransaction,
  requiredBatchSigners,
  XRPL_DEFINITIONS,
  type Definitions,
  type TxJson,
} from "xrp-dev/codec";
import { bytesToHex, concatBytes, CryptoError, ed25519, hexToBytes, secp256k1, sha512, sha512Half } from "xrp-dev/crypto";
import { WalletError } from "./errors.js";
import { isRecord } from "./record.js";
import { fromSecretNumbers } from "./secretNumbers.js";
import { derivationLabel } from "./prf.js";

// Plain functions: values come back, failures throw `WalletError` (`sign` and `signBatch` also `CodecError`). Every copy of key material
// this file makes is zeroed in a `finally`, however the call ends. `xrp-dev/effect/wallet` is the same code as Effects.

export { WalletError } from "./errors.js";
export { toSecretNumbers } from "./secretNumbers.js";
export type { Algorithm };

const ED_PREFIX = 0xed;

const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};

// A failure inside the crypto or address code is a bad key to the caller; anything else is a bug and propagates.
const asKeyError = <T>(f: () => T): T => {
  try {
    return f();
  } catch (e) {
    if (e instanceof CryptoError || e instanceof AddressError) throw new WalletError({ reason: "bad_key", message: e.message, cause: e });
    throw e;
  }
};

/** `sha512Half` for key material: the 64-byte digest holds the key in its first half, so it is wiped. */
const secretHalf = (input: Uint8Array): Uint8Array => {
  const digest = sha512(input);
  try {
    return digest.slice(0, 32);
  } finally {
    digest.fill(0);
  }
};

/** ripple-keypairs' scalar search: sha512Half(bytes ‖ [discrim] ‖ i) until 0 < k < n. */
const deriveScalar = (bytes: Uint8Array, discrim?: number): Uint8Array => {
  for (let i = 0; i <= 0xffffffff; i++) {
    const input = concatBytes(bytes, ...(discrim === undefined ? [] : [u32(discrim)]), u32(i));
    try {
      const k = secretHalf(input);
      if (secp256k1.isValidPrivateKey(k)) return k;
      k.fill(0);
    } finally {
      input.fill(0);
    }
  }
  throw new Error("no valid scalar");
};

// The returned `privateKey` is the caller's to wipe; when derivation fails midway it is wiped here, with every intermediate.
const deriveKeys = (entropy: Uint8Array, algorithm: Algorithm): { privateKey: Uint8Array; publicKey: Uint8Array } => {
  if (algorithm === "ed25519") {
    const privateKey = secretHalf(entropy);
    try {
      return { privateKey, publicKey: concatBytes(Uint8Array.of(ED_PREFIX), asKeyError(() => ed25519.getPublicKey(privateKey))) };
    } catch (e) {
      privateKey.fill(0);
      throw e;
    }
  }
  const root = deriveScalar(entropy);
  let tweak: Uint8Array | undefined;
  let privateKey: Uint8Array | undefined;
  try {
    const rootPublic = asKeyError(() => secp256k1.getPublicKey(root));
    tweak = deriveScalar(rootPublic, 0);
    const key = secp256k1.addScalars(root, tweak);
    privateKey = key;
    return { privateKey: key, publicKey: asKeyError(() => secp256k1.getPublicKey(key)) };
  } catch (e) {
    privateKey?.fill(0);
    throw e;
  } finally {
    tweak?.fill(0);
    root.fill(0);
  }
};

/** Signs the bytes XRPL expects: secp256k1 over sha512Half(data), ed25519 over data itself. */
const signBytes = (p: { data: Uint8Array; privateKey: Uint8Array; algorithm: Algorithm }): Uint8Array =>
  asKeyError(() => (p.algorithm === "ed25519" ? ed25519.sign(p.data, p.privateKey) : secp256k1.sign(sha512Half(p.data), p.privateKey)));

// rippled hash prefixes (STX\0, SMT\0, CLM\0, TXN\0, …) are three upper-case letters and a zero byte.
const hasHashPrefix = (m: Uint8Array) => m.length >= 4 && m[3] === 0 && [0, 1, 2].every((i) => m[i]! >= 0x41 && m[i]! <= 0x5a);

/**
 * WebAuthn PRF output (32 bytes) → HKDF-SHA256 → 16 bytes of entropy. `salt` and `info` default to "xrp-dev/prf/v1";
 * pass both to reproduce another app's frozen derivation (e.g. salt = SHA-256(rpId), info = a per-algorithm label).
 * Exposed so an app can show the Secret Numbers backup for a passkey-derived account. Asynchronous: HKDF is WebCrypto.
 * Rejects with `WalletError` (`bad_prf`) for a shorter PRF output.
 */
export const entropyFromPrf = async (prf: Uint8Array, opts: { salt?: Uint8Array; info?: Uint8Array } = {}): Promise<Uint8Array> => {
  if (prf.length < 32) throw new WalletError({ reason: "bad_prf", message: "PRF output must be at least 32 bytes" });
  const copy = new Uint8Array(prf);
  try {
    const key = await crypto.subtle.importKey("raw", copy, "HKDF", false, ["deriveBits"]);
    const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(opts.salt ?? derivationLabel()), info: new Uint8Array(opts.info ?? derivationLabel()) };
    return new Uint8Array(await crypto.subtle.deriveBits(params, key, 128));
  } finally {
    copy.fill(0);
  }
};

/** Wipes entropy the package itself produced (seed decode, Secret Numbers, HKDF). Never used on a caller's `fromEntropy` buffer. */
const fromOwnedEntropy = (entropy: Uint8Array, opts: { algorithm?: Algorithm }): Wallet => {
  try {
    return Wallet.fromEntropy(entropy, opts);
  } finally {
    entropy.fill(0);
  }
};

/**
 * Encodes and decodes `tx` and checks the result: the codec accepts numeric TransactionType codes, and decoding yields
 * canonical names. Sign what this returns, never `tx` again: a getter, also one inside a nested object such as a Batch's
 * inner transactions, could show the signer another value than the check saw.
 */
const refuseDangerous = (tx: TxJson, defs?: Definitions): TxJson => {
  const decoded = decode(encode(tx, defs), defs);
  const refusal = signingRefusal(decoded);
  if (refusal) throw new WalletError({ reason: "refused", message: refusal });
  return decoded;
};

export class Wallet {
  readonly address: string;
  readonly publicKey: string;
  readonly algorithm: Algorithm;
  #privateKey: Uint8Array;
  #destroyed = false;

  private constructor(p: { address: string; publicKey: Uint8Array; privateKey: Uint8Array; algorithm: Algorithm }) {
    this.address = p.address;
    this.publicKey = bytesToHex(p.publicKey);
    this.algorithm = p.algorithm;
    this.#privateKey = p.privateKey;
  }

  /** 16 bytes of entropy. The buffer is the caller's and is not wiped. */
  static fromEntropy(entropy: Uint8Array, opts: { algorithm?: Algorithm } = {}): Wallet {
    const algorithm = opts.algorithm ?? "secp256k1";
    if (entropy.length !== 16) throw new WalletError({ reason: "bad_entropy", message: "entropy must be 16 bytes" });
    const { privateKey, publicKey } = deriveKeys(entropy, algorithm);
    try {
      const address = asKeyError(() => encodeAccountId(deriveAccountId(publicKey)));
      return new Wallet({ address, publicKey, privateKey, algorithm });
    } catch (e) {
      privateKey.fill(0);
      throw e;
    }
  }

  static fromSeed(seed: string): Wallet {
    let decoded: { entropy: Uint8Array; algorithm: Algorithm };
    try {
      decoded = decodeSeed(seed);
    } catch (e) {
      if (e instanceof AddressError) throw new WalletError({ reason: "bad_seed", message: "not a valid XRPL seed", cause: e });
      throw e;
    }
    return fromOwnedEntropy(decoded.entropy, { algorithm: decoded.algorithm });
  }

  static fromSecretNumbers(input: string | readonly string[], opts: { algorithm?: Algorithm } = {}): Wallet {
    return fromOwnedEntropy(fromSecretNumbers(input), opts);
  }

  /** WebAuthn PRF output (32 bytes) → HKDF-SHA256 (`salt` and `info` default to "xrp-dev/prf/v1") → 16 bytes of entropy → wallet. Asynchronous: HKDF is WebCrypto. */
  static async fromPrf(prf: Uint8Array, opts: { salt?: Uint8Array; info?: Uint8Array; algorithm?: Algorithm } = {}): Promise<Wallet> {
    return fromOwnedEntropy(await entropyFromPrf(prf, opts), opts.algorithm ? { algorithm: opts.algorithm } : {});
  }

  /** A copy of the key, zeroed after `use`, so `destroy()` during an in-flight sign cannot swap in a zeroed key. */
  #withKey<A>(use: (key: Uint8Array) => A): A {
    if (this.#destroyed) throw new WalletError({ reason: "destroyed", message: "wallet was destroyed" });
    const key = this.#privateKey.slice();
    try {
      return use(key);
    } finally {
      key.fill(0);
    }
  }

  /**
   * Signs a transaction of this wallet's account, or one of another `Account` that names this wallet as its `Delegate`.
   * Multisign adds this wallet's entry to `Signers` instead of `TxnSignature`. Throws `WalletError`, or `CodecError` for a
   * transaction the codec cannot serialize.
   */
  sign(tx: TxJson, opts: { multisign?: boolean; definitions?: Definitions } = {}): { tx_blob: string; hash: string } {
    return this.#withKey((privateKey) => {
      const snapshot: TxJson = { ...tx };
      // Neither path signs over `Signers`: a single signature next to them is a blob rippled refuses.
      if ("Signers" in snapshot) throw new WalletError({ reason: "bad_tx", message: "transaction already has Signers; multisigned transactions cannot be signed again here" });
      if (opts.multisign) {
        const { TxnSignature: _drop, ...rest } = snapshot;
        const unsigned = refuseDangerous({ ...rest, SigningPubKey: "" }, opts.definitions);
        const signature = signBytes({ data: encodeForMultisigning(unsigned, this.address, opts.definitions), privateKey, algorithm: this.algorithm });
        const signer = { Signer: { Account: this.address, SigningPubKey: this.publicKey, TxnSignature: bytesToHex(signature) } };
        const tx_blob = encode({ ...unsigned, Signers: [signer] }, opts.definitions);
        return { tx_blob, hash: hashTransaction(tx_blob) };
      }
      const unsigned = refuseDangerous({ ...snapshot, SigningPubKey: this.publicKey }, opts.definitions);
      if ((unsigned.Delegate ?? unsigned.Account) !== this.address) throw new WalletError({ reason: "bad_tx", message: "the transaction's Delegate, or else its Account, is not this wallet's address" });
      const signature = signBytes({ data: encodeForSigning(unsigned, opts.definitions), privateKey, algorithm: this.algorithm });
      const tx_blob = encode({ ...unsigned, TxnSignature: bytesToHex(signature) }, opts.definitions);
      return { tx_blob, hash: hashTransaction(tx_blob) };
    });
  }

  /**
   * Approves a `Batch` that another account submits and that holds a transaction of this wallet's account. Returns the
   * transaction with this wallet's entry in `BatchSigners`, beside the entries of the other accounts; its `Account` then
   * signs it with `sign`. The signature covers the Batch's Account, Sequence, Flags and every inner transaction, so set
   * those first. Throws `WalletError`: `refused` as `sign` does, `bad_tx` when the Batch needs no approval of this wallet;
   * or `CodecError` for a transaction the codec cannot serialize and a Batch without a Sequence or Ticket.
   */
  signBatch(tx: TxJson, opts: { definitions?: Definitions } = {}): TxJson {
    return this.#withKey((privateKey) => {
      const batch = refuseDangerous(tx, opts.definitions);
      const required = batch.TransactionType === "Batch" ? requiredBatchSigners(batch) : [];
      if (!required.includes(this.address)) throw new WalletError({ reason: "bad_tx", message: "not a Batch that needs this wallet's approval" });
      const signature = signBytes({ data: encodeForSigningBatch(batch, this.address, opts.definitions), privateKey, algorithm: this.algorithm });
      const own = { BatchSigner: { Account: this.address, SigningPubKey: this.publicKey, TxnSignature: bytesToHex(signature) } };
      const entries: unknown[] = Array.isArray(batch.BatchSigners) ? batch.BatchSigners : [];
      // rippled wants the entries in the order of `required`, and none besides.
      const BatchSigners = required.flatMap((account) =>
        account === this.address ? [own] : entries.filter((e) => isRecord(e) && isRecord(e.BatchSigner) && e.BatchSigner.Account === account),
      );
      return { ...batch, BatchSigners };
    });
  }

  /**
   * Signs arbitrary bytes, byte-compatible with ripple-keypairs' `sign`. Refuses bytes that start with an XRPL hash
   * prefix (`STX\0`, `SMT\0`, …): those are transaction signing data, and a signature over them is a valid transaction.
   */
  signMessage(message: Uint8Array): string {
    if (hasHashPrefix(message)) throw new WalletError({ reason: "bad_message", message: "message starts with an XRPL hash prefix; sign transactions with sign()" });
    return bytesToHex(this.#withKey((k) => signBytes({ data: message, privateKey: k, algorithm: this.algorithm })));
  }

  /** Zeroes the private key; every later sign throws `destroyed`. */
  destroy(): void {
    this.#privateKey.fill(0);
    this.#destroyed = true;
  }

  toJSON(): { address: string; publicKey: string } {
    return { address: this.address, publicKey: this.publicKey };
  }

  toString(): string {
    return `Wallet(${this.address})`;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }
}

// Xahau's Import syncs the account from the XPOP's inner XRPL transaction: SetRegularKey / SignerListSet carry keying over
// (an empty SetRegularKey without a signer list disables the master key). An inner AccountSet is left signable: it is the
// standard burn-to-mint transaction and only carries the account's own mainnet flags.
const IMPORT_KEEPS_AUTHORITY = new Set(["SetRegularKey", "SignerListSet"]);

/**
 * Transaction type code of the XRPL transaction inside an XPOP (hex JSON with `transaction.blob`), `undefined` if
 * unreadable. A canonical transaction starts with its `TransactionType` (field header 0x12, then the UInt16 code), so
 * no full decode is needed.
 */
const importInnerTypeCode = (blob: unknown): number | undefined => {
  try {
    if (typeof blob !== "string") return undefined;
    const xpop: unknown = JSON.parse(new TextDecoder().decode(hexToBytes(blob)));
    const transaction = typeof xpop === "object" && xpop !== null && "transaction" in xpop ? xpop.transaction : undefined;
    const inner = typeof transaction === "object" && transaction !== null && "blob" in transaction ? transaction.blob : undefined;
    if (typeof inner !== "string") return undefined;
    const head = hexToBytes(inner);
    return head.length < 3 || head[0] !== 0x12 ? undefined : (head[1]! << 8) | head[2]!;
  } catch {
    return undefined;
  }
};

/** A Batch is as dangerous as the worst transaction in it. rippled takes no Batch inside a Batch, so there is one level to look at. */
const batchRefusal = (rawTransactions: unknown): string | undefined => {
  if (!Array.isArray(rawTransactions) || rawTransactions.length === 0) return "Batch の中の取引を読めないため、署名しません。";
  for (const [i, entry] of rawTransactions.entries()) {
    const inner: unknown = isRecord(entry) ? entry.RawTransaction : undefined;
    if (!isRecord(inner)) return `Batch の ${i + 1} 番目の取引を読めないため、署名しません。`;
    const refusal = inner.TransactionType === "Batch" ? "Batch の中の Batch には署名しません。" : signingRefusal(inner);
    if (refusal) return `Batch の ${i + 1} 番目の取引: ${refusal}`;
  }
  return undefined;
};

/**
 * Reason a transaction must not be signed: it hands control of the account to another key, or is a Batch holding such
 * a transaction, so every signer in this package refuses it. `undefined` means signable. Matches names only, so a
 * non-string `TransactionType` (the codec also accepts numeric codes) is refused rather than guessed at;
 * `Wallet.sign` runs it on the decoded transaction, where names are canonical.
 */
export const signingRefusal = (tx: Record<string, unknown>): string | undefined => {
  const type = tx.TransactionType;
  if (typeof type !== "string") return "TransactionType が文字列ではないため、署名しません。";
  if (type === "Batch") return batchRefusal(tx.RawTransactions);
  if (type === "Import") {
    const code = importInnerTypeCode(tx.Blob);
    if (code === undefined) return "Import の XPOP を読めず、中の取引を確認できないため、署名しません。";
    // The XPOP's inner transaction is always the XRPL's, whatever ledger signs the Import.
    const inner = XRPL_DEFINITIONS.enumByField.get("TransactionType")?.name.get(code);
    if (inner && IMPORT_KEEPS_AUTHORITY.has(inner)) return `Import の中の取引が ${inner} で、口座の管理権限を取り込むため、署名しません。`;
  }
  const disablesMaster = type === "AccountSet" && tx.SetFlag === 4; // asfDisableMaster
  return type === "SetRegularKey" || type === "SignerListSet" || type === "DelegateSet" || type === "SetHook" || disablesMaster
    ? `${type}${disablesMaster ? "（asfDisableMaster）" : ""} は口座の管理権限を変えるため、署名しません。`
    : undefined;
};

/** The family seed (`s…` / `sEd…`) for 16 bytes of entropy. Throws `WalletError` (`bad_entropy`). */
export const entropyToSeed = (entropy: Uint8Array, algorithm: Algorithm = "secp256k1"): string => {
  try {
    return encodeSeed(entropy, algorithm);
  } catch (e) {
    if (e instanceof AddressError) throw new WalletError({ reason: "bad_entropy", message: e.message, cause: e });
    throw e;
  }
};
