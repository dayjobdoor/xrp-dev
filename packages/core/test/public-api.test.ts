import { Cause, Effect, Exit } from "effect";
import { encode as oracleEncode } from "ripple-binary-codec";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  AddressError,
  ClientError,
  CodecError,
  CryptoError,
  autofill,
  bytesToHex,
  classicToXAddress,
  createRpcClient,
  decode,
  decodeAccountId,
  ed25519,
  encode,
  encodeAccountId,
  encodeForSigning,
  hashTransaction,
  hexToBytes,
  isValidClassicAddress,
  publicKeyToAddress,
  secp256k1,
  signerMatchesAccount,
  submit,
  verifyTransaction,
  xAddressToClassic,
  type RpcClient,
  type TxJson,
} from "../src/index.js";
import * as fx from "../src/effect/index.js";
import { lift, liftTotal } from "../src/effect/lift.js";

const GENESIS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const privateKey = new Uint8Array(32).fill(7);
const signedPayment = (): TxJson => {
  const publicKey = "ED" + bytesToHex(ed25519.getPublicKey(privateKey));
  const tx: TxJson = {
    TransactionType: "Payment",
    Account: publicKeyToAddress(publicKey),
    Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
    Amount: "1000000",
    Fee: "12",
    Sequence: 7,
    SigningPubKey: publicKey,
  };
  return { ...tx, TxnSignature: bytesToHex(ed25519.sign(encodeForSigning(tx), privateKey)) };
};

describe("sync API: values come back, failures are thrown", () => {
  it("addresses: X-address round trip and validation, no await", () => {
    const x = classicToXAddress({ address: GENESIS, tag: 12345, test: false });
    expect(x).toBe("XVPcpSm47b1CZkf5AkKM9a84dQHe3mTAxgxfLw2qYoe7Boa");
    expect(xAddressToClassic(x)).toEqual({ classicAddress: GENESIS, tag: 12345, test: false });
    expect(isValidClassicAddress(GENESIS)).toBe(true);
    expect(isValidClassicAddress(GENESIS.slice(0, -1) + "x")).toBe(false);
    expect(encodeAccountId(decodeAccountId(GENESIS))).toBe(GENESIS);
  });

  it("codec: bytes equal ripple-binary-codec, round trip, and the transaction id is the hash of the blob", () => {
    const tx = signedPayment();
    const blob = encode(tx);
    expect(blob).toBe(oracleEncode(tx));
    expect(encode(decode(blob))).toBe(blob);
    expect(hashTransaction(blob)).toMatch(/^[0-9A-F]{64}$/);
    expect(hashTransaction(blob)).not.toBe(hashTransaction(encode({ ...tx, Sequence: 8 })));
  });

  it("signatures: a signed blob verifies and its key matches the account", () => {
    const blob = encode(signedPayment());
    expect(verifyTransaction(blob)).toBe(true);
    expect(signerMatchesAccount(blob)).toBe(true);
  });
});

const rejection = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

describe("client API: abort and timeout", () => {
  const reasonOf = async (p: Promise<unknown>) => ((await rejection(p)) as ClientError).reason;
  const abortAware = (seen: { aborted?: boolean }) =>
    ((_url: string, init: RequestInit) =>
      new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => {
          seen.aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        }),
      )) as unknown as typeof globalThis.fetch;

  it("aborting a request rejects with `aborted` and aborts the fetch", async () => {
    const seen: { aborted?: boolean } = {};
    const ac = new AbortController();
    const pending = createRpcClient({ url: "http://x/", fetch: abortAware(seen) }).request("ping", undefined, { signal: ac.signal });
    ac.abort();
    expect(await reasonOf(pending)).toBe("aborted");
    expect(seen.aborted).toBe(true);
  });

  it("a signal that is already aborted rejects with `aborted`", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await reasonOf(createRpcClient({ url: "http://x/", fetch: abortAware({}) }).request("ping", undefined, { signal: ac.signal }))).toBe("aborted");
  });

  it("a custom client is handed the signal, and it fires on abort and on timeout", async () => {
    const seen: AbortSignal[] = [];
    const slow: RpcClient = { request: ((_m: string, _p?: object, o?: { signal?: AbortSignal }) => (o?.signal && seen.push(o.signal), new Promise(() => {}))) as RpcClient["request"] };
    const ac = new AbortController();
    const pending = submit(slow, "AB", { signal: ac.signal });
    ac.abort();
    expect(await reasonOf(pending)).toBe("aborted");
    expect(seen[0]?.aborted).toBe(true);
    expect(await reasonOf(submit(slow, "AB", { timeoutMs: 20 }))).toBe("timeout");
    expect(seen[1]?.aborted).toBe(true);
  });

  it("timeoutMs bounds all the requests of an autofill together", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const answer = { drops: { open_ledger_fee: "10" }, ledger_current_index: 5, account_data: { Sequence: 1 } };
    const calls: string[] = [];
    let asked = () => {};
    const nextRequest = () => new Promise<void>((r) => (asked = r));
    const each40ms: RpcClient = {
      request: ((method: string) => (calls.push(method), asked(), new Promise((r) => setTimeout(() => r(answer), 40)))) as RpcClient["request"],
    };
    const first = nextRequest();
    const pending = reasonOf(autofill(each40ms, { Account: "rA", TransactionType: "Payment" }, { timeoutMs: 60 }));
    await first;
    const second = nextRequest();
    vi.advanceTimersByTime(40);
    await second;
    // 60 ms in all: the second request is 20 ms old, well inside a timeout that counted per request.
    vi.advanceTimersByTime(20);
    expect(await pending).toBe("timeout");
    expect(calls).toEqual(["fee", "account_info"]);
  });
});

describe("Effect adapters over the plain functions", () => {
  it("fail with the error class the plain function throws, and catchTag matches it", async () => {
    const failed = await Effect.runPromise(Effect.flip(fx.decodeAccountId("not an address")));
    expect(failed).toBeInstanceOf(AddressError);
    const recovered = fx.decodeAccountId("not an address").pipe(Effect.catchTag("AddressError", (e) => Effect.succeed(`caught ${e.reason}`)));
    expect(await Effect.runPromise(recovered)).toMatch(/^caught bad_/);
  });

  // The plain function's value, or the class and reason it throws; for the adapter, its value or failure the same way.
  type Outcome = { value: unknown } | { error: [string, unknown] };
  const failed = (e: unknown): Outcome => ({ error: [(e as Error).constructor.name, (e as { reason?: unknown }).reason] });
  const plainOutcome = (f: () => unknown): Outcome => {
    try {
      return { value: f() };
    } catch (e) {
      return failed(e);
    }
  };
  const effectOutcome = (e: Effect.Effect<unknown, unknown>) => Effect.runPromise(Effect.match(e, { onFailure: failed, onSuccess: (value): Outcome => ({ value }) }));
  const msg = new TextEncoder().encode("m");

  it.each<[string, () => unknown, () => Effect.Effect<unknown, unknown>]>([
    ["encode", () => encode(signedPayment()), () => fx.encode(signedPayment())],
    ["decode of a blob that is not hex", () => decode("zz"), () => fx.decode("zz")],
    ["hashTransaction", () => hashTransaction(encode(signedPayment())), () => fx.hashTransaction(encode(signedPayment()))],
    ["verifyTransaction", () => verifyTransaction(encode(signedPayment())), () => fx.verifyTransaction(encode(signedPayment()))],
    ["ed25519.sign", () => ed25519.sign(msg, privateKey), () => fx.ed25519.sign(msg, privateKey)],
    ["ed25519.getPublicKey of a short key", () => ed25519.getPublicKey(new Uint8Array(31)), () => fx.ed25519.getPublicKey(new Uint8Array(31))],
    ["secp256k1.sign with the zero key", () => secp256k1.sign(new Uint8Array(32), new Uint8Array(32)), () => fx.secp256k1.sign(new Uint8Array(32), new Uint8Array(32))],
    ["hexToBytes of non-hex", () => hexToBytes("zz"), () => fx.hexToBytes("zz")],
    ["publicKeyToAddress of a point that is not a key", () => publicKeyToAddress("04" + "11".repeat(32)), () => fx.publicKeyToAddress("04" + "11".repeat(32))],
  ])("%s: the adapter succeeds or fails like the plain function", async (_, plain, effect) => {
    expect(await effectOutcome(effect())).toEqual(plainOutcome(plain));
  });

  const exitOf = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromiseExit(e);

  it("lift: a known error is a typed failure, a throw that is not ours is a defect", async () => {
    const typed = await exitOf(lift(AddressError)(() => { throw new AddressError({ reason: "bad_key", message: "m" }); })());
    const buggy = await exitOf(lift(AddressError)(() => { throw new TypeError("boom"); })());
    expect(Exit.isFailure(typed) && Cause.hasFails(typed.cause) && !Cause.hasDies(typed.cause)).toBe(true);
    expect(Exit.isFailure(buggy) && Cause.hasDies(buggy.cause) && !Cause.hasFails(buggy.cause)).toBe(true);
  });

  it("lift: an error of another of our classes is a defect, so the declared error type is true", async () => {
    const wrongClass = await exitOf(lift(CodecError)(() => { throw new AddressError({ reason: "bad_key", message: "m" }); })());
    expect(Exit.isFailure(wrongClass) && Cause.hasDies(wrongClass.cause) && !Cause.hasFails(wrongClass.cause)).toBe(true);
  });

  it("liftTotal: a throw is a defect, never a failure", async () => {
    const exit = await exitOf(liftTotal(() => { throw new RangeError("boom"); })());
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause) && !Cause.hasFails(exit.cause)).toBe(true);
  });

  it("is lazy and re-evaluates: building the Effect does not call the function, running it twice calls it twice", async () => {
    let calls = 0;
    const effect = lift(CodecError)(() => ++calls)();
    expect(calls).toBe(0);
    expect([await Effect.runPromise(effect), await Effect.runPromise(effect)]).toEqual([1, 2]);
  });
});

describe("errors keep the cause", () => {
  it("an address failure from base58 has the CryptoError as its cause", () => {
    let thrown: unknown;
    try {
      decodeAccountId("0OIl");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AddressError);
    expect((thrown as AddressError).cause).toBeInstanceOf(CryptoError);
  });
});
