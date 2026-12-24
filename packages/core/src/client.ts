import { Effect } from "effect";
import * as fx from "./effect/client.js";
import { decode, encode, hashTransaction, type Definitions, type TxJson } from "./codec.js";
import { ClientError, CodecError } from "./errors.js";
import { isRecord } from "./record.js";

export { ClientError };
export { NETWORK_ID_REQUIRED_ABOVE, NETWORKS, NETWORK_PRESETS, PUBLIC_RPC_URLS } from "./effect/client.js";
export type { Network, NetworkKey, NetworkPreset, RequestOptions, SubmitResult } from "./effect/client.js";

/** Anything that can send a rippled request. A failure rejects with `ClientError`. `options.signal` aborts the request. */
export type RpcClient = fx.PromiseRpcClient;

/** `signal` aborts the call (it rejects with `ClientError` reason `aborted`); `timeoutMs` bounds the whole call (reason `timeout`). */
export interface CallOptions extends fx.RequestOptions {
  timeoutMs?: number;
}

const run = async <A>(effect: Effect.Effect<A, ClientError>, { signal, timeoutMs }: CallOptions = {}): Promise<A> => {
  const bounded =
    timeoutMs === undefined
      ? effect
      : effect.pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(new ClientError({ reason: "timeout", message: `timed out after ${timeoutMs} ms` })) }));
  try {
    return await Effect.runPromise(bounded, signal === undefined ? undefined : { signal });
  } catch (e) {
    if (signal?.aborted) throw new ClientError({ reason: "aborted", message: "request aborted", cause: e });
    throw e;
  }
};

// Effect -> Promise. A typed failure rejects with the ClientError itself. This entry runs Effects, so it (and `xrp-dev`, which
// re-exports it) depends on `effect`, as does `xrp-dev/name/server`.
const toPromiseClient = (client: fx.RpcClient): RpcClient => ({
  request: (method: string, params?: object, options?: fx.RequestOptions) => run(client.request(method, params), options),
});

export const createRpcClient = (opts: Parameters<typeof fx.createRpcClient>[0]): RpcClient => toPromiseClient(fx.createRpcClient(opts));

export const createWsClient = (opts: Parameters<typeof fx.createWsClient>[0]): RpcClient & { close(): Promise<void> } => {
  const client = fx.createWsClient(opts);
  return { ...toPromiseClient(client), close: () => Effect.runPromise(client.close()) };
};

/**
 * Fills only missing Fee, Sequence, LastLedgerSequence and, on a network whose id is above 1024 (Xahau), NetworkID. A
 * Fee above `maxFeeDrops` (default 100000 drops = 0.1 XRP) rejects with `ClientError` (`fee_too_high`) rather than clamps,
 * whether the caller or the node supplied it, so a hostile node can burn at most the cap. The fee is what rippled charges
 * the transaction: more for `signersCount` signatures (set it before multisigning, since the fee is signed), an
 * `EscrowFinish` with a `Fulfillment` or a `Batch`; `AccountDelete`, `AMMCreate` and `LedgerStateFix` cost one owner
 * reserve increment, which needs a higher `maxFeeDrops`. With Xahau's `definitions` the fee is asked for this very transaction (`fee` with
 * `tx_blob`). It makes up to four requests; `timeoutMs` bounds all of them together.
 * Xahau's `definitions` without `networkId` (`NETWORK_PRESETS["xahau:mainnet"].networkId`) or a `NetworkID` on the
 * transaction reject with `bad_input` before any request, since Xahau refuses a transaction without one.
 */
export const autofill = (client: RpcClient, tx: TxJson, opts: NonNullable<Parameters<typeof fx.autofill>[2]> & CallOptions = {}): Promise<TxJson> =>
  run(fx.autofill(client, tx, opts), opts);

/** Submits an already signed hex blob; does not sign. */
export const submit = (client: RpcClient, txBlob: string, options?: CallOptions): Promise<fx.SubmitResult> => run(fx.submit(client, txBlob), options);

// Reasons and rippled codes that say the node cannot serve anyone now, not that it refused this request.
const UNREACHABLE: ReadonlySet<ClientError["reason"]> = new Set(["timeout", "http", "closed"]);
const UNFIT = new Set(["amendmentBlocked", "unlBlocked", "notReady", "noClosed", "noCurrent", "notSynced", "noNetwork", "slowDown", "tooBusy"]);
const cannotServe = (e: unknown) => e instanceof ClientError && (UNREACHABLE.has(e.reason) || (e.reason === "rippled_error" && UNFIT.has(e.code ?? "")));

// A client written by hand may ignore the signal: the caller stops waiting all the same, as in `autofill`.
const abortable = <A>(signal: AbortSignal | undefined, request: () => Promise<A>): Promise<A> =>
  signal === undefined
    ? request()
    : new Promise<A>((resolve, reject) => {
        const stop = () => reject(aborted());
        if (signal.aborted) return stop();
        signal.addEventListener("abort", stop, { once: true });
        void request()
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", stop));
      });

/**
 * One client over several nodes of the same network: a request goes to the node that last answered, and to the next one
 * when that node is unreachable (`ClientError` reason `timeout`, `http` or `closed`) or says that it is overloaded, out of
 * sync or outdated (`tooBusy`, `slowDown`, `noNetwork`, `amendmentBlocked`, ...). Any other error is the answer. After
 * every node failed it rejects with the last error. A `submit` that timed out may be sent twice, which is harmless: a
 * signed blob applies once. Throws `ClientError` (`bad_input`) for an empty list.
 */
export const createFailoverClient = (clients: readonly RpcClient[]): RpcClient => {
  if (clients.length === 0) throw new ClientError({ reason: "bad_input", message: "createFailoverClient needs at least one client" });
  let preferred = 0;
  return {
    async request(method, params, options) {
      const first = preferred;
      for (let i = 0; ; i++) {
        const index = (first + i) % clients.length;
        try {
          const answer = await abortable(options?.signal, () => clients[index]!.request(method, params, options));
          preferred = index;
          return answer;
        } catch (e) {
          if (!cannotServe(e)) {
            // A refusal is an answer, and so is one over the size cap: the next request must not wait for the dead nodes
            // before this one again.
            if (e instanceof ClientError && (e.reason === "rippled_error" || e.reason === "too_large")) preferred = index;
            throw e;
          }
          if (i + 1 >= clients.length) throw e;
        }
      }
    },
  };
};

// Their `ledger_index` selects the history to search, not the state to read: pinning it would drop every other ledger.
const HISTORY_METHODS = new Set(["account_tx", "nft_history", "mpt_history"]);
// Their answer does not name the ledger it was read from, so the ledger is looked up before the first page.
const UNNAMED_LEDGER_METHODS = new Set(["nft_buy_offers", "nft_sell_offers"]);

/**
 * Every entry of a method that answers in pages (`account_lines`, `account_objects`, `ledger_data`, `account_tx`, ...):
 * `for await (const line of paginate(client, "account_lines", { account }, "lines"))`. `key` names the array in the
 * answer; an entry is what the node sent, so check it. The first page reads the validated ledger unless `params` name
 * one, and the others that same ledger, so entries are neither skipped nor repeated when a ledger closes in between.
 * That does not hold for a history (`account_tx`, `nft_history`, `mpt_history`), which spans ledgers. `nft_buy_offers` and
 * `nft_sell_offers` take one more request (`ledger`), since their answers do not name the ledger. Stop early with `break`.
 * Throws `ClientError`: the request's, `no_result` for an answer without the array or with a marker that does not advance,
 * `bad_input` when a second page is needed of the open ledger (`"current"`), for NFT offers already at the first.
 */
export async function* paginate(client: RpcClient, method: string, params: Record<string, unknown>, key: string, options?: fx.RequestOptions): AsyncGenerator<unknown, void, undefined> {
  const notClosed = () => new ClientError({ reason: "bad_input", message: `${method}: only a closed ledger can be read in pages; pass ledger_index "validated"` });
  let pins = !HISTORY_METHODS.has(method) && params.ledger_hash === undefined;
  let page = pins ? { ...params, ledger_index: params.ledger_index ?? "validated" } : params;
  if (pins && UNNAMED_LEDGER_METHODS.has(method)) {
    const { ledger_index, ...rest } = page;
    const ledger = await abortable(options?.signal, () => client.request("ledger", { ledger_index }, options));
    if (!isRecord(ledger) || typeof ledger.ledger_hash !== "string") throw notClosed();
    page = { ...rest, ledger_hash: ledger.ledger_hash };
    pins = false;
  }
  for (;;) {
    const answer = await abortable(options?.signal, () => client.request(method, page, options));
    const entries = isRecord(answer) ? answer[key] : undefined;
    if (!isRecord(answer) || !Array.isArray(entries)) throw noAnswer(method);
    yield* entries;
    const { marker } = answer;
    if (marker === undefined || marker === null) return;
    if (JSON.stringify(marker) === JSON.stringify(page.marker)) throw new ClientError({ reason: "no_result", message: `${method}: the marker does not advance` });
    if (!pins) {
      const { ledger_index_min: first, ledger_index_max: last } = answer;
      // `account_tx` of the one ledger that "validated" named: by the next page that word may name another.
      const named = typeof page.ledger_index === "string" && typeof first === "number" && first === last;
      page = { ...page, ...(named && { ledger_index: first }), marker };
    } else {
      const ledger = Number(answer.ledger_index); // `ledger_data` sends it as a string
      // `ledger_data` numbers the open ledger in `ledger_index` too; only `ledger_current_index` tells it apart.
      if (answer.ledger_current_index !== undefined || !Number.isSafeInteger(ledger) || ledger <= 0) throw notClosed();
      // By hash where the node names one: two nodes may close different ledgers with the same index before one is validated.
      const { ledger_index: _named, ...rest } = page;
      page = { ...rest, ...(typeof answer.ledger_hash === "string" ? { ledger_hash: answer.ledger_hash } : { ledger_index: ledger }), marker };
    }
  }
}

export interface SubmitAndWaitOptions extends CallOptions {
  /** Gives up after this long (reason `timeout`). Default 90 s, about the life of a `LastLedgerSequence` that `autofill` sets. */
  timeoutMs?: number;
  /** Time between looks at the ledger. Default 1 s. */
  intervalMs?: number;
  /** Tables the blob is decoded with, for a ledger other than the XRPL (e.g. `XAHAU_DEFINITIONS`). */
  definitions?: Definitions;
}

export interface SubmitAndWaitResult {
  hash: string;
  /** The node's first answer to `submit` (`tesSUCCESS`: in the open ledger only; `terQUEUED`: queued). */
  engine_result: string;
  /** The result in the validated ledger: `tesSUCCESS`, or a `tec...` code (applied, the fee is spent, no effect). */
  transaction_result: string;
  /** The node's `tx` answer for the validated transaction. */
  tx: Record<string, unknown>;
}

const aborted = () => new ClientError({ reason: "aborted", message: "request aborted" });
const withSignal = (signal: AbortSignal | undefined): fx.RequestOptions => (signal === undefined ? {} : { signal });

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const onAbort = () => (clearTimeout(timer), reject(aborted()));
    const timer = setTimeout(() => (signal?.removeEventListener("abort", onAbort), resolve()), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const transactionResult = (tx: Record<string, unknown>): string => {
  const meta = tx.meta;
  return isRecord(meta) && typeof meta.TransactionResult === "string" ? meta.TransactionResult : "unknown";
};

const answeredWith = (e: unknown, code: string) => e instanceof ClientError && e.reason === "rippled_error" && e.code === code;
// rippled's answer until the transaction is in a ledger.
const notFoundYet = (e: unknown) => answeredWith(e, "txnNotFound");
// rippled's answers when the account or the Ticket is not in the ledger asked about.
const accountMissing = (e: unknown) => answeredWith(e, "actNotFound");
const entryMissing = (e: unknown) => answeredWith(e, "entryNotFound");

// A node that was busy, a connection that dropped, an answer cut short: asking again may work. A caller's abort and a request
// that is wrong in itself will not get better. Anything that is not a ClientError is a bug in a custom client and surfaces.
const retryable = (e: unknown): e is ClientError =>
  e instanceof ClientError && e.reason !== "aborted" && e.reason !== "bad_input" && e.reason !== "rejected" && e.reason !== "expired";

// The Sequence or Ticket is spent in the node's open ledger, by this very transaction or by another one.
const spent = (engineResult: string) => engineResult === "tefPAST_SEQ" || engineResult === "tefNO_TICKET";

// A TicketCreate sets Sequences aside for its Tickets, and no transaction can use those any more.
const createdTicket = (meta: unknown, sequence: number): boolean =>
  isRecord(meta) &&
  Array.isArray(meta.AffectedNodes) &&
  meta.AffectedNodes.some((n) => isRecord(n) && isRecord(n.CreatedNode) && n.CreatedNode.LedgerEntryType === "Ticket" && isRecord(n.CreatedNode.NewFields) && n.CreatedNode.NewFields.TicketSequence === sequence);

const noAnswer = (method: string) => new ClientError({ reason: "no_result", message: `${method}: the answer is not what rippled sends` });

/**
 * Submits a signed blob and waits until it is in a validated ledger, like xrpl.js' `submitAndWait`. Rejects with
 * `ClientError`: `rejected` when the node answers `tem` (malformed, final) or the validated ledger shows that another
 * transaction used its Sequence or Ticket, `expired` when the validated ledger passes its `LastLedgerSequence` with the
 * Sequence or Ticket still unused, `timeout` or `aborted`. A blob that does not decode, or that rippled would rewrite,
 * rejects with `CodecError`, before anything is sent. A `tec` code is a validated outcome, so it resolves: check
 * `transaction_result`.
 *
 * Any other first answer is provisional (the XRPL's "finality of results"): a node may keep a `tel` or `tef` transaction
 * and apply it later, so it is waited for like `tesSUCCESS`, and an outcome is only ever read from a validated ledger.
 * A lookup that misses the transaction proves nothing (the node may lack that ledger's history, or a public URL may send
 * the lookup to another node), so the end of the wait is read from the account instead: its Sequence (or the Ticket) in a
 * validated ledger past `LastLedgerSequence` still unused means the transaction can never apply; used, the account's
 * history names the transaction that used it (or the TicketCreate that set it aside for a Ticket), and only another one
 * is `rejected`. A transaction without `LastLedgerSequence` that nothing else spent is waited for until `timeoutMs`.
 *
 * `timeoutMs` is one deadline for the whole call: submit, every look at the ledger and every sleep between them. After the
 * submit, an error from the node while looking (a dropped connection, a busy node) is retried until that deadline, so a
 * hiccup does not make the caller resubmit; the `timeout` then carries the last error as its `cause`. A blob that was
 * already submitted (`tefALREADY`, `tefPAST_SEQ`, `tefNO_TICKET`) is looked up the same way and resolves with the
 * ledger's result (`engine_result` stays the node's `tef` answer).
 */
export const submitAndWait = async (client: RpcClient, txBlob: string, options: SubmitAndWaitOptions = {}): Promise<SubmitAndWaitResult> => {
  const { timeoutMs = 90_000, intervalMs = 1_000, signal, definitions } = options;
  const tx = decode(txBlob, definitions);
  // A Number (`AssetsMaximum`) has other encodings that rippled takes, normalizes and only then hashes: the transaction would
  // apply under a hash this wait never looks up, and be reported `rejected`.
  if (encode(tx, definitions) !== txBlob.toUpperCase()) throw new CodecError({ reason: "out_of_range", message: "a Number in the blob is not normalized, so its hash is not the transaction's" });
  const { LastLedgerSequence: lastLedger, Account: account, Sequence: sequence, TicketSequence: ticket } = tx;
  const hash = hashTransaction(txBlob);
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  const timeoutErrors = new WeakSet<object>();
  const timedOut = () => {
    const e = new ClientError({
      reason: "timeout",
      message: `not validated within ${timeoutMs} ms${lastError instanceof Error ? ` (last error: ${lastError.message})` : ""}`,
      ...(lastError === undefined ? {} : { cause: lastError }),
    });
    timeoutErrors.add(e);
    return e;
  };

  // One request, cut off by `signal` and at the call's deadline even if the client ignores its own signal.
  const ask = (method: string, params: object): Promise<unknown> => {
    if (signal?.aborted) return Promise.reject(aborted());
    const left = deadline - Date.now();
    if (left <= 0) return Promise.reject(timedOut());
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clock = new Promise<never>((_, reject) => {
      // A longer delay than 2^31 - 1 ms (`timeoutMs: Infinity`) would fire at once.
      timer = setTimeout(() => (reject(timedOut()), stop.abort()), Math.min(left, 2 ** 31 - 1));
    });
    // `new Promise` turns a synchronous throw of a custom client into a rejection, so the cleanup below still runs.
    return abortable(signal, () => Promise.race([new Promise<unknown>((resolve) => resolve(client.request(method, params, { signal: stop.signal }))), clock]))
      .catch((e: unknown) => {
        throw signal?.aborted ? aborted() : e;
      })
      .finally(() => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort)));
  };

  const slotKind = typeof ticket === "number" ? "Ticket" : "Sequence";
  /**
   * Whether ledger `index` has used this transaction's Sequence or Ticket, by this transaction or another one; `undefined`
   * when the account is not in that ledger (never funded, or deleted, perhaps by this very `AccountDelete`). A Ticket of
   * such an account reads as used.
   */
  const usedAt = async (index: number): Promise<boolean | undefined> => {
    if (typeof ticket === "number") {
      const entry = await ask("ledger_entry", { ticket: { account, ticket_seq: ticket }, ledger_index: index }).catch((e: unknown) => {
        if (entryMissing(e)) return null;
        throw e;
      });
      if (entry === null) return true;
      if (!isRecord(entry)) throw noAnswer("ledger_entry");
      return false;
    }
    const info = await ask("account_info", { account, ledger_index: index }).catch((e: unknown) => {
      if (accountMissing(e)) return null;
      throw e;
    });
    if (info === null) return undefined;
    const next = isRecord(info) && isRecord(info.account_data) ? info.account_data.Sequence : undefined;
    if (typeof next !== "number" || typeof sequence !== "number") throw noAnswer("account_info");
    return next > sequence;
  };
  /** The hash of the validated transaction that used the Sequence or Ticket, from the account's history up to `index`. */
  // ponytail: a Ticket has no order to stop at, so its search reads the account's history back to its start (bounded by timeoutMs).
  const usedBy = async (index: number): Promise<string | undefined> => {
    let marker: unknown;
    do {
      const page = await ask("account_tx", { account, ledger_index_min: -1, ledger_index_max: index, forward: false, limit: 200, ...(marker === undefined ? {} : { marker }) });
      if (!isRecord(page) || !Array.isArray(page.transactions)) throw noAnswer("account_tx");
      for (const entry of page.transactions) {
        // API version 2 puts the transaction in `tx_json` and its hash beside it; version 1 puts both in `tx`.
        const tx = isRecord(entry) ? (isRecord(entry.tx_json) ? entry.tx_json : entry.tx) : undefined;
        if (!isRecord(entry) || !isRecord(tx) || entry.validated !== true || tx.Account !== account) continue;
        const txHash = typeof entry.hash === "string" ? entry.hash : typeof tx.hash === "string" ? tx.hash : undefined;
        if (typeof ticket === "number") {
          if (tx.TicketSequence === ticket) return txHash;
        } else if (typeof sequence === "number") {
          if (tx.TicketSequence === undefined && tx.Sequence === sequence) return txHash;
          if (tx.TransactionType === "TicketCreate" && createdTicket(entry.meta, sequence)) return txHash;
          // Newest first, so the Sequences only go down from here.
          if (tx.TicketSequence === undefined && typeof tx.Sequence === "number" && tx.Sequence < sequence) return undefined;
        }
      }
      marker = page.marker;
    } while (marker !== undefined);
    return undefined;
  };
  /** Throws when ledger `index` ends the wait: past LastLedgerSequence with the slot unused, or the slot used by another transaction. */
  const endOfWait = async (index: number, past: boolean): Promise<void> => {
    const used = await usedAt(index);
    const by = used === false ? undefined : await usedBy(index);
    if (by === undefined && used !== true) {
      if (past)
        throw new ClientError({
          reason: "expired",
          message: `ledger ${index} is past LastLedgerSequence ${lastLedger} and the ${slotKind} is unused, so the transaction can never apply (the node first answered ${sent.engine_result}: ${sent.engine_result_message})`,
        });
      return;
    }
    if (by !== undefined && by.toUpperCase() !== hash.toUpperCase())
      throw new ClientError({ reason: "rejected", message: `${sent.engine_result}: ${sent.engine_result_message}; transaction ${by} in a validated ledger used the ${slotKind}` });
  };

  const sent = await submit(client, txBlob, { ...withSignal(signal), timeoutMs });
  if (sent.engine_result.startsWith("tem")) throw new ClientError({ reason: "rejected", message: `${sent.engine_result}: ${sent.engine_result_message}`, code: sent.engine_result });
  const trackable = typeof account === "string" && (typeof ticket === "number" || typeof sequence === "number");
  let checkedAt: number | undefined;
  for (;;) {
    try {
      // The validated ledger index is read before the lookup, so a transaction validated in between is not reported as expired.
      const ledger = await ask("ledger", { ledger_index: "validated" });
      const found = await ask("tx", { transaction: hash }).catch((e: unknown) => {
        if (notFoundYet(e)) return undefined;
        throw e;
      });
      if (isRecord(found) && found.validated === true) {
        return { hash, engine_result: sent.engine_result, transaction_result: transactionResult(found), tx: found };
      }
      const index = isRecord(ledger) ? ledger.ledger_index : undefined;
      const past = typeof index === "number" && typeof lastLedger === "number" && index > lastLedger;
      // Asked once per validated ledger, and only when it can end the wait: past LastLedgerSequence, with the Sequence or
      // Ticket already spent when the node first answered, or without LastLedgerSequence, which only another transaction
      // using the slot ends. Ledger `index` itself is asked, so a node that is behind the one that answered `ledger` cannot
      // report an older state.
      if (trackable && typeof index === "number" && index !== checkedAt && (past || spent(sent.engine_result) || lastLedger === undefined)) {
        await endOfWait(index, past);
        checkedAt = index;
      }
      lastError = undefined;
    } catch (e) {
      if (!retryable(e) || timeoutErrors.has(e)) throw e;
      if (Date.now() >= deadline) throw timedOut();
      lastError = e;
    }
    if (Date.now() + intervalMs > deadline) throw timedOut();
    await sleep(intervalMs, signal);
  }
};

export type ClientOptions = Omit<Parameters<typeof fx.createRpcClient>[0], "url"> & Omit<Parameters<typeof fx.createWsClient>[0], "url">;

/**
 * xrpl.js-style entry: one object that holds the connection. `url` is an `https://` JSON-RPC or a `wss://` WebSocket
 * address, or `"mainnet"` / `"testnet"` / `"devnet"` for the public node. It also works wherever an `RpcClient` is expected.
 */
export class Client implements RpcClient {
  readonly #rpc: RpcClient & { close?(): Promise<void> };

  constructor(url: string, options: ClientOptions = {}) {
    const network = fx.NETWORKS.find((n) => n === url);
    const endpoint = network === undefined ? url : fx.PUBLIC_RPC_URLS[network];
    this.#rpc = /^wss?:/i.test(endpoint) ? createWsClient({ url: endpoint, ...options }) : createRpcClient({ url: endpoint, ...options });
  }

  /** Checks that the node answers (a `ping`); a WebSocket client opens its socket here. Requests also connect on their own. */
  async connect(options?: fx.RequestOptions): Promise<void> {
    await this.#rpc.request("ping", undefined, options);
  }

  /** Closes a WebSocket (pending requests reject with `closed`); nothing to do for JSON-RPC. A later request opens a new socket. */
  async disconnect(): Promise<void> {
    await this.#rpc.close?.();
  }

  /** `request("account_info", { account })` or xrpl.js style `request({ command: "account_info", account })`. Resolves to the node's `result`. */
  request(method: string, params?: object, options?: fx.RequestOptions): Promise<unknown>;
  request(req: { command: string } & Record<string, unknown>, options?: fx.RequestOptions): Promise<unknown>;
  request(a: string | ({ command: string } & Record<string, unknown>), b?: object | fx.RequestOptions, c?: fx.RequestOptions): Promise<unknown> {
    if (typeof a === "string") return this.#rpc.request(a, b, c);
    const { command, ...params } = a;
    return this.#rpc.request(command, params, b);
  }

  autofill(tx: TxJson, opts?: Parameters<typeof autofill>[2]): Promise<TxJson> {
    return autofill(this.#rpc, tx, opts);
  }

  submit(txBlob: string, options?: CallOptions): Promise<fx.SubmitResult> {
    return submit(this.#rpc, txBlob, options);
  }

  submitAndWait(txBlob: string, options?: SubmitAndWaitOptions): Promise<SubmitAndWaitResult> {
    return submitAndWait(this.#rpc, txBlob, options);
  }
}
