// The `xrpl` charge of xrp-dev/mpp against draft-xrpl-charge-00 and against xrpl-mpp-sdk, the reference implementation. The
// SDK runs with the mppx and xrpl.js it was published for (0.9 and 4, installed under it), this package with mppx 0.22, so
// the two meet only on the wire. The ledger is test/fake-ledger.ts behind a real HTTP and WebSocket port.
import { afterEach, describe, expect, it } from "bun:test";
import { Challenge, Credential, Receipt } from "mppx";
import { Fetch } from "mppx/client";
import { Mppx, Store } from "mppx/server";
import { autofill, createRpcClient } from "xrp-dev/client";
import { decode, encode } from "xrp-dev/codec";
import { charge as clientCharge, type ChargeParameters as ClientParameters } from "xrp-dev/mpp/client";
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
const XRP = 1_000_000n;

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

/** The fake ledger behind a port: JSON-RPC over HTTP, and WebSocket for xrpl.js. */
const node = (extra: Parameters<typeof createLedger>[0] = {}) => {
  const ledger = createLedger({ [payer.address]: { balance: 100n * XRP }, [stranger.address]: { balance: 100n * XRP }, [recipient]: { balance: 50n * XRP }, ...extra });
  const server = Bun.serve({
    port: 0,
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : ledger.jsonRpc(request)),
    websocket: {
      message: (ws, message) => {
        ws.send(ledger.answer(String(message)));
      },
    },
  });
  stops.push(() => server.stop(true));
  return { ledger, http: `http://127.0.0.1:${server.port}/`, ws: `ws://127.0.0.1:${server.port}/` };
};

/** One paid route: mppx answers 402 with the challenge, or runs the handler and attaches the receipt. */
type Shop = (request: Request) => Promise<Response>;
const PAID = () => Response.json({ data: "paid" });

const ourShop = (rpcUrl: string, options: Partial<ServerParameters> = {}, amount = "1000000") => {
  const method = serverCharge({ recipient, network: "testnet", rpcUrl, store: Store.memory(), pollInterval: 5, ...options });
  const mppx = Mppx.create({ methods: [method], secretKey: "k".repeat(32) });
  const shop: Shop = async (request) => {
    const result = await mppx.charge({ amount })(request);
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

const problem = async (res: Response) => (await res.json()) as { type: string; detail: string };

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

/** A hash credential for a payment already on the ledger. */
const hashCredential = async (shop: Shop, ledger: FakeLedger, payment: (challengeId: string) => { tx: Record<string, unknown>; age: number }) => {
  const challenge = Challenge.fromResponse(await shop(new Request(URL_)));
  const { tx, age } = payment(challenge.id);
  const hash = "AB".repeat(32);
  ledger.record({ TransactionType: "Payment", Destination: recipient, Amount: "1000000", Flags: 0, ...tx }, hash, age);
  return Credential.serialize({ challenge, payload: { type: "hash", hash }, source: didFor("testnet", payer.address) });
};

/** A challenge from `shop`, answered with a Payment the test shapes, signed by `signer`. */
const answer = async (shop: Shop, http: string, shape: (tx: Record<string, unknown>, challenge: Challenge.Challenge) => void, signer = payer) => {
  const challenge = Challenge.fromResponse(await shop(new Request(URL_)));
  const tx: Record<string, unknown> = { TransactionType: "Payment", Account: signer.address, Destination: recipient, Amount: "1000000", InvoiceID: invoiceIdFor(challenge.id) };
  shape(tx, challenge);
  const { tx_blob } = signer.sign(await autofill(createRpcClient({ url: http }), tx));
  return Credential.serialize({ challenge, payload: { type: "transaction", blob: tx_blob }, source: didFor("testnet", payer.address) });
};

const paidWith = (shop: Shop, credential: string) => shop(new Request(URL_, { headers: { Authorization: credential } }));

describe("this server, draft-xrpl-charge-00 section 9", () => {
  it("pays once for a credential presented twice", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, () => {});
    expect((await paidWith(shop, credential)).status).toBe(200);
    const again = await paidWith(shop, credential);
    expect(again.status).toBe(402);
    expect(ledger.submitted).toHaveLength(1);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it.each([
    ["an amount below the challenge's", "AMOUNT_MISMATCH", (tx: Record<string, unknown>) => (tx.Amount = "999999")],
    ["another destination", "RECIPIENT_MISMATCH", (tx: Record<string, unknown>) => (tx.Destination = stranger.address)],
    ["the partial-payment flag", "tfPartialPayment", (tx: Record<string, unknown>) => (tx.Flags = 0x0002_0000)],
    ["another challenge's InvoiceID", "InvoiceID", (tx: Record<string, unknown>) => (tx.InvoiceID = invoiceIdFor("another"))],
    ["a LastLedgerSequence past expires", "LastLedgerSequence", (tx: Record<string, unknown>) => (tx.LastLedgerSequence = 5000)],
  ])("refuses a blob with %s and never submits it", async (_, reason, shape) => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const res = await paidWith(shop, await answer(shop, http, shape));
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).toContain(reason);
    expect(ledger.submitted).toHaveLength(0);
  });

  it("refuses a blob whose signature does not verify, before it is submitted", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const signed = Credential.deserialize(await answer(shop, http, () => {}));
    const payload = signed.payload as { type: "transaction"; blob: string };
    const tampered = encode({ ...decode(payload.blob), Amount: "2000000" });
    const res = await paidWith(shop, Credential.serialize({ ...signed, payload: { type: "transaction", blob: tampered } }));
    expect(res.status).toBe(402);
    expect((await problem(res)).detail).toContain("INVALID_SIGNATURE");
    expect(ledger.submitted).toHaveLength(0);
  });

  it("keeps asking a busy node about a blob it submitted, and settles", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await answer(shop, http, () => {});
    ledger.load.busy = 3;
    expect((await paidWith(shop, credential)).status).toBe(200);
    expect(ledger.state.get(recipient)!.balance).toBe(51n * XRP);
  });

  it("matches an issued currency's 3-character code exactly", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http, { currency: { currency: "USD", issuer } }, "1");
    const credential = await hashCredential(shop, ledger, (id) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id), Amount: { currency: "usd", issuer, value: "1" } }, age: 0 }));
    expect((await problem(await paidWith(shop, credential))).detail).toContain("AMOUNT_MISMATCH");
  });

  it("refuses a blob signed by another account than the credential's source, before it is submitted", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const res = await paidWith(shop, await answer(shop, http, () => {}, stranger));
    expect((await problem(res)).detail).toContain("SOURCE_MISMATCH");
    expect(ledger.submitted).toHaveLength(0);
  });

  it.each([
    ["accepts the payer's own payment bound to the challenge", 200, "", (id: string) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id) }, age: 0 })],
    ["refuses a third party's payment", 402, "SOURCE_MISMATCH", (id: string) => ({ tx: { Account: stranger.address, InvoiceID: invoiceIdFor(id) }, age: 0 })],
    ["refuses a payment with no InvoiceID", 402, "no InvoiceID", () => ({ tx: { Account: payer.address }, age: 0 })],
    ["refuses a payment validated before the challenge", 402, "before this challenge", (id: string) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id) }, age: 500 })],
  ])("a hash credential: %s", async (_, status, reason, payment) => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const res = await paidWith(shop, await hashCredential(shop, ledger, payment));
    expect(res.status).toBe(status);
    if (reason) expect((await problem(res)).detail).toContain(reason);
  });

  it("asks again about a hash the node has not seen yet, and frees a refused hash for a later try", async () => {
    const { ledger, http } = node();
    const { shop } = ourShop(http);
    const credential = await hashCredential(shop, ledger, (id) => ({ tx: { Account: payer.address, InvoiceID: invoiceIdFor(id) }, age: 0 }));
    ledger.unseen.set("AB".repeat(32), 5);
    expect((await problem(await paidWith(shop, credential))).detail).toContain("does not know");
    // 3 of the 5 misses are spent; the next try sees 2 more misses, then the transaction.
    expect((await paidWith(shop, credential)).status).toBe(200);
  });

  it("refuses a challenge issued for a cheaper route when broadcast is called directly", async () => {
    const { ledger, http } = node();
    const cheap = ourShop(http, {}, "1");
    const credential = Credential.deserialize(await answer(cheap.shop, http, (tx) => (tx.Amount = "1")));
    await expect(cheap.method.broadcast!({ credential: credential as never, request: { amount: "1000000" } as never })).rejects.toThrow("AMOUNT_MISMATCH");
    expect(ledger.submitted).toHaveLength(0);
  });

  it("reports a ledger failure in the draft's words, never the raw result", async () => {
    const { http } = node({ [payer.address]: { balance: XRP + XRP / 2n } });
    const res = await ourBuyer(ourShop(http).shop, { rpcUrl: http })(URL_);
    const { detail, type } = await problem(res);
    expect(type).toBe("https://paymentauth.org/problems/verification-failed");
    expect(detail).toContain("[INSUFFICIENT_BALANCE]");
    expect(detail).not.toMatch(/tec|tes|tef/);
  });
});

describe("this client", () => {
  it.each([
    ["a challenge for another network than the pinned one", { network: "mainnet" as const }, {}],
    ["an amount above maxAmount", {}, { maxAmount: "999999" }],
    ["an unexpected recipient", {}, { expectedRecipient: [stranger.address] }],
    ["a currency it does not allow", {}, { allowedCurrencies: ["RLUSD"] }],
    ["a node on another network than the challenge's", { network: "mainnet" as const }, { network: "mainnet" as const }],
  ])("refuses %s before it signs", async (_, server, client) => {
    const { ledger, http } = node();
    const buy = ourBuyer(ourShop(http, server).shop, { rpcUrl: http, ...client });
    await expect(buy(URL_)).rejects.toThrow("[CHALLENGE_REJECTED]");
    expect(ledger.submitted).toHaveLength(0);
  });

  it("covers the issuer's transfer fee with SendMax for an issued currency", async () => {
    const { ledger, http } = node({ [issuer]: { balance: 10n * XRP, transferRate: 1_002_000_000 } });
    const usd = { currency: "USD", issuer };
    const res = await ourBuyer(ourShop(http, { currency: usd }, "10").shop, { rpcUrl: http })(URL_);
    expect(res.status).toBe(200);
    expect(ledger.submitted[0]).toMatchObject({ Amount: { ...usd, value: "10" }, SendMax: { ...usd, value: "10.02" } });
  });
});
