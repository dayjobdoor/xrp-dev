// P04 runner: a Hono app with the gate, bundled with `hono` and run under workerd. The facilitator is a stub; the
// gate, Hono and WebCrypto are the runtime's.
import { Hono } from "hono";
import { chargeOnDelivery, requirePayment, type PaymentRequirements, type X402SettlementContext } from "../../src/index.js";

const facilitator = {
  verify: async () => ({ isValid: true as const, payer: "rPayer" }),
  settle: async () => ({ success: true as const, transaction: "ABC123", network: "xrpl:1", payer: "rPayer" }),
};
const gate = requirePayment({ network: "xrpl:1", payToAddress: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", price: "1000", facilitator });
const app = new Hono<{ Variables: { x402?: X402SettlementContext } }>();
app.use("/paid", gate);
app.get("/paid", (c) => c.json({ transaction: c.var.x402?.settlement.transaction }));
app.get("/deliver", (c) => chargeOnDelivery(c, gate, async () => ({ delivered: true })));

const signature = (accepted: PaymentRequirements) => btoa(JSON.stringify({ x402Version: 2, accepted, payload: { invoiceId: accepted.extra?.invoiceId } }));

export default {
  async fetch(): Promise<Response> {
    const out: Record<string, unknown> = {};
    for (const path of ["/paid", "/deliver"]) {
      const challenge = await app.request(path);
      const { accepts } = (await challenge.json()) as { accepts: PaymentRequirements[] };
      const paid = await app.request(path, { headers: { "PAYMENT-SIGNATURE": signature(accepts[0]) } });
      out[path] = {
        challenge: challenge.status,
        paymentRequired: challenge.headers.has("PAYMENT-REQUIRED"),
        paid: paid.status,
        paymentResponse: paid.headers.has("PAYMENT-RESPONSE"),
        body: await paid.json(),
      };
    }
    return Response.json(out);
  },
};
