// The wire format of the `xrpl` method's `charge` intent (draft-xrpl-charge-00), shared by the server and the client. The
// schema is field for field the one xrpl-mpp-sdk sends and accepts, so either side can talk to the other implementation.
import { Method, z } from "mppx";
import { isValidClassicAddress } from "xrp-dev/address";
import { NETWORK_PRESETS } from "xrp-dev/client";
import { bytesToHex, sha512Half } from "xrp-dev/crypto";

/** About how long a ledger takes to close, to turn a deadline in time into one in ledgers. */
export const LEDGER_INTERVAL_MS = 4_000;

const CLASSIC_ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const HEX64 = /^[0-9A-Fa-f]{64}$/;
const UINT32 = z.int().check(z.minimum(0), z.maximum(0xffff_ffff));

export const charge = Method.from({
  name: "xrpl",
  intent: "charge",
  schema: {
    credential: {
      payload: z.discriminatedUnion("type", [
        // A Payment encodes to well under 1 KB; the cap bounds what reaches the decoder.
        z.object({ type: z.literal("transaction"), blob: z.string().check(z.regex(/^[0-9A-Fa-f]+$/), z.maxLength(8192)) }),
        z.object({ type: z.literal("hash"), hash: z.string().check(z.regex(HEX64)) }),
      ]),
    },
    request: z.object({
      // Drops for XRP, the token's own units for an issued currency or an MPT. No sign, no exponent.
      amount: z.string().check(z.minLength(1), z.maxLength(32), z.regex(/^\d+(\.\d+)?$/)),
      // "XRP", or the JSON of `{ currency, issuer }` or `{ mpt_issuance_id }`.
      currency: z.string().check(z.minLength(1)),
      recipient: z.string().check(z.regex(CLASSIC_ADDRESS)),
      description: z.optional(z.string()),
      externalId: z.optional(z.string()),
      methodDetails: z.optional(
        z.object({
          reference: z.optional(z.string()),
          network: z.optional(z.string()),
          // Read from a challenge, never written by a route (input `never`): one value for several challenges would let
          // a stranger present a payer's public hash for a challenge of its own. This server binds to the challenge id.
          invoiceId: z.optional(z.custom<string, never>((value) => typeof value === "string" && HEX64.test(value))),
          destinationTag: z.optional(UINT32),
          sourceTag: z.optional(UINT32),
          memos: z.optional(z.array(z.object({ type: z.optional(z.string()), format: z.optional(z.string()), data: z.optional(z.string()) }))),
        }),
      ),
    }),
  },
});

export type IssuedCurrency = { currency: string; issuer: string };
export type MptCurrency = { mpt_issuance_id: string };
export type Currency = "XRP" | IssuedCurrency | MptCurrency;

export const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const CURRENCY_CODE = /^(?:[A-Za-z0-9?!@#$%^&*<>(){}[\]|]{3}|[0-9A-Fa-f]{40})$/;

/** The asset a challenge names. Throws on anything else, including `XRP` as an issued currency's code. */
export const parseCurrency = (value: unknown): Currency => {
  if (value === "XRP") return value;
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`currency is neither "XRP" nor JSON: ${value}`);
    }
  }
  if (isRecord(parsed)) {
    const keys = Object.keys(parsed).sort().join();
    const { currency, issuer, mpt_issuance_id } = parsed;
    if (keys === "currency,issuer" && typeof currency === "string" && typeof issuer === "string" && CURRENCY_CODE.test(currency) && currency.toUpperCase() !== "XRP" && isValidClassicAddress(issuer)) {
      return { currency, issuer };
    }
    if (keys === "mpt_issuance_id" && typeof mpt_issuance_id === "string" && /^[0-9A-Fa-f]{48}$/.test(mpt_issuance_id)) return { mpt_issuance_id };
  }
  throw new Error(`not an XRPL currency: ${typeof value === "string" ? value : JSON.stringify(value)}`);
};

/** How a currency travels in a challenge: `"XRP"`, or the JSON of the object. */
export const serializeCurrency = (currency: Currency): string => {
  const c = parseCurrency(currency);
  return c === "XRP" ? c : JSON.stringify(c);
};

/** The `InvoiceID` that binds a Payment to one challenge: SHA-512Half of the challenge id's UTF-8, upper-case hex. */
export const invoiceIdFor = (challengeId: string): string => bytesToHex(sha512Half(new TextEncoder().encode(challengeId)));

/** A node's `server_info.network_id` names `network`. Mainnet nodes may leave it out (0); any other network must say it. */
export const isNetworkId = (id: unknown, network: string): boolean =>
  Object.values(NETWORK_PRESETS).some((preset) => preset.key === `xrpl:${network}` && preset.networkId === id) || (id === undefined && network === "mainnet");

/** The credential's `source`, which names the paying account. */
export const didFor = (network: string, address: string): string => `did:pkh:xrpl:${network}:${address}`;

/** The account a `did:pkh:xrpl:{network}:{address}` names, or `undefined` for anything else. */
export const addressFromDid = (source: unknown): string | undefined => {
  if (typeof source !== "string") return undefined;
  const [did, pkh, xrpl, network, address, ...rest] = source.split(":");
  return did === "did" && pkh === "pkh" && xrpl === "xrpl" && network && address && rest.length === 0 && isValidClassicAddress(address) ? address : undefined;
};

// A ledger value as mantissa and exponent. The ledger rewrites issued-currency values ("1.10" comes back "1.1", a tiny one as
// "1e-20"), so values are compared as numbers, exactly, and never as strings or IEEE doubles.
const parseDecimal = (value: string): { m: bigint; e: number } | undefined => {
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value);
  if (!match || match[1] === "" && (match[2] ?? "") === "") return undefined;
  const fraction = match[2] ?? "";
  return { m: BigInt(`${match[1]}${fraction}` || "0"), e: Number(match[3] ?? 0) - fraction.length };
};

/** `a - b` in sign only (-1, 0, 1), or `undefined` when either is not a non-negative decimal. */
export const compareDecimal = (a: string, b: string): number | undefined => {
  const x = parseDecimal(a);
  const y = parseDecimal(b);
  if (!x || !y) return undefined;
  const e = Math.min(x.e, y.e);
  const l = x.m * 10n ** BigInt(x.e - e);
  const r = y.m * 10n ** BigInt(y.e - e);
  return l === r ? 0 : l < r ? -1 : 1;
};
