import { deriveAccountId, encodeAccountId } from "xrp-dev/address";
import { bytesToHex, hexToBytes, sha512Half } from "xrp-dev/crypto";
import { entropyFromPrf, signingRefusal, toSecretNumbers, Wallet, type Algorithm } from "./effect.js";
import { focused } from "./focus.js";
import { refuseHashPrefix } from "./hashPrefix.js";
import { derivationLabel, type PrfDerivation } from "./prf.js";
import { isRecord } from "./record.js";
import { autofill, NETWORK_PRESETS, submit, type PromiseRpcClient, type RpcClient } from "xrp-dev/effect/client";
import { decode, encode, type Definitions, type TxJson } from "xrp-dev/effect/codec";
import { Effect } from "effect";
import type { SubmittableTransaction } from "xrpl";
import type { AccountInfo, ConnectOptions, NetworkInfo, ReconnectOptions, SignedMessage, SignedTransaction, SubmittedTransaction, WalletAdapter, WalletCapabilities } from "xrpl-connect";

/** The xrpl-connect types a consumer of this adapter needs. Type-only: no runtime dependency on xrpl-connect. */
export type { AccountInfo, ConnectOptions, NetworkInfo, SignedMessage, SignedTransaction, SubmittedTransaction, WalletAdapter, WalletCapabilities } from "xrpl-connect";
export type { SubmittableTransaction } from "xrpl";
export type { PrfDerivation } from "./prf.js";
export { focused } from "./focus.js";

/** What `serializeReconnectOptions` stores; `reconnect` marks a page-load restore. */
type StoredAccount = { reconnect?: boolean; address?: unknown; publicKey?: unknown; credentialId?: unknown; algorithm?: unknown; derivation?: unknown };

/** Both `hash` and `tx_blob`, or neither. */
type PasskeyErrorOptions = ErrorOptions & ({ hash?: never; tx_blob?: never } | { hash: string; tx_blob: string });

export class PasskeyError extends Error {
  override name = "PasskeyError";
  /** Set when `signAndSubmit` signed but the submit failed: the transaction may still be applied, so look `hash` up with `tx` before signing again. */
  readonly hash?: string;
  readonly tx_blob?: string;
  constructor(message: string, options: PasskeyErrorOptions = {}) {
    super(message, options);
    if (options.hash !== undefined) {
      this.hash = options.hash;
      this.tx_blob = options.tx_blob;
    }
  }
}

type Credentials = Pick<CredentialsContainer, "get" | "create">;

export interface PasskeyAdapterOptions {
  network: NetworkInfo;
  /** Where `signAndSubmit` sends the signed blob (a public rippled node, straight from the browser). */
  client: RpcClient | PromiseRpcClient;
  rpId?: string;
  /** Restricts `connect` to one passkey. */
  credentialId?: Uint8Array;
  /** Defaults to `navigator.credentials`; injectable for tests. */
  credentials?: Credentials;
  /** Key type of the account. Defaults to "secp256k1"; an account restored after a reload must have been created with the same one. */
  algorithm?: Algorithm;
  /** Derivation inputs; the default is this package's v1 scheme. Set it to open an account another app derived. An account restored after a reload must have been connected with the same inputs. */
  derivation?: PrfDerivation;
  /** Codec tables of the ledger: the XRPL's when omitted. With Xahau's `networkId` (21337, 21338) pass `XAHAU_DEFINITIONS`; a pair that contradicts a known network is refused at construction. */
  definitions?: Definitions;
  /** The ledger's NetworkID (`NetworkPreset.networkId`). Above 1024 (Xahau, or a custom network) it is added to every transaction. */
  networkId?: number;
}

const randomChallenge = () => crypto.getRandomValues(new Uint8Array(32));

/** xrpl.js allows `Flags` as an object of named flags. Converting them needs xrpl.js at runtime, which this adapter avoids. */
const requireNumericFlags = (tx: TxJson) => {
  if (typeof tx.Flags === "object" && tx.Flags !== null) throw new PasskeyError("Flags must be a number; convert named flags first (xrpl.js convertTxFlagsToNumber)");
};

const isPublicKeyCredential = (credential: Credential | null): credential is PublicKeyCredential =>
  credential !== null && "rawId" in credential && credential.rawId instanceof ArrayBuffer;

type PrfResults = { prf?: { enabled?: boolean; results?: { first?: BufferSource } } };

/** The cast: lib.dom types the extension results as a bare dictionary without `prf`; callers check every field they read. */
const prfResults = (credential: Credential | null): PrfResults | undefined =>
  isPublicKeyCredential(credential) ? (credential.getClientExtensionResults() as PrfResults) : undefined;

const prfFirst = (credential: Credential | null): Uint8Array | undefined => {
  const first = prfResults(credential)?.prf?.results?.first;
  if (!first) return undefined;
  const copy = new Uint8Array(first instanceof ArrayBuffer ? first : first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength));
  // The browser's own view of the secret would otherwise outlive the wipe of the copy.
  if (ArrayBuffer.isView(first)) new Uint8Array(first.buffer, first.byteOffset, first.byteLength).fill(0);
  return copy;
};

/** xrpl-connect's `SignedTransaction` fields from a decoded signed transaction. */
const signedResult = (signed: TxJson) => {
  const signature = signed.TxnSignature;
  if (typeof signature !== "string") throw new PasskeyError("the signed transaction carries no TxnSignature");
  // The cast: `SubmittableTransaction` is xrpl.js's per-type union, which this adapter cannot narrow to without xrpl.js at runtime; the blob was encoded from `signed`, so it is one.
  return { tx_json: signed as unknown as SubmittableTransaction, signature };
};

/**
 * Xahau's codec tables are the ones that know `Hooks`. The ledger family is known only for the networks of
 * `NETWORK_PRESETS`: an id above 1024 also names a custom XRPL network (it then needs NetworkID, nothing more), so an
 * unknown id takes the tables it is given. A mismatch is refused rather than filled in: importing `XAHAU_DEFINITIONS` here
 * would add its 33 KB to every XRPL app's passkey bundle.
 */
const checkDefinitions = ({ networkId, definitions }: PasskeyAdapterOptions): void => {
  const xahauTables = definitions?.fieldByName.has("Hooks") ?? false;
  if (networkId === undefined) {
    // Without a networkId `autofill` adds no NetworkID, and Xahau refuses a transaction without one.
    if (xahauTables) throw new PasskeyError("`definitions` are Xahau's but no `networkId` is set; pass Xahau's networkId (`NetworkPreset.networkId`)");
    return;
  }
  const known = Object.values(NETWORK_PRESETS).find((preset) => preset.networkId === networkId);
  if (known === undefined) return;
  const xahauNetwork = known.protocol === "xahau";
  if (xahauNetwork !== xahauTables) {
    throw new PasskeyError(
      xahauNetwork
        ? `networkId ${networkId} is Xahau's: pass \`definitions: XAHAU_DEFINITIONS\` (from xrp-dev/xahau)`
        : `networkId ${networkId} is the XRPL's but \`definitions\` are Xahau's; pass matching ones or omit \`definitions\``,
    );
  }
};

const credentialsOf = (opts: { credentials?: Credentials }) =>
  opts.credentials ?? (typeof navigator === "undefined" ? undefined : navigator.credentials);

// The cast: lib.dom's extension inputs do not declare `prf` yet.
const prfExtension = (derivation?: PrfDerivation) =>
  ({ prf: { eval: { first: new Uint8Array(derivation?.prfInput ?? derivationLabel()) } } }) as AuthenticationExtensionsClientInputs;

/** The HKDF half of a derivation plus the key type, as `Wallet.fromPrf` takes it. */
const walletOpts = (algorithm: Algorithm, derivation?: PrfDerivation) => ({
  algorithm,
  ...(derivation?.salt ? { salt: derivation.salt } : {}),
  ...(derivation?.info ? { info: derivation.info } : {}),
});

/**
 * Identifies the PRF input and HKDF salt and info as resolved (defaults included), so a restore can tell a stored account
 * derived with other inputs. Hashed only to keep the stored value short: the inputs are not secret.
 */
const derivationFingerprint = (derivation?: PrfDerivation) => {
  const parts = [derivation?.prfInput, derivation?.salt, derivation?.info].map((part) => bytesToHex(part ?? derivationLabel()));
  return bytesToHex(sha512Half(new TextEncoder().encode(parts.join(".")))).slice(0, 32);
};

type PublicKeyCredentialStatics = { getClientCapabilities?: () => Promise<Record<string, boolean>>; signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> };
// The cast: lib.dom does not declare the newer statics; each one is feature-checked before it is called.
const publicKeyCredentialStatics = () => (globalThis as { PublicKeyCredential?: PublicKeyCredentialStatics }).PublicKeyCredential;

const prfSupportCache = new WeakMap<object, boolean>();

/** The answer `prfSupported` already gave for this browser, so a click handler can use it without an `await`; `undefined` until asked once. */
const prfSupportKnown = (): boolean | undefined => {
  const statics = publicKeyCredentialStatics();
  return statics?.getClientCapabilities ? prfSupportCache.get(statics) : true;
};

/** False only when the browser says up front that it cannot evaluate PRF; browsers without `getClientCapabilities` get the benefit of the doubt. */
const prfSupported = async () => {
  const statics = publicKeyCredentialStatics();
  const supported = (await statics?.getClientCapabilities?.().catch(() => undefined))?.["extension:prf"] !== false;
  if (statics) prfSupportCache.set(statics, supported);
  return supported;
};

const toBase64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Guards the stored account at the boundary: a 33-byte hex public key whose address is the stored one. */
const addressMatchesKey = (address: string, publicKey: string): boolean =>
  /^[0-9A-Fa-f]{66}$/.test(publicKey) && address === encodeAccountId(deriveAccountId(hexToBytes(publicKey)));

/**
 * Why the browser's own reason is appended: `NotAllowedError` covers a dismissed prompt, a timeout and a browser that
 * refused the call (no focus, no active tab).
 */
const dismissed = (cause: unknown) => {
  const reason = isRecord(cause) ? cause.message : undefined;
  return typeof reason === "string" && reason !== "" ? `the passkey prompt was dismissed or timed out (${reason})` : "the passkey prompt was dismissed or timed out";
};

/** Rethrows a WebAuthn rejection; `NotAllowedError` becomes a `PasskeyError`. */
const rethrowCeremony = (cause: unknown): never => {
  if (isRecord(cause) && cause.name === "NotAllowedError") throw new PasskeyError(dismissed(cause), { cause });
  throw cause;
};

/** One user-verified passkey prompt for the PRF output. A dismissed prompt is the user's choice, so it reads as one. */
const ceremony = async (
  opts: { credentials?: Credentials; rpId?: string | undefined; derivation?: PrfDerivation | undefined },
  credentialId: Uint8Array | undefined,
): Promise<{ prf: Uint8Array; credentialId: Uint8Array }> => {
  const credentials = credentialsOf(opts);
  if (!credentials) throw new PasskeyError("WebAuthn is not available");
  const { rpId } = opts;
  const credential = await focused(() =>
    credentials.get({
      publicKey: {
        challenge: randomChallenge(),
        ...(rpId ? { rpId } : {}),
        ...(credentialId ? { allowCredentials: [{ type: "public-key", id: new Uint8Array(credentialId) }] } : {}),
        userVerification: "required",
        extensions: prfExtension(opts.derivation),
      },
    }),
  ).catch(rethrowCeremony);
  const prf = prfFirst(credential);
  if (!prf || !isPublicKeyCredential(credential)) throw new PasskeyError("this passkey or browser does not support the PRF extension");
  return { prf, credentialId: new Uint8Array(credential.rawId) };
};

/**
 * Creates a passkey with PRF enabled and returns the account derived from it, with its Secret Numbers backup (the
 * passkey is the only other way back to this address). A passkey that cannot evaluate PRF would only be an orphan in
 * the OS passkey manager, so: a browser that reports no PRF support is refused before anything is created; an
 * authenticator that only reports `enabled` is asked once more with the new credential to get the PRF result; and when
 * none arrives the credential is reported to the OS as unknown (best effort, `signalUnknownCredential`) and this throws.
 */
export const registerPasskey = async (opts: {
  rp: { id?: string; name: string };
  user: { id: Uint8Array; name: string; displayName: string };
  credentials?: Credentials;
  algorithm?: Algorithm;
  derivation?: PrfDerivation;
}): Promise<{ credentialId: Uint8Array; account: { address: string; secretNumbers: string[]; algorithm: Algorithm } }> => {
  const credentials = credentialsOf(opts);
  if (!credentials) throw new PasskeyError("WebAuthn is not available");
  // Why no await when the answer is cached: Safari drops the click's user activation across an await, and `create` must still run inside it.
  if (!(prfSupportKnown() ?? (await prfSupported()))) throw new PasskeyError("this browser reports no PRF support; no passkey was created");
  const algorithm = opts.algorithm ?? "secp256k1";
  const credential = await focused(() =>
    credentials.create({
      publicKey: {
        rp: opts.rp,
        user: { ...opts.user, id: new Uint8Array(opts.user.id) },
        challenge: randomChallenge(),
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        attestation: "none",
        extensions: prfExtension(opts.derivation),
      },
    }),
  ).catch(rethrowCeremony);
  if (!isPublicKeyCredential(credential)) throw new PasskeyError("passkey was not created");
  const credentialId = new Uint8Array(credential.rawId);
  const rpId = opts.rp.id ?? globalThis.location?.hostname;
  const forgetCredentialAndThrow = async (error: unknown): Promise<never> => {
    if (rpId) await publicKeyCredentialStatics()?.signalUnknownCredential?.({ rpId, credentialId: toBase64url(credentialId) }).catch(() => undefined);
    throw error;
  };
  const enabled = prfResults(credential)?.prf?.enabled === true;
  const prf =
    prfFirst(credential) ?? (enabled ? (await ceremony({ ...opts, ...(opts.rp.id ? { rpId: opts.rp.id } : {}) }, credentialId).catch(forgetCredentialAndThrow)).prf : undefined);
  if (!prf) return forgetCredentialAndThrow(new PasskeyError("this passkey or browser does not support the PRF extension; the passkey was reported unknown to the OS"));
  try {
    const account = await Effect.runPromise(
      Effect.gen(function* () {
        const entropy = yield* entropyFromPrf(prf, opts.derivation);
        return yield* Effect.gen(function* () {
          const wallet = yield* Wallet.fromEntropy(entropy, { algorithm });
          wallet.destroy();
          return { address: wallet.address, secretNumbers: yield* toSecretNumbers(entropy), algorithm };
        }).pipe(Effect.ensuring(Effect.sync(() => entropy.fill(0))));
      }),
    );
    return { credentialId, account };
  } finally {
    prf.fill(0);
  }
};

/**
 * xrpl-connect `WalletAdapter` whose key is derived on the device from a passkey's PRF output; no server holds it.
 * Why no retained key: a connected adapter that signs silently lets any script in the page spend the account. Every
 * signature runs its own user-verified ceremony and the key lives only for that signature.
 */
export class PasskeyAdapter implements WalletAdapter {
  readonly id = "xrp-dev-passkey";
  readonly name = "Passkey";
  readonly capabilities: WalletCapabilities = { sign: true, signAndSubmit: true, signMessage: true };
  #account: AccountInfo | undefined;
  /** The credential `connect` used; later ceremonies are restricted to it. */
  #credentialId: Uint8Array | undefined;
  readonly #opts: PasskeyAdapterOptions;
  readonly #algorithm: Algorithm;
  readonly #derivationFingerprint: string;

  constructor(opts: PasskeyAdapterOptions) {
    checkDefinitions(opts);
    // A copy: a caller reusing the object for another adapter must not change this one's account or network.
    this.#opts = { ...opts };
    this.#algorithm = opts.algorithm ?? "secp256k1";
    this.#derivationFingerprint = derivationFingerprint(opts.derivation);
  }

  async isAvailable(): Promise<boolean> {
    const credentials = credentialsOf(this.#opts);
    if (!credentials) return false;
    return prfSupported();
  }

  /** The client is bound to one node, so a requested network other than the configured one is refused (before any passkey prompt) rather than signed for and submitted elsewhere. */
  async connect(options?: ConnectOptions<StoredAccount>): Promise<AccountInfo> {
    const requested = typeof options?.network === "string" ? options.network : options?.network?.id;
    if (requested !== undefined && requested !== this.#opts.network.id) {
      throw new PasskeyError(`network "${requested}" was requested but this adapter is configured for "${this.#opts.network.id}"; create it with that network`);
    }
    if (options?.reconnect) return this.#restore(options);
    const { prf, credentialId } = await ceremony(this.#opts, this.#opts.credentialId);
    // Derive before replacing anything: a rejected derivation must not leave the adapter half-connected.
    const account = await this.#withPrf(prf, async (wallet) => ({ address: wallet.address, publicKey: wallet.publicKey, network: this.#opts.network }));
    this.#account = account;
    this.#credentialId = credentialId;
    return account;
  }

  /**
   * What xrpl-connect's `WalletManager` stores next to the session and spreads into `connect()` on `reconnect()`. Public
   * data only. A page-load restore never prompts: it trusts these values to show the account, and every signature still
   * re-derives the key and refuses when it is not this address (so a tampered store cannot make a wrong signature).
   */
  serializeReconnectOptions(): ReconnectOptions | undefined {
    const publicKey = this.#account?.publicKey;
    if (!this.#account || !publicKey || !this.#credentialId) return undefined;
    return { reconnect: true, address: this.#account.address, publicKey, credentialId: toBase64url(this.#credentialId), algorithm: this.#algorithm, derivation: this.#derivationFingerprint };
  }

  #restore(stored: StoredAccount): AccountInfo {
    const { address, publicKey, credentialId, algorithm, derivation } = stored;
    if (typeof address !== "string" || typeof publicKey !== "string" || typeof credentialId !== "string" || !address || !publicKey || !credentialId) {
      throw new PasskeyError("nothing to restore: no stored passkey account");
    }
    if (algorithm !== this.#algorithm) throw new PasskeyError(`the stored account uses ${String(algorithm)} but this adapter derives ${this.#algorithm}; create it with the same algorithm`);
    // A stored session without a fingerprint is accepted; its next signature still refuses a different address.
    if (derivation !== undefined && derivation !== this.#derivationFingerprint) throw new PasskeyError("the stored account was derived with other `derivation` inputs than this adapter's; create it with the same derivation");
    if (this.#opts.credentialId && toBase64url(this.#opts.credentialId) !== credentialId) throw new PasskeyError("the stored account belongs to another passkey than this adapter's credentialId");
    if (!addressMatchesKey(address, publicKey)) throw new PasskeyError("the stored address is not the address of the stored public key");
    let id: Uint8Array;
    try {
      id = fromBase64url(credentialId);
    } catch (cause) {
      throw new PasskeyError("the stored credential id is not valid", { cause });
    }
    this.#account = { address, publicKey, network: this.#opts.network };
    this.#credentialId = id;
    return this.#account;
  }

  async disconnect(): Promise<void> {
    this.#account = undefined;
    this.#credentialId = undefined;
  }

  async getAccount(): Promise<AccountInfo | null> {
    return this.#account ?? null;
  }

  async getNetwork(): Promise<NetworkInfo> {
    return this.#opts.network;
  }

  async sign(transaction: SubmittableTransaction): Promise<SignedTransaction> {
    return this.#sign(transaction);
  }

  async #sign(transaction: SubmittableTransaction): Promise<SignedTransaction & { hash: string; tx_blob: string }> {
    const account = this.#connected();
    // One read of the caller's object: a getter must not show the checks one value and the signer another.
    const snapshot: TxJson = { ...transaction };
    const refusal = signingRefusal(snapshot);
    if (refusal) throw new PasskeyError(refusal);
    requireNumericFlags(snapshot);
    if (snapshot.Delegate !== undefined) throw new PasskeyError("transactions with a Delegate are not signed with a passkey; nothing was signed");
    if (snapshot.Account === undefined) snapshot.Account = account.address;
    else if (snapshot.Account !== account.address) throw new PasskeyError("transaction Account is not the connected account");
    const tx = await Effect.runPromise(autofill(this.#opts.client, snapshot, { ...(this.#opts.networkId !== undefined && { networkId: this.#opts.networkId }), ...(this.#opts.definitions && { definitions: this.#opts.definitions }) }));
    // What the codec cannot serialize fails here, not after the user has answered the prompt.
    await Effect.runPromise(encode(tx, this.#opts.definitions));
    return this.#withWallet(async (wallet) => {
      const { tx_blob, hash } = await Effect.runPromise(wallet.sign(tx, this.#opts.definitions ? { definitions: this.#opts.definitions } : {}));
      const signed = await Effect.runPromise(decode(tx_blob, this.#opts.definitions));
      return { hash, tx_blob, ...signedResult(signed), signerAddress: wallet.address };
    });
  }

  /**
   * Signs here and submits from the browser straight to the configured node. A failure after signing carries the
   * signed `hash` and `tx_blob` on the error: on a timeout the transaction may still be applied, and signing again
   * would use the next Sequence and pay twice.
   */
  async signAndSubmit(transaction: SubmittableTransaction): Promise<SubmittedTransaction> {
    const signed = await this.#sign(transaction);
    const sent = { hash: signed.hash, tx_blob: signed.tx_blob };
    const result = await Effect.runPromise(submit(this.#opts.client, sent.tx_blob)).catch((cause: unknown) => {
      const why = cause instanceof Error ? cause.message : String(cause);
      throw new PasskeyError(`submit failed after signing (${why}); the transaction may still be applied: look up ${sent.hash} with the tx method before signing again`, { ...sent, cause });
    });
    if (result.engine_result.startsWith("tem")) throw new PasskeyError(`${result.engine_result}: ${result.engine_result_message} (transaction ${sent.hash})`, sent);
    // Not final: a node may keep a `tef` or `tel` transaction and apply it later, so signing again could pay twice.
    if (/^te[fl]/.test(result.engine_result))
      throw new PasskeyError(`${result.engine_result}: ${result.engine_result_message}; the transaction may still be applied: look up ${sent.hash} with the tx method before signing again`, sent);
    return { ...signed, engine_result: result.engine_result, engine_result_message: result.engine_result_message };
  }

  async signMessage(message: string | Uint8Array): Promise<SignedMessage> {
    this.#connected();
    const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
    refuseHashPrefix(bytes);
    return this.#withWallet(async (wallet) => {
      const signature = await Effect.runPromise(wallet.signMessage(bytes));
      return { message: typeof message === "string" ? message : Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""), signature, publicKey: wallet.publicKey, signerAddress: wallet.address };
    });
  }

  #connected(): AccountInfo {
    if (!this.#account) throw new PasskeyError("not connected");
    return this.#account;
  }

  /** Derives a wallet from `prf`, hands it to `use`, and always wipes both afterwards. */
  async #withPrf<T>(prf: Uint8Array, use: (wallet: Wallet) => Promise<T>): Promise<T> {
    try {
      const wallet = await Effect.runPromise(Wallet.fromPrf(prf, walletOpts(this.#algorithm, this.#opts.derivation)));
      try {
        return await use(wallet);
      } finally {
        wallet.destroy();
      }
    } finally {
      prf.fill(0);
    }
  }

  /** A fresh ceremony per call, restricted to the connected credential; a different passkey's PRF derives a different address and is refused. */
  async #withWallet<T>(use: (wallet: Wallet) => Promise<T>): Promise<T> {
    const account = this.#connected();
    const { prf } = await ceremony(this.#opts, this.#credentialId);
    return this.#withPrf(prf, async (wallet) => {
      if (wallet.address !== account.address) throw new PasskeyError("the selected passkey is not the connected account's passkey; nothing was signed");
      return use(wallet);
    });
  }
}
