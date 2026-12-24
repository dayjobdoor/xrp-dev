import { Wallet } from "../src/effect.js";
import { decode, hashTransaction, verifyTransaction, XRPL_DEFINITIONS } from "xrp-dev/effect/codec";
import { XAHAU_DEFINITIONS } from "xrp-dev/xahau";
import { ClientError } from "xrp-dev/effect";
import { WalletError } from "../src/errors.js";
import type { RpcClient } from "xrp-dev/effect/client";
import { Effect } from "effect";
import * as keypairs from "ripple-keypairs";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { SubmittableTransaction } from "xrpl";
import { MemoryStorageAdapter, WalletManager, type WalletAdapter } from "xrpl-connect";
import { focused, PasskeyAdapter, PasskeyError, registerPasskey, type PasskeyAdapterOptions } from "../src/passkey.js";
import { copiesOf, recordAllocations } from "./allocations.js";

const network = { id: "testnet", name: "Testnet", wss: "wss://s.altnet.rippletest.net:51233" };
const PRF = new Uint8Array(32).fill(9);
// Pinned in wallet.test.ts from an independent oracle (node:crypto HKDF + ripple-keypairs), not from this package.
const ADDRESS_FOR_PRF_9 = "rKGPScxUfLBjQDP6ZWudDHTirv8k2pMZBP";
const ED25519_ADDRESS_FOR_PRF_9 = "r37SQWRD3GXJyxjffM1KoBpbot2MzFSqvB";
const OTHER_PRF = new Uint8Array(32).fill(7);
// The entropy of PRF_9 is pinned in wallet.test.ts from node:crypto's HKDF; its keys come from ripple-keypairs.
const ENTROPY_FOR_PRF_9 = Buffer.from("becf842045be976731b04171409c422a", "hex");
const keyForPrf9 = (algorithm: "ecdsa-secp256k1" | "ed25519") => Buffer.from(keypairs.deriveKeypair(keypairs.generateSeed({ entropy: ENTROPY_FOR_PRF_9, algorithm })).privateKey.slice(2), "hex");
const PUBLIC_KEY_FOR_PRF_9 = "03038B29B41244875BE8B04837485D3B68D41B138F36875ECA338FAD13400BEF79";

type Seen = { get: unknown[]; submit: unknown[]; prf: ArrayBufferLike[] };
/** `prf` may be a function of the 0-based `credentials.get` call number, to model the user picking another passkey later. */
const fakes = (prf: Uint8Array | undefined | ((call: number) => Uint8Array | undefined), extra: Partial<PasskeyAdapterOptions> = {}) => {
  const seen: Seen = { get: [], submit: [], prf: [] };
  // The authenticator's result is one buffer per credential, which `seen.prf` keeps so a test can look at it after the adapter is done.
  const credentialFor = (output: Uint8Array | undefined) => {
    const first = output?.slice().buffer;
    if (first) seen.prf.push(first);
    return {
      rawId: new Uint8Array([1, 2, 3]).buffer,
      getClientExtensionResults: () => (first ? { prf: { enabled: true, results: { first } } } : { prf: { enabled: false } }),
    };
  };
  const credentials = {
    get: async (options: unknown) => {
      const call = seen.get.length;
      seen.get.push(options);
      return credentialFor(typeof prf === "function" ? prf(call) : prf) as unknown as Credential;
    },
    create: async () => credentialFor(typeof prf === "function" ? prf(0) : prf) as unknown as Credential,
  };
  const client: RpcClient = {
    request: (method: string, params?: object) => {
      seen.submit.push({ method, params });
      return Effect.succeed({ engine_result: "tesSUCCESS", engine_result_message: "ok" });
    },
  };
  return { seen, adapter: new PasskeyAdapter({ network, client, credentials, ...extra }), credentials };
};

const payment = (account: string) =>
  ({
    TransactionType: "Payment",
    Account: account,
    Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
    Amount: "1000",
    Fee: "12",
    Sequence: 1,
    LastLedgerSequence: 100,
  }) as SubmittableTransaction;

describe("K02 availability", () => {
  const globals = globalThis as { PublicKeyCredential?: unknown };
  afterEach(() => delete globals.PublicKeyCredential);

  it.each([
    ["does not say whether it has PRF", true, undefined],
    ["says it has PRF", true, async () => ({ "extension:prf": true })],
    ["fails to answer getClientCapabilities", true, async () => Promise.reject(new Error("not implemented"))],
    ["reports no PRF", false, async () => ({ "extension:prf": false })],
  ])("a browser that %s → isAvailable %s", async (_, available, getClientCapabilities) => {
    if (getClientCapabilities) globals.PublicKeyCredential = { getClientCapabilities };
    expect(await fakes(PRF).adapter.isAvailable()).toBe(available);
  });
  it("no WebAuthn → isAvailable false, and connect and registerPasskey reject saying so", async () => {
    vi.stubGlobal("navigator", undefined);
    onTestFinished(() => void vi.unstubAllGlobals());
    const unused: RpcClient = { request: () => Effect.die(new Error("no request is expected")) };
    const adapter = new PasskeyAdapter({ network, client: unused });
    expect(await adapter.isAvailable()).toBe(false);
    await expect(adapter.connect()).rejects.toThrow(/WebAuthn is not available/);
    await expect(registerPasskey({ rp: { name: "xrp-dev" }, user: { id: new Uint8Array([1]), name: "a", displayName: "a" } })).rejects.toThrow(/WebAuthn is not available/);
  });
  it("without injected credentials, the browser's navigator.credentials is used", async () => {
    vi.stubGlobal("navigator", { credentials: fakes(PRF).credentials });
    onTestFinished(() => void vi.unstubAllGlobals());
    const unused: RpcClient = { request: () => Effect.die(new Error("no request is expected")) };
    expect((await new PasskeyAdapter({ network, client: unused }).connect()).address).toBe(ADDRESS_FOR_PRF_9);
  });
  it("a browser that answers null is a PasskeyError, for connect and for registerPasskey", async () => {
    const { adapter, credentials } = fakes(PRF);
    credentials.get = async () => null as unknown as Credential;
    credentials.create = async () => null as unknown as Credential;
    await expect(adapter.connect()).rejects.toBeInstanceOf(PasskeyError);
    await expect(registerPasskey({ rp: { name: "xrp-dev" }, user: { id: new Uint8Array([1]), name: "a", displayName: "a" }, credentials })).rejects.toThrow(/not created/);
  });
  it("a passkey that returns no PRF result → connect rejects naming PRF and stays disconnected", async () => {
    const { adapter } = fakes(undefined);
    await expect(adapter.connect()).rejects.toThrow(/PRF/);
    expect(await adapter.getAccount()).toBeNull();
  });
});

describe("K03 connect and sign", () => {
  it("derives the W-W06 address, asks for PRF with the fixed salt, signs verifiably and submits from the client", async () => {
    const { adapter, seen } = fakes(PRF);
    const account = await adapter.connect();
    expect(account.address).toBe(ADDRESS_FOR_PRF_9);
    const asked = seen.get[0] as { publicKey: { extensions: { prf: { eval: { first: Uint8Array } } }; userVerification: string } };
    expect(asked.publicKey.extensions.prf.eval.first).toEqual(new TextEncoder().encode("xrp-dev/prf/v1"));
    expect(asked.publicKey.userVerification).toBe("required");
    // An allowCredentials entry, even an empty one, would hide every passkey but that one.
    expect(asked.publicKey).not.toHaveProperty("allowCredentials");
    const signed = await adapter.sign(payment(account.address));
    expect(await Effect.runPromise(verifyTransaction(signed.tx_blob!))).toBe(true);
    const sent = await adapter.signAndSubmit(payment(account.address));
    expect(sent.engine_result).toBe("tesSUCCESS");
    expect(seen.submit).toEqual([{ method: "submit", params: { tx_blob: sent.tx_blob } }]);
  });
  it("fills tx_json and signature, and refuses object-form Flags instead of guessing", async () => {
    const { adapter } = fakes(PRF);
    const { address } = await adapter.connect();
    const signed = await adapter.sign({ ...payment(address), Flags: 0x00020000 });
    expect(signed.tx_json).toMatchObject({ Flags: 0x00020000, TxnSignature: signed.signature });
    await expect(adapter.sign({ ...payment(address), Flags: { tfPartialPayment: true } } as never)).rejects.toThrow(/Flags must be a number/);
  });
  it("wipes the PRF output of every ceremony: registration, connect, sign, and a passkey that is refused", async () => {
    const { adapter, credentials, seen } = fakes((call) => (call === 2 ? OTHER_PRF : PRF));
    await registerPasskey({ rp: { name: "xrp-dev" }, user: { id: new Uint8Array([1]), name: "a", displayName: "a" }, credentials });
    await adapter.connect();
    await adapter.signMessage("hello");
    await expect(adapter.signMessage("hello")).rejects.toThrow(/not the connected account/);
    expect(seen.prf.map((output) => new Uint8Array(output).every((b) => b === 0))).toEqual([true, true, true, true]);
  });
  it.each([
    ["secp256k1", keyForPrf9("ecdsa-secp256k1")],
    ["ed25519", keyForPrf9("ed25519")],
  ] as const)("%s: registration and connect leave no copy of the PRF output, the entropy or the key", async (algorithm, key) => {
    const { credentials } = fakes(PRF);
    const user = { id: new Uint8Array([1]), name: "a", displayName: "a" };
    for (const run of [() => registerPasskey({ rp: { name: "xrp-dev" }, user, credentials, algorithm }), () => fakes(PRF, { algorithm }).adapter.connect()]) {
      const { arrays, error } = await recordAllocations(run);
      expect(error).toBeUndefined();
      expect([ENTROPY_FOR_PRF_9, PRF, key].map((secret) => copiesOf(arrays, secret))).toEqual([0, 0, 0]);
    }
  });
  it("a derivation with salt and info opens the account another app derived", async () => {
    // solobank's frozen secp256k1 vector, pinned in wallet.test.ts: PRF = 0..31, salt = SHA-256(rpId), info per algorithm.
    const prf = Uint8Array.from({ length: 32 }, (_, i) => i);
    const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pjq.jp")));
    const { adapter } = fakes(prf, { derivation: { salt, info: new TextEncoder().encode("solobank-xrpl-secp256k1-v2") } });
    expect((await adapter.connect()).address).toBe("rJmi4wZtrYNnTKQVQ93DqPJsTXDJCoEm1C");
  });
});

describe("K04 disconnect forgets the key", () => {
  it("getAccount is null and sign fails", async () => {
    const { adapter } = fakes(PRF);
    const { address } = await adapter.connect();
    await adapter.disconnect();
    expect(await adapter.getAccount()).toBeNull();
    await expect(adapter.sign(payment(address))).rejects.toThrow(/not connected/);
  });
});

// Which transactions are refused is wallet-plain.test.ts's; here, that the adapter refuses before the prompt and the submit.
describe("refusals and autofill", () => {
  it.each([
    [{ TransactionType: "SetRegularKey" }, /署名しません/],
    [{ TransactionType: 5 }, /署名しません/],
    [{ Amount: "1.5" }, /integer string of drops/],
    [{ Destinatoin: "a misspelt field" }, /Destinatoin/],
  ])("never prompts or signs %o", async (extra, why) => {
    const { adapter, seen } = fakes(PRF);
    const { address } = await adapter.connect();
    await expect(adapter.sign({ ...payment(address), ...extra } as unknown as SubmittableTransaction)).rejects.toThrow(why);
    expect(seen.submit).toEqual([]);
    expect(seen.get).toHaveLength(1);
  });

  it("autofills a missing Fee, Sequence and LastLedgerSequence from the client before signing", async () => {
    const methods: string[] = [];
    const client: RpcClient = {
      request: (method: string) => {
        methods.push(method);
        const result = { fee: { open_ledger_fee: "10" }, drops: { open_ledger_fee: "10", base_fee: "10" }, ledger_current_index: 50, account_data: { Sequence: 7 } };
        return Effect.succeed(result);
      },
    };
    const adapter = new PasskeyAdapter({ network, client, credentials: fakes(PRF).credentials });
    const { address } = await adapter.connect();
    const { Fee, Sequence, LastLedgerSequence, ...bare } = payment(address);
    const signed = await adapter.sign(bare);
    const tx = await Effect.runPromise(decode(signed.tx_blob!));
    expect(tx).toMatchObject({ Fee: "10", Sequence: 7, LastLedgerSequence: 70 });
    expect(methods).toEqual(["fee", "account_info"]);
  });
});

describe("K05 driven by the real xrpl-connect WalletManager", () => {
  const manager = (adapter: WalletAdapter, net: "testnet" | "mainnet") => new WalletManager({ adapters: [adapter], network: net, logger: { level: "silent" } });

  it("connects on testnet without a networkMismatch, signs a message, signs and submits through the manager", async () => {
    const { adapter, seen } = fakes(PRF);
    const wm = manager(adapter, "testnet");
    const account = await wm.connect("xrp-dev-passkey");
    expect(account.network.id).toBe("testnet");
    // The manager refuses a method the adapter's capabilities do not list.
    expect((await wm.signMessage("hello")).signerAddress).toBe(account.address);
    const sent = await wm.signAndSubmit(payment(account.address) as never);
    expect(sent.engine_result).toBe("tesSUCCESS");
    expect(seen.submit).toHaveLength(1);
    await wm.disconnect();
  });

  it("asks a Xahau node for the fee of this very transaction", async () => {
    const asked: unknown[] = [];
    const client: RpcClient = {
      request: (method: string, params?: object) => {
        if (method === "fee") asked.push(params);
        return Effect.succeed({ drops: { open_ledger_fee: "10" }, ledger_current_index: 50, account_data: { Sequence: 7 } });
      },
    };
    const adapter = new PasskeyAdapter({ network, client, credentials: fakes(PRF).credentials, networkId: 21338, definitions: XAHAU_DEFINITIONS });
    const { address } = await adapter.connect();
    await adapter.sign({ TransactionType: "URITokenMint", Account: address, URI: "AB", Sequence: 1, LastLedgerSequence: 100 } as unknown as SubmittableTransaction);
    expect(asked).toEqual([{ tx_blob: expect.stringMatching(/^[0-9A-F]+$/) }]);
  });

  it("an XRPL networkId without definitions signs with the XRPL's tables and no NetworkID", async () => {
    const { adapter } = fakes(PRF, { networkId: 1 });
    const { address } = await adapter.connect();
    const signed = await adapter.sign(payment(address));
    expect((await Effect.runPromise(decode(signed.tx_blob!))).NetworkID).toBeUndefined();
  });

  it("a Xahau networkId signs with Xahau's codec tables", async () => {
    const { adapter } = fakes(PRF, { networkId: 21338, definitions: XAHAU_DEFINITIONS });
    const { address } = await adapter.connect();
    const signed = await adapter.sign({ TransactionType: "URITokenMint", Account: address, URI: "AB", Fee: "12", Sequence: 1, LastLedgerSequence: 100 } as unknown as SubmittableTransaction);
    expect(await Effect.runPromise(decode(signed.tx_blob!, XAHAU_DEFINITIONS))).toMatchObject({ TransactionType: "URITokenMint", NetworkID: 21338 });
  });

  it.each([
    ["Xahau definitions without a networkId", { definitions: XAHAU_DEFINITIONS }, /no `networkId`/],
    ["Xahau networkId without definitions", { networkId: 21338 }, /pass `definitions: XAHAU_DEFINITIONS`/],
    ["Xahau networkId with the XRPL's tables", { networkId: 21338, definitions: XRPL_DEFINITIONS }, /pass `definitions: XAHAU_DEFINITIONS`/],
    ["XRPL networkId with Xahau's tables", { networkId: 1, definitions: XAHAU_DEFINITIONS }, /omit `definitions`/],
  ])("refuses at construction, naming the fix: %s", (_, extra, fix) => {
    expect(() => fakes(PRF, extra)).toThrow(PasskeyError);
    expect(() => fakes(PRF, extra)).toThrow(fix);
  });

  it("a custom XRPL network (networkId above 1024, not Xahau's) signs with the XRPL's tables and carries its NetworkID", async () => {
    const { adapter } = fakes(PRF, { networkId: 65535, definitions: XRPL_DEFINITIONS });
    const { address } = await adapter.connect();
    const signed = await adapter.sign({ TransactionType: "AccountSet", Account: address, Fee: "12", Sequence: 1, LastLedgerSequence: 100 } as unknown as SubmittableTransaction);
    expect(await Effect.runPromise(decode(signed.tx_blob!, XRPL_DEFINITIONS))).toMatchObject({ TransactionType: "AccountSet", NetworkID: 65535 });
  });

  it("refuses another network before prompting the passkey; accepts a matching NetworkInfo", async () => {
    const { adapter, seen } = fakes(PRF);
    await expect(manager(adapter, "mainnet").connect("xrp-dev-passkey")).rejects.toThrow(/mainnet.*testnet/);
    expect(seen.get).toHaveLength(0);
    await expect(adapter.connect({ network: "nonesuch" as never })).rejects.toThrow(/nonesuch/);
    const wm = manager(adapter, "mainnet");
    expect((await wm.connect("xrp-dev-passkey", { network: { ...network, walletConnectId: "xrpl:1" } })).network.id).toBe("testnet");
  });
});

describe("page-load reconnect through the real WalletManager", () => {
  const quiet = { level: "silent" } as const;

  it.each([
    ["secp256k1", ADDRESS_FOR_PRF_9],
    ["ed25519", ED25519_ADDRESS_FOR_PRF_9],
  ] as const)("%s: restores without a prompt, then signs as the same account", async (algorithm, expected) => {
    const storage = new MemoryStorageAdapter();
    const first = fakes(PRF, { algorithm });
    const { address } = await new WalletManager({ adapters: [first.adapter], network: "testnet", storage, logger: quiet }).connect("xrp-dev-passkey");
    expect(address).toBe(expected);
    // A page reload: a new adapter and a new manager over the same storage.
    const second = fakes(PRF, { algorithm });
    const reloaded = new WalletManager({ adapters: [second.adapter], network: "testnet", storage, logger: quiet });
    expect((await reloaded.reconnect())?.address).toBe(address);
    expect(second.seen.get).toHaveLength(0);
    const signed = await reloaded.sign(payment(address) as never);
    expect(second.seen.get).toHaveLength(1);
    expect(second.seen.get[0]).toMatchObject({ publicKey: { allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }] } });
    expect(await Effect.runPromise(verifyTransaction(signed.tx_blob!))).toBe(true);
    expect((await Effect.runPromise(decode(signed.tx_blob!))).Account).toBe(address);
  });

  it("an adapter that derives another algorithm than the stored account does not restore, and never prompts", async () => {
    const storage = new MemoryStorageAdapter();
    await new WalletManager({ adapters: [fakes(PRF, { algorithm: "ed25519" }).adapter], network: "testnet", storage, logger: quiet }).connect("xrp-dev-passkey");
    const wrong = fakes(PRF);
    expect(await new WalletManager({ adapters: [wrong.adapter], network: "testnet", storage, logger: quiet }).reconnect()).toBeNull();
    expect(wrong.seen.get).toHaveLength(0);
    await expect(wrong.adapter.connect({ reconnect: true, address: "r", publicKey: "ED", credentialId: "AQID", algorithm: "ed25519" } as never)).rejects.toThrow(/ed25519.*secp256k1/);
  });

  it("an adapter with other derivation inputs than the stored account does not restore, and never prompts", async () => {
    const storage = new MemoryStorageAdapter();
    const foreign = { prfInput: new TextEncoder().encode("other-app") };
    const first = fakes(PRF, { derivation: foreign });
    const { address } = await new WalletManager({ adapters: [first.adapter], network: "testnet", storage, logger: quiet }).connect("xrp-dev-passkey");
    const stored = first.adapter.serializeReconnectOptions();
    const wrong = fakes(PRF);
    expect(await new WalletManager({ adapters: [wrong.adapter], network: "testnet", storage, logger: quiet }).reconnect()).toBeNull();
    expect(wrong.seen.get).toHaveLength(0);
    await expect(wrong.adapter.connect(stored as never)).rejects.toThrow(/derivation/);
    const same = fakes(PRF, { derivation: foreign });
    expect((await same.adapter.connect(stored as never)).address).toBe(address);
    expect(same.seen.get).toHaveLength(0);
  });

  it("keeps the options it was created with when the caller reuses the object", async () => {
    const opts: PasskeyAdapterOptions = { network: { ...network }, client: { request: () => Effect.die(new Error("no request is expected")) } };
    const adapter = new PasskeyAdapter(opts);
    opts.network = { id: "mainnet", name: "Mainnet", wss: "wss://xrplcluster.com" };
    expect((await adapter.getNetwork()).id).toBe("testnet");
  });

  it("a stored account without a derivation fingerprint (an older session) still restores", async () => {
    const { adapter } = fakes(PRF);
    const wallet = await Effect.runPromise(Wallet.fromPrf(PRF));
    const restored = await adapter.connect({ reconnect: true, address: wallet.address, publicKey: wallet.publicKey, credentialId: "AQID", algorithm: "secp256k1" } as never);
    expect(restored.address).toBe(ADDRESS_FOR_PRF_9);
  });

  it("a credentialId restricts connect's prompt to that passkey and refuses, without prompting, a stored account of another one", async () => {
    const { adapter, seen } = fakes(PRF, { credentialId: new Uint8Array([9]) });
    const wallet = await Effect.runPromise(Wallet.fromPrf(PRF));
    await expect(adapter.connect({ reconnect: true, address: wallet.address, publicKey: wallet.publicKey, credentialId: "AQID", algorithm: "secp256k1" } as never)).rejects.toThrow(/another passkey/);
    expect(seen.get).toHaveLength(0);
    await adapter.connect();
    expect(seen.get[0]).toMatchObject({ publicKey: { allowCredentials: [{ type: "public-key", id: new Uint8Array([9]) }] } });
    const same = fakes(PRF, { credentialId: new Uint8Array([1, 2, 3]) });
    expect((await same.adapter.connect({ reconnect: true, address: wallet.address, publicKey: wallet.publicKey, credentialId: "AQID", algorithm: "secp256k1" } as never)).address).toBe(ADDRESS_FOR_PRF_9);
  });

  it("a stored credential id that is not base64url is refused as a PasskeyError", async () => {
    const { adapter } = fakes(PRF);
    const wallet = await Effect.runPromise(Wallet.fromPrf(PRF));
    const error = await adapter.connect({ reconnect: true, address: wallet.address, publicKey: wallet.publicKey, credentialId: "!!!", algorithm: "secp256k1" } as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasskeyError);
    expect((error as PasskeyError).message).toMatch(/credential id is not valid/);
  });

  it("a restore with missing fields fails instead of prompting; a restore without the flag prompts as usual", async () => {
    const { adapter, seen } = fakes(PRF);
    await expect(adapter.connect({ reconnect: true } as never)).rejects.toThrow(/nothing to restore/);
    await expect(adapter.connect({ reconnect: true, address: "r", publicKey: "02" } as never)).rejects.toThrow(/nothing to restore/);
    // Restored, an empty id would restrict every later prompt to a passkey that does not exist.
    const emptyId = { reconnect: true, address: ADDRESS_FOR_PRF_9, publicKey: PUBLIC_KEY_FOR_PRF_9, credentialId: "", algorithm: "secp256k1" };
    await expect(adapter.connect(emptyId as never)).rejects.toThrow(/nothing to restore/);
    expect(seen.get).toHaveLength(0);
    expect((await adapter.connect()).address).toBe(ADDRESS_FOR_PRF_9);
    expect(seen.get).toHaveLength(1);
  });

  it("serializeReconnectOptions is empty until connected and again after disconnect", async () => {
    const { adapter } = fakes(PRF);
    expect(adapter.serializeReconnectOptions()).toBeUndefined();
    await adapter.connect();
    expect(adapter.serializeReconnectOptions()).toMatchObject({ reconnect: true, address: ADDRESS_FOR_PRF_9, credentialId: "AQID", algorithm: "secp256k1" });
    await adapter.disconnect();
    expect(adapter.serializeReconnectOptions()).toBeUndefined();
  });

  it("a stored public key that is not the stored address's key is refused at restore, and never prompts", async () => {
    const { adapter, seen } = fakes(PRF);
    const other = await Effect.runPromise(Wallet.fromPrf(OTHER_PRF));
    await expect(adapter.connect({ reconnect: true, address: ADDRESS_FOR_PRF_9, publicKey: other.publicKey, credentialId: "AQID", algorithm: "secp256k1" } as never)).rejects.toThrow(/not the address of the stored public key/);
    await expect(adapter.connect({ reconnect: true, address: ADDRESS_FOR_PRF_9, publicKey: "02", credentialId: "AQID", algorithm: "secp256k1" } as never)).rejects.toThrow(/not the address/);
    expect(await adapter.getAccount()).toBeNull();
    expect(seen.get).toHaveLength(0);
  });

  it("a tampered store with another address can never produce a signature for it", async () => {
    const { adapter, seen } = fakes(PRF);
    const other = await Effect.runPromise(Wallet.fromPrf(OTHER_PRF));
    const forged = await adapter.connect({ reconnect: true, address: other.address, publicKey: other.publicKey, credentialId: "AQID", algorithm: "secp256k1" } as never);
    await expect(adapter.sign(payment(forged.address))).rejects.toThrow(/not the connected account's passkey/);
    expect(seen.submit).toHaveLength(0);
  });

  it("signMessage reports the public key the signing wallet derived, not the stored text", async () => {
    const { adapter } = fakes(PRF);
    // The key of PRF_9 as a store might have lower-cased it.
    const stored = PUBLIC_KEY_FOR_PRF_9.toLowerCase();
    await adapter.connect({ reconnect: true, address: ADDRESS_FOR_PRF_9, publicKey: stored, credentialId: "AQID", algorithm: "secp256k1" } as never);
    expect((await adapter.signMessage("hello")).publicKey).toBe(PUBLIC_KEY_FOR_PRF_9);
  });
});

describe("registerPasskey", () => {
  /** Installs a PublicKeyCredential and returns the list of credentials it is told to drop. */
  const browser = (capabilities?: Record<string, boolean>) => {
    const signalled: unknown[] = [];
    (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential = {
      ...(capabilities ? { getClientCapabilities: async () => capabilities } : {}),
      signalUnknownCredential: async (o: unknown) => void signalled.push(o),
    };
    return signalled;
  };
  afterEach(() => delete (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential);

  /** `results` runs on every read, so a PRF buffer the adapter wipes is never seen by a later test. */
  const cred = (results: () => object) => ({ rawId: new Uint8Array([1, 2, 3]).buffer, getClientExtensionResults: results }) as unknown as Credential;
  const withPrf = cred(() => ({ prf: { enabled: true, results: { first: PRF.slice().buffer } } }));
  const enabledOnly = cred(() => ({ prf: { enabled: true } }));
  const none = cred(() => ({}));
  const user = { id: new Uint8Array([1]), name: "a", displayName: "a" };
  const rp = { id: "example.com", name: "xrp-dev" };
  const store = (created: Credential, asserted?: Credential) => {
    const calls = { create: 0, get: [] as unknown[] };
    return { calls, credentials: { create: async () => (calls.create++, created), get: async (o: unknown) => (calls.get.push(o), asserted ?? none) } };
  };

  it("a browser that reports no PRF support is refused before a passkey is created", async () => {
    const signalled = browser({ "extension:prf": false });
    const { calls, credentials } = store(withPrf);
    await expect(registerPasskey({ rp, user, credentials })).rejects.toThrow(/no PRF support/);
    expect(calls.create).toBe(0);
    expect(signalled).toEqual([]);
  });

  it("an authenticator that only reports `enabled` is asked once more for the new credential", async () => {
    const signalled = browser({ "extension:prf": true });
    const { calls, credentials } = store(enabledOnly, withPrf);
    const out = await registerPasskey({ rp, user, credentials });
    expect(out.account.address).toBe(ADDRESS_FOR_PRF_9);
    expect(calls.get).toHaveLength(1);
    expect(calls.get[0]).toMatchObject({ publicKey: { rpId: "example.com", allowCredentials: [{ id: new Uint8Array([1, 2, 3]) }] } });
    expect(signalled).toEqual([]);
  });

  it.each([
    ["no PRF at all, so no follow-up prompt", none, undefined, 0],
    ["`enabled` but no result on the follow-up", enabledOnly, none, 1],
  ])("%s: the OS is told to drop the passkey and registration fails", async (_, created, asserted, followUps) => {
    const signalled = browser();
    const { calls, credentials } = store(created, asserted);
    await expect(registerPasskey({ rp, user, credentials })).rejects.toThrow(/PRF/);
    expect(signalled).toEqual([{ rpId: "example.com", credentialId: "AQID" }]);
    expect(calls.get).toHaveLength(followUps);
  });

  it("without rp.id, the page's hostname names the passkey the OS is told to drop", async () => {
    const signalled = browser();
    vi.stubGlobal("location", { hostname: "example.com" });
    onTestFinished(() => void vi.unstubAllGlobals());
    await expect(registerPasskey({ rp: { name: "xrp-dev" }, user, credentials: store(none).credentials })).rejects.toThrow(/PRF/);
    expect(signalled).toEqual([{ rpId: "example.com", credentialId: "AQID" }]);
  });

  it("a dismissed follow-up prompt also drops the passkey, and the user's refusal is what is reported", async () => {
    const signalled = browser();
    const credentials = { create: async () => enabledOnly, get: async () => Promise.reject(Object.assign(new Error("x"), { name: "NotAllowedError" })) };
    await expect(registerPasskey({ rp, user, credentials })).rejects.toThrow(/dismissed/);
    expect(signalled).toEqual([{ rpId: "example.com", credentialId: "AQID" }]);
  });

  it("a dismissed create prompt is a PasskeyError, like a dismissed ceremony", async () => {
    browser();
    const credentials = { create: async () => Promise.reject(Object.assign(new Error("x"), { name: "NotAllowedError" })), get: async () => none };
    const error = await registerPasskey({ rp, user, credentials }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasskeyError);
    expect((error as Error).message).toMatch(/dismissed/);
  });

  it("create runs in the click's task at once where the browser cannot say whether it has PRF", async () => {
    browser();
    const { calls, credentials } = store(withPrf);
    const registering = registerPasskey({ rp, user, credentials });
    expect(calls.create).toBe(1);
    await registering;
  });

  it("create runs in the click's task once the PRF answer is known", async () => {
    browser({ "extension:prf": true });
    const { calls, credentials } = store(withPrf);
    await registerPasskey({ rp, user, credentials });
    const second = registerPasskey({ rp, user, credentials });
    expect(calls.create).toBe(2);
    await second;
  });

  it("the authenticator's own PRF view is zeroed after it is copied", async () => {
    browser();
    const view = PRF.slice();
    const created = cred(() => ({ prf: { enabled: true, results: { first: view } } }));
    await registerPasskey({ rp, user, credentials: store(created).credentials });
    expect(view.every((b) => b === 0)).toBe(true);
  });

  it.each([
    ["a secp256k1 (the default)", undefined, "secp256k1", ADDRESS_FOR_PRF_9],
    ["an ed25519", "ed25519", "ed25519", ED25519_ADDRESS_FOR_PRF_9],
  ] as const)("registers %s account whose backup Secret Numbers restore the same address", async (_, algorithm, expected, address) => {
    const asked: unknown[] = [];
    const credentials = { ...store(withPrf).credentials, create: async (o: unknown) => (asked.push(o), withPrf) };
    const out = await registerPasskey({ rp, user, credentials, ...(algorithm && { algorithm }) });
    expect(asked).toMatchObject([{ publicKey: { rp, user: { id: new Uint8Array([1]), name: "a", displayName: "a" } } }]);
    expect(out.account).toMatchObject({ address, algorithm: expected });
    expect((await Effect.runPromise(Wallet.fromSecretNumbers(out.account.secretNumbers, { algorithm: out.account.algorithm }))).address).toBe(address);
  });
});

describe("every signature is its own passkey ceremony", () => {
  it("sign, signAndSubmit and signMessage each prompt once, user-verified and restricted to the connected credential", async () => {
    const { adapter, seen } = fakes(PRF);
    const { address, publicKey } = await adapter.connect();
    expect(seen.get).toHaveLength(1);
    await adapter.sign(payment(address));
    expect(seen.get).toHaveLength(2);
    await adapter.signAndSubmit(payment(address));
    expect(seen.get).toHaveLength(3);
    expect(await adapter.signMessage("hello")).toMatchObject({ message: "hello", publicKey, signerAddress: address });
    expect(seen.get).toHaveLength(4);
    for (const asked of seen.get.slice(1))
      expect(asked).toMatchObject({ publicKey: { userVerification: "required", allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }] } });
  });

  it("signMessage signs bytes as they are and reports them as hex", async () => {
    const { adapter } = fakes(PRF);
    await adapter.connect();
    const out = await adapter.signMessage(Uint8Array.of(1, 2, 3));
    expect(out.message).toBe("010203");
    expect(keypairs.verify("010203", out.signature, out.publicKey)).toBe(true);
  });

  it("a different passkey's PRF is refused and nothing is signed or submitted", async () => {
    const { adapter, seen } = fakes((call) => (call === 0 ? PRF : OTHER_PRF));
    const { address } = await adapter.connect();
    await expect(adapter.sign(payment(address))).rejects.toThrow(/not the connected account's passkey/);
    await expect(adapter.signAndSubmit(payment(address))).rejects.toThrow(PasskeyError);
    await expect(adapter.signMessage("hello")).rejects.toThrow(PasskeyError);
    expect(seen.submit).toEqual([]);
  });

  it("a rejected derivation never leaves the adapter half-connected", async () => {
    const first = fakes((call) => (call === 1 ? new Uint8Array(16) : PRF));
    const account = await first.adapter.connect();
    await expect(first.adapter.connect()).rejects.toBeInstanceOf(WalletError);
    expect(await first.adapter.getAccount()).toEqual(account);
    expect((await first.adapter.sign(payment(account.address))).signerAddress).toBe(account.address);

    const fresh = fakes(new Uint8Array(16));
    await expect(fresh.adapter.connect()).rejects.toBeInstanceOf(WalletError);
    expect(await fresh.adapter.getAccount()).toBeNull();
    await expect(fresh.adapter.signMessage("x")).rejects.toThrow(/not connected/);
  });
});

describe("refusals cannot be bypassed through the adapter", () => {
  it("a getter whose value changes between reads is signed as what was read once", async () => {
    const { adapter } = fakes(PRF);
    const { address } = await adapter.connect();
    let reads = 0;
    const tx = payment(address);
    Object.defineProperty(tx, "TransactionType", { enumerable: true, get: () => (reads++ === 0 ? "Payment" : "SetRegularKey") });
    const signed = await adapter.sign(tx);
    expect((await Effect.runPromise(decode(signed.tx_blob!))).TransactionType).toBe("Payment");
  });
});

describe("account binding", () => {
  it("sets a missing Account to the connected address", async () => {
    const { adapter } = fakes(PRF);
    const { address } = await adapter.connect();
    const { Account, ...bare } = payment(address);
    const signed = await adapter.sign(bare as SubmittableTransaction);
    expect(signed.tx_json?.Account).toBe(address);
  });

  it("rejects another Account before any prompt", async () => {
    const { adapter, seen } = fakes(PRF);
    await adapter.connect();
    await expect(adapter.sign(payment("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"))).rejects.toThrow(/Account/);
    expect(seen.get).toHaveLength(1);
  });

  it("rejects a Delegate, and a message that is transaction signing data, before any prompt", async () => {
    const { adapter, seen } = fakes(PRF);
    const { address } = await adapter.connect();
    const delegated = { ...payment(address), Delegate: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe" } as unknown as SubmittableTransaction;
    await expect(adapter.sign(delegated)).rejects.toThrow(/Delegate/);
    await expect(adapter.signMessage("STX\0data")).rejects.toMatchObject({ _tag: "WalletError", reason: "bad_message" });
    expect(seen.get).toHaveLength(1);
  });
});

describe("signAndSubmit failures keep the hash", () => {
  const failing = (fail: (method: string) => Effect.Effect<unknown, ClientError>) => {
    const client: RpcClient = { request: (method: string) => fail(method) };
    return new PasskeyAdapter({ network, client, credentials: fakes(PRF).credentials });
  };

  it("a submit timeout carries the signed hash and blob and tells the caller to look it up", async () => {
    const adapter = failing(() => Effect.fail(new ClientError({ reason: "timeout", message: "timed out" })));
    const { address } = await adapter.connect();
    const error = await adapter.signAndSubmit(payment(address)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasskeyError);
    const { hash, tx_blob, message } = error as PasskeyError;
    expect(hash).toBe(await Effect.runPromise(hashTransaction(tx_blob!)));
    expect(message).toContain(hash!);
    expect(message).toMatch(/before signing again/);
  });

  it.each([
    ["temBAD_FEE", false],
    ["tefPAST_SEQ", true],
    ["telINSUF_FEE_P", true],
  ])("a %s answer throws and carries the hash; not final, it tells the caller to look the hash up first (%s)", async (engineResult, notFinal) => {
    const adapter = failing(() => Effect.succeed({ engine_result: engineResult, engine_result_message: "rejected" }));
    const { address } = await adapter.connect();
    const error = (await adapter.signAndSubmit(payment(address)).catch((e: unknown) => e)) as PasskeyError;
    expect(error).toBeInstanceOf(PasskeyError);
    expect(error.message).toContain(engineResult);
    expect(error.hash).toBe(await Effect.runPromise(hashTransaction(error.tx_blob!)));
    expect(/before signing again/.test(error.message)).toBe(notFinal);
  });
});

describe("K06 a WebAuthn call waits for the window's focus (Firefox refuses it without)", () => {
  const globals = globalThis as { window?: unknown; document?: unknown; PublicKeyCredential?: unknown };
  afterEach(() => {
    vi.useRealTimers();
    delete globals.window;
    delete globals.document;
    delete globals.PublicKeyCredential;
  });

  /** A window whose focus the test controls; `focus()` also fires the `focus` event the way a browser does. */
  const windowWithFocus = (initial: boolean) => {
    const win = new EventTarget();
    let has = initial;
    globals.window = win;
    globals.document = { hasFocus: () => has };
    // Settles once something waits for focus, so a test can look at the held call without sleeping.
    let resolve!: () => void;
    const waitedOn = new Promise<void>((r) => (resolve = r));
    const listen = win.addEventListener.bind(win);
    win.addEventListener = (type, listener, options) => {
      if (type === "focus") resolve();
      listen(type, listener, options);
    };
    return {
      waitedOn,
      lose: () => void (has = false),
      focus: () => {
        has = true;
        win.dispatchEvent(new Event("focus"));
      },
    };
  };
  it("runs the call in the same task while the window has focus, so Safari keeps the click's user activation", () => {
    windowWithFocus(true);
    let called = false;
    void focused(async () => void (called = true));
    expect(called).toBe(true);
  });

  it("runs the call at once where there is no document to ask", () => {
    let called = false;
    void focused(async () => void (called = true));
    expect(called).toBe(true);
  });

  it("holds the call until focus returns, as after a macOS passkey sheet closes", async () => {
    const win = windowWithFocus(false);
    let calls = 0;
    const pending = focused(async () => (calls++, "done"));
    await Promise.race([win.waitedOn, pending]);
    expect(calls).toBe(0);
    win.focus();
    expect(await pending).toBe("done");
    expect(calls).toBe(1);
  });

  it("calls anyway once the wait runs out, so the browser's own error is what the user sees", async () => {
    vi.useFakeTimers();
    windowWithFocus(false);
    let calls = 0;
    const pending = focused(async () => void calls++, 20);
    vi.advanceTimersByTime(20);
    await pending;
    expect(calls).toBe(1);
  });

  it("connect holds the passkey prompt until the window is focused", async () => {
    const win = windowWithFocus(false);
    const { adapter, seen } = fakes(PRF);
    const connecting = adapter.connect();
    await Promise.race([win.waitedOn, connecting]);
    expect(seen.get).toHaveLength(0);
    win.focus();
    await connecting;
    expect(seen.get).toHaveLength(1);
  });

  it("registerPasskey holds the PRF read that follows the creation until focus returns", async () => {
    const win = windowWithFocus(true);
    globals.PublicKeyCredential = { getClientCapabilities: async () => ({ "extension:prf": true }) };
    const rawId = new Uint8Array([1, 2, 3]).buffer;
    const created = { rawId, getClientExtensionResults: () => ({ prf: { enabled: true } }) } as unknown as Credential;
    const asserted = { rawId, getClientExtensionResults: () => ({ prf: { results: { first: PRF.slice().buffer } } }) } as unknown as Credential;
    let gets = 0;
    const credentials = {
      create: async () => {
        win.lose();
        return created;
      },
      get: async () => (gets++, asserted),
    };
    const registering = registerPasskey({ rp: { id: "example.com", name: "xrp-dev" }, user: { id: new Uint8Array([1]), name: "a", displayName: "a" }, credentials });
    await Promise.race([win.waitedOn, registering]);
    expect(gets).toBe(0);
    win.focus();
    await registering;
    expect(gets).toBe(1);
  });

  it("names the browser's reason when it refuses the call, so a refusal is not mistaken for a dismissed prompt", async () => {
    // A DOMException, as browsers throw it.
    const refusal = new DOMException("CredentialsContainer request is not allowed.", "NotAllowedError");
    const { adapter, credentials } = fakes(PRF);
    credentials.get = async () => Promise.reject(refusal);
    const error = (await adapter.connect().catch((e: unknown) => e)) as PasskeyError;
    expect(error).toBeInstanceOf(PasskeyError);
    expect(error.message).toMatch(/\(CredentialsContainer request is not allowed\.\)$/);
    expect(error.cause).toBe(refusal);
  });

  it("rethrows any other WebAuthn failure as it is, not as a dismissed prompt", async () => {
    const failure = new DOMException("The relying party ID is not a registrable domain suffix.", "SecurityError");
    const { adapter, credentials } = fakes(PRF);
    credentials.get = async () => Promise.reject(failure);
    expect(await adapter.connect().catch((e: unknown) => e)).toBe(failure);
  });

  it("keeps the plain message when the browser gave no reason", async () => {
    const { adapter, credentials } = fakes(PRF);
    credentials.get = async () => Promise.reject(Object.assign(new Error(""), { name: "NotAllowedError" }));
    const error = (await adapter.connect().catch((e: unknown) => e)) as PasskeyError;
    expect(error.message).toMatch(/dismissed/);
    expect(error.message).not.toMatch(/\(/);
  });
});
