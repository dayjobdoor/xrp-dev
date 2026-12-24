// The server side of the `xrpl` charge (draft-xrpl-charge-00): issues the challenge, then verifies a credential against the
// ledger, in the order section 9 sets (local checks before any request to the node), and answers with a receipt.
import { Errors, Method, Receipt, type Store } from "mppx";
import { isValidClassicAddress } from "xrp-dev/address";
import { Client, ClientError, PUBLIC_RPC_URLS, submit, type Network } from "xrp-dev/client";
import { decode, hashTransaction, verifyTransaction } from "xrp-dev/codec";
import { bytesToHex } from "xrp-dev/crypto";
import { addressFromDid, charge as method, compareDecimal, invoiceIdFor, isNetworkId, isRecord, LEDGER_INTERVAL_MS, parseCurrency, serializeCurrency, type Currency } from "./method.js";

export { didFor, invoiceIdFor, type Currency, type IssuedCurrency, type MptCurrency } from "./method.js";

export interface ChargeParameters {
  /** The account every payment goes to. Server configuration only: a caller that could choose it would pay itself. */
  recipient: string;
  /** The ledger this server settles on; it goes into every challenge. */
  network: Network;
  /**
   * Remembers answered challenges and settled transaction hashes. It must be shared by every process that serves the
   * realm and outlive a restart: a store that forgets re-opens every window it closed. `Store.memory()` is for one process.
   */
  store: Store.AtomicStore;
  /** What the routes charge in. Default `"XRP"` (amounts in drops). */
  currency?: Currency;
  /** The node, `https://` (JSON-RPC) or `wss://`. Default the public node of `network`. */
  rpcUrl?: string;
  /** Allows a plaintext `http://` or `ws://` node that is not on loopback. Settlement rests on this connection. */
  allowInsecureTransport?: boolean;
  /** Accepts a hash credential whose Payment carries no `InvoiceID`. Then any earlier payment with the same terms passes. */
  allowUnboundPushMode?: boolean;
  /** Validated ledgers the payment's ledger must be buried under, its own included. Default 1. */
  minLedgerConfirmations?: number;
  /**
   * Longest `expires` window of the routes' challenges, in ms (mppx sets `expires`, 5 minutes by default); bounds how old
   * the payment of a hash or a blob may be. A hash for a longer window cannot be dated and is answered 500. Default 300000.
   */
  maxChallengeLifetime?: number;
  /** How long one verification waits for the ledger, in ms. Default 60000. */
  pollTimeout?: number;
  /** Time between looks at the ledger, in ms. Default 1000. */
  pollInterval?: number;
}

/** What a settled charge adds to the base receipt: the hash (also the `reference`) and the validated ledger it is in. */
export interface XrplReceiptFields {
  txHash: string;
  ledgerIndex: number;
}

// Ledgers of slack for clock drift and close-time jitter when a deadline in time becomes one in ledgers.
const SLACK_LEDGERS = 4;
// Slack for clocks that differ between the processes sharing the store.
const RETENTION_SKEW_MS = 60_000;
const TF_PARTIAL_PAYMENT = 0x0002_0000;
// A hash the node has never seen is asked about this many more times, for propagation, and then refused: anyone can make
// up hashes, and each one would otherwise hold a request open for the whole poll budget.
const PUSH_NOT_FOUND_RETRIES = 2;
// The blob's Sequence or Ticket is spent, by this very blob or by another transaction.
const SPENT = ["tefPAST_SEQ", "tefALREADY", "tefNO_TICKET"];
/** The node answered the request with this error of rippled's. */
const answeredWith = (e: unknown, code: string) => e instanceof ClientError && e.reason === "rippled_error" && e.code === code;

// A busy node, a dropped connection or a cut answer says nothing about the payment: asking again may work. Shorter than
// `submitAndWait`'s list: `rejected` and `expired` come only from it, and this server never calls it.
const retryable = (e: unknown): e is ClientError => e instanceof ClientError && e.reason !== "aborted" && e.reason !== "bad_input";

// Ledger results in the vocabulary of the draft's Failure Handling: an error never carries the raw result.
const RESULTS: Record<string, [code: string, detail: string]> = {
  tecUNFUNDED_PAYMENT: ["INSUFFICIENT_BALANCE", "the sender cannot cover the amount plus its reserve"],
  tecNO_DST: ["RECIPIENT_NOT_FOUND", "the destination account does not exist"],
  tecPATH_DRY: ["PAYMENT_PATH_FAILED", "no path can deliver the issued currency: usually the recipient holds no trustline to the issuer, a trustline or the issuer is frozen, or the issuer does not allow rippling"],
  tecPATH_PARTIAL: ["PAYMENT_PATH_FAILED", "the path cannot deliver the full amount"],
  tecNO_LINE: ["MISSING_TRUSTLINE", "there is no trustline for the issued currency"],
  tecNO_AUTH: ["TRUSTLINE_NOT_AUTHORIZED", "the trustline is not authorized"],
  tecFROZEN: ["TRUSTLINE_FROZEN", "the trustline or the issuer is frozen"],
  tecMPT_NOT_AUTHORIZED: ["MPT_NOT_AUTHORIZED", "the holder is not authorized for the MPT"],
  tecMPT_LOCKED: ["MPT_LOCKED", "the MPT holding is locked"],
  tecINSUFFICIENT_RESERVE: ["INSUFFICIENT_RESERVE", "the reserve requirement is not met"],
  tecINSUFF_FEE: ["INSUFFICIENT_FEE", "the fee is below the current minimum"],
  terINSUF_FEE_B: ["INSUFFICIENT_FEE", "the fee is below the current minimum"],
  tefPAST_SEQ: ["SUBMISSION_FAILED", "the sequence is spent: the blob was already submitted"],
  tefALREADY: ["SUBMISSION_FAILED", "the blob was already submitted"],
  tefBAD_AUTH: ["INVALID_SIGNATURE", "the signing key is not valid for the account"],
  tefMASTER_DISABLED: ["INVALID_SIGNATURE", "the signing key is not valid for the account"],
  temBAD_AMOUNT: ["INVALID_AMOUNT", "the amount is malformed or zero"],
  // The cause depends on the account's settings, which the result does not carry; an MPT payment narrows it below.
  tecNO_PERMISSION: ["DESTINATION_PERMISSION_DENIED", "the destination refused the payment; the usual cause is deposit authorization on the recipient"],
};

const fail = (code: string, detail: string) => new Errors.VerificationFailedError({ reason: `[${code}] ${detail}` });

/**
 * The payment may have been made, and only the same credential may be sent again. mppx answers a 500 up to 0.24.0, and
 * after it a 402 `payment-outcome-unknown` without a challenge, on which its client sends that credential by itself. Not a
 * `PaymentError` of ours: a 402 with a challenge would have the client pay again.
 */
const outcomeUnknown = (hash: string, cause: unknown) => new Errors.BroadcastOutcomeUnknownError({ transactionHash: `0x${hash}`, cause });

/** The Payment fields verification compares, read from a decoded blob or a node's answer. */
interface Payment {
  TransactionType: unknown;
  Account: unknown;
  Destination: unknown;
  /** `Amount`, or `DeliverMax` as API version 2 names it. An upper bound: `delivered_amount` says what arrived. */
  Amount: unknown;
  Flags: unknown;
  InvoiceID: unknown;
  DestinationTag: unknown;
  SourceTag: unknown;
  LastLedgerSequence: unknown;
  Sequence: unknown;
  TicketSequence: unknown;
}

const readPayment = (tx: Record<string, unknown>): Payment => ({
  TransactionType: tx.TransactionType,
  Account: tx.Account,
  Destination: tx.Destination,
  Amount: tx.Amount ?? tx.DeliverMax,
  Flags: tx.Flags ?? 0,
  InvoiceID: tx.InvoiceID,
  DestinationTag: tx.DestinationTag,
  SourceTag: tx.SourceTag,
  LastLedgerSequence: tx.LastLedgerSequence,
  Sequence: tx.Sequence,
  TicketSequence: tx.TicketSequence,
});

/** What the challenge says the Payment must be. */
interface Terms {
  amount: string;
  asset: Currency;
  recipient: string;
  sender: string;
  invoiceId: string;
  invoiceIdRequired: boolean;
  destinationTag: number | undefined;
  sourceTag: number | undefined;
}

const sameHex = (a: unknown, b: string) => typeof a === "string" && a.toUpperCase() === b.toUpperCase();

/** A currency code's 20 bytes as hex. A node, the codec and the configuration may each write the same code as 3 characters or as hex. */
const currencyHex = (code: string) => (code.length === 40 ? code.toUpperCase() : `${"00".repeat(12)}${bytesToHex(new TextEncoder().encode(code))}${"00".repeat(5)}`);

const delivers = (amount: unknown, asset: Currency, value: string): boolean => {
  if (asset === "XRP") return typeof amount === "string" && compareDecimal(amount, value) === 0;
  if (!isRecord(amount) || typeof amount.value !== "string" || compareDecimal(amount.value, value) !== 0) return false;
  if ("mpt_issuance_id" in asset) return sameHex(amount.mpt_issuance_id, asset.mpt_issuance_id);
  return typeof amount.currency === "string" && currencyHex(amount.currency) === currencyHex(asset.currency) && amount.issuer === asset.issuer;
};

/** Section 9.3 and 9.4, against a decoded blob (no `delivered`) or the ledger's record of the transaction. */
const checkPayment = (tx: Payment, terms: Terms, delivered?: unknown): void => {
  if (tx.TransactionType !== "Payment") throw fail("NOT_A_PAYMENT", "the transaction is not a Payment");
  if (typeof tx.Flags !== "number" || (tx.Flags & TF_PARTIAL_PAYMENT) !== 0) throw fail("PARTIAL_PAYMENT", "a partial payment (tfPartialPayment) is not accepted");
  if (tx.Account !== terms.sender) throw fail("SOURCE_MISMATCH", `the payment is not from ${terms.sender}, the account the credential's source names`);
  if (tx.InvoiceID === undefined) {
    if (terms.invoiceIdRequired) throw fail("UNBOUND_PAYMENT", `the payment carries no InvoiceID; set it to ${terms.invoiceId} to bind it to this challenge`);
  } else if (!sameHex(tx.InvoiceID, terms.invoiceId)) {
    throw fail("INVOICE_ID_MISMATCH", `the payment's InvoiceID is not ${terms.invoiceId}`);
  }
  if (terms.destinationTag !== undefined && tx.DestinationTag !== terms.destinationTag) throw fail("TAG_MISMATCH", `the payment does not carry DestinationTag ${terms.destinationTag}`);
  if (terms.sourceTag !== undefined && tx.SourceTag !== terms.sourceTag) throw fail("TAG_MISMATCH", `the payment does not carry SourceTag ${terms.sourceTag}`);
  if (tx.Destination !== terms.recipient) throw fail("RECIPIENT_MISMATCH", `the payment does not go to ${terms.recipient}`);
  if (!delivers(delivered ?? tx.Amount, terms.asset, terms.amount)) throw fail("AMOUNT_MISMATCH", `the payment does not deliver ${terms.amount} of ${serializeCurrency(terms.asset)}`);
};

const ledgerFailure = (result: unknown, tx: Payment | undefined): Errors.VerificationFailedError => {
  if (result === "tecNO_PERMISSION" && isRecord(tx?.Amount) && "mpt_issuance_id" in tx.Amount) return fail("MPT_NOT_AUTHORIZED", "the holder is not authorized for the MPT");
  const [code, detail] = (typeof result === "string" && RESULTS[result]) || ["SUBMISSION_FAILED", "the ledger did not apply the payment"];
  return fail(code, detail);
};

const PRICED = ["amount", "currency", "recipient"] as const;
const TAGS = ["destinationTag", "sourceTag"] as const;

/** Section 13.7: the terms about to be verified are the ones this route charges. A term the route leaves unset is no demand. */
const matchRoute = (terms: Record<string, unknown>, route: Record<string, unknown>): void => {
  for (const field of PRICED) {
    if (route[field] !== undefined && route[field] !== terms[field]) throw fail(field === "amount" ? "AMOUNT_MISMATCH" : "SUBMISSION_FAILED", `the challenge's ${field} is not this route's`);
  }
  const want = isRecord(route.methodDetails) ? route.methodDetails : {};
  const got = isRecord(terms.methodDetails) ? terms.methodDetails : {};
  for (const key of TAGS) {
    if (want[key] !== undefined && got[key] !== want[key]) throw fail("SUBMISSION_FAILED", `the challenge's ${key} is not this route's`);
  }
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const assertSecureUrl = (rpcUrl: string, allowInsecure: boolean): void => {
  const url = new URL(rpcUrl);
  if (url.protocol === "https:" || url.protocol === "wss:" || allowInsecure) return;
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  throw new Error(`rpcUrl ${url.protocol}// is not encrypted, and settlement rests on what this node says: use https:// or wss://, or set allowInsecureTransport`);
};

/**
 * The `xrpl` method's `charge` for `Mppx.create({ methods: [...] })` of `mppx/server`. A route then charges with
 * `mppx.charge({ amount })` (drops for XRP) or `mppx["xrpl/charge"]`. Throws at construction on an invalid recipient,
 * currency or node URL, and on a request to a route whose XRP or MPT amount is not a whole number of drops or units, or
 * that sets `methodDetails.invoiceId`: each payment is bound to its own challenge. Name an order with a `destinationTag`, or with
 * `externalId`, which is not matched against the route: fulfil the order the receipt's `externalId` names.
 */
export const charge = (parameters: ChargeParameters) => {
  const {
    recipient,
    network,
    store,
    allowInsecureTransport = false,
    allowUnboundPushMode = false,
    minLedgerConfirmations = 1,
    maxChallengeLifetime = 300_000,
    pollTimeout = 60_000,
    pollInterval = 1_000,
  } = parameters;
  if (!isValidClassicAddress(recipient)) throw new Error(`recipient is not a classic address: ${recipient}`);
  const currency = serializeCurrency(parameters.currency ?? "XRP");
  const rpcUrl = parameters.rpcUrl ?? PUBLIC_RPC_URLS[network];
  assertSecureUrl(rpcUrl, allowInsecureTransport);
  // xrpl-mpp-sdk's key layout and record shapes, so the two implementations can share one store during a migration.
  const keys = { challenge: (id: string) => `xrpl:${network}:challenge:${id}`, tx: (hash: string) => `xrpl:${network}:tx:${hash.toUpperCase()}` };

  // The record carries its own deadline because the store has no TTL that every backend honours: a lapsed record is
  // overwritten in the same compare-and-set. `owner` lets this verification release only what it claimed.
  const isHeld = (record: unknown, now: number) => record !== null && !(isRecord(record) && typeof record.expiresAt === "number" && record.expiresAt <= now);
  const claim = (key: string, value: Record<string, unknown>, retentionMs: number, owner: string) =>
    store.update(key, (current): Store.Change<unknown, boolean> => {
      const now = Date.now();
      if (isHeld(current, now)) return { op: "noop", result: false };
      return { op: "set", value: { ...value, owner, expiresAt: now + retentionMs }, result: true };
    });
  const release = (key: string, owner: string) =>
    store.update(key, (current): Store.Change<unknown, undefined> => (isRecord(current) && current.owner === owner ? { op: "delete", result: undefined } : { op: "noop", result: undefined }));

  const ledgerIndex = async (node: Client, which: "current" | "validated"): Promise<number> => {
    const r = which === "current" ? await node.request("ledger_current") : await node.request("ledger", { ledger_index: "validated" });
    const index = isRecord(r) ? (which === "current" ? r.ledger_current_index : r.ledger_index) : undefined;
    if (typeof index !== "number") throw new Error(`the node reported no ${which} ledger index`);
    return index;
  };

  /** A LastLedgerSequence that lets the transaction land after `expires` would let an intercepted blob outlive the challenge. */
  const checkLastLedger = async (node: Client, lastLedger: unknown, expiresMs: number): Promise<void> => {
    const current = await ledgerIndex(node, "current");
    // Measured after the node answered, so a slow answer does not widen the cap.
    const left = expiresMs - Date.now();
    if (left <= LEDGER_INTERVAL_MS) throw fail("CHALLENGE_TOO_SHORT", "the challenge expires before another ledger closes");
    const cap = current + Math.ceil(left / LEDGER_INTERVAL_MS) + SLACK_LEDGERS;
    if (typeof lastLedger !== "number" || lastLedger > cap) throw fail("LAST_LEDGER_TOO_LATE", `LastLedgerSequence lets the transaction land after the challenge expires (cap ${cap})`);
  };

  /** Section 9.6: a payment validated before `notBeforeMs` is no proof of this challenge. */
  const checkAge = async (node: Client, txLedger: number, notBeforeMs: number): Promise<void> => {
    const now = Date.now();
    const earliest = (await ledgerIndex(node, "current")) - Math.ceil((now - notBeforeMs) / LEDGER_INTERVAL_MS) - SLACK_LEDGERS;
    if (txLedger < earliest) throw fail("PAYMENT_TOO_OLD", "the payment was validated before this challenge was issued");
  };

  /**
   * Whether validated ledger `index` has used the blob's Sequence or Ticket. A `tx` lookup that misses proves nothing (the
   * node may lack that ledger's history, or a public URL may send the lookup to another node); the account does.
   */
  const spentAt = async (node: Client, tx: Payment, index: number): Promise<boolean> => {
    if (typeof tx.TicketSequence === "number") {
      const entry = await node.request("ledger_entry", { ticket: { account: tx.Account, ticket_seq: tx.TicketSequence }, ledger_index: index }).catch((e: unknown) => {
        if (answeredWith(e, "entryNotFound")) return null;
        throw e;
      });
      return entry === null;
    }
    const info = await node.request("account_info", { account: tx.Account, ledger_index: index }).catch((e: unknown) => {
      if (answeredWith(e, "actNotFound")) return null;
      throw e;
    });
    const next = isRecord(info) && isRecord(info.account_data) ? info.account_data.Sequence : undefined;
    if (info !== null && typeof next !== "number") throw new Error("the node reported no Sequence for the payer");
    return typeof next === "number" && typeof tx.Sequence === "number" && next > tx.Sequence;
  };

  /** Waits until the transaction is in a validated ledger, buried deep enough, and succeeded there. `sent` is the blob's, for one this server submitted. */
  const awaitValidated = async (node: Client, hash: string, sent: Payment | undefined) => {
    const deadline = Date.now() + pollTimeout;
    let misses = 0;
    for (;;) {
      try {
        // Read first, so a transaction validated in between is not reported past its LastLedgerSequence.
        const validated = sent ? await ledgerIndex(node, "validated") : undefined;
        const found = await node.request("tx", { transaction: hash }).catch((e: unknown) => {
          if (!answeredWith(e, "txnNotFound")) throw e;
          // A submitted blob can lag behind in a node's database: only its LastLedgerSequence ends the wait.
          if (!sent && ++misses > PUSH_NOT_FOUND_RETRIES) throw new Error(`the node does not know transaction ${hash}`);
          return undefined;
        });
        if (isRecord(found) && found.validated === true) {
          const meta = isRecord(found.meta) ? found.meta : isRecord(found.metaData) ? found.metaData : {};
          const tx = isRecord(found.tx_json) ? found.tx_json : found;
          if (meta.TransactionResult !== "tesSUCCESS") throw ledgerFailure(meta.TransactionResult, readPayment(tx));
          if (typeof found.ledger_index !== "number") throw new Error("the node reported a validated transaction without its ledger index");
          if (minLedgerConfirmations <= 1 || (await ledgerIndex(node, "validated")) - found.ledger_index + 1 >= minLedgerConfirmations) {
            return { tx: readPayment(tx), delivered: meta.delivered_amount, ledgerIndex: found.ledger_index };
          }
        } else if (sent && validated !== undefined && typeof sent.LastLedgerSequence === "number" && validated > sent.LastLedgerSequence) {
          // Spent: by this payment, which a later lookup finds, or by another one, which the timeout then reports.
          if (!(await spentAt(node, sent, validated))) throw fail("SUBMISSION_FAILED", "the validated ledger passed the transaction's LastLedgerSequence without it");
        }
      } catch (e) {
        if (!retryable(e)) throw e;
      }
      if (Date.now() + pollInterval > deadline) throw new Error(`transaction ${hash} was not validated within ${pollTimeout} ms; it may still settle`);
      await sleep(pollInterval);
    }
  };

  type Context = Method.VerifyContext<typeof method>;

  /** Section 9 for the route and the clock, which the credential does not fix, so it runs on every call. */
  const checkContext = ({ credential, request: route }: Context): number => {
    const { challenge, payload } = credential;
    matchRoute(challenge.request, route);
    const expiresMs = challenge.expires === undefined ? Number.NaN : Date.parse(challenge.expires);
    if (!(expiresMs > Date.now())) throw new Errors.InvalidChallengeError({ id: challenge.id, reason: "the challenge has no expires or has expired" });
    // How old a hash may be is measured from `expires - maxChallengeLifetime`, which says nothing for a longer window.
    if (payload.type === "hash" && expiresMs - Date.now() > maxChallengeLifetime) throw outcomeUnknown(payload.hash.toUpperCase(), new Error("the challenge's expires is beyond maxChallengeLifetime, so a hash cannot be dated against it"));
    return expiresMs;
  };

  /** Section 9 for the credential itself, up to the first request to the node. */
  const checkCredential = (credential: Context["credential"], expiresMs: number) => {
    const { challenge, payload } = credential;
    const { request } = challenge;
    const sender = addressFromDid(credential.source);
    if (sender === undefined) throw new Errors.MalformedCredentialError({ reason: "the credential's source must be did:pkh:xrpl:{network}:{address}" });
    let asset: Currency;
    try {
      asset = parseCurrency(request.currency);
    } catch (e) {
      throw fail("SUBMISSION_FAILED", e instanceof Error ? e.message : String(e));
    }
    // Not from this server's routes: xrpl-mpp-sdk may have issued the challenge, with the same secret key.
    const explicitInvoiceId = request.methodDetails?.invoiceId;
    const terms: Terms = {
      amount: request.amount,
      asset,
      recipient: request.recipient,
      sender,
      invoiceId: explicitInvoiceId ?? invoiceIdFor(challenge.id),
      // A hash has no sequence to protect it, so the binding is all that ties it to this challenge.
      invoiceIdRequired: (payload.type === "hash" && !allowUnboundPushMode) || explicitInvoiceId !== undefined,
      destinationTag: request.methodDetails?.destinationTag,
      sourceTag: request.methodDetails?.sourceTag,
    };
    if (payload.type === "hash") return { terms, expiresMs, hash: payload.hash.toUpperCase(), pull: undefined };
    // A blob is checked before anything is claimed or sent, so a wrong one costs the payer nothing.
    let decoded: Record<string, unknown>;
    try {
      decoded = decode(payload.blob);
    } catch {
      throw new Errors.MalformedCredentialError({ reason: "the blob is not a serialized transaction" });
    }
    // The node would refuse a bad signature as an RPC error, not a payment failure, and only after the claims.
    if (!verifyTransaction(payload.blob)) throw fail("INVALID_SIGNATURE", "the blob's signature does not verify");
    const pull = { tx: readPayment(decoded), blob: payload.blob };
    // Without it a blob that does not settle in time stays valid for ever.
    if (pull.tx.LastLedgerSequence === undefined) throw fail("LAST_LEDGER_REQUIRED", "the blob has no LastLedgerSequence");
    checkPayment(pull.tx, terms);
    return { terms, expiresMs, hash: hashTransaction(payload.blob), pull };
  };
  // mppx calls `validate` and then `broadcast` with the same credential: decoding and verifying the blob once is enough.
  const checkedCredentials = new WeakMap<object, ReturnType<typeof checkCredential>>();
  /** Section 9 up to the first request to the node. Changes nothing, so it is all of `validate`. */
  const checked = (context: Context): ReturnType<typeof checkCredential> => {
    const expiresMs = checkContext(context);
    const known = checkedCredentials.get(context.credential);
    if (known) return known;
    const result = checkCredential(context.credential, expiresMs);
    checkedCredentials.set(context.credential, result);
    return result;
  };

  // Once a node has said it is on `network`, it is not asked again; a failed answer is asked again next time.
  let onNetwork: Promise<void> | undefined;
  /** A payment settled on another ledger than the challenge's is worth nothing here, so the node must say which it is on. */
  const nodeOnNetwork = (node: Client): Promise<void> =>
    (onNetwork ??= node.request("server_info").then((info) => {
      const id = isRecord(info) && isRecord(info.info) ? info.info.network_id : undefined;
      if (!isNetworkId(id, network)) throw new Error(`the node at ${rpcUrl} is on network ${String(id ?? "unknown")}, not ${network}`);
    })).catch((e: unknown) => {
      onNetwork = undefined;
      throw e;
    });

  /** Marks the hash paid. Exactly one verification wins, so a payment buys one receipt however many look it up. */
  const confirm = async (txKey: string, retentionMs: number): Promise<boolean> => {
    const confirmation = crypto.randomUUID();
    try {
      return await store.update(txKey, (current): Store.Change<unknown, boolean> => {
        // Its own `confirmation`: a store that lost the answer to its write and tried again.
        if (isRecord(current) && current.status === "confirmed") return { op: "noop", result: current.confirmation === confirmation };
        // The record carries its own `expiresAt`; a backend TTL would wrap it in a shape xrpl-mpp-sdk does not read.
        return { op: "set", value: { ...(isRecord(current) ? current : {}), status: "confirmed", confirmation, usedAt: new Date().toISOString(), expiresAt: Date.now() + retentionMs }, result: true };
      });
    } catch (e) {
      // Written, but the answer was lost: the payer would be refused from here on, with the payment spent.
      const record = await store.get(txKey).catch(() => undefined);
      if (isRecord(record) && record.confirmation === confirmation) return true;
      throw e;
    }
  };

  /** Records that this verification's blob may reach the node, so the same credential may later ask the ledger about it. */
  const markSubmitted = (challengeKey: string, owner: string) =>
    store.update(challengeKey, (current): Store.Change<unknown, undefined> =>
      isRecord(current) && current.owner === owner ? { op: "set", value: { ...current, submitted: true }, result: undefined } : { op: "noop", result: undefined },
    );

  /** When the challenge was answered with this very blob, which has not settled as far as the store knows; `undefined` if it was not. */
  const submittedEarlier = async (challengeKey: string, txKey: string, hash: string): Promise<number | undefined> => {
    const [answered, tx] = await Promise.all([store.get(challengeKey), store.get(txKey)]);
    return isRecord(answered) && answered.hash === hash && answered.submitted === true && isRecord(tx) && tx.status === "pending" ? Date.parse(String(answered.usedAt)) : undefined;
  };

  /** Submits a blob. Returns the refusal when nothing was applied; a lost answer throws, and the blob may be in the node. */
  const submitBlob = async (node: Client, pull: { tx: Payment; blob: string }): Promise<Errors.VerificationFailedError | undefined> => {
    const sent = await submit(node, pull.blob).catch((e: unknown) => {
      // The node refused the request itself.
      if (e instanceof ClientError && e.reason === "rippled_error") return undefined;
      throw e;
    });
    if (sent === undefined) return fail("SUBMISSION_FAILED", "the node refused the blob");
    // Without an InvoiceID only the Sequence keeps a blob from being used again (section 9.4), so a spent one is final:
    // anyone can read an earlier payment's blob off the ledger.
    if (pull.tx.InvoiceID === undefined && SPENT.includes(sent.engine_result)) return ledgerFailure(sent.engine_result, pull.tx);
    // Otherwise only `tem` is final. Any other answer is provisional, the validated ledger decides: a node may keep a `tel` or
    // `tef` blob and apply it later, and `tefALREADY`, `tefPAST_SEQ` or `tefNO_TICKET` may be this very blob, already
    // applied (one the payer also sent, or a store that lost its record): a 402 would have the payer pay twice.
    return sent.engine_result.startsWith("tem") ? ledgerFailure(sent.engine_result, pull.tx) : undefined;
  };

  /** Claims the challenge and the transaction, submits a blob, waits for the ledger and checks what it recorded. */
  const settle = async (challenge: Context["credential"]["challenge"], { terms, expiresMs, hash, pull }: ReturnType<typeof checkCredential>) => {
    // As long as this challenge can be presented, and as long as a later challenge could still take the same hash
    // (`maxChallengeLifetime` bounds how old a hash may be).
    const retentionMs = Math.max(expiresMs - Date.now(), maxChallengeLifetime) + pollTimeout + RETENTION_SKEW_MS;
    const owner = crypto.randomUUID();
    const challengeKey = keys.challenge(challenge.id);
    const txKey = keys.tx(hash);
    // Every key this verification tried to claim, noted before the store answers: a claim whose answer was lost may be
    // written all the same, and would keep a paid hash out. `release` deletes only what `owner` wrote.
    const held: string[] = [];
    const claimHeld = (key: string, value: Record<string, unknown>) => {
      held.push(key);
      return claim(key, value, retentionMs, owner);
    };
    const node = new Client(rpcUrl);
    let submitted = false;
    // Until when the payment may at the latest have been made: its challenge's expiry, or for a blob its first submission.
    let paidBy = expiresMs;
    const alreadyPaid = () => fail("REPLAY_DETECTED", "this transaction already paid for a challenge");
    // `invalid-challenge`, on which mppx's client does not pay again.
    const alreadyAnswered = () => new Errors.CredentialReplayedError({ reason: "[REPLAY_DETECTED] this challenge was already answered" });
    const claimTransaction = async () => {
      if (!(await claimHeld(txKey, { status: "pending", startedAt: Date.now() }))) throw alreadyPaid();
    };
    try {
      await nodeOnNetwork(node);
      const usedAt = new Date();
      if (await claimHeld(challengeKey, { usedAt: usedAt.toISOString(), hash })) {
        // A transaction already used leaves the challenge itself unspent, so that is no `invalid-challenge`.
        if (pull) {
          await claimTransaction();
          await checkLastLedger(node, pull.tx.LastLedgerSequence, expiresMs);
          // Before the broadcast: once the blob may be in the node, this credential must be able to reach the ledger again
          // even if the store fails later. A refusal below releases the record with the claims.
          paidBy = usedAt.getTime();
          await markSubmitted(challengeKey, owner);
          submitted = true;
          const refusal = await submitBlob(node, pull);
          if (refusal) {
            submitted = false;
            throw refusal;
          }
        } else if (isHeld(await store.get(txKey), Date.now())) {
          throw alreadyPaid();
        }
      } else {
        // The same credential again, after a wait that ended before the ledger did: the ledger answers it, not a resubmit.
        const submittedAt = pull && (await submittedEarlier(challengeKey, txKey, hash));
        if (submittedAt === undefined) throw alreadyAnswered();
        paidBy = submittedAt;
        submitted = true;
      }
      const settled = await awaitValidated(node, hash, pull?.tx);
      // A blob may have been applied before it was submitted here. A challenge's explicit `invoiceId` may be shared with
      // other challenges, so the blob must be younger than the record that keeps it from paying twice.
      await checkAge(node, settled.ledgerIndex, paidBy - maxChallengeLifetime);
      // Again against what the ledger recorded, which alone has `delivered_amount`.
      checkPayment(settled.tx, terms, settled.delivered);
      // Hashes are public: claimed any earlier, one presented by a stranger would have its payer refused meanwhile.
      if (!pull) await claimTransaction();
      // A blob's claim keeps other challenges out, so what confirmed it first is this same credential, sent twice.
      if (!(await confirm(txKey, retentionMs))) throw pull ? alreadyAnswered() : alreadyPaid();
      return Receipt.from({
        method: "xrpl",
        reference: hash,
        status: "success",
        timestamp: new Date().toISOString(),
        ...(challenge.request.externalId === undefined ? {} : { externalId: challenge.request.externalId }),
        txHash: hash,
        ledgerIndex: settled.ledgerIndex,
      });
    } catch (e) {
      // Nothing was sent, or the payment is the client's own on the ledger: the claims go, so the credential can be
      // presented again. A submitted blob keeps them, since it may still settle.
      if (!submitted) await Promise.all(held.map((key) => release(key, owner)));
      // A `PaymentError` is a verdict. Anything else, from the node or the store, leaves a payment that was made undecided.
      throw e instanceof Errors.PaymentError || (pull && !submitted) ? e : outcomeUnknown(hash, e);
    } finally {
      await node.disconnect();
    }
  };

  // Spelled out: mppx cannot infer `defaults` from the options, and without it every route would have to repeat them.
  return Method.toServer<typeof method, { currency: string; recipient: string }>(method, {
    defaults: { currency, recipient },
    request: ({ request }) => {
      // The route's amount is not known before a request. A challenge for a fraction of a drop or of an MPT's unit could never be paid.
      if (!/^\d+$/.test(request.amount)) {
        const asset = parseCurrency(request.currency);
        if (asset === "XRP") throw new Error(`an XRP amount is a whole number of drops (1 XRP = 1000000); got ${JSON.stringify(request.amount)}`);
        if ("mpt_issuance_id" in asset) throw new Error(`an MPT amount is a whole number of units; got ${JSON.stringify(request.amount)}`);
      }
      // The type rules it out; a caller without types must hear of it before anyone pays.
      if (request.methodDetails?.invoiceId !== undefined) throw new Error("a route cannot set methodDetails.invoiceId: each payment is bound to its own challenge. Use externalId or destinationTag to name an order");
      return {
        ...request,
        // `reference` keeps two challenges with the same content apart, as xrpl-mpp-sdk does: the id is the single-use key.
        methodDetails: { ...request.methodDetails, reference: crypto.randomUUID(), network },
      };
    },
    async validate(context) {
      const { credential } = context;
      checked(context);
      // No `payer`: whether the key may sign for the account is the ledger's to say, which `validate` does not ask.
      return {
        challenge: credential.challenge,
        credential,
        details: {},
        intent: method.intent,
        method: method.name,
        request: credential.challenge.request,
        ...(credential.source === undefined ? {} : { source: credential.source }),
      };
    },
    broadcast: async (context) => settle(context.credential.challenge, checked(context)),
  });
};
