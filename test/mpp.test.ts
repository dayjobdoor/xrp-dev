// The `xrpl` charge of xrp-dev/mpp against draft-xrpl-charge-00 and against xrpl-mpp-sdk, the reference implementation. The
// SDK runs with the mppx and xrpl.js it was published for (0.9 and 4, installed under it), this package with mppx 0.23, so
// the two meet only on the wire. The ledger is test/fake-ledger.ts behind a real HTTP and WebSocket port.
// mppx 0.23 comes hoisted from packages/mpp: declaring it in the root manifest would fill the SDK's mppx peer
// (<0.10) with 0.23, and bun drops the 0.9 under it.
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { Challenge, Credential, Receipt } from "mppx";
import { Fetch } from "mppx/client";
import { Mppx, Store } from "mppx/server";
import { autofill, createRpcClient } from "xrp-dev/client";
import { decode, encode, encodeForSigning, hashTransaction } from "xrp-dev/codec";
import { bytesToHex, secp256k1, sha512Half } from "xrp-dev/crypto";
import { charge as clientCharge, PaymentPendingError, type ChargeParameters as ClientParameters } from "xrp-dev/mpp/client";
import { charge as serverCharge, didFor, invoiceIdFor, type ChargeParameters as ServerParameters } from "xrp-dev/mpp/server";
import { entropyToSeed, Wallet } from "xrp-dev/wallet";
import * as sdkClient from "xrpl-mpp-sdk/client";
import * as sdkServer from "xrpl-mpp-sdk/server";
import { createLedger, type FakeLedger } from "./fake-ledger.ts";

// ed25519: xrpl.js 4, under the SDK, reads a secp256k1 seed (`s...`) as an ed25519 key by default, another account.
const payerSeed = entropyToSeed(new Uint8Array(16).fill(1), "ed25519");
const payer = Wallet.fromSeed(payerSeed);
const stranger = Wallet.fromEntropy(new Uint8Array(16).fill(3));
const recipient = Wallet.fromEntropy(new Uint8Array(16).fill(2)).address;
const issuer = Wallet.fromEntropy(new Uint8Array(16).fill(4)).address;
const URL_ = "http://shop.test/paid";
const MPT = { mpt_issuance_id: "00000001".padEnd(48, "A") };
const XRP = 1_000_000n;

const stops: (() => void)[] = [];
afterEach(() => {
  setSystemTime();
  stops.splice(0).forEach((stop) => stop());
});
/** Stops the clock, so a slow machine does not eat into an expiry a test counts from now. */
const freezeClock = () => void setSystemTime(new Date());

/** The fake ledger behind a port: JSON-RPC over HTTP, and WebSocket for xrpl.js. */
const node = (extra: Parameters<typeof createLedger>[0] = {}) => {
  const ledger = createLedger({ [payer.address]: { balance: 100n * XRP }, [stranger.address]: { balance: 100n * XRP }, [recipient]: { balance: 50n * XRP }, ...extra });
  const server = Bun.serve({
    // Not the default wildcard address: another process may hold the same port on 127.0.0.1, and would answer instead.
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : ledger.jsonRpc(request)),
    websocket: {
      message: (ws, message) => {
        ws.send(ledger.answer(String(message)));
      },
    },
  });
  stops.push(() => server.stop(true));
  return {
    ledger,
    http: `http://127.0.0.1:${server.port}/`,
    ws: `ws://127.0.0.1:${server.port}/`,
    /** Resolves once no WebSocket is open; a socket left open makes it, and so the test, time out. The close frame arrives a moment after the client sent it. */
    socketsClosed: async () => {
      while (server.pendingWebSockets > 0) await Bun.sleep(1);
    },
  };
};

/** `ledger` over JSON-RPC behind another port, where `answer` may answer a request itself; `pass` hands it to the ledger. */
const relay = (ledger: FakeLedger, answer: (method: string, params: Record<string, unknown>, pass: () => Promise<Response>) => Response | Promise<Response>) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { method, params } = (await request.clone().json()) as { method: string; params?: Record<string, unknown>[] };
      return answer(method, params?.[0] ?? {}, () => ledger.jsonRpc(request));
    },
  });
  stops.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/`;
};

/** One paid route: mppx answers 402 with the challenge, or runs the handler and attaches the receipt. */
type Shop = (request: Request) => Promise<Response>;
const PAID = () => Response.json({ data: "paid" });

const ourShop = (rpcUrl: string, options: Partial<ServerParameters> = {}, amount = "1000000", expires?: string, methodDetails?: Record<string, unknown>) => {
  const method = serverCharge({ recipient, network: "testnet", rpcUrl, store: Store.memory(), pollInterval: 5, ...options });
  const mppx = Mppx.create({ methods: [method], secretKey: "k".repeat(32) });
  const shop: Shop = async (request) => {
    const result = await mppx.charge({ amount, ...(expires === undefined ? {} : { expires }), ...(methodDetails === undefined ? {} : { methodDetails }) })(request);
    return result.status === 402 ? result.challenge : result.withReceipt(PAID());
  };
  return { shop, method };
};

const sdkShop = (rpcUrl: string): Shop => {
  const method = sdkServer.charge({ recipient, network: "testnet", rpcUrl, store: sdkServer.Store.memory(), storeDurability: "process-local", pollInterval: 5 });
  const mppx = sdkServer.Mppx.create({ methods: [method], secretKey: "k".repeat(32) });
  return async (request) => {
    const result = await mppx.charge({ amount: "1000000", currency: "XRP", recipient })(request);
    return result.status === 402 ? result.challenge : result.withReceipt(PAID());
  };
};

// Bun's type of `fetch` adds `preconnect`, which mppx never calls.
const fetchOf = (shop: Shop) =>
  (async (input: string | URL | Request, init?: RequestInit) => shop(input instanceof Request ? new Request(input, init) : new Request(String(input), init))) as typeof fetch;

const ourBuyer = (shop: Shop, options: Partial<ClientParameters> & { rpcUrl: string }) =>
  Fetch.from({ fetch: fetchOf(shop), methods: [clientCharge({ wallet: payer, network: "testnet", ...options })] });

const sdkBuyer = (shop: Shop, rpcUrl: string, mode: "pull" | "push") =>
  sdkClient.Mppx.create({
    polyfill: false,
    fetch: fetchOf(shop),
    methods: [sdkClient.charge({ seed: payerSeed, network: "testnet", rpcUrl, mode })],
  }).fetch;

/** Runs a request that mppx answers with a 500, and takes the error mppx logs for it, which would bury an unexpected one. */
const logged500 = async <T>(request: () => Promise<T>) => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await request();
    expect(log.mock.calls).toEqual([["mppx: internal verification error", expect.any(Error)]]);
    return result;
  } finally {
    log.mockRestore();
  }
};

const problem = async (res: Response) => (await res.json()) as { type: string; detail: string };

/**
 * Runs a request whose payment may have been made, and checks each answer that says so: a 402 that offers no challenge, since a
 * client would pay one again. mppx logs the error once per time it took the credential: its client sends the same one three times.
 */
const undecided = async <T extends Response | Response[]>(request: () => Promise<T>, credentialsSent = 1) => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await request();
    const logged = ["mppx: internal verification error", expect.objectContaining({ name: "BroadcastOutcomeUnknownError" })];
    expect(log.mock.calls).toEqual(Array.from({ length: credentialsSent }, () => logged));
    for (const res of [result].flat().filter((r) => r.status !== 200)) {
      expect(res.status).toBe(402);
      expect(res.headers.get("WWW-Authenticate")).toBeNull();
      expect((await problem(res)).type).toBe("https://paymentauth.org/problems/payment-outcome-unknown");
    }
    return result;
  } finally {
    log.mockRestore();
  }
};

describe("xrpl charge interop with xrpl-mpp-sdk 0.1.0-beta.4", () => {
  it.each(["pull", "push"] as const)("an xrpl-mpp-sdk client pays this server (%s)", async (mode) => {
    const { ledger, http, ws } = node();
    const res = await sdkBuyer(ourShop(http).shop, ws, mode)(URL_);
    expect(res.status).toBe(200);
    const receipt = Receipt.fromResponse(res) as Receipt.Receipt & { txHash: string; ledgerIndex: number };
    expect(receipt).toMatchObject({ method: "xrpl", status: "success", reference: receipt.txHash });
    expect(ledger.txs.get(receipt.txHash)).toMatchObject({ ledger: receipt.ledgerIndex, result: "tesSUCCESS" });
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it.each(["pull", "push"] as const)("this client pays an xrpl-mpp-sdk server (%s)", async (mode) => {
    const { ledger, http, ws } = node();
    const res = await ourBuyer(sdkShop(ws), { rpcUrl: http, mode })(URL_);
    expect(res.status).toBe(200);
    expect((Receipt.fromResponse(res) as Receipt.Receipt & { txHash: string }).txHash).toMatch(/^[0-9A-F]{64}$/);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });
});

/** A hash credential for a payment already on the ledger; `delivered` defaults to its Amount. */
const hashCredential = async (shop: Shop, ledger: FakeLedger, payment: (challengeId: string) => { tx: Record<string, unknown>; age: number; delivered?: unknown }) => {
  const challenge = Challenge.fromResponse(await shop(new Request(URL_)));
  const { tx, age, delivered } = payment(challenge.id);
  const hash = "AB".repeat(32);
  ledger.record({ TransactionType: "Payment", Destination: recipient, Amount: "1000000", Flags: 0, ...tx }, hash, age, delivered);
  return Credential.serialize({ challenge, payload: { type: "hash", hash }, source: didFor("testnet", payer.address) });
};

/** A challenge from `shop`, answered with a Payment the test shapes, signed by `signer`. */
const answer = async (shop: Shop, http: string, shape: (tx: Record<string, unknown>, challenge: Challenge.Challenge) => void, signer: Pick<Wallet, "address" | "sign"> = payer, filled: (tx: Record<string, unknown>) => Record<string, unknown> = (tx) => tx) => {
  const challenge = Challenge.fromResponse(await shop(new Request(URL_)));
  const tx: Record<string, unknown> = { TransactionType: "Payment", Account: signer.address, Destination: recipient, Amount: "1000000", InvoiceID: invoiceIdFor(challenge.id) };
  shape(tx, challenge);
  const { tx_blob } = signer.sign(filled(await autofill(createRpcClient({ url: http }), tx)));
  return Credential.serialize({ challenge, payload: { type: "transaction", blob: tx_blob }, source: didFor("testnet", payer.address) });
};

const keep = () => {};
const blobOf = (credential: string) => (Credential.deserialize(credential).payload as { blob: string }).blob;
/** For `hashCredential`: the payer's own payment, bound to the challenge and validated `age` ledgers ago. */
const bound = (age = 0) => (challengeId: string) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(challengeId) }, age });
const paidWith = (shop: Shop, credential: string) => shop(new Request(URL_, { headers: { Authorization: credential } }));

describe("this server, draft-xrpl-charge-00 section 9", () => {
  it("refuses to challenge for a fraction of a drop, and takes a decimal amount of an issued currency", async () => {
    const { http } = node();
    await expect(ourShop(http, {}, "0.5").shop(new Request(URL_))).rejects.toThrow("whole number of drops");
    await expect(ourShop(http, { currency: MPT }, "0.5").shop(new Request(URL_))).rejects.toThrow("whole number of units");
    expect((await ourShop(http, { currency: { currency: "USD", issuer } }, "0.5").shop(new Request(URL_))).status).toBe(402);
  });

  it("refuses to challenge on a route with an invoiceId, which would bind one payment to several challenges", async () => {
    const { http } = node();
    await expect(ourShop(http, {}, "1000000", undefined, { invoiceId: "C0FFEE".padEnd(64, "0") }).shop(new Request(URL_))).rejects.toThrow("cannot set methodDetails.invoiceId");
  });

  it("names the order in the receipt, by the challenge's externalId", async () => {
    const { http } = node();
    const mppx = Mppx.create({ methods: [ourShop(http).method], secretKey: "k".repeat(32) });
    const shop: Shop = async (request) => {
      const result = await mppx.charge({ amount: "1000000", externalId: "order-1" })(request);
      return result.status === 402 ? result.challenge : result.withReceipt(PAID());
    };
    expect(Receipt.fromResponse(await paidWith(shop, await answer(shop, http, keep)))).toMatchObject({ externalId: "order-1" });
  });

  it.each([
    ["a recipient that is not an address", "https://rpc.example/", { recipient: "rNope" }, "not a classic address"],
    ["a node reached without TLS", "http://rpc.example/", {}, "allowInsecureTransport"],
  ])("throws at setup for %s", (_, rpcUrl, options, reason) => {
    expect(() => ourShop(rpcUrl, options)).toThrow(reason);
  });

  it.each([
    ["an https:// node", "https://rpc.example/", {}],
    ["a wss:// node", "wss://rpc.example/", {}],
    ["a plaintext node with allowInsecureTransport", "http://rpc.example/", { allowInsecureTransport: true }],
    ["the network's public node by default", "http://rpc.example/", { rpcUrl: undefined }],
  ])("challenges through %s", async (_, rpcUrl, options) => {
    expect((await ourShop(rpcUrl, options).shop(new Request(URL_))).status).toBe(402);
  });

  it("pays once for a credential presented twice", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    expect((await paidWith(shop, credential)).status).toBe(200);
    const again = await paidWith(shop, credential);
    expect(again.status).toBe(402);
    expect(ledger.submitted).toHaveLength(1);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  type Tx = Record<string, unknown>;
  it.each([
    ["an amount below the challenge's", "[AMOUNT_MISMATCH]", (tx: Tx) => void (tx.Amount = "999999"), payer, undefined, undefined],
    ["another destination", "[RECIPIENT_MISMATCH]", (tx: Tx) => void (tx.Destination = stranger.address), payer, undefined, undefined],
    ["the partial-payment flag", "[PARTIAL_PAYMENT]", (tx: Tx) => void (tx.Flags = 0x0002_0000), payer, undefined, undefined],
    ["another challenge's InvoiceID", "[INVOICE_ID_MISMATCH]", (tx: Tx) => void (tx.InvoiceID = invoiceIdFor("another")), payer, undefined, undefined],
    // The open ledger is 1001; 40 s are 10 ledgers, and the server allows 4 more for drift.
    ["a LastLedgerSequence one ledger past what expires allows", "[LAST_LEDGER_TOO_LATE]", (tx: Tx) => void (tx.LastLedgerSequence = 1016), payer, undefined, 40_000],
    ["another account than the credential's source", "[SOURCE_MISMATCH]", keep, stranger, undefined, undefined],
    ["a transaction that is not a Payment", "[NOT_A_PAYMENT]", (tx: Tx) => void (tx.TransactionType = "AccountSet"), payer, undefined, undefined],
    ["no DestinationTag where the challenge asks for one", "[TAG_MISMATCH]", keep, payer, { destinationTag: 7 }, undefined],
    ["no SourceTag where the challenge asks for one", "[TAG_MISMATCH]", keep, payer, { sourceTag: 7 }, undefined],
    // Up to 4 s, one ledger's close.
    ["a LastLedgerSequence on a challenge expiring within a ledger", "[CHALLENGE_TOO_SHORT]", (tx: Tx) => void (tx.LastLedgerSequence = 10), payer, undefined, 4_000],
  ])("refuses a blob with %s and never submits it", async (_, code, shape, signer, methodDetails, expiresInMs) => {
    freezeClock();
    const { ledger, http } = node();
    const { shop } = ourShop(http, {}, "1000000", expiresInMs === undefined ? undefined : new Date(Date.now() + expiresInMs).toISOString(), methodDetails);
    const res = await paidWith(shop, await answer(shop, http, shape, signer));
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).toContain(code);
    expect(ledger.submitted).toHaveLength(0);
  });

  it("takes a blob with the last LastLedgerSequence expires allows", async () => {
    freezeClock();
    const { http } = node();
    const { shop } = ourShop(http, {}, "1000000", new Date(Date.now() + 40_000).toISOString());
    expect((await paidWith(shop, await answer(shop, http, (tx) => void (tx.LastLedgerSequence = 1015)))).status).toBe(200);
  });

  it.each(["terPRE_SEQ", "telINSUF_FEE_P", "tefPAST_SEQ"])("waits for the validated result when the node first answers %s, which it may still apply or already applied", async (code) => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    ledger.load.provisional = code;
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("takes a tem answer as final and reports it in the draft's words", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    ledger.load.rejected = "temBAD_FEE";
    const res = await paidWith(shop, credential);
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).not.toContain("temBAD_FEE");
    expect(ledger.submitted).toHaveLength(1);
    expect(ledger.state.get(recipient)!.balance).toBe(50n * XRP);
  });

  it("fails the payment when the node refuses the submit request, and takes the same credential afterwards", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    ledger.load.refused = "invalidTransaction";
    const res = await paidWith(shop, credential);
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).toContain("the node refused the blob");
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it("settles a blob the payer had already submitted itself (tefALREADY) instead of having it pay again", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    await createRpcClient({ url: http }).request("submit", { tx_blob: blobOf(credential) });
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  /** Signs for the payer's account with a key that is not the account's. */
  const foreignKey = new Uint8Array(32).fill(5);
  const foreignSigner = {
    address: payer.address,
    sign: (tx: Record<string, unknown>) => {
      const unsigned = { ...tx, SigningPubKey: bytesToHex(secp256k1.getPublicKey(foreignKey)) };
      return { tx_blob: encode({ ...unsigned, TxnSignature: bytesToHex(secp256k1.sign(sha512Half(encodeForSigning(unsigned)), foreignKey)) }), hash: "" };
    },
  };
  it.each([
    // The node holds it (terPRE_SEQ) and never applies it.
    ["a Sequence ahead of the account's", () => {}, payer, (tx: Record<string, unknown>) => ({ ...tx, Sequence: 5 })],
    // The node drops it; the Ticket stays unused.
    ["an unused Ticket", (ledger: FakeLedger) => void ((ledger.state.get(payer.address)!.tickets = [7]), (ledger.load.rejected = "telINSUF_FEE_P")), payer, (tx: Record<string, unknown>) => ({ ...tx, Sequence: 0, TicketSequence: 7 })],
    // Spent in the open ledger only: the validated ledger past LastLedgerSequence still has it unused.
    ["a Sequence spent only in the open ledger", (ledger: FakeLedger) => void ((ledger.state.get(payer.address)!.sequence += 1), (ledger.load.rejected = "telINSUF_FEE_P")), payer, (tx: Record<string, unknown>) => tx],
    ["a key that is not the account's (tefBAD_AUTH)", () => {}, foreignSigner, (tx: Record<string, unknown>) => tx],
    // Deleted after it signed: the blob can never apply.
    ["an account the ledger no longer has", (ledger: FakeLedger) => void ledger.state.delete(payer.address), payer, (tx: Record<string, unknown>) => tx],
  ])("fails a blob past its LastLedgerSequence with %s", async (_, setUp, signer, filled) => {
    const { http, ledger } = node();
    // Under the test's own timeout: a server that took the blob for spent would wait for it this long.
    const { shop } = ourShop(http, { pollTimeout: 30_000 });
    const credential = await answer(shop, http, keep, signer, filled);
    setUp(ledger);
    ledger.load.autoClose = true;
    expect((await problem(await paidWith(shop, credential))).detail).toContain("passed the transaction's LastLedgerSequence");
  });

  it.each([
    ["while the payer's Sequence is spent", false],
    // A node without that ledger's history knows nothing either way.
    ["while the node cannot read the payer's account at that ledger", true],
  ])("does not take a lookup that misses past LastLedgerSequence for a failure %s", async (_, noHistory) => {
    const { ledger, http } = node();
    const lgrNotFound = () => Response.json({ result: { status: "error", error: "lgrNotFound", error_message: "ledgerNotFound" } });
    const rpcUrl = noHistory ? relay(ledger, (method, params, pass) => (method === "account_info" && typeof params.ledger_index === "number" ? lgrNotFound() : pass())) : http;
    const { shop } = ourShop(rpcUrl);
    const credential = await answer(shop, http, keep);
    const blob = blobOf(credential);
    // The ledger moves past LastLedgerSequence (autofill's 20 ahead) while the node's lookup cannot find the validated payment.
    ledger.load.autoClose = true;
    ledger.unseen.set(hashTransaction(blob), 40);
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  /** An ordinary payment, made outside MPP and validated, as the signed blob anyone can read off the ledger. */
  const paidOutside = async (ledger: FakeLedger, http: string, fields: Record<string, unknown> = {}) => {
    const { tx_blob } = payer.sign(await autofill(createRpcClient({ url: http }), { TransactionType: "Payment", Account: payer.address, Destination: recipient, Amount: "1000000", ...fields }));
    ledger.handle("submit", { tx_blob });
    ledger.handle("tx", { transaction: hashTransaction(tx_blob) });
    return tx_blob;
  };
  const presenting = async (shop: Shop, blob: string) =>
    paidWith(shop, Credential.serialize({ challenge: Challenge.fromResponse(await shop(new Request(URL_))), payload: { type: "transaction", blob }, source: didFor("testnet", payer.address) }));

  it("takes a blob without an InvoiceID, which its Sequence keeps from paying twice", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    expect((await paidWith(shop, await answer(shop, http, (tx) => void delete tx.InvoiceID))).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("does not take an earlier payment without an InvoiceID, whose blob anyone can read off the ledger", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const res = await presenting(shop, await paidOutside(ledger, http));
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).toContain("the blob was already submitted");
  });

  it("refuses a blob without an InvoiceID for another server's challenge with an explicit invoiceId", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const { challenge, ...credential } = Credential.deserialize(await answer(shop, http, (tx) => void delete tx.InvoiceID));
    const { id: _, ...unsigned } = challenge as Challenge.Challenge;
    const methodDetails = { ...(unsigned.request.methodDetails as object), invoiceId: "C0FFEE".padEnd(64, "0") };
    const explicit = Challenge.from({ ...unsigned, request: { ...unsigned.request, methodDetails }, secretKey: "k".repeat(32) });
    const res = await paidWith(shop, Credential.serialize({ ...credential, challenge: explicit }));
    expect((await problem(res)).detail).toContain("[UNBOUND_PAYMENT]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it("does not take a blob older than its record is kept, for another server's challenge with an explicit invoiceId", async () => {
    const { ledger, http } = node();
    const invoiceId = "C0FFEE".padEnd(64, "0");
    const { shop } = ourShop(http);
    const blob = await paidOutside(ledger, http, { InvoiceID: invoiceId });
    // As xrpl-mpp-sdk may issue it with the same secret key.
    const explicit = ({ id: _, ...challenge }: Challenge.Challenge) =>
      Challenge.from({ ...challenge, request: { ...challenge.request, methodDetails: { ...(challenge.request.methodDetails as object), invoiceId } }, secretKey: "k".repeat(32) });
    ledger.load.autoClose = true;
    // More ledgers than maxChallengeLifetime (300 s) holds at 4 s each.
    for (let i = 0; i < 100; i++) ledger.handle("ledger", { ledger_index: "validated" });
    ledger.load.autoClose = false;
    const challenge = explicit(Challenge.fromResponse(await shop(new Request(URL_))));
    const credential = Credential.serialize({ challenge, payload: { type: "transaction", blob }, source: didFor("testnet", payer.address) });
    // The second time the server knows the blob as its own submission; it is no younger for that.
    for (const _again of [1, 2]) expect((await problem(await paidWith(shop, credential))).detail).toContain("[PAYMENT_TOO_OLD]");
  });

  it("answers a credential sent again during its own wait as an answered challenge, not as a failed payment", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    ledger.load.busy = 10;
    const first = paidWith(shop, credential);
    while (ledger.submitted.length === 0) await Bun.sleep(1);
    const answers = await Promise.all([first, paidWith(shop, credential)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 402]);
    expect((await problem(answers.find((r) => r.status === 402)!)).type).toBe("https://paymentauth.org/problems/invalid-challenge");
  });

  it("answers another blob for a challenge already paid as an answered challenge, and does not submit it", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { pollTimeout: 30 });
    const paid = await answer(shop, http, keep);
    expect((await paidWith(shop, paid)).status).toBe(200);
    const { challenge } = Credential.deserialize(paid);
    // The payer's next Sequence, bound to the same challenge.
    const { tx_blob } = payer.sign(await autofill(createRpcClient({ url: http }), { TransactionType: "Payment", Account: payer.address, Destination: recipient, Amount: "1000000", InvoiceID: invoiceIdFor(challenge.id) }));
    const res = await paidWith(shop, Credential.serialize({ challenge, payload: { type: "transaction", blob: tx_blob }, source: didFor("testnet", payer.address) }));
    expect((await problem(res)).type).toBe("https://paymentauth.org/problems/invalid-challenge");
    expect(ledger.submitted).toHaveLength(1);
  });

  it.each([
    ["pull", "40 hex digits for a code of 3 characters", "0000000000000000000000005553440000000000"],
    ["push", "40 hex digits for a code of 3 characters", "0000000000000000000000005553440000000000"],
    ["pull", "3 characters that decode to hex", "<A>"],
    ["push", "3 characters that decode to hex", "<A>"],
  ] as const)("takes a %s payment in a currency configured as %s", async (mode, _, currency) => {
    const { ledger, http } = node({ [issuer]: { balance: 10n * XRP } });
    const { shop } = ourShop(http, { currency: { currency, issuer } }, "1");
    expect((await ourBuyer(shop, { rpcUrl: http, mode })(URL_)).status).toBe(200);
    expect(ledger.submitted).toHaveLength(1);
  });

  it("reads a node that answers in API version 2 (tx_json, DeliverMax)", async () => {
    const { ledger, http } = node();
    ledger.load.apiVersion = 2;
    const { shop } = ourShop(http);
    expect((await paidWith(shop, await answer(shop, http, keep))).status).toBe(200);
  });

  it("refuses a blob whose signature does not verify, before it is submitted", async () => {
    const { ledger, http } = node();
    const { shop, method } = ourShop(http);
    const signed = Credential.deserialize(await answer(shop, http, keep));
    const payload = signed.payload as { type: "transaction"; blob: string };
    const forged = { ...signed, payload: { type: "transaction" as const, blob: encode({ ...decode(payload.blob), Amount: "2000000" }) } };
    const res = await paidWith(shop, Credential.serialize(forged));
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).toContain("[INVALID_SIGNATURE]");
    expect(ledger.submitted).toHaveLength(0);
    // mppx's advisory pre-check (`validateCredential`) refuses it too.
    await expect(method.validate!({ credential: forged as never, request: signed.challenge.request as never })).rejects.toThrow("[INVALID_SIGNATURE]");
  });

  it("keeps asking a busy node about a blob it submitted, and settles", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    ledger.load.busy = 3;
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it.each([
    ["an issued currency's 3-character code in another case", { currency: "USD", issuer }, "1", { currency: "usd", issuer, value: "1" }],
    ["another MPT issuance", MPT, "5", { mpt_issuance_id: "00000002".padEnd(48, "A"), value: "5" }],
    ["less of the MPT", MPT, "5", { ...MPT, value: "4" }],
    ["another issuer's currency of the same code", { currency: "USD", issuer }, "1", { currency: "USD", issuer: stranger.address, value: "1" }],
    ["an issued currency for an MPT", MPT, "5", { currency: "USD", issuer, value: "5" }],
    ["an MPT for an issued currency", { currency: "USD", issuer }, "5", { ...MPT, value: "5" }],
  ])("refuses as a hash credential a payment of %s", async (_, currency, amount, paid) => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { currency }, amount);
    const credential = await hashCredential(shop, ledger, (id) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id), Amount: paid }, age: 0 }));
    expect((await problem(await paidWith(shop, credential))).detail).toContain("[AMOUNT_MISMATCH]");
  });

  const paidBody = { data: "paid" };
  const refused = (code: string) => ({ detail: expect.stringContaining(code) });
  // A challenge expiring in 60 s was issued 240 s ago (maxChallengeLifetime 300 s): 60 ledgers, at 4 s a ledger.
  const lateExpiry = () => new Date(Date.now() + 60_000).toISOString();
  it.each([
    ["the payer's own payment bound to the challenge", {}, undefined, bound(), paidBody],
    ["a payment validated after an older challenge was issued", {}, lateExpiry, bound(50), paidBody],
    // 60 ledgers and the 4 of slack back from the open ledger (1001): the oldest it takes.
    ["a payment validated at the earliest ledger an older challenge allows", {}, lateExpiry, bound(63), paidBody],
    // A tag the challenge does not ask for is no reason to refuse what was paid.
    ["a payment with a DestinationTag the challenge does not ask for", {}, undefined, (id: string) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id), DestinationTag: 7 }, age: 0 }), paidBody],
    ["an unbound payment with allowUnboundPushMode", { allowUnboundPushMode: true }, undefined, () => ({ tx: { Account: payer.address }, age: 0 }), paidBody],
    ["a third party's payment", {}, undefined, (id: string) => ({ tx: { Account: stranger.address, InvoiceID: invoiceIdFor(id) }, age: 0 }), refused("[SOURCE_MISMATCH]")],
    ["a payment with no InvoiceID", {}, undefined, () => ({ tx: { Account: payer.address }, age: 0 }), refused("[UNBOUND_PAYMENT]")],
    ["a payment validated before the challenge", {}, undefined, bound(500), refused("[PAYMENT_TOO_OLD]")],
    ["a payment validated before an older challenge", {}, lateExpiry, bound(80), refused("[PAYMENT_TOO_OLD]")],
  ])("answers a hash credential for %s", async (_, options, expires, payment, body) => {
    freezeClock();
    const { ledger, http } = node();
    const { shop } = ourShop(http, options, "1000000", expires?.());
    expect(await (await paidWith(shop, await hashCredential(shop, ledger, payment))).json()).toMatchObject(body);
  });

  // No ledger delivers less than Amount without tfPartialPayment; the server reads delivered_amount all the same.
  it("checks the amount the ledger says was delivered, not the transaction's Amount", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await hashCredential(shop, ledger, (id) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id) }, age: 0, delivered: "999999" }));
    expect((await problem(await paidWith(shop, credential))).detail).toContain("[AMOUNT_MISMATCH]");
  });

  it("refuses one transaction presented for a second challenge", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    expect((await paidWith(shop, await hashCredential(shop, ledger, bound()))).status).toBe(200);
    const second = await paidWith(shop, await hashCredential(shop, ledger, bound()));
    const { type, detail } = await problem(second);
    expect(type).toBe("https://paymentauth.org/problems/verification-failed");
    expect(detail).toContain("[REPLAY_DETECTED]");
  });

  const unbound = () => ({ tx: { Account: payer.address }, age: 0 });

  it("keeps an unbound payment used after two challenges raced for it", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { allowUnboundPushMode: true });
    const [first, second, third] = [await hashCredential(shop, ledger, unbound), await hashCredential(shop, ledger, unbound), await hashCredential(shop, ledger, unbound)];
    // Both are still asking the node when the other starts, so the loser fails on the transaction's claim.
    ledger.load.busy = 2;
    const raced = await Promise.all([paidWith(shop, first), paidWith(shop, second)]);
    expect(raced.map((r) => r.status).sort()).toEqual([200, 402]);
    expect((await problem(await paidWith(shop, third))).detail).toContain("[REPLAY_DETECTED]");
  });

  it("keeps an unbound payment used after the challenge it paid has expired", async () => {
    freezeClock();
    const { ledger, http } = node();
    const store = Store.memory();
    const { shop } = ourShop(http, { allowUnboundPushMode: true, store }, "1000000", new Date(Date.now() + 10_000).toISOString());
    expect((await paidWith(shop, await hashCredential(shop, ledger, unbound))).status).toBe(200);
    // Past the challenge's 10 s and maxChallengeLifetime (300 s), within the 4 ledgers (16 s) of slack in which a challenge
    // issued meanwhile could still date the payment.
    setSystemTime(new Date(Date.now() + 315_000));
    const { shop: later } = ourShop(http, { allowUnboundPushMode: true, store });
    expect((await problem(await paidWith(later, await hashCredential(later, ledger, unbound)))).detail).toContain("[REPLAY_DETECTED]");
  });

  it("takes the payer's hash while a stranger presents the same hash for another challenge", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const strangers = Credential.deserialize(await hashCredential(shop, ledger, bound()));
    const payers = await hashCredential(shop, ledger, bound());
    // The stranger's verification is still asking the node when the payer's starts.
    ledger.load.busy = 1;
    const [strange, paid] = await Promise.all([paidWith(shop, Credential.serialize(strangers)), paidWith(shop, payers)]);
    expect((await problem(strange)).detail).toMatch(/\[(INVOICE_ID_MISMATCH|REPLAY_DETECTED)\]/);
    expect(paid.status).toBe(200);
  });

  it.each([
    ["the server's node does not know the transaction", undefined],
    ["the challenge's expires is beyond maxChallengeLifetime", 600_000],
  ])("does not have a push client pay again when %s", async (_, expiresInMs) => {
    const payers = node();
    const servers = expiresInMs === undefined ? node() : payers;
    const { shop } = ourShop(servers.http, {}, "1000000", expiresInMs === undefined ? undefined : new Date(Date.now() + expiresInMs).toISOString());
    expect((await undecided(() => ourBuyer(shop, { rpcUrl: payers.http, mode: "push" })(URL_), 3)).status).toBe(402);
    expect(payers.ledger.submitted).toHaveLength(1);
  });

  it("names the payment when a push client loses the node's answer to its submit", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const lossy = relay(ledger, async (method, _, pass) => (method === "submit" ? (await pass(), new Response("bad gateway", { status: 502 })) : pass()));
    const lost = await ourBuyer(shop, { rpcUrl: lossy, mode: "push" })(URL_).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(PaymentPendingError);
    const [hash] = [...ledger.txs.keys()];
    expect(lost).toMatchObject({ hash, message: expect.stringContaining(hash!) });
  });

  it("does not call a push payment pending when the node refused its submit", async () => {
    const { ledger, http } = node();
    ledger.load.refused = "invalidTransaction";
    const refusal = await ourBuyer(ourShop(http).shop, { rpcUrl: http, mode: "push" })(URL_).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(PaymentPendingError);
    expect(ledger.txs.size).toBe(0);
  });

  it("asks again about a hash the node does not know yet, gives up after three misses, and takes it once the node has it", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await hashCredential(shop, ledger, bound());
    ledger.unseen.set("AB".repeat(32), 3);
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
    ledger.unseen.set("AB".repeat(32), 2);
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it.each([
    ["a dearer one", { amount: "1000000" }, "[AMOUNT_MISMATCH]"],
    ["one paying another recipient", { amount: "1", recipient: stranger.address }, "recipient is not this route's"],
    ["one charging another currency", { amount: "1", currency: JSON.stringify({ currency: "USD", issuer }) }, "currency is not this route's"],
    ["one asking for a DestinationTag", { amount: "1", methodDetails: { destinationTag: 7 } }, "destinationTag is not this route's"],
    ["one asking for a SourceTag", { amount: "1", methodDetails: { sourceTag: 7 } }, "sourceTag is not this route's"],
  ])("refuses a challenge issued for a cheaper route when broadcast is called directly for %s", async (_, route, reason) => {
    const { ledger, http } = node();
    const cheap = ourShop(http, {}, "1");
    const credential = Credential.deserialize(await answer(cheap.shop, http, (tx) => (tx.Amount = "1")));
    // Called the way a script would, outside mppx's HTTP flow and its types: that is the path this check guards. The
    // same credential validated for the cheaper route first must not carry that answer over.
    await cheap.method.validate!({ credential: credential as never, request: { amount: "1" } as never });
    await expect(cheap.method.broadcast!({ credential: credential as never, request: route as never })).rejects.toThrow(reason);
    expect(ledger.submitted).toHaveLength(0);
  });

  it("refuses at broadcast a hash whose challenge expired after the same credential was validated", async () => {
    const { ledger, http } = node();
    const expires = Date.now() + 60_000;
    const { shop, method } = ourShop(http, {}, "1000000", new Date(expires).toISOString());
    const credential = Credential.deserialize(await hashCredential(shop, ledger, bound()));
    const context = { credential: credential as never, request: credential.challenge.request as never };
    await method.validate!(context);
    setSystemTime(expires + 1);
    await expect(method.broadcast!(context)).rejects.toThrow("expired");
  });

  it("waits until the payment is buried under minLedgerConfirmations validated ledgers", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { minLedgerConfirmations: 3, pollTimeout: 30 });
    // One ledger ago: the second confirmation of three.
    const credential = await hashCredential(shop, ledger, bound(1));
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
    ledger.load.autoClose = true;
    freezeClock();
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it("does not take a payment its node has not validated", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { pollTimeout: 30 });
    // Far ahead of the validated ledger: each lookup closes only one more.
    const credential = await hashCredential(shop, ledger, bound(-100));
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
  });

  it("takes a payment at its last required confirmation without waiting for another ledger", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { minLedgerConfirmations: 3, pollTimeout: 30 });
    const credential = await hashCredential(shop, ledger, bound(2));
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it("reports a ledger failure in the draft's words, never the raw result", async () => {
    const { http } = node({ [payer.address]: { balance: XRP + XRP / 2n } });
    const res = await ourBuyer(ourShop(http).shop, { rpcUrl: http })(URL_);
    const { detail, type } = await problem(res);
    expect(type).toBe("https://paymentauth.org/problems/verification-failed");
    expect(detail).toContain("[INSUFFICIENT_BALANCE]");
    expect(detail).not.toMatch(/tec|tes|tef/);
  });

  it("reports an XRP payment the recipient refused (tecNO_PERMISSION) as refused, not as undecided", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await hashCredential(shop, ledger, bound());
    ledger.txs.get("AB".repeat(32))!.result = "tecNO_PERMISSION";
    expect((await problem(await paidWith(shop, credential))).detail).toContain("[DESTINATION_PERMISSION_DENIED]");
  });
});

describe("this server, against failures around settlement", () => {
  it("refuses to settle through a node on another network than its own, before anything is claimed or sent", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { network: "mainnet" });
    const credential = await answer(shop, http, keep);
    expect((await logged500(() => paidWith(shop, credential))).status).toBe(500);
    expect(ledger.submitted).toHaveLength(0);
    ledger.load.networkId = 0;
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it("frees the challenge when the store fails on the transaction's claim, so the credential can be sent again", async () => {
    const { ledger, http } = node();
    const memory = Store.memory();
    let down = true;
    const store: Store.AtomicStore = {
      ...memory,
      update: (key, change) => {
        if (down && key.includes(":tx:")) {
          down = false;
          return Promise.reject(new Error("store unavailable"));
        }
        return memory.update(key, change);
      },
    };
    const { shop } = ourShop(http, { store });
    const credential = await answer(shop, http, keep);
    expect((await logged500(() => paidWith(shop, credential))).status).toBe(500);
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.submitted).toHaveLength(1);
  });

  it.each([":challenge:", ":tx:"])("takes a paid hash again after the store wrote its %s claim but lost the answer", async (lost) => {
    const { ledger, http } = node();
    const memory = Store.memory();
    let down = true;
    const store: Store.AtomicStore = {
      ...memory,
      update: async (key, change) => {
        const result = await memory.update(key, change);
        if (!down || !key.includes(lost)) return result;
        down = false;
        throw new Error("store answer lost");
      },
    };
    const { shop } = ourShop(http, { store });
    const credential = await hashCredential(shop, ledger, bound());
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect((await paidWith(shop, credential)).status).toBe(402);
  });

  it.each([
    ["pull", "fails"],
    ["push", "fails"],
    ["pull", "tries again"],
  ])("serves a %s payment, and only once, when the store recorded it as paid, lost the answer and %s", async (mode, then) => {
    const { ledger, http } = node();
    const memory = Store.memory();
    let txWrites = 0;
    const store: Store.AtomicStore = {
      ...memory,
      // The second write of the transaction's record marks it paid (the first is its claim).
      update: async (key, change) => {
        const result = await memory.update(key, change);
        if (!key.includes(":tx:") || ++txWrites !== 2) return result;
        if (then === "tries again") return memory.update(key, change);
        throw new Error("store answer lost");
      },
    };
    const { shop } = ourShop(http, { store });
    const credential =
      mode === "pull" ? await answer(shop, http, keep) : await hashCredential(shop, ledger, bound());
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect((await paidWith(shop, credential)).status).toBe(402);
  });

  it("does not take another request's record of the payment for its own when the store loses its answer", async () => {
    const { ledger, http } = node();
    const memory = Store.memory();
    let txWrites = 0;
    const store: Store.AtomicStore = {
      ...memory,
      // The claim, then the two confirmations below: the first is written, the second finds it and its answer is lost.
      update: async (key, change) => {
        const result = await memory.update(key, change);
        if (key.includes(":tx:") && ++txWrites === 3) throw new Error("store answer lost");
        return result;
      },
    };
    const { shop } = ourShop(http, { store, pollTimeout: 30 });
    const credential = await answer(shop, http, keep);
    ledger.unseen.set(hashTransaction(blobOf(credential)), 1_000);
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
    ledger.unseen.clear();
    // Both wait for the ledger's answer to the one submitted blob; only one of them may serve it.
    const answers = await undecided(() => Promise.all([paidWith(shop, credential), paidWith(shop, credential)]));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 402]);
  });

  it.each(["pull", "push"] as const)("tells mppx which %s payment is undecided, so its client can send the same credential again", async (mode) => {
    const { ledger, http } = node();
    const { method, shop } = ourShop(http, { pollTimeout: 30 });
    const credential = Credential.deserialize(mode === "pull" ? await answer(shop, http, keep) : await hashCredential(shop, ledger, bound()));
    const hash = mode === "pull" ? hashTransaction((credential.payload as { blob: string }).blob) : "AB".repeat(32);
    ledger.unseen.set(hash, 1_000);
    // The second time a blob reaches the ledger through the record of the first.
    for (const _again of [1, 2]) {
      await expect(method.broadcast!({ credential: credential as never, request: credential.challenge.request as never })).rejects.toMatchObject({
        name: "BroadcastOutcomeUnknownError",
        transactionHash: `0x${hash}`,
      });
    }
  });

  it("does not refuse a blob whose submit lost its answer, which may settle, and settles it when the same credential comes again", async () => {
    const { ledger, http } = node();
    let lost = false;
    const lossy = relay(ledger, async (method, _, pass) => {
      if (method !== "submit" || lost) return pass();
      lost = true;
      await pass();
      return new Response("bad gateway", { status: 502 });
    });
    const { shop } = ourShop(lossy);
    const credential = await answer(shop, http, keep);
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.submitted).toHaveLength(1);
  });

  it("closes its WebSocket to the node after a verification", async () => {
    const { http, ws, socketsClosed } = node();
    const { shop } = ourShop(ws);
    expect((await paidWith(shop, await answer(shop, http, keep))).status).toBe(200);
    await socketsClosed();
  });

  it("records the submission before the broadcast: a store failing there sends nothing, and the credential is sent again", async () => {
    const { ledger, http } = node();
    const memory = Store.memory();
    let challengeWrites = 0;
    const store: Store.AtomicStore = {
      ...memory,
      // The second write of the challenge's record is the submission marker (the first is its claim).
      update: (key, change) => (key.includes(":challenge:") && ++challengeWrites === 2 ? Promise.reject(new Error("store unavailable")) : memory.update(key, change)),
    };
    const { shop } = ourShop(http, { store });
    const credential = await answer(shop, http, keep);
    expect((await logged500(() => paidWith(shop, credential))).status).toBe(500);
    expect(ledger.submitted).toHaveLength(0);
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.submitted).toHaveLength(1);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("sends no payment while the network validates nothing, and settles the same credential once it does again", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, keep);
    ledger.load.halted = true;
    expect((await logged500(() => paidWith(shop, credential))).status).toBe(500);
    expect(ledger.submitted).toHaveLength(0);
    ledger.load.halted = false;
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it("refuses a blob without LastLedgerSequence before it is submitted", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const res = await paidWith(shop, await answer(shop, http, keep, payer, ({ LastLedgerSequence: _, ...tx }) => tx));
    expect((await problem(res)).detail).toContain("[LAST_LEDGER_REQUIRED]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it("settles a submitted blob whose wait ran out when the same credential comes again, and only once", async () => {
    const { ledger, http } = node();
    // A window longer than maxChallengeLifetime: a blob is dated by its first submission, not by expires.
    const { shop } = ourShop(http, { pollTimeout: 30 }, "1000000", new Date(Date.now() + 600_000).toISOString());
    const credential = await answer(shop, http, keep);
    const blob = blobOf(credential);
    ledger.unseen.set(hashTransaction(blob), 1_000);
    expect((await undecided(() => paidWith(shop, credential))).status).toBe(402);
    ledger.unseen.clear();
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect((await paidWith(shop, credential)).status).toBe(402);
    expect(ledger.submitted).toHaveLength(1);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("does not have the client pay again when the wait for its submitted blob runs out", async () => {
    const { ledger, http } = node();
    ledger.load.busy = 1_000_000;
    const res = await undecided(() => ourBuyer(ourShop(http, { pollTimeout: 200, pollInterval: 50 }).shop, { rpcUrl: http })(URL_), 3);
    expect(res.status).toBe(402);
    expect(ledger.submitted).toHaveLength(1);
    // One look at the ledger per pollInterval however fast the node answers: 200 ms hold 5 at most, for each of the 3 waits.
    expect(1_000_000 - ledger.load.busy).toBeLessThanOrEqual(3 * 5);
  });
});

describe("this client", () => {
  it("refuses a testnet challenge through a node that does not say which network it is on", async () => {
    const { ledger, http } = node();
    ledger.load.networkId = undefined;
    await expect(ourBuyer(ourShop(http).shop, { rpcUrl: http })(URL_)).rejects.toThrow("[CHALLENGE_REJECTED]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it.each([
    ["a challenge for another network than the pinned one", { network: "mainnet" as const }, {}],
    ["an amount above maxAmount", {}, { maxAmount: "999999" }],
    ["an unexpected recipient", {}, { expectedRecipient: [stranger.address] }],
    ["a currency it does not allow", {}, { allowedCurrencies: ["RLUSD"] }],
    ["a node on another network than the challenge's", { network: "mainnet" as const }, { network: "mainnet" as const }],
    // A typo must not lift the cap.
    ["any amount under a maxAmount that is not a decimal", {}, { maxAmount: "1,000,000" }],
  ])("refuses %s before it signs", async (_, server, client) => {
    const { ledger, http } = node();
    const buy = ourBuyer(ourShop(http, server).shop, { rpcUrl: http, ...client });
    await expect(buy(URL_)).rejects.toThrow("[CHALLENGE_REJECTED]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it.each([
    ["at maxAmount", {}, { maxAmount: "1000000" }, 1],
    ["to the expected recipient", {}, { expectedRecipient: recipient }, 1],
    ["in an allowed currency", {}, { allowedCurrencies: ["XRP"] }, 1],
    ["on the challenge's network when none is pinned", {}, { network: undefined }, 1],
    // rippled leaves network_id out on mainnet.
    ["on mainnet through a node that leaves network_id out", { network: "mainnet" as const }, { network: "mainnet" as const }, undefined],
  ])("pays a challenge %s", async (_, server, client, networkId) => {
    const { ledger, http } = node();
    ledger.load.networkId = networkId;
    expect((await ourBuyer(ourShop(http, server).shop, { rpcUrl: http, ...client })(URL_)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("closes its WebSocket to the node once it has paid", async () => {
    const { http, ws, socketsClosed } = node();
    expect((await ourBuyer(ourShop(http).shop, { rpcUrl: ws, mode: "push" })(URL_)).status).toBe(200);
    await socketsClosed();
  });

  it("pays a challenge without methodDetails on the pinned network", async () => {
    const { http } = node();
    const request = { amount: "1000000", currency: "XRP", recipient };
    const method = clientCharge({ wallet: payer, network: "testnet", rpcUrl: http });
    const expires = new Date(Date.now() + 60_000).toISOString();
    const challenge = Challenge.from({ realm: "shop.test", method: "xrpl", intent: "charge", request, expires, secretKey: "k".repeat(32) }, { methods: [method] });
    const credential = await method.createCredential({ challenge, context: {} });
    expect(decode(blobOf(credential))).toMatchObject({ Account: payer.address, Destination: recipient, Amount: "1000000", InvoiceID: invoiceIdFor(challenge.id) });
  });

  const expiringIn = (ms: number) => new Date(Date.now() + ms).toISOString();

  it.each([
    ["pull", 4_000],
    ["push", 8_000],
  ] as const)("refuses in %s mode, before signing, a challenge expiring within %i ms", async (mode, ms) => {
    freezeClock();
    const { ledger, http } = node();
    await expect(ourBuyer(ourShop(http, {}, "1000000", expiringIn(ms)).shop, { rpcUrl: http, mode })(URL_)).rejects.toThrow("[CHALLENGE_REJECTED]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it("does not submit a push payment when signing used up the time before expires", async () => {
    freezeClock();
    const { ledger, http } = node();
    const slowSigner = {
      address: payer.address,
      sign: (tx: Parameters<Wallet["sign"]>[0]) => {
        setSystemTime(new Date(Date.now() + 4_000));
        return payer.sign(tx);
      },
    };
    const buy = ourBuyer(ourShop(http, {}, "1000000", expiringIn(8_001)).shop, { rpcUrl: http, mode: "push", wallet: slowSigner });
    await expect(buy(URL_)).rejects.toThrow("[CHALLENGE_REJECTED]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it.each([
    // Just above what each mode needs: one ledger of 4 s, and two more to push.
    ["pull", 4_001],
    ["push", 8_001],
  ] as const)("pays in %s mode a challenge expiring in %i ms", async (mode, ms) => {
    freezeClock();
    const { ledger, http } = node();
    expect((await ourBuyer(ourShop(http, {}, "1000000", expiringIn(ms)).shop, { rpcUrl: http, mode })(URL_)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("carries the challenge's DestinationTag, SourceTag and memos into the payment", async () => {
    const { ledger, http } = node();
    const methodDetails = { destinationTag: 7, sourceTag: 9, memos: [{ type: "order", format: "text/plain", data: "42" }] };
    expect((await ourBuyer(ourShop(http, {}, "1000000", undefined, methodDetails).shop, { rpcUrl: http })(URL_)).status).toBe(200);
    expect(ledger.submitted[0]).toMatchObject({ DestinationTag: 7, SourceTag: 9, Memos: [{ Memo: { MemoType: "6F72646572", MemoFormat: "746578742F706C61696E", MemoData: "3432" } }] });
  });

  it("does not present a push payment the ledger did not apply", async () => {
    const { ledger, http } = node({ [payer.address]: { balance: XRP + XRP / 2n } });
    await expect(ourBuyer(ourShop(http).shop, { rpcUrl: http, mode: "push" })(URL_)).rejects.toThrow("failed on the ledger");
    expect(ledger.submitted).toHaveLength(1);
  });

  it("pays an MPT challenge with the MPT amount", async () => {
    const { ledger, http } = node();
    ledger.issuances.set(MPT.mpt_issuance_id, { Issuer: issuer });
    expect((await ourBuyer(ourShop(http, { currency: MPT }, "5").shop, { rpcUrl: http })(URL_)).status).toBe(200);
    expect(ledger.submitted[0]).toMatchObject({ Amount: { ...MPT, value: "5" } });
    expect(ledger.submitted[0]!.SendMax).toBeUndefined();
  });

  it("covers an MPT's transfer fee between two holders with SendMax, rounded up", async () => {
    const { ledger, http } = node();
    // 1.5 %: 1001 units cost 1016.015, so 1017.
    ledger.issuances.set(MPT.mpt_issuance_id, { Issuer: issuer, TransferFee: 1_500 });
    expect((await ourBuyer(ourShop(http, { currency: MPT }, "1001").shop, { rpcUrl: http })(URL_)).status).toBe(200);
    expect(ledger.submitted[0]).toMatchObject({ Amount: { ...MPT, value: "1001" }, SendMax: { ...MPT, value: "1017" } });
  });

  it("adds no SendMax when the MPT's issuer is the recipient: an issuer takes no fee on its own token", async () => {
    const { ledger, http } = node();
    ledger.issuances.set(MPT.mpt_issuance_id, { Issuer: recipient, TransferFee: 1_500 });
    expect((await ourBuyer(ourShop(http, { currency: MPT }, "1001").shop, { rpcUrl: http })(URL_)).status).toBe(200);
    expect(ledger.submitted[0]!.SendMax).toBeUndefined();
  });

  it.each([
    ["10", "10.02"],
    // Exactly 1.237037025903702912: rounded up to the 16 digits an amount holds.
    ["1.234567890123456", "1.237037025903703"],
    ["0.001", "0.001002"],
    // 25 digits before rounding, exactly: rounding leaves nothing after the point and adds nothing.
    ["1000000000000000", "1002000000000000"],
  ])("covers an issued currency's 0.2 %% transfer fee on %s with a SendMax of %s", async (value, sendMax) => {
    const { ledger, http } = node({ [issuer]: { balance: 10n * XRP, transferRate: 1_002_000_000 } });
    const usd = { currency: "USD", issuer };
    expect((await ourBuyer(ourShop(http, { currency: usd }, value).shop, { rpcUrl: http })(URL_)).status).toBe(200);
    expect(ledger.submitted[0]).toMatchObject({ Amount: { ...usd, value }, SendMax: { ...usd, value: sendMax } });
  });
});
