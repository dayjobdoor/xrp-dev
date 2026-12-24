import { Hono } from "hono";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { FacilitatorHttpError, chargeOnDelivery, requirePayment, type Facilitator, type InvoiceStore, type PaymentRequirements, type RequirePaymentOptions, type X402SettlementContext } from "../src/index.js";
import { MemoryInvoices } from "../src/memory-invoices.js";

type Env = { Variables: { x402?: X402SettlementContext } };

const b64 = (value: unknown) => btoa(JSON.stringify(value));
const NET = "xrpl:1";
const SIG = "PAYMENT-SIGNATURE";

/** `requirePayment` with the options every test repeats; `over` may carry options the types no longer allow. */
const gateFor = (facilitator: Facilitator, over: Record<string, unknown> = {}) =>
  requirePayment({ price: "1", payToAddress: "rPay", network: NET, facilitator, ...over } as RequirePaymentOptions);

/** An invoice store shared by gates; with `atomic` it has `claim`/`release` and logs them like a Redis-backed store would. */
function sharedStore(atomic = false) {
  const rows = new Map<string, PaymentRequirements[]>();
  const claims = new Set<string>();
  const log: string[] = [];
  const store: InvoiceStore = {
    put: (id, reqs) => void rows.set(id, reqs),
    get: (id) => rows.get(id),
    consume: (id) => void rows.delete(id),
    ...(atomic
      ? {
          claim: (id: string, { ttlSeconds }: { ttlSeconds: number }) => {
            log.push(`claim:${ttlSeconds}`);
            if (claims.has(id)) return false;
            claims.add(id);
            return true;
          },
          release: (id: string) => {
            log.push("release");
            claims.delete(id);
          },
        }
      : {}),
  };
  return { store, rows, claims, log };
}

function stub(over: Partial<Facilitator> = {}) {
  const calls = { verify: 0, settle: 0 };
  const facilitator: Facilitator = {
    verify: async () => {
      calls.verify++;
      return { isValid: true, payer: "rPayer" };
    },
    settle: async () => {
      calls.settle++;
      return { success: true, transaction: "TX", payer: "rPayer" };
    },
    ...over,
  };
  return { facilitator, calls };
}

/** An invoice from a header-less request, and the PAYMENT-SIGNATURE that pays it. */
async function pay(app: Hono<Env>, path: string, extensions?: unknown) {
  const res = await app.request(path);
  const accepted = ((await res.json()) as { accepts: PaymentRequirements[] }).accepts[0]!;
  const invoiceId = (accepted.extra as { invoiceId: string }).invoiceId;
  return b64({ x402Version: 2, accepted, payload: { invoiceId }, ...(extensions ? { extensions } : {}) });
}

describe("requirePayment", () => {
  it.each([
    ["no facilitator", { facilitator: undefined }, /facilitator or facilitatorUrl is required/],
    ["both a facilitator and a facilitatorUrl", { facilitatorUrl: "https://f.example" }, /not both/],
    ["no network", { network: undefined }, /network is required/],
    ["an empty network", { network: "" }, /network is required/],
    ["a network of another chain", { network: "eip155:1" }, /xrpl:<number>/],
    ["an XRPL network without its number", { network: "xrpl:" }, /xrpl:<number>/],
    ["no payToAddress", { payToAddress: "" }, /payToAddress and price/],
    ["no price", { price: undefined }, /payToAddress and price/],
    ["a number price below one drop", { price: 1e-7 }, /safe integer/],
    ["a negative number price", { price: -1 }, /safe integer/],
    ["an XRP price in XRP instead of drops", { price: "0.5" }, /whole number of drops/],
    ["an XRP payment option in XRP instead of drops", { paymentOptions: [{ asset: "XRP", amount: "0.5" }] }, /whole number of drops/],
    ["the upto scheme", { scheme: "upto" }, /`upto` scheme is not supported/],
    ["another scheme", { scheme: "flat" }, /only "exact"/],
    ["the removed `path` option", { path: "/paid" }, /`path` option was removed/],
    ["the removed `settle` option", { settle: false }, /`settle` option was removed/],
  ])("refuses at construction, not on a request, %s", (_, over, reason) => {
    expect(() => gateFor(stub().facilitator, over)).toThrow(reason);
  });

  it("offers a decimal price for an issued currency, naming its issuer, in its 402", async () => {
    const app = new Hono<Env>();
    app.use("/r", gateFor(stub().facilitator, { price: "0.5", asset: "USD", issuer: "rIssuer" }));
    const res = await app.request("/r");
    expect(((await res.json()) as { accepts: PaymentRequirements[] }).accepts[0]).toMatchObject({ amount: "0.5", asset: "USD", extra: { issuer: "rIssuer" } });
  });

  // A browser's preflight never carries PAYMENT-SIGNATURE; the row with one takes the path that verifies.
  it.each([
    ["without", {}],
    ["with", { "PAYMENT-SIGNATURE": "x" }],
  ])("chargeOnDelivery never delivers on a CORS preflight %s a PAYMENT-SIGNATURE", async (_, signature) => {
    const { facilitator, calls } = stub();
    const gate = gateFor(facilitator);
    let produced = 0;
    const app = new Hono<Env>();
    app.all("/r", (c) => chargeOnDelivery(c, gate, async () => ({ produced: ++produced })));
    const preflight = { ...signature, Origin: "https://a.example", "Access-Control-Request-Method": "GET" };
    const options = await app.request("/r", { method: "OPTIONS", headers: preflight });
    expect(options.status).toBe(402);
    expect({ produced, ...calls }).toEqual({ produced: 0, verify: 0, settle: 0 });
  });

  it("chargeOnDelivery answers a malformed PAYMENT-SIGNATURE with 400 without producing", async () => {
    const { facilitator, calls } = stub();
    const gate = gateFor(facilitator);
    let produced = 0;
    const app = new Hono<Env>();
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => ({ produced: ++produced })));
    const res = await app.request("/r", { headers: { [SIG]: "x" } });
    expect(res.status).toBe(400);
    expect({ produced, ...calls }).toEqual({ produced: 0, verify: 0, settle: 0 });
  });

  it("with a secure policy, settles only when verify returned a decisionToken, and hands that token to settle", async () => {
    let token: string | undefined;
    const settledWith: unknown[] = [];
    // Through the HTTP facilitator: the token has to survive its wire format both ways.
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
      if (url.endsWith("/verifiable-intent/requirements")) return Response.json({ x402Secure: { policy: "p" } });
      if (url.endsWith("/verify")) return Response.json({ isValid: true, ...(token ? { extensions: { x402Secure: { decisionToken: token } } } : {}) });
      settledWith.push((JSON.parse(String(init.body)) as { extensions?: unknown }).extensions);
      return Response.json({ success: true, transaction: "TX" });
    }) as unknown as typeof globalThis.fetch);
    onTestFinished(() => fetch.mockRestore());
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", network: NET, payToAddress: "rPay", facilitatorUrl: "https://f.example", x402SecurePolicyId: "p" }));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r", { x402Secure: {} });
    const refused = await app.request("/r", { headers: { "PAYMENT-SIGNATURE": header } });
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as { error: string }).error).toBe("x402_secure_decision_token_missing");
    expect(settledWith).toEqual([]);
    token = "T";
    const paid = await app.request("/r", { headers: { "PAYMENT-SIGNATURE": header } });
    expect(paid.status).toBe(200);
    expect(settledWith).toEqual([{ x402Secure: { decisionToken: "T" } }]);
  });

  it("with a secure policy, offers the facilitator's requirements and refuses a payment that does not answer them, before verify", async () => {
    const asked: unknown[] = [];
    const { facilitator, calls } = stub({ createX402SecureRequirements: async ({ merchant, requestedPolicyId }) => (asked.push({ merchant, requestedPolicyId }), { x402Secure: { nonce: "N" } }) });
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { x402SecurePolicyId: "p", merchantId: "m", origin: "https://shop.example", routeId: "r1" }));
    app.get("/r", (c) => c.text("ok"));
    const offer = (await (await app.request("/r")).json()) as { extensions: unknown };
    expect(offer.extensions).toEqual({ x402Secure: { nonce: "N" } });
    expect(asked).toEqual([{ merchant: { merchantId: "m", origin: "https://shop.example", routeId: "r1" }, requestedPolicyId: "p" }]);
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([402, "x402_secure_extension_required"]);
    expect(calls).toEqual({ verify: 0, settle: 0 });
  });

  it.each<[string, Partial<Facilitator>]>([
    ["cannot make them", {}],
    ["answers without them", { createX402SecureRequirements: async () => ({}) }],
  ])("with a secure policy, answers 502 instead of an offer without its requirements when the facilitator %s", async (_, over) => {
    const app = new Hono<Env>();
    app.use("/r", gateFor(stub(over).facilitator, { x402SecurePolicyId: "p" }));
    expect((await app.request("/r")).status).toBe(502);
  });

  it("puts sourceTag and the facilitator's identity in every option that does not set its own", async () => {
    const app = new Hono<Env>();
    app.use(
      "/r",
      gateFor(stub().facilitator, {
        sourceTag: 7,
        facilitatorIdentity: { id: "f" },
        paymentOptions: [{ asset: "XRP", amount: "1" }, { asset: "XRP", amount: "2", extra: { sourceTag: 9, facilitator: { id: "own" } } }],
      }),
    );
    const { accepts } = (await (await app.request("/r")).json()) as { accepts: PaymentRequirements[] };
    expect(accepts.map((row) => row.extra)).toMatchObject([{ sourceTag: 7, facilitator: { id: "f" } }, { sourceTag: 9, facilitator: { id: "own" } }]);
  });

  type Gate = ReturnType<typeof gateFor>;
  type Produce = () => Promise<{ n: number }>;
  it.each([
    ["the default store, through chargeOnDelivery", {}, (app: Hono<Env>, gate: Gate, produce: Produce) => app.get("/r", (c) => chargeOnDelivery(c, gate, produce))],
    ["a store without claim, as middleware", { invoiceStore: sharedStore().store }, (app: Hono<Env>, gate: Gate, produce: Produce) => app.use("/r", gate).get("/r", async (c) => c.json(await produce()))],
  ])("answers a duplicate in-flight payment with 409 and produces once, with %s", async (_, over, mount) => {
    let release!: () => void;
    const delivering = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const firstInProduce = new Promise<void>((r) => (entered = r));
    const { facilitator, calls } = stub();
    let produced = 0;
    const app = new Hono<Env>();
    mount(app, gateFor(facilitator, over), async () => {
      // Only the first delivery waits: a second one, had the gate let it in, must not hang the test.
      if (++produced === 1) {
        entered();
        await delivering;
      }
      return { n: produced };
    });
    const header = await pay(app, "/r");
    const first = app.request("/r", { headers: { "PAYMENT-SIGNATURE": header } });
    // Past verify: a claim held only around verify no longer stops the duplicate here.
    await firstInProduce;
    const second = await app.request("/r", { headers: { "PAYMENT-SIGNATURE": header } });
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect({ produced, settle: calls.settle }).toEqual({ produced: 1, settle: 1 });
  });

  // On the store itself: 10,000 requests through a gate take seconds, and time out on a busy machine.
  it("the default store holds 10,000 invoices, and one more evicts only the oldest invoice, never a live claim", () => {
    const store = new MemoryInvoices();
    for (let i = 0; i < 10_000; i++) store.put(`INV${i}`, [], { ttlSeconds: 600 });
    expect(store.get("INV0")).toEqual([]);
    // A kept claim (settlement outcome unknown) is all that stops a second settlement of its invoice.
    expect(store.claim("INV5", { ttlSeconds: 600 })).toBe(true);
    store.put("INV10000", [], { ttlSeconds: 600 });
    expect(["INV0", "INV1", "INV10000"].map((id) => store.get(id))).toEqual([undefined, [], []]);
    expect(store.claim("INV5", { ttlSeconds: 600 }), "the claim after the eviction").toBe(false);
  });

  // Only `Date.now`: the store sets no timers.
  const clockAtZero = () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    onTestFinished(() => now.mockRestore());
    return now;
  };

  it("the default store takes a payment until invoiceTtlSeconds has passed, then forgets the invoice", async () => {
    const now = clockAtZero();
    const { facilitator, calls } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceTtlSeconds: 600 }));
    app.get("/r", (c) => c.text("ok"));
    const [inTime, late] = [await pay(app, "/r"), await pay(app, "/r")];
    now.mockReturnValue(599_999);
    expect((await app.request("/r", { headers: { [SIG]: inTime } })).status).toBe(200);
    now.mockReturnValue(600_000);
    const res = await app.request("/r", { headers: { [SIG]: late } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "unknown_invoice_id"]);
    expect(calls).toEqual({ verify: 1, settle: 1 });
  });

  // An unknown settlement outcome keeps its claim, so a claim that ends early lets a second payment settle.
  it("the default store holds a claim for its ttlSeconds, no shorter and no longer", () => {
    const now = clockAtZero();
    const store = new MemoryInvoices();
    expect(store.claim("INV", { ttlSeconds: 600 })).toBe(true);
    now.mockReturnValue(599_999);
    expect(store.claim("INV", { ttlSeconds: 600 }), "before it ends").toBe(false);
    now.mockReturnValue(600_000);
    expect(store.claim("INV", { ttlSeconds: 600 }), "once it ended").toBe(true);
  });

  it("throws instead of answering an unpayable 402 when invoiceIdFactory returns an empty id", async () => {
    const { facilitator } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceIdFactory: () => "" }));
    app.onError((err, c) => c.text(err.message, 500));
    const res = await app.request("/r");
    expect([res.status, await res.text()]).toEqual([500, expect.stringMatching(/invoiceIdFactory/)]);
  });

  it("forwards the client's payload to an HTTP facilitator unchanged, an array and a __proto__ key included", async () => {
    const bodies: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({ isValid: false, invalidReason: "stop" });
    }) as typeof fetch;
    try {
      const app = new Hono<Env>();
      app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: NET, facilitatorUrl: "https://f.example" }));
      const res = await app.request("/r");
      const accepted = ((await res.json()) as { accepts: PaymentRequirements[] }).accepts[0]!;
      const invoiceId = (accepted.extra as { invoiceId: string }).invoiceId;
      const header = btoa(`{"x402Version":2,"accepted":${JSON.stringify(accepted)},"payload":{"invoiceId":"${invoiceId}","memos":[{"m":1}],"__proto__":{"x":1}}}`);
      await app.request("/r", { headers: { [SIG]: header } });
      const sent = JSON.parse(bodies[0]!) as { paymentPayload: { payload: Record<string, unknown> } };
      expect(sent.paymentPayload.payload.memos).toEqual([{ m: 1 }]);
      expect(Object.hasOwn(sent.paymentPayload.payload, "__proto__")).toBe(true);
      expect(sent.paymentPayload.payload["__proto__"]).toEqual({ x: 1 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("offers exactly the configured terms, never a default network and never the gate's fingerprint", async () => {
    const { facilitator } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { scheme: "exact", network: "xrpl:0", price: 10, extra: { memo: "order-1" }, invoiceIdFactory: () => "INV" }));
    const res = await app.request("/r");
    const accepts = [{ scheme: "exact", network: "xrpl:0", amount: "10", asset: "XRP", payTo: "rPay", maxTimeoutSeconds: 600, extra: { memo: "order-1", invoiceId: "INV" } }];
    expect(((await res.json()) as { accepts: unknown }).accepts).toEqual(accepts);
    expect((JSON.parse(atob(res.headers.get("PAYMENT-REQUIRED")!)) as { accepts: unknown }).accepts).toEqual(accepts);
  });
});

describe("invoice binding", () => {
  it("an invoice from /cheap does not open /dear when both share one store", async () => {
    const { facilitator, calls } = stub();
    const { store } = sharedStore();
    const app = new Hono<Env>();
    app.use("/cheap", gateFor(facilitator, { price: "1", invoiceStore: store }));
    app.use("/dear", gateFor(facilitator, { price: "100000000", invoiceStore: store }));
    app.get("/cheap", (c) => c.text("cheap"));
    app.get("/dear", (c) => c.text("dear"));
    const header = await pay(app, "/cheap");
    const refused = await app.request("/dear", { headers: { [SIG]: header } });
    const body = (await refused.json()) as { error: string; accepts: PaymentRequirements[] };
    expect(refused.status).toBe(402);
    expect(body.error).toBe("invoice_not_for_this_resource");
    expect(body.accepts[0]!.amount).toBe("100000000");
    expect(calls).toEqual({ verify: 0, settle: 0 });
    // The refusal does not burn the invoice: it still pays the gate it came from.
    const paid = await app.request("/cheap", { headers: { [SIG]: header } });
    expect([paid.status, await paid.text()]).toEqual([200, "cheap"]);
    expect(calls).toEqual({ verify: 1, settle: 1 });
  });

  it.each([
    ["/b", "another resource"],
    ["/c", "another payee"],
    ["/d", "another asset"],
    ["/a?x=1", "another query"],
  ])("an invoice from /a does not open %s (%s) on the same store", async (other) => {
    const { facilitator, calls } = stub();
    const { store } = sharedStore();
    const app = new Hono<Env>();
    app.use("/a", gateFor(facilitator, { invoiceStore: store }));
    app.use("/b", gateFor(facilitator, { invoiceStore: store }));
    app.use("/c", gateFor(facilitator, { invoiceStore: store, payToAddress: "rOther" }));
    app.use("/d", gateFor(facilitator, { invoiceStore: store, asset: "USD", issuer: "rIssuer" }));
    app.all("*", (c) => c.text("ok"));
    const res = await app.request(other, { headers: { [SIG]: await pay(app, "/a") } });
    expect(res.status).toBe(402);
    expect(calls).toEqual({ verify: 0, settle: 0 });
  });

  it("refuses an invoice stored without the gate's fingerprint", async () => {
    const { facilitator, calls } = stub();
    const { store, rows } = sharedStore();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: store }));
    app.get("/r", (c) => c.text("ok"));
    const legacy: PaymentRequirements = { scheme: "exact", network: NET, amount: "1", asset: "XRP", payTo: "rPay", maxTimeoutSeconds: 600, extra: { invoiceId: "OLD" } };
    rows.set("OLD", [legacy]);
    const res = await app.request("/r", { headers: { [SIG]: b64({ x402Version: 2, accepted: legacy, payload: { invoiceId: "OLD" } }) } });
    expect(res.status).toBe(402);
    expect(calls.verify).toBe(0);
  });

  it.each([
    ["x402Version", (paid: { accepted: PaymentRequirements }) => ({ ...paid, x402Version: 2.9 })],
    ["maxTimeoutSeconds", (paid: { accepted: PaymentRequirements }) => ({ ...paid, accepted: { ...paid.accepted, maxTimeoutSeconds: 600.5 } })],
  ])("refuses a fractional %s instead of truncating it", async (_, fractional) => {
    const { facilitator, calls } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: b64(fractional(JSON.parse(atob(await pay(app, "/r"))))) } });
    expect(res.status).toBe(400);
    expect(calls.verify).toBe(0);
  });

  it.each([
    ["scheme", { scheme: "flat" }],
    ["network", { network: "xrpl:0" }],
    ["amount", { amount: "0" }],
    ["asset", { asset: "USD" }],
    ["payTo", { payTo: "rOther" }],
    ["maxTimeoutSeconds", { maxTimeoutSeconds: 601 }],
  ])("refuses a payment whose accepted %s differs from the offer, before verify", async (_, change) => {
    const { facilitator, calls } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => c.text("ok"));
    const paid = JSON.parse(atob(await pay(app, "/r")));
    const res = await app.request("/r", { headers: { [SIG]: b64({ ...paid, accepted: { ...paid.accepted, ...change } }) } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([402, "payment_requirements_mismatch"]);
    expect(calls.verify).toBe(0);
  });

  it("an invoice id in the payload does not open another invoice's requirements", async () => {
    const { facilitator, calls } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => c.text("ok"));
    const first = JSON.parse(atob(await pay(app, "/r")));
    const second = JSON.parse(atob(await pay(app, "/r")));
    // Invoice A's id with invoice B's `accepted`: the requirements name another invoice, so nothing reaches the facilitator.
    const res = await app.request("/r", { headers: { [SIG]: b64({ ...first, accepted: second.accepted }) } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([402, "payment_requirements_mismatch"]);
    expect(calls).toEqual({ verify: 0, settle: 0 });
  });
});

describe("mounting", () => {
  it("gates a sub-app mounted with app.route", async () => {
    const { facilitator } = stub();
    const sub = new Hono<Env>();
    sub.use("/paid", gateFor(facilitator));
    sub.get("/paid", (c) => c.text("paid"));
    sub.get("/free", (c) => c.text("free"));
    const app = new Hono<Env>();
    app.route("/api", sub);
    expect((await app.request("/api/paid")).status).toBe(402);
    expect((await app.request("/api/free")).status).toBe(200);
    const paid = await app.request("/api/paid", { headers: { [SIG]: await pay(app, "/api/paid") } });
    expect([paid.status, await paid.text()]).toEqual([200, "paid"]);
  });
});

describe("OPTIONS", () => {
  const preflight = { Origin: "https://a.example", "Access-Control-Request-Method": "GET" };

  function optionsApp(facilitator: Facilitator) {
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.options("/r", (c) => c.body(null, 204));
    app.get("/r", (c) => c.text("secret"));
    return app;
  }

  it.each([[{}], [{ Origin: "https://a.example" }], [{ "Access-Control-Request-Method": "GET" }], [{ Origin: "", "Access-Control-Request-Method": "GET" }]])(
    "gates an OPTIONS that is not a CORS preflight: %j",
    async (headers) => {
      const { facilitator, calls } = stub();
      expect((await optionsApp(facilitator).request("/r", { method: "OPTIONS", headers })).status).toBe(402);
      expect(calls).toEqual({ verify: 0, settle: 0 });
    },
  );

  it("lets a genuine CORS preflight through, and gates a GET carrying the same headers", async () => {
    const { facilitator, calls } = stub();
    const app = optionsApp(facilitator);
    expect((await app.request("/r", { method: "OPTIONS", headers: preflight })).status).toBe(204);
    // Only OPTIONS is special: a GET carrying the preflight headers is gated.
    expect((await app.request("/r", { headers: preflight })).status).toBe(402);
    expect(calls).toEqual({ verify: 0, settle: 0 });
  });

  it("settles a paid non-preflight OPTIONS like any other method", async () => {
    const { facilitator, calls } = stub();
    const app = optionsApp(facilitator);
    const header = await pay(app, "/r");
    const res = await app.request("/r", { method: "OPTIONS", headers: { [SIG]: header } });
    expect(res.status).toBe(204);
    expect(calls).toEqual({ verify: 1, settle: 1 });
  });
});

describe("settling", () => {
  it("chargeOnDelivery verifies, produces, then settles", async () => {
    const events: string[] = [];
    const { facilitator } = stub({
      verify: async () => (events.push("verify"), { isValid: true }),
      settle: async () => (events.push("settle"), { success: true, transaction: "TX" }),
    });
    const gate = gateFor(facilitator);
    const app = new Hono<Env>();
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => (events.push("produce"), { n: 1 })));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, await res.json()]).toEqual([200, { n: 1 }]);
    expect(events).toEqual(["verify", "produce", "settle"]);
  });

  it("chargeOnDelivery charges nothing when produce answers with a Response of its own", async () => {
    const { facilitator, calls } = stub();
    const gate = gateFor(facilitator);
    const app = new Hono<Env>();
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => c.text("sold out", 503)));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, await res.text()]).toEqual([503, "sold out"]);
    expect(calls).toEqual({ verify: 1, settle: 0 });
  });

  it("chargeOnDelivery refuses a middleware not made by requirePayment and does not produce", async () => {
    let produced = 0;
    const foreign = async (_c: unknown, next: () => Promise<void>) => next();
    const app = new Hono<Env>();
    app.get("/free", (c) => chargeOnDelivery(c, foreign as unknown as ReturnType<typeof gateFor>, async () => ({ n: ++produced })));
    app.onError((err, c) => c.text(err.message, 500));
    const res = await app.request("/free", { headers: { [SIG]: "x" } });
    expect([res.status, await res.text()]).toEqual([500, expect.stringMatching(/needs a gate made by requirePayment/)]);
    expect(produced).toBe(0);
  });

  it("a paid PAYMENT-SIGNATURE cannot be replayed: the settled invoice is consumed", async () => {
    const { facilitator, calls } = stub();
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r");
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(200);
    const replay = await app.request("/r", { headers: { [SIG]: header } });
    expect([replay.status, ((await replay.json()) as { error: string }).error]).toEqual([400, "unknown_invoice_id"]);
    expect(calls).toEqual({ verify: 1, settle: 1 });
  });

  it("serves a settled payment when the store fails to consume its invoice, and does not settle the invoice again", async () => {
    const { facilitator, calls } = stub();
    const { store } = sharedStore(true);
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: { ...store, consume: () => Promise.reject(new Error("store unavailable")) } }));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r");
    const paid = await app.request("/r", { headers: { [SIG]: header } });
    expect([paid.status, await paid.text()]).toEqual([200, "ok"]);
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(409);
    expect(calls.settle).toBe(1);
  });

  it("settles once when the same gate is mounted twice on a route", async () => {
    const { facilitator, calls } = stub();
    const gate = gateFor(facilitator);
    const app = new Hono<Env>();
    app.use("*", gate);
    app.use("/r", gate);
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, await res.text(), res.headers.has("PAYMENT-RESPONSE")]).toEqual([200, "ok", true]);
    expect(calls).toEqual({ verify: 1, settle: 1 });
  });

  it("chargeOnDelivery on a route the same gate already settled says so instead of reporting an unknown invoice", async () => {
    const { facilitator, calls } = stub();
    const gate = gateFor(facilitator);
    let produced = 0;
    const app = new Hono<Env>();
    app.use("/r", gate);
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => ({ n: ++produced })));
    app.onError((err, c) => c.text(err.message, 500));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, await res.text()]).toEqual([500, expect.stringContaining("also mounted as middleware")]);
    expect({ produced, settle: calls.settle }).toEqual({ produced: 0, settle: 1 });
  });
});

describe("settlement result", () => {
  it.each<[string, Record<string, unknown>]>([
    ["empty transaction", { success: true, transaction: "" }],
    ["missing transaction", { success: true }],
    ["blank transaction", { success: true, transaction: "   " }],
    ["non-string transaction", { success: true, transaction: 7 }],
    ["other network", { success: true, transaction: "TX", network: "xrpl:0" }],
  ])("does not deliver on %s, and answers settlement unknown instead of inviting a second payment", async (_, settlement) => {
    const { facilitator } = stub({ settle: async () => settlement as never });
    let ran = 0;
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => (ran++, c.text("ok")));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "settlement_status_unknown", retryable: false });
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeNull();
    expect(ran).toBe(0);
  });

  it("does not deliver through chargeOnDelivery either", async () => {
    const { facilitator } = stub({ settle: async () => ({ success: true, transaction: "TX", network: "xrpl:0" }) });
    const gate = gateFor(facilitator);
    const app = new Hono<Env>();
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => ({ secret: 1 })));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain("secret");
  });

  const VALID = { isValid: true };
  const SETTLED = { success: true, transaction: "TX" };
  it.each<[string, () => Response, () => Response, number, string]>([
    ["verify with an HTTP 500, whatever its body says", () => Response.json(VALID, { status: 500 }), () => Response.json(SETTLED), 502, "verify_http_error:facilitator_http_error:500"],
    ['verify with isValid as the text "false"', () => Response.json({ isValid: "false" }), () => Response.json(SETTLED), 502, "verify_http_error:invalid_verify_response"],
    ["verify with isValid false", () => Response.json({ isValid: false, invalidReason: "bad_signature" }), () => Response.json(SETTLED), 402, "verify_failed:bad_signature"],
    ["settle with success but no transaction", () => Response.json(VALID), () => Response.json({ success: true }), 409, "settlement_status_unknown"],
    ['settle with success as the text "false"', () => Response.json(VALID), () => Response.json({ ...SETTLED, success: "false" }), 409, "settlement_status_unknown"],
    ["settle with an HTTP 500, whatever its body says", () => Response.json(VALID), () => Response.json(SETTLED, { status: 500 }), 502, "settle_http_error:facilitator_http_error:500"],
    ["settle with a failure that names a transaction", () => Response.json(VALID), () => Response.json({ ...SETTLED, success: false, errorReason: "refused" }), 402, "settle_failed:refused"],
  ])("does not deliver when an HTTP facilitator answers %s", async (_, verify, settle, status, error) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string) => (url.endsWith("/verify") ? verify() : settle())) as unknown as typeof globalThis.fetch);
    onTestFinished(() => fetch.mockRestore());
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: NET, facilitatorUrl: "https://f.example" }));
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, error]);
  });

  it.each(["verify", "settle"] as const)("answers 503 with Retry-After for a %s the facilitator did not attempt, and releases the claim", async (phase) => {
    const refusal = new FacilitatorHttpError(503, { retryable: true, phase, settlementAttempted: false, reason: "busy" }, new Headers({ "Retry-After": "7" }));
    const { facilitator } = stub({ [phase]: async () => Promise.reject(refusal) });
    const { store, claims } = sharedStore(true);
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: store }));
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([res.status, res.headers.get("Retry-After")]).toEqual([503, "7"]);
    expect(await res.json()).toMatchObject({ phase, retryable: true, settlementAttempted: false });
    expect(claims.size).toBe(0);
  });

  // Each differs in one member from the refusal above, which alone says that nothing was sent.
  it.each([
    ["the settlement attempted", { retryable: true, phase: "settle", settlementAttempted: true }, 409],
    ["another phase", { retryable: true, phase: "verify", settlementAttempted: false }, 502],
    ["no retry", { retryable: false, phase: "settle", settlementAttempted: false }, 502],
    ["nothing it can read (an HTML error page)", undefined, 502],
  ])("keeps the claim when a settle error names %s, so no second payment settles the invoice", async (_, body, status) => {
    const { facilitator } = stub({ settle: async () => Promise.reject(new FacilitatorHttpError(503, body, new Headers())) });
    const { store, claims } = sharedStore(true);
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: store }));
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ retryable: false, settlementAttempted: true });
    expect(claims.size).toBe(1);
  });

  it.each([
    [{ success: false, errorReason: "insufficient_funds" } as const, "settle_failed:insufficient_funds"],
    [{ success: false } as const, "settle_failed:"],
  ])("answers a refused settlement %j with a 402 offering the same invoice again", async (refusal, error) => {
    const { facilitator } = stub({ settle: async () => refusal });
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r");
    const res = await app.request("/r", { headers: { [SIG]: header } });
    const body = (await res.json()) as { error: string; accepts: PaymentRequirements[] };
    expect([res.status, body.error, body.accepts[0]!.extra!.invoiceId]).toEqual([402, error, JSON.parse(atob(header)).payload.invoiceId]);
  });

  it("sends an HTTP facilitator its headers and the payment on every call", async () => {
    const sent: unknown[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      sent.push({ path, authorization: new Headers(init.headers).get("Authorization"), body: JSON.parse(String(init.body)) });
      if (path === "/verifiable-intent/requirements") return Response.json({ x402Secure: {} });
      return Response.json(path === "/verify" ? { isValid: true, extensions: { x402Secure: { decisionToken: "T" } } } : { success: true, transaction: "TX" });
    }) as unknown as typeof globalThis.fetch);
    onTestFinished(() => fetch.mockRestore());
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: NET, facilitatorUrl: "https://f.example", facilitatorHeaders: { Authorization: "Bearer k" }, x402SecurePolicyId: "p", invoiceIdFactory: () => "INV" }));
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r", { x402Secure: {} }) } });
    expect(res.status).toBe(200);
    const row = { scheme: "exact", network: NET, amount: "1", asset: "XRP", payTo: "rPay", maxTimeoutSeconds: 600, extra: { invoiceId: "INV" } };
    const paymentPayload = { x402Version: 2, accepted: row, payload: { invoiceId: "INV" }, extensions: { x402Secure: {} } };
    expect(sent).toEqual([
      {
        path: "/verifiable-intent/requirements",
        authorization: "Bearer k",
        body: { resource: { url: "http://localhost/r", description: "", mimeType: "application/json" }, paymentRequirements: [row], merchant: {}, requestedPolicyId: "p" },
      },
      { path: "/verify", authorization: "Bearer k", body: { paymentPayload, paymentRequirements: row } },
      { path: "/settle", authorization: "Bearer k", body: { paymentPayload, paymentRequirements: row, extensions: { x402Secure: { decisionToken: "T" } } } },
    ]);
  });

  it("hands an HTTP facilitator's settlement to the handler in c.get(\"x402\") and to the client in PAYMENT-RESPONSE", async () => {
    const settlement = { success: true, transaction: "TX", network: NET, payer: "rPayer", extensions: { receipt: "R" } };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string) => Response.json(url.endsWith("/verify") ? { isValid: true } : settlement)) as unknown as typeof globalThis.fetch);
    onTestFinished(() => fetch.mockRestore());
    const app = new Hono<Env>();
    app.use("/r", requirePayment({ price: "1", payToAddress: "rPay", network: NET, facilitatorUrl: "https://f.example", invoiceIdFactory: () => "INV" }));
    app.get("/r", (c) => c.json(c.get("x402")));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    const paymentRequirements = { scheme: "exact", network: NET, amount: "1", asset: "XRP", payTo: "rPay", maxTimeoutSeconds: 600, extra: { invoiceId: "INV" } };
    expect(await res.json()).toEqual({ invoiceId: "INV", paymentRequirements, settlement, payer: "rPayer" });
    expect(JSON.parse(atob(res.headers.get("PAYMENT-RESPONSE")!))).toEqual(settlement);
  });

  it("matches the accepted option by issuer, not by asset alone", async () => {
    const settledFor: PaymentRequirements[] = [];
    const { facilitator } = stub({
      settle: async ({ paymentRequirements }) => {
        settledFor.push(paymentRequirements);
        return { success: true, transaction: "TX" };
      },
    });
    const app = new Hono<Env>();
    app.use(
      "/r",
      gateFor(facilitator, {
        paymentOptions: [
          { asset: "USD", amount: "5", issuer: "rIssuerOne" },
          { asset: "USD", amount: "5", issuer: "rIssuerTwo" },
        ],
      }),
    );
    app.get("/r", (c) => c.text("ok"));
    const { accepts } = (await (await app.request("/r")).json()) as { accepts: PaymentRequirements[] };
    const second = accepts[1]!;
    const invoiceId = (second.extra as { invoiceId: string }).invoiceId;
    const res = await app.request("/r", { headers: { [SIG]: b64({ x402Version: 2, accepted: second, payload: { invoiceId } }) } });
    expect(res.status).toBe(200);
    expect(settledFor.map((r) => (r.extra as { issuer: string }).issuer)).toEqual(["rIssuerTwo"]);
  });

  it.each([
    ["the gate's", { network: NET }],
    ["absent", {}],
  ])("delivers when the transaction is set and the network is %s", async (_, network) => {
    const { facilitator } = stub({ settle: async () => ({ success: true, transaction: "TX1", ...network }) });
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator));
    app.get("/r", (c) => c.text("ok"));
    const res = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect(res.status).toBe(200);
    expect(JSON.parse(atob(res.headers.get("PAYMENT-RESPONSE")!))).toMatchObject({ transaction: "TX1", network: NET });
  });
});

describe("claim", () => {
  it("answers 409 when the store's claim is taken elsewhere, and delivers once it is free", async () => {
    const { facilitator, calls } = stub();
    const { store, rows, claims, log } = sharedStore(true);
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: store }));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r");
    const [id] = [...rows.keys()];
    claims.add(id!); // another process holds the invoice
    const busy = await app.request("/r", { headers: { [SIG]: header } });
    expect([busy.status, ((await busy.json()) as { error: string }).error]).toEqual([409, "payment_in_progress"]);
    expect(calls).toEqual({ verify: 0, settle: 0 });
    claims.delete(id!);
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(200);
    expect(calls).toEqual({ verify: 1, settle: 1 });
    expect(log).toEqual(["claim:900", "claim:900", "release"]);
  });

  it("releases the claim when the attempt fails, so the client can retry", async () => {
    let valid = false;
    const { facilitator } = stub({ verify: async () => ({ isValid: valid }) });
    const { store, claims } = sharedStore(true);
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: store }));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r");
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(402);
    expect(claims.size).toBe(0);
    valid = true;
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(200);
  });

  it("takes the claim once for verify, produce and settle in chargeOnDelivery, and produces once", async () => {
    const { facilitator } = stub();
    const { store, log } = sharedStore(true);
    const gate = gateFor(facilitator, { invoiceStore: store });
    let produced = 0;
    const app = new Hono<Env>();
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => ({ n: ++produced })));
    const header = await pay(app, "/r");
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(200);
    expect(produced).toBe(1);
    expect(log).toEqual(["claim:900", "release"]);
  });
});

describe("unknown settlement outcome", () => {
  it.each([
    ["a success without a transaction", async () => ({ success: true, transaction: "" })],
    ["a submit that timed out", async () => ({ success: false, errorReason: "submit_failed:timeout" })],
    ["a facilitator error naming the settlement attempted", () => Promise.reject(new FacilitatorHttpError(500, { settlementAttempted: true }, new Headers()))],
  ])("after %s, keeps the invoice claimed for its whole lifetime, so a second signed payment cannot settle it", async (_, settlement) => {
    let nowMs = 0;
    const rows = new Map<string, { reqs: PaymentRequirements[]; until: number }>();
    const claims = new Map<string, number>();
    const store: InvoiceStore = {
      put: (id, reqs, { ttlSeconds }) => void rows.set(id, { reqs, until: nowMs + ttlSeconds * 1000 }),
      get: (id) => (rows.has(id) && rows.get(id)!.until > nowMs ? rows.get(id)!.reqs : undefined),
      consume: (id) => void rows.delete(id),
      claim: (id, { ttlSeconds }) => {
        if ((claims.get(id) ?? 0) > nowMs) return false;
        claims.set(id, nowMs + ttlSeconds * 1000);
        return true;
      },
      release: (id) => void claims.delete(id),
    };
    let settles = 0;
    const { facilitator } = stub({ settle: () => (settles++, settlement() as never) });
    const app = new Hono<Env>();
    app.use("/r", gateFor(facilitator, { invoiceStore: store, invoiceTtlSeconds: 900 }));
    app.get("/r", (c) => c.text("ok"));
    const header = await pay(app, "/r");
    expect((await app.request("/r", { headers: { [SIG]: header } })).status).toBe(409);
    expect(settles).toBe(1);
    nowMs = 899_000;
    const again = await app.request("/r", { headers: { [SIG]: header } });
    expect([again.status, ((await again.json()) as { error: string }).error]).toEqual([409, "payment_in_progress"]);
    expect(settles).toBe(1);
  });
});

describe("caching headers", () => {
  const vary = (res: Response) => (res.headers.get("Vary") ?? "").toLowerCase();

  function cachingApp() {
    const app = new Hono<Env>();
    app.use("*", gateFor(stub().facilitator));
    app.get("/json", (c) => c.json({ ok: 1 }));
    app.get("/raw", () => new Response("raw", { headers: { "Cache-Control": "public, max-age=60", Vary: "Accept-Encoding" } }));
    app.get("/redirect", () => Response.redirect("https://example.com/", 302));
    // workerd's fetch() answers with immutable headers; bun does not enforce that guard, so this Response does.
    app.get("/fetched", () => {
      const res = new Response("raw", { headers: { "Cache-Control": "public, max-age=60", Vary: "Accept-Encoding" } });
      for (const method of ["set", "append", "delete"]) Object.defineProperty(res.headers, method, { value: () => { throw new TypeError("immutable headers"); } });
      return res;
    });
    return app;
  }

  it("marks the 402 and an error answer no-store and Vary: PAYMENT-SIGNATURE", async () => {
    const app = cachingApp();
    const challenge = await app.request("/json");
    expect([challenge.status, challenge.headers.get("Cache-Control"), vary(challenge)]).toEqual([402, "no-store", "payment-signature"]);
    const bad = await app.request("/json", { headers: { [SIG]: "not-base64!" } });
    expect([bad.status, bad.headers.get("Cache-Control"), vary(bad)]).toEqual([400, "no-store", "payment-signature"]);
  });

  it.each([
    ["/json", 200, "payment-signature"],
    ["/raw", 200, "accept-encoding, payment-signature"],
    ["/redirect", 302, "payment-signature"],
    ["/fetched", 200, "accept-encoding, payment-signature"],
  ])("marks the paid answer of %s no-store and Vary: PAYMENT-SIGNATURE, keeping its own Vary", async (path, status, varies) => {
    const app = cachingApp();
    const res = await app.request(path, { headers: { [SIG]: await pay(app, path) } });
    expect([res.status, res.headers.get("Cache-Control"), vary(res), res.headers.has("PAYMENT-RESPONSE")]).toEqual([status, "no-store", varies, true]);
  });

  it("marks a chargeOnDelivery response the same way", async () => {
    const { facilitator } = stub();
    const gate = gateFor(facilitator);
    const app = new Hono<Env>();
    app.get("/r", (c) => chargeOnDelivery(c, gate, async () => ({ n: 1 })));
    const challenge = await app.request("/r");
    expect([challenge.status, challenge.headers.get("Cache-Control"), vary(challenge)]).toEqual([402, "no-store", "payment-signature"]);
    const paid = await app.request("/r", { headers: { [SIG]: await pay(app, "/r") } });
    expect([paid.status, paid.headers.get("Cache-Control"), vary(paid)]).toEqual([200, "no-store", "payment-signature"]);
    expect(paid.headers.get("PAYMENT-RESPONSE")).toBeTruthy();
  });
});
