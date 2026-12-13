import { Hono } from "hono";
import { Fetch, stripe as stripeClient } from "mppx/client";
import { Mppx, stripe } from "mppx/server";
import { describe, expect, it } from "vite-plus/test";
import { chargeOnDelivery, requirePayment, type Facilitator, type X402SettlementContext } from "../src/index.js";

type Env = { Variables: { x402?: X402SettlementContext } };

/** Real mppx with Stripe's SPT method; only the Stripe API (no test environment offline) is a stub that logs PaymentIntents. */
function setup(html = false) {
  const intents: { amount: number; currency: string; shared_payment_granted_token: string }[] = [];
  const client = {
    paymentIntents: {
      create: async (params: (typeof intents)[number]) => {
        intents.push(params);
        return { id: `pi_${intents.length}`, status: "succeeded" };
      },
    },
  };
  const mppx = Mppx.create({
    methods: [stripe.spt({ client, networkId: "net_test", paymentMethodTypes: ["card"], ...(html ? { html: { createTokenUrl: "/spt", publishableKey: "pk_test_1" } } : {}) })],
    secretKey: "k".repeat(32),
  });
  const x402 = { verify: 0, settle: 0 };
  const facilitator: Facilitator = {
    verify: async () => (x402.verify++, { isValid: true }),
    settle: async () => (x402.settle++, { success: true, transaction: "TX" }),
  };
  const gate = requirePayment({ price: "1", payToAddress: "rPay", network: "xrpl:1", facilitator, mpp: mppx.charge({ amount: "1", currency: "usd", decimals: 2 }) });
  let handled = 0;
  const app = new Hono<Env>();
  app.use("/r", gate);
  app.get("/r", (c) => (handled++, c.json({ data: "paid" })));
  app.get("/report", (c) => chargeOnDelivery(c, gate, async () => (handled++, { report: "r" })));
  const counts = () => ({ handled, intents: intents.length, ...x402 });
  return { app, intents, counts };
}

/** A card buyer: mppx's client answers the 402 with an SPT and retries. */
const cardBuyer = (app: Hono<Env>) =>
  Fetch.from({
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => app.request(new Request(input, init)),
    methods: [...stripeClient({ createToken: async () => "spt_test", paymentMethod: "pm_card_visa" })],
  });

describe("MPP beside x402", () => {
  it("offers both protocols in one 402: x402 in PAYMENT-REQUIRED and the body, MPP in WWW-Authenticate", async () => {
    const { app, counts } = setup();
    const res = await app.request("http://shop.test/r");
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
    expect(res.headers.get("WWW-Authenticate")).toMatch(/^Payment .*method="stripe"/);
    expect(((await res.json()) as { accepts: unknown[] }).accepts).toHaveLength(1);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(counts()).toEqual({ handled: 0, intents: 0, verify: 0, settle: 0 });
  });

  it("a card buyer pays through mppx: one PaymentIntent with the SPT, the handler's body with a Payment-Receipt, no x402 settlement", async () => {
    const { app, intents, counts } = setup();
    const res = await cardBuyer(app)("http://shop.test/r");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: "paid" });
    expect(res.headers.get("Payment-Receipt")).toBeTruthy();
    expect(intents).toMatchObject([{ amount: 100, currency: "usd", shared_payment_granted_token: "spt_test" }]);
    expect(counts()).toEqual({ handled: 1, intents: 1, verify: 0, settle: 0 });
  });

  it("refuses a forged MPP credential without running the handler or charging", async () => {
    const { app, counts } = setup();
    const res = await app.request("http://shop.test/r", { headers: { Authorization: "Payment eyJmb3JnZWQiOnRydWV9" } });
    expect(res.status).toBe(402);
    expect(res.headers.get("Payment-Receipt")).toBeNull();
    expect(counts()).toEqual({ handled: 0, intents: 0, verify: 0, settle: 0 });
  });

  it("shows mppx's card page to a browser, still carrying the x402 offer", async () => {
    const { app } = setup(true);
    const res = await app.request("http://shop.test/r", { headers: { Accept: "text/html" } });
    expect(res.status).toBe(402);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
    expect(res.headers.get("WWW-Authenticate")).toMatch(/^Payment /);
  });

  it("chargeOnDelivery offers x402 alone and never charges a card before producing", async () => {
    const { app, counts } = setup();
    const offer = await app.request("http://shop.test/report");
    // A credential mppx's client signs for the middleware's offer, caught before it reaches the server.
    let credential = "";
    await Fetch.from({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        credential = req.headers.get("Authorization") ?? "";
        return credential ? new Response(null, { status: 204 }) : app.request(req);
      },
      methods: [...stripeClient({ createToken: async () => "spt_test", paymentMethod: "pm_card_visa" })],
    })("http://shop.test/r");
    expect(credential).toMatch(/^Payment /);
    const paid = await app.request("http://shop.test/report", { headers: { Authorization: credential } });
    expect([offer.status, paid.status]).toEqual([402, 402]);
    expect(offer.headers.get("WWW-Authenticate")).toBeNull();
    expect(counts()).toEqual({ handled: 0, intents: 0, verify: 0, settle: 0 });
  });
});
