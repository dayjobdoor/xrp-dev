// The client side of the `xrpl` charge (draft-xrpl-charge-00): answers a challenge with a Payment that the caller's wallet
// signs, as a signed blob for the server to submit (pull, the default) or as the hash of one it submitted itself (push).
import { Credential, Method, z } from "mppx";
import { autofill, Client, ClientError, NETWORKS, PUBLIC_RPC_URLS, submitAndWait, type Network } from "xrp-dev/client";
import type { TxJson } from "xrp-dev/codec";
import { bytesToHex } from "xrp-dev/crypto";
import { charge as method, compareDecimal, didFor, invoiceIdFor, isNetworkId, isRecord, LEDGER_INTERVAL_MS, parseCurrency, type Currency } from "./method.js";

export { didFor, invoiceIdFor, type Currency, type IssuedCurrency, type MptCurrency } from "./method.js";

/** Signs a transaction without giving its key away, as `Wallet` of `xrp-dev/wallet` does. */
export interface Signer {
  readonly address: string;
  sign(tx: TxJson): { tx_blob: string; hash: string } | Promise<{ tx_blob: string; hash: string }>;
}

export interface ChargeParameters {
  wallet: Signer;
  /**
   * Pins the ledger: a challenge for another network is refused rather than signed, since one key controls the same
   * address on every network. Without it the client follows the challenge's network.
   */
  network?: Network;
  /** The node, `https://` (JSON-RPC) or `wss://`. Default the public node of the network. */
  rpcUrl?: string;
  /** `"pull"` (default): the server submits the signed blob. `"push"`: this client submits and sends the hash. */
  mode?: "pull" | "push";
  /** Refuses a challenge whose recipient is not one of these. */
  expectedRecipient?: string | readonly string[];
  /**
   * Refuses a challenge for more than this, in the challenge's units (drops for XRP). It bounds the price, not the spend:
   * a token issuer's transfer fee (up to 100 % for an issued currency, 50 % for an MPT) and the network fee come on top.
   */
  maxAmount?: string;
  /** Refuses a challenge whose `currency` is not one of these strings (`"XRP"`, or the JSON a server sends). */
  allowedCurrencies?: readonly string[];
}

// What `autofill` of `xrp-dev/client` gives LastLedgerSequence (`LAST_LEDGER_OFFSET` in its effect/client.ts), before the cap
// from the challenge's `expires`.
const LEDGERS_AHEAD = 20;
// Push pays before it presents: the payment must be validated this many ledgers before `expires`, so the credential still
// arrives in time.
const PUSH_MARGIN_LEDGERS = 2;
const TRANSFER_RATE_PARITY = 1_000_000_000n;
// An MPT's TransferFee is in tenths of a basis point: 100,000 is 100 %.
const MPT_FEE_UNIT = 100_000n;
// An issued-currency amount holds at most 16 significant digits.
const IOU_DIGITS = 16;

/** Push mode sent the payment and lost the node's answer: it may still be applied, so look `hash` up with the `tx` method before paying again. */
export class PaymentPendingError extends Error {
  override name = "PaymentPendingError";
  readonly hash: string;
  constructor(hash: string, cause: unknown) {
    super(`the payment ${hash} may still be applied (${cause instanceof Error ? cause.message : String(cause)}): look it up with the tx method before paying again`, { cause });
    this.hash = hash;
  }
}

const refuse = (detail: string) => new Error(`[CHALLENGE_REJECTED] ${detail}`);

const hexUtf8 = (s: string) => bytesToHex(new TextEncoder().encode(s));

/** `value × rate / 10^9`, rounded up to what an issued-currency amount can hold, as a plain decimal. */
const withTransferRate = (value: string, rate: bigint): string => {
  const [whole = "", fraction = ""] = value.split(".");
  let m = BigInt(`${whole}${fraction}`) * rate;
  let e = -fraction.length - 9;
  const excess = m.toString().length - IOU_DIGITS;
  if (excess > 0) {
    const unit = 10n ** BigInt(excess);
    m = m / unit + (m % unit === 0n ? 0n : 1n);
    e += excess;
  }
  if (e >= 0) return `${m}${"0".repeat(e)}`;
  const digits = m.toString().padStart(-e + 1, "0");
  return `${digits.slice(0, e)}.${digits.slice(e)}`.replace(/\.?0+$/, "");
};

/**
 * The `xrpl` method's `charge` for `Mppx.create({ methods: [...] })` of `mppx/client`. Before it signs it refuses (throws
 * `[CHALLENGE_REJECTED] ...`) a challenge outside the bounds set here, for another network than the pinned one, or
 * expiring before a ledger can close. An issued currency or MPT whose issuer charges a transfer fee gets a SendMax
 * covering it; a payment through another issuer's token (path finding) is not built.
 */
export const charge = (parameters: ChargeParameters) => {
  const { wallet, network: pinnedNetwork, rpcUrl, mode: defaultMode = "pull", expectedRecipient, maxAmount, allowedCurrencies } = parameters;
  return Method.toClient(method, {
    context: z.object({ mode: z.optional(z.enum(["push", "pull"])) }),
    async createCredential({ challenge, context }) {
      const { request } = challenge;
      const { amount, recipient } = request;
      const details = request.methodDetails ?? {};
      if (expectedRecipient !== undefined && ![expectedRecipient].flat().includes(recipient)) throw refuse(`recipient ${recipient} is not an expected one`);
      if (allowedCurrencies !== undefined && !allowedCurrencies.includes(request.currency)) throw refuse(`currency ${request.currency} is not an allowed one`);
      if (maxAmount !== undefined && (compareDecimal(amount, maxAmount) ?? 1) > 0) throw refuse(`amount ${amount} is above maxAmount ${maxAmount}`);
      const named = details.network;
      if (pinnedNetwork !== undefined && named !== undefined && named !== pinnedNetwork) throw refuse(`the challenge is for ${named}, and this client is pinned to ${pinnedNetwork}`);
      const network = pinnedNetwork ?? NETWORKS.find((n) => n === named);
      if (network === undefined) throw refuse(`the challenge names no known network (${named ?? "none"}); pass network`);
      let asset: Currency;
      try {
        asset = parseCurrency(request.currency);
      } catch (e) {
        throw refuse(e instanceof Error ? e.message : String(e));
      }
      if (asset === "XRP" && !/^\d+$/.test(amount)) throw refuse(`an XRP amount is whole drops, not ${amount}`);
      if (asset !== "XRP" && "mpt_issuance_id" in asset && !/^\d+$/.test(amount)) throw refuse(`an MPT amount is whole units, not ${amount}`);
      const mode = context?.mode ?? defaultMode;
      const expiresMs = challenge.expires === undefined ? Number.NaN : Date.parse(challenge.expires);
      // Measured again at each step that waits on the node or the signer, so their time comes out of the budget.
      const ledgersLeft = () => {
        const left = expiresMs - Date.now();
        return left > LEDGER_INTERVAL_MS ? Math.ceil(left / LEDGER_INTERVAL_MS) - (mode === "push" ? PUSH_MARGIN_LEDGERS : 0) : 0;
      };
      const tooLate = () => refuse("the challenge expires before the payment could be validated");
      if (!(ledgersLeft() >= 1)) throw tooLate();

      const node = new Client(rpcUrl ?? PUBLIC_RPC_URLS[network]);
      try {
        // A node of the caller's choosing may sit on another ledger than the challenge's; the payment would land there.
        if (rpcUrl !== undefined) {
          const info = await node.request("server_info");
          const id = isRecord(info) && isRecord(info.info) ? info.info.network_id : undefined;
          if (!isNetworkId(id, network)) throw refuse(`the node at rpcUrl is on network ${String(id ?? "unknown")}, not ${network}`);
        }
        const current = await node.request("ledger_current");
        if (!isRecord(current) || typeof current.ledger_current_index !== "number") throw new Error("the node reported no current ledger index");
        const budget = ledgersLeft();
        if (!(budget >= 1)) throw tooLate();
        const tx: TxJson = {
          TransactionType: "Payment",
          Account: wallet.address,
          Destination: recipient,
          Amount: asset === "XRP" ? amount : { ...asset, value: amount },
          // The binding that ties this payment to this challenge alone (draft section 9.4).
          InvoiceID: details.invoiceId?.toUpperCase() ?? invoiceIdFor(challenge.id),
          // Not past `expires`: an intercepted blob must not outlive the challenge.
          LastLedgerSequence: current.ledger_current_index + Math.min(LEDGERS_AHEAD, budget),
          ...(details.destinationTag === undefined ? {} : { DestinationTag: details.destinationTag }),
          ...(details.sourceTag === undefined ? {} : { SourceTag: details.sourceTag }),
          ...(details.memos?.length
            ? {
                Memos: details.memos.map(({ type, format, data }) => ({
                  Memo: { ...(type ? { MemoType: hexUtf8(type) } : {}), ...(format ? { MemoFormat: hexUtf8(format) } : {}), ...(data ? { MemoData: hexUtf8(data) } : {}) },
                })),
              }
            : {}),
        };
        // The issuer takes its transfer fee from what the sender sends, so without SendMax the payment delivers nothing.
        if (asset !== "XRP" && "issuer" in asset && wallet.address !== asset.issuer && recipient !== asset.issuer) {
          const issuerInfo = await node.request("account_info", { account: asset.issuer, ledger_index: "validated" });
          const rate = isRecord(issuerInfo) && isRecord(issuerInfo.account_data) ? issuerInfo.account_data.TransferRate : undefined;
          if (typeof rate === "number" && BigInt(rate) > TRANSFER_RATE_PARITY) tx.SendMax = { ...asset, value: withTransferRate(amount, BigInt(rate)) };
        }
        // The same for an MPT between two holders: without SendMax it fails with tecPATH_PARTIAL (XLS-33). The sender's cost
        // is rounded up (fixCleanup3_5_0), so is this.
        if (asset !== "XRP" && "mpt_issuance_id" in asset) {
          const entry = await node.request("ledger_entry", { mpt_issuance: asset.mpt_issuance_id, ledger_index: "validated" });
          const issuance = isRecord(entry) && isRecord(entry.node) ? entry.node : undefined;
          const fee = issuance?.TransferFee;
          if (typeof fee === "number" && fee > 0 && wallet.address !== issuance?.Issuer && recipient !== issuance?.Issuer) {
            tx.SendMax = { ...asset, value: String((BigInt(amount) * (MPT_FEE_UNIT + BigInt(fee)) + MPT_FEE_UNIT - 1n) / MPT_FEE_UNIT) };
          }
        }
        const { tx_blob, hash } = await wallet.sign(await autofill(node, tx));
        if (mode === "pull") {
          return Credential.serialize({ challenge, payload: { type: "transaction", blob: tx_blob }, source: didFor(network, wallet.address) });
        }
        // The signer may have taken the margin: a payment then validated too late to present is money for nothing.
        if (!(ledgersLeft() >= 1)) throw tooLate();
        const sent = await submitAndWait(node, tx_blob).catch((cause: unknown) => {
          // The node refused it, or the ledger can no longer apply it: nothing was paid.
          if (cause instanceof ClientError && ["rippled_error", "rejected", "expired"].includes(cause.reason)) throw cause;
          throw new PaymentPendingError(hash, cause);
        });
        if (sent.transaction_result !== "tesSUCCESS") throw new Error(`the payment ${hash} failed on the ledger: ${sent.transaction_result}`);
        return Credential.serialize({ challenge, payload: { type: "hash", hash }, source: didFor(network, wallet.address) });
      } finally {
        await node.disconnect();
      }
    },
  });
};
