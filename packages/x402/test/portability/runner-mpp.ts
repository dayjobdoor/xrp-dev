// P04 runner for the MPP path: the gate with an mppx Stripe route, bundled with `hono` and mppx, under workerd's default
// compatibility flags. The Stripe API is a stub that logs.
import { Hono } from "hono";
import { Fetch, stripe as stripeClient } from "mppx/client";
import { Mppx, stripe } from "mppx/server";
import { requirePayment } from "../../src/index.js";

const intents: unknown[] = [];
const stripeApi = { paymentIntents: { create: async (params: unknown) => (intents.push(params), { id: "pi_1", status: "succeeded" }) } };
const mppx = Mppx.create({ methods: [stripe.spt({ client: stripeApi, networkId: "net_test", paymentMethodTypes: ["card"] })], secretKey: "k".repeat(32) });
const facilitator = {
  verify: async () => ({ isValid: true as const }),
  settle: async () => ({ success: true as const, transaction: "TX" }),
};
const gate = requirePayment({ network: "xrpl:1", payToAddress: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", price: "1000", facilitator, mpp: mppx.charge({ amount: "1", currency: "usd", decimals: 2 }) });
const app = new Hono();
app.use("/paid", gate);
app.get("/paid", (c) => c.json({ data: "paid" }));

const cardBuyer = Fetch.from({
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => app.request(new Request(input, init)),
  methods: [...stripeClient({ createToken: async () => "spt_test", paymentMethod: "pm_card_visa" })],
});

export default {
  async fetch(): Promise<Response> {
    const offer = await app.request("http://shop.test/paid");
    const card = await cardBuyer("http://shop.test/paid");
    return Response.json({
      offer: { status: offer.status, x402: offer.headers.has("PAYMENT-REQUIRED"), mpp: /^Payment /.test(offer.headers.get("WWW-Authenticate") ?? "") },
      card: { status: card.status, receipt: card.headers.has("Payment-Receipt"), body: await card.json(), intents: intents.length },
    });
  },
};
