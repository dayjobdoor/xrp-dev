import { Hono } from "hono";
import { cors } from "hono/cors";
import { Fetch, stripe as stripeClient } from "mppx/client";
import { Mppx, stripe } from "mppx/server";
import { describe, expect, it } from "vite-plus/test";
import { chargeOnDelivery, requirePayment, type Facilitator, type X402SettlementContext } from "../src/index.js";

type Env = { Variables: { x402?: X402SettlementContext } };

/** Real mppx with Stripe's SPT method; only the Stripe API (no test environment offline) is a stub that logs PaymentIntents. */
function setup(html = false, requiresAuth = false) {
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
    requiresAuth,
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
  app.use("/raw", gate);
  app.get("/raw", () => (handled++, new Response("paid", { headers: { "Cache-Control": "public, max-age=600" } })));
  const counts = () => ({ handled, intents: intents.length, ...x402 });
  return { app, gate, intents, counts };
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
    expect(res.headers.get("Vary")?.split(", ").sort()).toEqual(["Authorization", "PAYMENT-SIGNATURE", "Payment-Authorization"]);
    expect(counts()).toEqual({ handled: 0, intents: 0, verify: 0, settle: 0 });
  });

  it("a card buyer pays through mppx: one PaymentIntent with the SPT, the handler's body with a Payment-Receipt, no x402 settlement", async () => {
    const { app, intents, counts } = setup();
    const res = await cardBuyer(app)("http://shop.test/r");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: "paid" });
    expect(res.headers.get("Payment-Receipt")).toBeTruthy();
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeNull();
    expect(intents).toMatchObject([{ amount: 100, currency: "usd", shared_payment_granted_token: "spt_test" }]);
    expect(counts()).toEqual({ handled: 1, intents: 1, verify: 0, settle: 0 });
  });

  it("charges a card once when the same gate is mounted twice on a route", async () => {
    const { gate, counts } = setup();
    const app = new Hono<Env>();
    app.use("*", gate);
    app.use("/r", gate);
    app.get("/r", (c) => c.json({ data: "paid" }));
    const res = await cardBuyer(app)("http://shop.test/r");
    expect([res.status, counts().intents]).toEqual([200, 1]);
  });

  it("a handler's own Response asking for public caching still comes out no-store, varying on both payment headers", async () => {
    const { app, counts } = setup();
    const res = await cardBuyer(app)("http://shop.test/raw");
    expect(res.status).toBe(200);
    expect(res.headers.get("Payment-Receipt")).toBeTruthy();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Vary")).toMatch(/Authorization/i);
    expect(res.headers.get("Vary")).toMatch(/PAYMENT-SIGNATURE/i);
    expect(counts()).toMatchObject({ handled: 1, intents: 1 });
  });

  it("a route that settles after the handler (withReceipt returns a Promise) answers the receipted body", async () => {
    const facilitator: Facilitator = { verify: async () => ({ isValid: true }), settle: async () => ({ success: true, transaction: "TX" }) };
    // mppx's contract for `settle: "after-handler"`, which its stripe method does not offer.
    const mpp = async () => ({
      status: 200,
      withReceipt: (handled?: Response) => {
        if (!handled) throw new Error("withReceipt() requires a response argument");
        return Promise.resolve(new Response("receipted", { headers: { "Payment-Receipt": "r" } }));
      },
    });
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: "xrpl:1", facilitator, mpp }));
    app.get("/r", (c) => c.text("handled"));
    const res = await app.request("http://shop.test/r", { headers: { Authorization: "Payment credential" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("receipted");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps mppx's receipt when the handler sets a header of the same name, and drops what the handler deletes", async () => {
    const facilitator: Facilitator = { verify: async () => ({ isValid: true }), settle: async () => ({ success: true, transaction: "TX" }) };
    // As mppx's respondReceipt does: the handler's headers, then the receipt.
    const withReceipt = (handled?: Response) => {
      if (!handled) throw new Error("withReceipt() requires a response argument");
      const headers = new Headers(handled.headers);
      headers.set("Payment-Receipt", "mppx's");
      return new Response(handled.body, { headers });
    };
    const app = new Hono<Env>();
    app.use("/r", async (c, next) => {
      c.header("X-Early", "set before the gate");
      await next();
    });
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: "xrpl:1", facilitator, mpp: async () => ({ status: 200, withReceipt }) }));
    app.get("/r", (c) => {
      c.header("X-Early", undefined);
      return c.text("paid", 200, { "Payment-Receipt": "the handler's", "X-Handler": "kept" });
    });
    const res = await app.request("http://shop.test/r", { headers: { Authorization: "Payment credential" } });
    expect([res.headers.get("Payment-Receipt"), res.headers.get("X-Handler"), res.headers.get("X-Early")]).toEqual(["mppx's", "kept", null]);
  });

  // 500: mppx could not learn whether the charge went through.
  it.each([402, 500])("a failed after-handler settlement answers mppx's %i without the unpaid handler's headers, but with those of cors() before the gate", async (status) => {
    const facilitator: Facilitator = { verify: async () => ({ isValid: true }), settle: async () => ({ success: true, transaction: "TX" }) };
    const challenge = new Response("pay again", { status, headers: { "WWW-Authenticate": 'Payment id="c"' } });
    const mpp = async () => ({
      status: 200,
      withReceipt: (handled?: Response) => {
        if (!handled) throw new Error("withReceipt() requires a response argument");
        return Promise.resolve(challenge);
      },
    });
    const app = new Hono<Env>();
    app.use(cors({ origin: "https://app.test" }));
    app.use(async (c, next) => {
      c.header("Vary", "Accept-Language");
      await next();
    });
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: "xrpl:1", facilitator, mpp }));
    app.get("/r", (c) => {
      c.header("Set-Cookie", "session=granted");
      c.header("WWW-Authenticate", "Basic");
      return c.text("handled");
    });
    const res = await app.request("http://shop.test/r", { headers: { Authorization: "Payment credential", Origin: "https://app.test" } });
    expect(res.status).toBe(status);
    expect(await res.text()).toBe("pay again");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.test");
    expect(res.headers.get("Vary")?.split(", ").sort()).toEqual(["Accept-Language", "Authorization", "Origin", "PAYMENT-SIGNATURE", "Payment-Authorization"]);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("WWW-Authenticate")).toBe('Payment id="c"');
  });

  it("a method's management action (withReceipt without a response answers) is returned without running the paid handler", async () => {
    const facilitator: Facilitator = { verify: async () => ({ isValid: true }), settle: async () => ({ success: true, transaction: "TX" }) };
    const mpp = async () => ({ status: 200, withReceipt: (handled?: Response) => (handled ? handled : new Response("channel opened", { status: 200 })) });
    let handled = 0;
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: "xrpl:1", facilitator, mpp }));
    app.get("/r", (c) => (handled++, c.text("paid content")));
    const res = await app.request("http://shop.test/r", { headers: { Authorization: "Payment credential" } });
    expect(await res.text()).toBe("channel opened");
    expect(handled).toBe(0);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Vary")).toMatch(/Authorization/i);
  });

  // With `requiresAuth`, mppx reads the credential from the second header. An x402 offer on its refusal would invite a second payment.
  it.each([
    ["Authorization", false],
    ["Payment-Authorization", true],
  ])("answers mppx's own refusal of a forged credential in %s, without an x402 offer, the handler or a charge", async (header, requiresAuth) => {
    const { app, counts } = setup(false, requiresAuth);
    const res = await app.request("http://shop.test/r", { headers: { [header]: "Payment eyJmb3JnZWQiOnRydWV9" } });
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeNull();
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

  it("serves the service worker of mppx's card page, without which the page cannot pay", async () => {
    const { app, counts } = setup(true);
    const res = await app.request("http://shop.test/r?__mppx_worker");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/javascript/);
    expect(counts()).toMatchObject({ handled: 0, intents: 0 });
  });

  /** A credential mppx's client signs for the middleware's offer, caught before it reaches the server. */
  const cardCredential = async (app: Hono<Env>) => {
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
    return credential;
  };

  it("delivers what a card paid for when the credential follows another Authorization scheme", async () => {
    const { app, counts } = setup();
    const res = await app.request("http://shop.test/r", { headers: { Authorization: `Bearer abc, ${await cardCredential(app)}` } });
    expect([res.status, await res.json()]).toEqual([200, { data: "paid" }]);
    expect(counts()).toMatchObject({ handled: 1, intents: 1 });
  });

  it("does not run the paid handler when a management action fails", async () => {
    const facilitator: Facilitator = { verify: async () => ({ isValid: true }), settle: async () => ({ success: true, transaction: "TX" }) };
    const mpp = async () => ({ status: 200, withReceipt: () => { throw new Error("channel store unavailable"); } });
    let handled = 0;
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: "xrpl:1", facilitator, mpp }));
    app.get("/r", (c) => (handled++, c.text("paid content")));
    app.onError((_, c) => c.text("failed", 500));
    expect((await app.request("http://shop.test/r", { headers: { Authorization: "Payment credential" } })).status).toBe(500);
    expect(handled).toBe(0);
  });

  it("chargeOnDelivery offers x402 alone and never charges a card before producing", async () => {
    const { app, counts } = setup();
    const offer = await app.request("http://shop.test/report");
    const credential = await cardCredential(app);
    const paid = await app.request("http://shop.test/report", { headers: { Authorization: credential } });
    expect([offer.status, paid.status]).toEqual([402, 402]);
    expect(offer.headers.get("WWW-Authenticate")).toBeNull();
    expect(counts()).toEqual({ handled: 0, intents: 0, verify: 0, settle: 0 });
  });
});
