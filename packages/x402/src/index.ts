/**
 * x402 v2 exact-scheme gate for Hono.
 *
 * Wire-compatible with x402-xrpl 0.3.3 (headers, invoice match, facilitator /verify and /settle).
 * `fetch` is always called as a free function: workerd rejects a method extracted from globalThis.
 * The `upto` scheme is refused at construction: x402 `exact` settles before the handler, and `upto` settles an amount the handler decides.
 */
import type { Context, MiddlewareHandler } from "hono";

export const X402_PROTOCOL = { version: 2, scheme: "exact", library: "x402-xrpl@0.3.3" } as const;

export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";

const X402_SECURE = "x402Secure";

export type JsonRecord = { [key: string]: JsonValue };
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonRecord;

export type PaymentRequirements = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  /** Same bag the ledger stores: any JSON object, not only the fields this gate writes. */
  extra?: { [key: string]: unknown } | null;
};

export type InvoiceStore = {
  put(invoiceId: string, reqs: PaymentRequirements[], params: { ttlSeconds: number }): Promise<void> | void;
  get(invoiceId: string): Promise<PaymentRequirements[] | undefined> | PaymentRequirements[] | undefined;
  consume(invoiceId: string): Promise<void> | void;
  /**
   * Optional, atomic: take the invoice for one request. Returns `true` for the first caller and `false`
   * for every other caller until `release`, `consume` or the TTL. A store shared by several processes
   * MUST implement it (Redis: `SET claim:<invoiceId> 1 NX EX <ttlSeconds>`, a key apart from the invoice's own), or two
   * processes can both deliver one payment.
   */
  claim?(invoiceId: string, params: { ttlSeconds: number }): Promise<boolean> | boolean;
  /**
   * Optional: drop a claim when the request ends, so a failed attempt can be retried before the TTL. The gate does
   * not call it after a settlement whose outcome is unknown, or whose invoice it could not `consume`: that claim stays
   * for the whole invoice lifetime (the gate claims with the invoice's TTL) so no other signed payment for the invoice
   * can settle a second time, and the same signature cannot be retried either; the client asks for a new invoice. A
   * store without `claim` cannot hold it.
   */
  release?(invoiceId: string): Promise<void> | void;
};

export type PaymentOption = {
  asset: string;
  amount: string;
  issuer?: string;
  extra?: JsonRecord;
};

type VerifyResult =
  | { isValid: true; payer?: string; extensions?: JsonRecord }
  | { isValid: false; invalidReason?: string; payer?: string; extensions?: JsonRecord };

type Settlement =
  | { success: true; transaction: string; network?: string; payer?: string; extensions?: JsonRecord; paymentResponseHeader?: string }
  | { success: false; errorReason?: string; network?: string; payer?: string; extensions?: JsonRecord };

export type X402SettlementContext = {
  invoiceId: string;
  paymentRequirements: PaymentRequirements;
  /** Set only after a successful settlement, so `success` is always `true` and `transaction` is present. */
  settlement: Extract<Settlement, { success: true }>;
  payer?: string;
};

export type Facilitator = {
  verify(params: { paymentHeader: string; paymentRequirements: PaymentRequirements }): Promise<VerifyResult>;
  settle(params: {
    paymentHeader: string;
    paymentRequirements: PaymentRequirements;
    extensions?: JsonRecord;
  }): Promise<Settlement>;
  createX402SecureRequirements?(params: {
    resource: { url: string; description: string; mimeType: string };
    paymentRequirements: PaymentRequirements[];
    merchant?: JsonRecord;
    requestedPolicyId?: string;
  }): Promise<JsonRecord>;
};

export type RequirePaymentOptions = {
  price: string | number;
  payToAddress: string;
  scheme?: "exact";
  /** CAIP-2 id of the ledger the payment settles on, e.g. `xrpl:0` (mainnet) or `xrpl:1` (testnet). Required. */
  network: string;
  asset?: string;
  issuer?: string;
  maxTimeoutSeconds?: number;
  resource?: string;
  description?: string;
  mimeType?: string;
  extra?: JsonRecord;
  paymentOptions?: PaymentOption[];
  facilitatorIdentity?: { id: string; name?: string };
  sourceTag?: number;
  facilitatorUrl?: string;
  facilitatorHeaders?: Record<string, string>;
  facilitator?: Facilitator;
  invoiceStore?: InvoiceStore;
  invoiceTtlSeconds?: number;
  invoiceIdFactory?: () => string;
  x402SecurePolicyId?: string;
  merchantId?: string;
  origin?: string;
  routeId?: string;
  /**
   * An MPP route made by mppx, such as `mppx.charge({ amount: "1", currency: "usd", decimals: 2 })` with `stripe.spt(...)`
   * for cards. The middleware then also offers MPP (`WWW-Authenticate: Payment`, or mppx's payment page to a browser) in
   * its 402, and pays an `Authorization: Payment` credential through it; a route with `settle: "after-handler"` settles
   * once the handler answered below 400, and a failed settlement answers mppx's 402 (500 when its outcome is unknown) in
   * place of the handler's body.
   * `chargeOnDelivery` offers x402 alone: an MPP charge settles at once, before anything is produced.
   */
  mpp?: (request: Request) => Promise<unknown>;
};

type GateEnv = { Variables: { x402?: X402SettlementContext } };

/** A plain middleware: mount it with `app.use(path, gate)`. */
export type PaymentGate<E extends GateEnv = GateEnv> = MiddlewareHandler<E>;

type GateConfig = {
  params: RequirePaymentOptions;
  facilitator: Facilitator;
  invoices: InvoiceStore;
  invoiceTtlSeconds: number;
  scheme: string;
  network: string;
  asset: string;
  maxTimeoutSeconds: number;
  /** Requests this gate has settled and handed on: a second mount of the same gate on the route must not charge again. */
  settled: WeakSet<object>;
};

/** What `chargeOnDelivery` needs from a gate. Kept off the public type: a verify-only gate would deliver for free. */
type GateInternals<E extends GateEnv> = {
  invoices: InvoiceStore;
  invoiceTtlSeconds: number;
  verifyOnly: MiddlewareHandler<E>;
  verified(c: object): boolean;
  settled(c: object): boolean;
};

const gateInternals = new WeakMap<object, unknown>();
const uncacheable = new WeakSet<object>();
const inflight = new Map<string, object>();
/**
 * Requests whose settlement outcome is unknown, or whose settled invoice was not consumed: `withClaim` keeps their claim
 * until it expires instead of releasing it.
 */
const keepClaim = new WeakSet<object>();

/** Per-request timeout for each facilitator call. */
const FACILITATOR_TIMEOUT_MS = 30_000;

// Anywhere in the list: mppx also reads a credential that follows another scheme (`Bearer ..., Payment ...`).
const MPP_CREDENTIAL = /(?:^|,)\s*Payment\s/i;
// The message of mppx's MissingReceiptResponseError, which it does not export.
const MISSING_RESPONSE = "withReceipt() requires a response argument";

/**
 * What an mppx route answers; `rejection` (an identity refusal) is ignored, the x402 offer stands. A route with
 * `settle: "after-handler"` settles in `withReceipt`, which then returns a Promise: of the receipted response, or of
 * mppx's 402 when that settlement fails (500 when its outcome is unknown).
 */
type MppResult =
  | { status: 402; challenge: Response }
  | { status: 200; withReceipt(response: Response): Promise<Response>; management(): Promise<Response | undefined> };

function mppResultOf(value: unknown): MppResult {
  if (isRecord(value) && value.status === 402 && value.challenge instanceof Response) return { status: 402, challenge: value.challenge };
  if (isRecord(value) && value.status === 200 && typeof value.withReceipt === "function") {
    const withReceipt = value.withReceipt;
    return {
      status: 200,
      async withReceipt(response) {
        const stamped: unknown = await withReceipt.call(value, response);
        if (!(stamped instanceof Response)) throw new Error("invalid_mpp_receipt_response");
        return stamped;
      },
      // A method's management action (a session's channel open, a voucher) is answered by `withReceipt()` without a
      // response, and the paid handler must not run; any other route refuses the call, as mppx's own middleware expects.
      async management() {
        try {
          const answer: unknown = await withReceipt.call(value);
          return answer instanceof Response ? answer : undefined;
        } catch (e) {
          // Any other failure is a management action's own: taken for "none", the handler would run without a payment for it.
          if (e instanceof Error && e.message === MISSING_RESPONSE) return undefined;
          throw e;
        }
      },
    };
  }
  throw new Error("invalid_mpp_result");
}

/**
 * One request at a time per invoice: in this process through `inflight`, and across processes through the store's
 * `claim` when it has one. The owner context may re-enter; a duplicate gets 409. The claim lasts `ttlSeconds` (the
 * invoice's own lifetime), so a settlement whose outcome is unknown blocks the invoice until it expires anyway.
 * A crashed process therefore frees the invoice only at its expiry; the client can then ask for a new one.
 */
async function withClaim<T>(invoices: InvoiceStore, ttlSeconds: number, invoiceId: string | undefined, c: Pick<Context, "json">, run: () => Promise<T>): Promise<T | Response> {
  if (!invoiceId) return run();
  const owner = inflight.get(invoiceId);
  if (owner === c) return run();
  if (owner) return c.json({ error: "payment_in_progress" }, 409);
  inflight.set(invoiceId, c);
  let claimed = false;
  try {
    if (invoices.claim) {
      if (!(await invoices.claim(invoiceId, { ttlSeconds }))) return c.json({ error: "payment_in_progress" }, 409);
      claimed = true;
    }
    return await run();
  } finally {
    inflight.delete(invoiceId);
    if (claimed && !keepClaim.has(c)) {
      try {
        await invoices.release?.(invoiceId);
      } catch {
        /* the claim expires on its own */
      }
    }
  }
}

/** 402s, errors and paid responses depend on the payment header and must never come out of a shared cache. */
function markUncacheable(c: Pick<Context, "header">): void {
  if (uncacheable.has(c)) return;
  uncacheable.add(c);
  c.header("Cache-Control", "no-store");
  c.header("Vary", HEADER_PAYMENT_SIGNATURE, { append: true });
}

/**
 * Stamp the final response: a `Response` returned by the handler does not carry `c.header` values, and assigning a new
 * `c.res` brings the previous response's headers back over it.
 */
function finalizeHeaders<E extends GateEnv>(c: Context<E>, vary: readonly string[], paymentResponse?: string): void {
  const apply = (headers: Headers) => {
    headers.set("Cache-Control", "no-store");
    if (paymentResponse !== undefined) headers.set(HEADER_PAYMENT_RESPONSE, paymentResponse);
    for (const name of vary) {
      if (!headers.get("Vary")?.split(",").some((v) => [name.toLowerCase(), "*"].includes(v.trim().toLowerCase()))) headers.append("Vary", name);
    }
  };
  try {
    apply(c.res.headers);
  } catch {
    // Immutable headers (a fetched Response). Hono's setter copies the old headers over the new response, so the new
    // one is stamped after it is set; the setter's copy is mutable.
    c.res = new Response(c.res.body, c.res);
    apply(c.res.headers);
  }
}

/** Only a browser's CORS preflight (both headers) skips the gate; any other OPTIONS is gated like a GET. */
function isCorsPreflight(c: Context): boolean {
  return c.req.method === "OPTIONS" && !!c.req.header("Origin") && !!c.req.header("Access-Control-Request-Method");
}

// ponytail: process-local cap; a shared deployment should pass its own `invoiceStore` with real eviction.
const MAX_MEMORY_INVOICES = 10_000;

class MemoryInvoices implements InvoiceStore {
  private readonly map = new Map<string, { expiresAtMs: number; rows: PaymentRequirements[] }>();
  private readonly claims = new Map<string, number>();

  put(invoiceId: string, reqs: PaymentRequirements[], params: { ttlSeconds: number }): void {
    const now = Date.now();
    if (this.map.size >= MAX_MEMORY_INVOICES) {
      for (const [id, item] of this.map) if (item.expiresAtMs <= now) this.map.delete(id);
      // A kept claim (`keepClaim`) is never released, so expired ones go here too.
      for (const [id, until] of this.claims) if (until <= now) this.claims.delete(id);
      // Still full: drop the oldest (Map keeps insertion order) so unauthenticated 402s cannot grow memory without bound.
      // The cast: the map holds at least MAX_MEMORY_INVOICES keys here, so the first key exists.
      while (this.map.size >= MAX_MEMORY_INVOICES) this.map.delete(this.map.keys().next().value as string);
    }
    this.map.set(invoiceId, { expiresAtMs: now + params.ttlSeconds * 1000, rows: reqs });
  }

  get(invoiceId: string): PaymentRequirements[] | undefined {
    const item = this.map.get(invoiceId);
    if (!item) return undefined;
    if (item.expiresAtMs <= Date.now()) {
      this.map.delete(invoiceId);
      return undefined;
    }
    return item.rows;
  }

  consume(invoiceId: string): void {
    this.map.delete(invoiceId);
    this.claims.delete(invoiceId);
  }

  claim(invoiceId: string, params: { ttlSeconds: number }): boolean {
    const now = Date.now();
    const until = this.claims.get(invoiceId);
    if (until !== undefined && until > now) return false;
    this.claims.set(invoiceId, now + params.ttlSeconds * 1000);
    return true;
  }

  release(invoiceId: string): void {
    this.claims.delete(invoiceId);
  }
}

export class FacilitatorHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;

  constructor(status: number, body: unknown, headers: Headers) {
    super(`facilitator_http_error:${status}`);
    this.name = "FacilitatorHttpError";
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

/** Calls `fetch` as a function, never as a method. */
export function createFacilitator(baseUrl: string, headers: Record<string, string> = {}): Facilitator {
  const root = baseUrl.replace(/\/+$/, "");
  const call = (input: string, init: RequestInit) => fetch(input, init);

  const requestJson = async (path: string, init: RequestInit): Promise<unknown> => {
    const response = await call(root + path, { ...init, signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS) });
    const text = await response.text();
    let json: unknown;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    if (!response.ok) throw new FacilitatorHttpError(response.status, json, response.headers);
    return json;
  };

  return {
    async verify(params) {
      const json = await requestJson("/verify", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: canonical(facilitatorBody(params.paymentHeader, params.paymentRequirements)),
      });
      return verifyFromWire(json);
    },
    async settle(params) {
      const body = {
        ...facilitatorBody(params.paymentHeader, params.paymentRequirements),
        ...(params.extensions ? { extensions: params.extensions } : {}),
      };
      const json = await requestJson("/settle", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: canonical(body),
      });
      return settlementFromWire(json);
    },
    async createX402SecureRequirements(params) {
      const body = {
        resource: params.resource,
        paymentRequirements: params.paymentRequirements,
        ...(params.merchant ? { merchant: params.merchant } : {}),
        ...(params.requestedPolicyId ? { requestedPolicyId: params.requestedPolicyId } : {}),
      };
      const json = await requestJson("/verifiable-intent/requirements", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: canonical(body),
      });
      if (!isJsonRecord(json)) throw new Error("invalid_x402_secure_requirements_response");
      return json;
    },
  };
}

type Verified = {
  invoiceId: string;
  selected: PaymentRequirements;
  verification: Extract<VerifyResult, { isValid: true }>;
  paymentSignature: string;
};

/**
 * Hono middleware for x402 v2 `exact` payments. Mount it with `app.use(path, gate)`; `network` is required.
 *
 * - The facilitator is the trust boundary for the ledger: the gate checks that it answered for this payment
 *   (`isValid`/`success`, a `transaction`, the gate's network) but never reads the ledger itself.
 * - Only a real CORS preflight (`OPTIONS` with `Origin` and `Access-Control-Request-Method`) skips the gate: mount
 *   `cors()` first and do not serve content from an `OPTIONS` handler.
 * - Invoices are bound to this gate's requirements and URL. A store shared by several processes must implement
 *   `InvoiceStore.claim`. After a settlement of unknown outcome the invoice stays claimed until it expires
 *   (`invoiceTtlSeconds`), so it cannot be settled twice.
 */
export function requirePayment<E extends GateEnv>(params: RequirePaymentOptions): PaymentGate<E> {
  if (!params.facilitator && !params.facilitatorUrl) {
    throw new Error("facilitator or facilitatorUrl is required");
  }
  if (params.facilitator && params.facilitatorUrl) throw new Error("set facilitator or facilitatorUrl, not both");
  if ("path" in params) throw new Error("the `path` option was removed: mount the gate with app.use(path, gate)");
  if ("settle" in params) throw new Error("the `settle` option was removed: the gate always settles; use chargeOnDelivery to settle after producing");
  // The type allows only "exact"; untyped callers still pass "upto", which deserves the specific reason.
  const scheme: string | undefined = params.scheme;
  if (scheme === "upto") throw new Error("the `upto` scheme is not supported: this gate settles x402 payments before the handler, and `upto` settles an amount the handler decides");
  if (scheme != null && scheme !== X402_PROTOCOL.scheme) throw new Error(`unsupported scheme ${JSON.stringify(scheme)}: only "exact" is supported`);
  if (!params.network) throw new Error('network is required, e.g. "xrpl:0" (mainnet) or "xrpl:1" (testnet)');
  if (!/^xrpl:\d+$/.test(params.network)) throw new Error(`network must be a CAIP-2 XRPL id of the form "xrpl:<number>", e.g. "xrpl:0" (mainnet) or "xrpl:1" (testnet); got ${JSON.stringify(params.network)}`);
  if (!params.payToAddress || params.price == null || params.price === "") throw new Error("payToAddress and price are required");
  // String(1e-7) is "1e-7": a number price must already be whole drops (or units) to serialize as an amount.
  if (typeof params.price === "number" && !(Number.isSafeInteger(params.price) && params.price >= 0)) throw new Error(`price as a number must be a non-negative safe integer; got ${params.price}`);
  const cfg: GateConfig = {
    params,
    facilitator: params.facilitator ?? createFacilitator(params.facilitatorUrl ?? "", params.facilitatorHeaders),
    invoices: params.invoiceStore ?? new MemoryInvoices(),
    invoiceTtlSeconds: params.invoiceTtlSeconds ?? 900,
    scheme: params.scheme ?? X402_PROTOCOL.scheme,
    network: params.network,
    asset: params.asset ?? "XRP",
    maxTimeoutSeconds: params.maxTimeoutSeconds ?? 600,
    settled: new WeakSet<object>(),
  };
  for (const { asset, amount } of requirementsFor(cfg)) {
    if (asset === "XRP" && !/^\d+$/.test(amount)) throw new Error(`an XRP price is a whole number of drops (1 XRP = 1000000); got ${JSON.stringify(amount)}`);
  }
  const { facilitator, invoices } = cfg;
  const verifiedByRequest = new WeakMap<object, Verified>();

  const handle =
    (settle: boolean): MiddlewareHandler<E> =>
    async (c, next) => {
      if (isCorsPreflight(c)) return next();
      // Mounted twice on one route (say "*" and "/r"): the outer gate has settled, the inner one lets the request through.
      if (settle && cfg.settled.has(c)) return next();
      markUncacheable(c);
      const mpp = settle ? params.mpp : undefined;
      if (mpp) c.header("Vary", "Authorization", { append: true });

      const signature = c.req.header(HEADER_PAYMENT_SIGNATURE);
      if (!signature) {
        const answer = mpp && mppResultOf(await mpp(c.req.raw.clone()));
        // mppx decides whether the request carries a credential, and has charged it by now: its 200 is never dropped.
        if (answer?.status === 200) return serveMpp(c, next, cfg, answer);
        // `ok`: the service worker script of mppx's payment page, which it serves on the route's own URL.
        if (answer && (answer.challenge.ok || MPP_CREDENTIAL.test(c.req.header("Authorization") ?? ""))) return answer.challenge;
        return challenge(c, cfg, { mppChallenge: answer?.challenge });
      }

      const cached = verifiedByRequest.get(c);
      if (cached && settle) return finishSettle(c, next, cfg, cached);

      let decoded: ReturnType<typeof decodeSignature>;
      try {
        decoded = decodeSignature(signature);
      } catch (err) {
        return c.json({ error: `invalid_payment_signature_header:${messageOf(err)}` }, 400);
      }
      const invoiceId = invoiceIdOfPayload(decoded.payload);
      if (!invoiceId) return c.json({ error: "missing_invoiceId" }, 400);
      return withClaim(invoices, cfg.invoiceTtlSeconds, invoiceId, c, async () => {
        const issued = await invoices.get(invoiceId);
        if (!issued?.length) return c.json({ error: "unknown_invoice_id" }, 400);
        const { rows, fingerprint: issuedFor } = unstamp(issued);
        // An invoice opens only the gate, and the resource, it was issued for, at the price this request asks today.
        if (!issuedFor || issuedFor !== (await fingerprintOf(requirementsFor(cfg), resourceOf(c, params)))) {
          return challenge(c, cfg, { error: "invoice_not_for_this_resource" });
        }
        const selected = rows.find((row) => requirementsMatch(row, decoded.accepted));
        if (!selected) return c.json({ error: "payment_requirements_mismatch" }, 402);

        const paidSecure = isRecord(decoded.extensions) ? decoded.extensions[X402_SECURE] : undefined;
        if (params.x402SecurePolicyId && !isRecord(paidSecure)) {
          return challenge(c, cfg, { existing: rows, error: "x402_secure_extension_required" });
        }

        let verification: VerifyResult;
        try {
          verification = await facilitator.verify({ paymentHeader: signature, paymentRequirements: selected });
        } catch (err) {
          const transient = transientFailure(err, "verify");
          if (transient) return transientResponse(c, transient);
          return c.json({ error: `verify_http_error:${messageOf(err)}` }, 502);
        }
        if (!verification.isValid) {
          return challenge(c, cfg, { existing: rows, error: `verify_failed:${verification.invalidReason ?? ""}` });
        }
        // With a secure policy the facilitator's decision token is the proof the policy ran: no token, no settle.
        if (params.x402SecurePolicyId && !decisionToken(verification)) {
          return challenge(c, cfg, { existing: rows, error: "x402_secure_decision_token_missing" });
        }
        const verified = { invoiceId, selected, verification, paymentSignature: signature };
        verifiedByRequest.set(c, verified);
        if (!settle) return next();
        return finishSettle(c, next, cfg, verified);
      });
    };

  const gate = handle(true);
  gateInternals.set(gate, { invoices, invoiceTtlSeconds: cfg.invoiceTtlSeconds, verifyOnly: handle(false), verified: (c) => verifiedByRequest.has(c), settled: (c) => cfg.settled.has(c) } satisfies GateInternals<E>);
  return gate;
}

/**
 * With a payment, verify first. Run `produce` only after that. Settle only when `produce` returns a
 * JSON object, then attach `PAYMENT-RESPONSE`. A `Response` from `produce` is returned unsettled.
 * Use it instead of mounting the gate on the route: the middleware settles before the handler runs.
 */
export async function chargeOnDelivery<E extends GateEnv>(
  c: Context<E>,
  gate: PaymentGate<E>,
  produce: () => Promise<JsonRecord | Response>,
): Promise<Response> {
  // The cast: the map is keyed by gate, and `requirePayment` stores the internals of that gate's own `E`.
  const internals = gateInternals.get(gate) as GateInternals<E> | undefined;
  if (!internals) throw new Error("chargeOnDelivery needs a gate made by requirePayment");
  if (internals.settled(c)) throw new Error("chargeOnDelivery: this gate is also mounted as middleware on the route and has already settled the request; use one or the other");
  const signature = c.req.header(HEADER_PAYMENT_SIGNATURE);
  // verifyOnly, not the gate: the gate would also offer, and charge, MPP before produce() ran.
  if (!signature) return (await internals.verifyOnly(c, async () => {})) ?? c.json({}, 402);
  markUncacheable(c);
  // Hold the invoice across verify, produce and settle so a duplicate request cannot run produce() a second time.
  let claimId: string | undefined;
  try {
    claimId = invoiceIdOfPayload(decodeSignature(signature).payload);
  } catch {
    /* the gate answers a malformed header with 400 */
  }
  return withClaim(internals.invoices, internals.invoiceTtlSeconds, claimId, c, async () => {
    let passed = false;
    const refused = await internals.verifyOnly(c, async () => {
      passed = true;
    });
    // `passed` alone is not proof: the gate also calls next for a CORS preflight, unverified.
    if (!passed || !internals.verified(c)) return refused ?? c.json({}, 402);
    const delivered = await produce();
    if (delivered instanceof Response) return delivered;
    let settled = false;
    const refusal = await gate(c, async () => {
      settled = true;
    });
    return settled ? c.json(delivered) : (refusal ?? c.json({}, 402));
  });
}

async function finishSettle<E extends GateEnv>(c: Context<E>, next: () => Promise<void>, cfg: GateConfig, verified: Verified): Promise<Response | void> {
  const token = decisionToken(verified.verification);
  let settlement: Settlement;
  try {
    settlement = await cfg.facilitator.settle({
      paymentHeader: verified.paymentSignature,
      paymentRequirements: verified.selected,
      ...(token ? { extensions: { [X402_SECURE]: { decisionToken: token } } } : {}),
    });
  } catch (err) {
    const transient = transientFailure(err, "settle");
    if (transient) return transientResponse(c, transient);
    keepClaim.add(c);
    // A facilitator answer the gate cannot read (`invalid_settlement_response`) says as little as one that names the
    // settlement attempted: both are 409, like a malformed answer from a custom facilitator.
    if ((err instanceof FacilitatorHttpError && isRecord(err.body) && err.body.settlementAttempted === true) || messageOf(err) === "invalid_settlement_response") {
      return settlementUnknown(c, err instanceof FacilitatorHttpError ? err : undefined);
    }
    return c.json(
      { error: `settle_http_error:${messageOf(err)}`, reason: "settlement_status_unknown", retryable: false, phase: "settle", settlementAttempted: true },
      502,
    );
  }
  if (!settlement.success) {
    if (outcomeUnknownReason(settlement.errorReason)) {
      keepClaim.add(c);
      return settlementUnknown(c);
    }
    return challenge(c, cfg, { existing: [verified.selected], error: `settle_failed:${settlement.errorReason ?? ""}` });
  }
  // The facilitator did settle something, just not what this invoice asked for (or a custom one returned what the type
  // forbids): a 402 here would invite a second payment on an unconsumed invoice.
  if (typeof settlement.transaction !== "string" || !settlement.transaction.trim() || (settlement.network != null && settlement.network !== cfg.network)) {
    keepClaim.add(c);
    return settlementUnknown(c);
  }
  try {
    await cfg.invoices.consume(verified.invoiceId);
  } catch {
    // The money moved, so the request is served all the same; the claim, kept until it expires, stands in for the
    // consumed invoice. A store without `claim` leaves the invoice open.
    keepClaim.add(c);
  }
  const header =
    settlement.paymentResponseHeader ??
    base64Utf8(
      canonical({
        success: true,
        transaction: settlement.transaction,
        network: settlement.network ?? cfg.network,
        payer: settlement.payer ?? "",
        ...(settlement.extensions ? { extensions: settlement.extensions } : {}),
      }),
    );
  c.header(HEADER_PAYMENT_RESPONSE, header);
  c.set("x402", {
    invoiceId: verified.invoiceId,
    paymentRequirements: verified.selected,
    settlement,
    ...(verified.verification.payer ?? settlement.payer ? { payer: verified.verification.payer ?? settlement.payer } : {}),
  });
  cfg.settled.add(c);
  await next();
  if (c.finalized) finalizeHeaders(c, [HEADER_PAYMENT_SIGNATURE], header);
}

/**
 * mppx verifies and charges in one call, so the handler runs only after the money moved, like the x402 middleware; a
 * route with `settle: "after-handler"` charges in `withReceipt`, once the handler answered.
 */
async function serveMpp<E extends GateEnv>(c: Context<E>, next: () => Promise<void>, cfg: GateConfig, result: MppResult & { status: 200 }): Promise<Response | void> {
  const management = await result.management();
  if (management) {
    c.res = management;
    finalizeHeaders(c, [HEADER_PAYMENT_SIGNATURE, "Authorization"]);
    return c.res;
  }
  cfg.settled.add(c);
  // Not `c.res.headers`: reading `c.res` creates a response, whose headers Hono then writes over the handler's own.
  const before = c.body(null).headers;
  await next();
  if (!c.finalized) return;
  const receipted = await result.withReceipt(c.res);
  // Hono's setter copies the old response's headers onto the new one: an unpaid handler's Set-Cookie would ride on mppx's
  // 402 or 500, and its own Payment-Receipt would replace mppx's. A receipted response already has the handler's headers.
  c.res = undefined;
  c.res = receipted;
  if (!receipted.headers.has("Payment-Receipt")) {
    // The middleware before the gate is not the unpaid handler: without cors()'s headers a browser cannot read the refusal.
    const own = new Set(receipted.headers.keys());
    for (const [name, value] of before) if (!own.has(name) && name !== "vary" && name !== "content-type") c.header(name, value, { append: true });
  }
  const vary = before.get("Vary")?.split(",").map((name) => name.trim()) ?? [];
  finalizeHeaders(c, [...vary, HEADER_PAYMENT_SIGNATURE, "Authorization"]);
}

function resourceOf(c: Context, params: RequirePaymentOptions): string {
  return params.resource ?? new URL(c.req.url).href;
}

/** The requirements THIS gate asks of THIS request now; the invoice id is added when an invoice is issued. */
function requirementsFor(cfg: GateConfig, invoiceId?: string): PaymentRequirements[] {
  const { params, scheme, network, asset, maxTimeoutSeconds } = cfg;
  const options = params.paymentOptions?.length
    ? params.paymentOptions
    : [{ asset, amount: String(params.price) }];
  return options.map((opt) => {
    const extra: JsonRecord = { ...(params.extra ?? {}), ...(opt.extra ?? {}) };
    const issuer = opt.issuer ?? params.issuer;
    if (issuer) extra.issuer = issuer;
    if (extra.sourceTag == null && params.sourceTag != null) extra.sourceTag = params.sourceTag;
    if (extra.facilitator == null && params.facilitatorIdentity) extra.facilitator = { ...params.facilitatorIdentity };
    if (invoiceId) extra.invoiceId = invoiceId;
    return { scheme, network, amount: String(opt.amount), asset: String(opt.asset), payTo: params.payToAddress, maxTimeoutSeconds, extra };
  });
}

// The fingerprint rides inside the stored rows' `extra` (the clients never see it: `unstamp` strips it on read),
// so any store that persists `extra` binds the invoice to its gate without a contract change.
const FINGERPRINT_KEY = "x402GateFingerprint";

/** SHA-256 over what the payment is for: network, asset (+ issuer), amount, payee and resource. */
async function fingerprintOf(rows: PaymentRequirements[], resource: string): Promise<string> {
  const accepts = rows.map((r) => ({
    network: r.network,
    asset: r.asset,
    amount: r.amount,
    payTo: r.payTo,
    issuer: isRecord(r.extra) ? (r.extra.issuer ?? null) : null,
  }));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical({ resource, accepts })));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function stamp(rows: PaymentRequirements[], fingerprint: string): PaymentRequirements[] {
  return rows.map((row) => ({ ...row, extra: { ...row.extra, [FINGERPRINT_KEY]: fingerprint } }));
}

/** The rows as issued to the client, and the fingerprint they were stored with (absent unless every row agrees). */
function unstamp(stamped: PaymentRequirements[]): { rows: PaymentRequirements[]; fingerprint?: string } {
  const fingerprints = new Set<unknown>();
  const rows = stamped.map((row) => {
    const { [FINGERPRINT_KEY]: fingerprint, ...extra } = row.extra ?? {};
    fingerprints.add(fingerprint);
    return { ...row, extra };
  });
  const [only] = fingerprints;
  return { rows, ...(fingerprints.size === 1 && typeof only === "string" && only ? { fingerprint: only } : {}) };
}

/** `existing`: re-offer an issued invoice instead of issuing a new one. `mppChallenge`: mppx's 402, offered beside x402. */
async function challenge<E extends GateEnv>(
  c: Context<E>,
  cfg: GateConfig,
  { existing, error = `${HEADER_PAYMENT_SIGNATURE} header is required`, mppChallenge }: { existing?: PaymentRequirements[]; error?: string; mppChallenge?: Response | undefined } = {},
): Promise<Response> {
  const { params, facilitator, invoices } = cfg;
  const invoiceId = existing ? invoiceIdOf(existing[0]) : (params.invoiceIdFactory ?? defaultInvoiceId)();
  if (!existing && !invoiceId) throw new Error("invoiceIdFactory returned an empty invoice id");
  const rows = existing ?? requirementsFor(cfg, invoiceId);
  const resourceUrl = resourceOf(c, params);
  if (!existing && invoiceId) await invoices.put(invoiceId, stamp(rows, await fingerprintOf(rows, resourceUrl)), { ttlSeconds: cfg.invoiceTtlSeconds });
  let extensions: JsonRecord = {};
  if (params.x402SecurePolicyId) {
    if (!facilitator.createX402SecureRequirements) {
      return c.json({ error: "x402_secure_requirements_error:facilitator_has_no_secure_requirements" }, 502);
    }
    try {
      const merchant: JsonRecord = {};
      if (params.merchantId) merchant.merchantId = params.merchantId;
      if (params.origin) merchant.origin = params.origin;
      if (params.routeId) merchant.routeId = params.routeId;
      const response = await facilitator.createX402SecureRequirements({
        resource: { url: resourceUrl, description: params.description ?? "", mimeType: params.mimeType ?? "application/json" },
        paymentRequirements: rows,
        merchant,
        requestedPolicyId: params.x402SecurePolicyId,
      });
      const secure = response[X402_SECURE];
      if (!isRecord(secure)) throw new Error("invalid_x402_secure_requirements_response");
      extensions = { [X402_SECURE]: secure };
    } catch (err) {
      return c.json({ error: `x402_secure_requirements_error:${messageOf(err)}` }, 502);
    }
  }
  const body = {
    x402Version: X402_PROTOCOL.version,
    error,
    resource: { url: resourceUrl, description: params.description ?? "", mimeType: params.mimeType ?? "application/json" },
    accepts: rows,
    extensions,
  };
  c.header(HEADER_PAYMENT_REQUIRED, base64Utf8(canonical(body)));
  if (mppChallenge) {
    const authenticate = mppChallenge.headers.get("WWW-Authenticate");
    if (authenticate) c.header("WWW-Authenticate", authenticate);
    // mppx answers a browser with its payment page (the `html` option of `stripe.spt`); x402 clients read the header.
    const type = mppChallenge.headers.get("Content-Type") ?? "";
    if (type.startsWith("text/html")) {
      c.header("Content-Type", type);
      return c.body(await mppChallenge.text(), 402);
    }
  }
  return c.json(body, 402);
}

function facilitatorBody(paymentHeader: string, paymentRequirements: PaymentRequirements) {
  return { paymentPayload: decodeSignature(paymentHeader).wire, paymentRequirements };
}

function decodeSignature(base64: string): {
  accepted: PaymentRequirements;
  payload: JsonRecord;
  extensions?: JsonRecord;
  wire: JsonRecord;
} {
  const data: unknown = JSON.parse(new TextDecoder().decode(base64ToBytes(base64)));
  if (!isJsonRecord(data)) throw new Error("invalid_payment_payload");
  if (asInt(data.x402Version) !== 2) throw new Error("invalid_x402_version");
  const accepted = requirementsFromWire(data.accepted);
  if (!isRecord(data.payload)) throw new Error("invalid_payload");
  const extensions = isRecord(data.extensions) ? data.extensions : undefined;
  return { accepted, payload: data.payload, ...(extensions ? { extensions } : {}), wire: data };
}

function requirementsFromWire(data: unknown): PaymentRequirements {
  if (!isRecord(data)) throw new Error("invalid_payment_requirements");
  const scheme = asString(data.scheme);
  const network = asString(data.network);
  const payTo = asString(data.payTo ?? data.pay_to);
  const asset = asString(data.asset ?? data.currency);
  const amount = asString(data.amount ?? data.maxAmountRequired ?? data.max_amount_required);
  const maxTimeoutSeconds = asInt(data.maxTimeoutSeconds ?? data.max_timeout_seconds);
  if (!scheme || !network || !payTo || !asset || !amount || maxTimeoutSeconds == null) throw new Error("invalid_payment_requirements");
  const issuer = asString(data.issuer);
  const invoiceId = asString(data.invoiceId ?? data.invoice_id);
  let extra = isRecord(data.extra) ? { ...data.extra } : data.extra === null ? null : undefined;
  if (issuer || invoiceId) {
    const bag = extra ?? {};
    if (issuer && bag.issuer == null) bag.issuer = issuer;
    if (invoiceId && bag.invoiceId == null) bag.invoiceId = invoiceId;
    extra = bag;
  }
  return { scheme, network, payTo, asset, amount, maxTimeoutSeconds, ...(extra !== undefined ? { extra } : {}) };
}

function verifyFromWire(data: unknown): VerifyResult {
  if (!isJsonRecord(data) || typeof data.isValid !== "boolean") throw new Error("invalid_verify_response");
  const invalidReason = asString(data.invalidReason);
  const payer = asString(data.payer);
  const extensions = isRecord(data.extensions) ? data.extensions : undefined;
  const common = { ...(payer ? { payer } : {}), ...(extensions ? { extensions } : {}) };
  return data.isValid ? { isValid: true, ...common } : { isValid: false, ...(invalidReason ? { invalidReason } : {}), ...common };
}

function settlementFromWire(data: unknown): Settlement {
  if (!isJsonRecord(data) || typeof data.success !== "boolean") throw new Error("invalid_settlement_response");
  const transaction = asString(data.transaction);
  const network = asString(data.network);
  const payer = asString(data.payer);
  const errorReason = asString(data.errorReason);
  const extensions = isRecord(data.extensions) ? data.extensions : undefined;
  const paymentResponseHeader = asString(data.paymentResponseHeader);
  const common = { ...(network ? { network } : {}), ...(payer ? { payer } : {}), ...(extensions ? { extensions } : {}) };
  if (!data.success) return { success: false, ...(errorReason ? { errorReason } : {}), ...common };
  if (!transaction) throw new Error("invalid_settlement_response");
  return { success: true, transaction, ...(paymentResponseHeader ? { paymentResponseHeader } : {}), ...common };
}

function requirementsMatch(a: PaymentRequirements, b: PaymentRequirements): boolean {
  return a.scheme === b.scheme && a.network === b.network && a.amount === b.amount && a.asset === b.asset && a.payTo === b.payTo && a.maxTimeoutSeconds === b.maxTimeoutSeconds && invoiceIdOf(a) === invoiceIdOf(b) && issuerOf(a) === issuerOf(b);
}

function issuerOf(row: PaymentRequirements): unknown {
  return isRecord(row.extra) ? row.extra.issuer : undefined;
}

function invoiceIdOf(row: PaymentRequirements | undefined): string | undefined {
  const extra = row?.extra;
  const id = isRecord(extra) ? extra.invoiceId : undefined;
  return typeof id === "string" && id ? id : undefined;
}

function decisionToken(verification: VerifyResult): string | undefined {
  const secure = verification.extensions?.[X402_SECURE];
  if (!isRecord(secure)) return undefined;
  return typeof secure.decisionToken === "string" && secure.decisionToken ? secure.decisionToken : undefined;
}

type Transient = { error: string; reason: string; retryable: true; retryAfter: number; correlationId: string; phase: "verify" | "settle"; settlementAttempted: false };

/** A facilitator refusal that says nothing was attempted in `phase` and the request can be repeated. */
function transientFailure(err: unknown, phase: Transient["phase"]): Transient | undefined {
  if (!(err instanceof FacilitatorHttpError) || !isRecord(err.body)) return undefined;
  if (err.body.retryable !== true || err.body.phase !== phase || err.body.settlementAttempted !== false) return undefined;
  const reason = typeof err.body.reason === "string" && err.body.reason ? err.body.reason : "facilitator_unavailable";
  const raw = err.headers.get("Retry-After") ?? err.body.retryAfter ?? 30;
  const parsed = Number(raw);
  const retryAfter = Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 30;
  const correlationId = String(err.headers.get("X-Correlation-ID") ?? err.body.correlationId ?? "");
  return { error: reason, reason, retryable: true, retryAfter, correlationId, phase, settlementAttempted: false };
}

function transientResponse(c: Pick<Context, "header" | "json">, transient: Transient): Response {
  c.header("Retry-After", String(transient.retryAfter));
  if (transient.correlationId) c.header("X-Correlation-ID", transient.correlationId);
  return c.json(transient, 503);
}

// Not confirmed against the facilitator's source (not vendored here): these prefixes are taken to be its
// "transaction may have been submitted" reasons, so a `success: false` carrying one means the outcome is unknown.
function outcomeUnknownReason(reason: string | undefined): boolean {
  return typeof reason === "string" && ["submit_failed:", "submit_missing_tx_hash", "validation_failed:"].some((prefix) => reason.startsWith(prefix));
}

function settlementUnknown(c: Pick<Context, "header" | "json">, err?: FacilitatorHttpError): Response {
  const body = err && isRecord(err.body) ? err.body : {};
  const correlationId = String(err?.headers.get("X-Correlation-ID") ?? body.correlationId ?? "");
  if (correlationId) c.header("X-Correlation-ID", correlationId);
  return c.json({ error: "settlement_status_unknown", reason: "settlement_status_unknown", retryable: false, correlationId, phase: "settle", settlementAttempted: true }, 409);
}

function defaultInvoiceId(): string {
  return crypto.randomUUID().replace(/-/g, "").toUpperCase();
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return isRecord(value) && isJsonValue(value);
}

function invoiceIdOfPayload(payload: JsonRecord): string | undefined {
  return typeof payload.invoiceId === "string" ? payload.invoiceId : undefined;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function asInt(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isInteger(n) ? n : undefined;
}

function canonical(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  // A null-prototype target: assigning "__proto__" on a plain object would set its prototype and drop the key.
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
  return out;
}

function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
