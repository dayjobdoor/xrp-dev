import { Effect } from "effect";
import { ClientError } from "../errors.js";
import { isRecord } from "../record.js";
import { encode, type TxJson } from "./codec.js";
import type { Definitions } from "../codec/definitions.js";

export { ClientError };

// Long enough for a loaded public node, short enough that a dead one does not stall a UI.
const DEFAULT_TIMEOUT_MS = 10_000;
// Above any legitimate rippled reply this client reads (account_tx pages are the largest).
const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
// 0.1 XRP, about 10,000x the 10-drop reference fee: a hostile node can burn at most this much.
const DEFAULT_MAX_FEE_DROPS = 100_000n;
// ~3-5 s per ledger, so a signed transaction stays valid for roughly a minute and then can never apply.
const LAST_LEDGER_OFFSET = 20;
// LastLedgerSequence is a UInt32 on the wire; a ledger number that pushes it past this cannot be encoded.
const MAX_UINT32 = 0xffff_ffff;
// A WebSocket that times out this many requests in a row without sending anything at all is taken for dead and replaced.
const DEAD_AFTER_TIMEOUTS = 3;

/** A NetworkID above this (Xahau's) must be carried by every transaction; at or below it (the XRPL's) it must not. */
export const NETWORK_ID_REQUIRED_ABOVE = 1024;

export const NETWORKS = ["mainnet", "testnet", "devnet"] as const;
export type Network = (typeof NETWORKS)[number];

export type NetworkKey = "xrpl:mainnet" | "xrpl:testnet" | "xrpl:devnet" | "xahau:mainnet" | "xahau:testnet";

interface NetworkPresetFields {
  /** The ledger's NetworkID. Transactions carry it only above 1024 (Xahau). */
  readonly networkId: number;
  /** JSON-RPC. `xrpl:devnet`'s and `xahau:testnet`'s refuse the CORS preflight: in a browser, use `ws` or a proxy there. */
  readonly rpc: string;
  readonly ws: string;
  readonly explorer: string;
  readonly faucet?: string;
}

/** `protocol` is the part of `key` before the colon. */
export type NetworkPreset<K extends NetworkKey = NetworkKey> = {
  [Key in K]: NetworkPresetFields & { readonly key: Key; readonly protocol: Key extends `${infer P}:${string}` ? P : never };
}[K];

/**
 * Public networks. mainnet and testnet `rpc` answer the CORS preflight, so browsers can use them. Ripple's own
 * s1.ripple.com / s.altnet.rippletest.net answer it with 400 and send no CORS headers, so they cannot be `rpc`. WebSocket
 * is not subject to CORS, so mainnet `ws` is Ripple's s1.ripple.com: xrplcluster.com rate-limits by IP, and on
 * 2026-12-13 the addresses Cloudflare Workers share had used up its hourly quota. devnet has no
 * CORS-enabled public JSON-RPC: in a browser use `createWsClient` or a same-origin proxy.
 */
export const NETWORK_PRESETS: { readonly [K in NetworkKey]: NetworkPreset<K> } = {
  "xrpl:mainnet": { key: "xrpl:mainnet", protocol: "xrpl", networkId: 0, rpc: "https://xrplcluster.com/", ws: "wss://s1.ripple.com/", explorer: "https://livenet.xrpl.org" },
  "xrpl:testnet": {
    key: "xrpl:testnet",
    protocol: "xrpl",
    networkId: 1,
    rpc: "https://testnet.xrpl-labs.com/",
    ws: "wss://testnet.xrpl-labs.com",
    explorer: "https://testnet.xrpl.org",
    faucet: "https://faucet.altnet.rippletest.net/accounts",
  },
  "xrpl:devnet": {
    key: "xrpl:devnet",
    protocol: "xrpl",
    networkId: 2,
    rpc: "https://s.devnet.rippletest.net:51234/",
    ws: "wss://s.devnet.rippletest.net:51233",
    explorer: "https://devnet.xrpl.org",
    faucet: "https://faucet.devnet.rippletest.net/accounts",
  },
  "xahau:mainnet": { key: "xahau:mainnet", protocol: "xahau", networkId: 21337, rpc: "https://xahau.network/", ws: "wss://xahau.network", explorer: "https://explorer.xahau.network" },
  "xahau:testnet": {
    key: "xahau:testnet",
    protocol: "xahau",
    networkId: 21338,
    rpc: "https://xahau-test.net/",
    ws: "wss://xahau-test.net",
    explorer: "https://explorer.xahau-test.net",
    faucet: "https://xahau-test.net/accounts",
  },
};

export const PUBLIC_RPC_URLS: Record<Network, string> = {
  mainnet: NETWORK_PRESETS["xrpl:mainnet"].rpc,
  testnet: NETWORK_PRESETS["xrpl:testnet"].rpc,
  devnet: NETWORK_PRESETS["xrpl:devnet"].rpc,
};

export interface RpcClient {
  /** `options` is for a client that can stop early; an Effect client is interrupted instead, and may ignore it. */
  request(method: string, params?: object, options?: RequestOptions): Effect.Effect<unknown, ClientError>;
}

/** What a Promise client may be asked to stop on: `signal` aborts when the caller cancels or times out. */
export interface RequestOptions {
  signal?: AbortSignal;
}

/** The client of `xrp-dev/client`: `request` returns a Promise. */
export interface PromiseRpcClient {
  request(method: string, params?: object, options?: RequestOptions): Promise<unknown>;
}

export interface SubmitResult {
  engine_result: string;
  engine_result_message: string;
  tx_json?: unknown;
  accepted?: unknown;
  applied?: unknown;
  broadcast?: unknown;
  [key: string]: unknown;
}

const err = (reason: ClientError["reason"], message: string) => new ClientError({ reason, message });

/** Maps a rippled result object (HTTP `result` or WS message) to success or a ClientError. */
const unwrap = (method: string, result: unknown, outer?: Record<string, unknown>): Record<string, unknown> => {
  if (!isRecord(result)) {
    if (outer && (outer.status === "error" || outer.error !== undefined)) return throwRippled(method, outer);
    throw err("no_result", `${method}: response has no result`);
  }
  if (result.status === "error" || result.error !== undefined) return throwRippled(method, result);
  if (outer && outer.status === "error") return throwRippled(method, outer);
  return result;
};

const throwRippled = (method: string, r: Record<string, unknown>): never => {
  throw new ClientError({ reason: "rippled_error", message: `${method}: ${String(r.error_message ?? r.error)}`, ...(typeof r.error === "string" && { code: r.error }) });
};

const asClientError = (e: unknown, signal?: AbortSignal): ClientError =>
  e instanceof ClientError
    ? e
    : signal?.aborted
      ? err("timeout", "request timed out")
      : err("http", e instanceof Error ? e.message : "request failed");

const isPromise = (v: Effect.Effect<unknown, ClientError> | Promise<unknown>): v is Promise<unknown> => v instanceof Promise || ("then" in v && typeof v.then === "function");

/**
 * Accepts either kind of client and returns the Effect one, so a Promise client works wherever an Effect client is
 * expected (`autofill`, `submit`, `PasskeyAdapter`, `xrp-dev/mcp`). Which kind it is shows per call: a Promise is
 * awaited, an Effect is run as it is. A rejection that is not a `ClientError` (a custom client, a mock) is reported as
 * an `http` failure, like a failed fetch, and a synchronous throw likewise. Interrupting the Effect aborts the
 * `signal` handed to a Promise client's `request`.
 */
export const toEffectClient = (client: RpcClient | PromiseRpcClient): RpcClient => ({
  request: (method: string, params?: object): Effect.Effect<unknown, ClientError> =>
    Effect.callback<unknown, ClientError>((resume, signal) => {
      let result: Effect.Effect<unknown, ClientError> | Promise<unknown>;
      try {
        result = client.request(method, params, { signal });
      } catch (e) {
        resume(Effect.fail(asClientError(e)));
        return;
      }
      if (isPromise(result)) result.then((v) => resume(Effect.succeed(v)), (e: unknown) => resume(Effect.fail(asClientError(e))));
      else resume(result);
    }),
});

/** Reads the body as text, throwing too_large as soon as the byte cap is passed. */
const readText = async (res: Response, max: number): Promise<string> => {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw err("too_large", `response body exceeds ${max} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
};

export const createRpcClient = (opts: {
  url: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
}): RpcClient => {
  const { url, timeoutMs = DEFAULT_TIMEOUT_MS, maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = opts;
  return {
    request: (method: string, params: object = {}) =>
      // Built per run, so a retried or late-run Effect gets a fresh timeout.
      Effect.suspend(() => {
        const timeout = AbortSignal.timeout(timeoutMs);
        return Effect.tryPromise({
          try: async (interrupt) => {
            const send = opts.fetch ?? globalThis.fetch;
            const res = await send(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ method, params: [params] }),
              signal: AbortSignal.any([interrupt, timeout]),
              // A node must not bounce a signed request to another host. "manual", not "error": workerd rejects "error"
              // without the fetch_redirect_error flag. The 3xx (a status-0 opaqueredirect in browsers) fails as `http`.
              redirect: "manual",
            });
            if (!res.ok) throw err("http", `${method}: HTTP ${res.type === "opaqueredirect" ? "redirect" : res.status}`);
            const text = await readText(res, maxBodyBytes);
            let body: unknown;
            try {
              body = JSON.parse(text);
            } catch {
              throw err("bad_json", `${method}: response is not valid JSON`);
            }
            return unwrap(method, isRecord(body) ? body.result : undefined);
          },
          catch: (e) => asClientError(e, timeout),
        });
      }),
  };
};

interface Pending {
  resolve(v: Record<string, unknown>): void;
  reject(e: ClientError): void;
  /** The socket the request went out on; unset until it is sent. */
  on?: WebSocket;
}

/** True when a WebSocket message is over `max` bytes, without copying a string that cannot be. */
const overCap = (data: unknown, max: number): boolean => {
  // UTF-8 takes at least one byte per UTF-16 unit and at most three.
  if (typeof data === "string") return data.length > max || (data.length * 3 > max && new TextEncoder().encode(data).byteLength > max);
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength > max;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.size > max;
  return false;
};

export const createWsClient = (opts: {
  url: string;
  WebSocket?: typeof globalThis.WebSocket;
  timeoutMs?: number;
  /** Largest single message accepted, in bytes (default 5 MiB). A bigger one fails the socket with `too_large`. */
  maxBodyBytes?: number;
}): RpcClient & { close(): Effect.Effect<void> } => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let socket: Promise<WebSocket> | undefined;
  let current: WebSocket | undefined;
  // Request timeouts in a row on `current` with no message of any kind heard in between.
  let silentTimeouts = 0;

  // Fails the requests sent on `ws`, plus, for the current socket, those still waiting for it. A request on another socket
  // is that socket's to settle, and one waiting for the next socket is not a replaced socket's.
  const failOn = (ws: WebSocket | undefined, reason: ClientError["reason"], message: string, unsent = false) => {
    for (const [id, p] of pending) {
      if (p.on === undefined ? !unsent : p.on !== ws) continue;
      pending.delete(id);
      p.reject(err(reason, message));
    }
  };

  // The next request opens a new socket.
  const forget = () => {
    socket = undefined;
    current = undefined;
    silentTimeouts = 0;
  };

  const failAll = (reason: ClientError["reason"], message: string) => {
    const ws = current;
    forget();
    failOn(ws, reason, message, true);
  };

  // Drops the socket and fails everything waiting on it; the next request opens a new one.
  const recycle = (reason: ClientError["reason"] = "closed", message = "websocket closed") => {
    const ws = current;
    failAll(reason, message);
    try {
      ws?.close();
    } catch {
      // workerd: a socket opened while serving another request cannot be closed from this one; that request's end closes it.
    }
  };

  const connect = (): Promise<WebSocket> =>
    (socket ??= new Promise<WebSocket>((resolve, reject) => {
      const WS = opts.WebSocket ?? globalThis.WebSocket;
      const ws = new WS(opts.url);
      current = ws;
      silentTimeouts = 0;
      ws.addEventListener("open", () => resolve(ws));
      ws.addEventListener("message", (ev) => {
        // A replaced socket may still deliver, but only to the requests it carried, and its words say nothing about the current one.
        const stale = current !== ws;
        if (overCap(ev.data, maxBodyBytes)) return stale ? failOn(ws, "too_large", `websocket message exceeds ${maxBodyBytes} bytes`) : recycle("too_large", `websocket message exceeds ${maxBodyBytes} bytes`);
        let msg: unknown;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        // Any parsed message shows the node is alive, even a late reply to a request that already timed out.
        if (!stale) silentTimeouts = 0;
        if (!isRecord(msg) || typeof msg.id !== "number") return;
        const p = pending.get(msg.id);
        if (p?.on !== ws) return;
        pending.delete(msg.id);
        p.resolve(msg);
      });
      const down = () => {
        // A stale socket (replaced after close()) must not tear down its successor, only fail what it carried.
        if (current === ws) failAll("closed", "websocket closed");
        else failOn(ws, "closed", "websocket closed");
        reject(err("closed", "websocket closed"));
      };
      ws.addEventListener("error", down);
      ws.addEventListener("close", down);
    }));

  return {
    request: (method: string, params: object = {}) =>
      Effect.tryPromise({
        try: async (interrupt) => {
          const id = nextId++;
          // The timer covers connecting too, so a socket that never opens cannot hang the request.
          const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
            const settle = () => (clearTimeout(timer), pending.delete(id));
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(err("timeout", `${method}: request timed out`));
              // Only this request fails, unless the socket looks dead: a slow answer to one call is not a broken connection.
              if (++silentTimeouts >= DEAD_AFTER_TIMEOUTS) recycle();
            }, timeoutMs);
            const entry: Pending = {
              resolve: (v) => (clearTimeout(timer), resolve(v)),
              reject: (e) => (clearTimeout(timer), reject(e)),
            };
            pending.set(id, entry);
            interrupt.addEventListener("abort", settle, { once: true });
            // The request may have timed out or been interrupted while connecting; sending then would broadcast a submit the caller was told failed.
            const send = (ws: WebSocket) => {
              if (!pending.has(id)) return;
              ws.send(JSON.stringify({ ...params, id, command: method }));
              entry.on = ws;
            };
            connect()
              .then((ws) => {
                try {
                  send(ws);
                } catch {
                  // A send that throws sent nothing, so one retry on a new socket cannot broadcast twice. On workerd a socket
                  // opened while serving one request throws here in every later one (a Client kept in module scope), and
                  // cannot be closed from it either: leave it to the requests it carries and open one for this request.
                  if (current === ws) forget();
                  return connect().then(send);
                }
              })
              .catch((e) => (settle(), reject(e)));
          });
          return unwrap(method, msg.result, msg);
        },
        catch: (e) => asClientError(e),
      }),
    close: () => Effect.sync(() => recycle()),
  };
};

// A ledger number the node may report: positive, exact, and low enough that LastLedgerSequence stays a UInt32.
const isLedgerIndex = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v + LAST_LEDGER_OFFSET <= MAX_UINT32;

const isPositiveInteger = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

// An account's next Sequence: an existing account starts at 1, and the field is a UInt32 on the wire.
const isAccountSequence = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= MAX_UINT32;

// A node, or a client written by hand, answers with whatever it likes. Narrow before reading.
const asObject = (method: string) => (v: unknown): Effect.Effect<Record<string, unknown>, ClientError> =>
  isRecord(v) ? Effect.succeed(v) : Effect.fail(err("no_result", `${method}: the answer is not an object`));

// The transactions rippled charges one owner reserve increment instead of the base fee, whoever signs.
const OWNER_RESERVE_FEE = new Set<unknown>(["AccountDelete", "AMMCreate", "LedgerStateFix"]);

const elements = (v: unknown, key: string): Record<string, unknown>[] =>
  Array.isArray(v) ? v.flatMap((e) => (isRecord(e) && isRecord(e[key]) ? [e[key]] : [])) : [];

// xahaud counts the `Signers` of a fee probe and checks no signature, so one placeholder stands for every signer.
const PROBE_SIGNER = { Signer: { Account: "rrrrrrrrrrrrrrrrrrrrrhoLvTp", SigningPubKey: "", TxnSignature: "" } };

/** What rippled 3.5.0 charges for a transaction (each transactor's `calculateBaseFee`), in base fees and owner reserve increments. */
const feeCost = (tx: Record<string, unknown>, signers: number): { base: number; reserves: number } => {
  if (OWNER_RESERVE_FEE.has(tx.TransactionType)) return { base: 0, reserves: 1 };
  const cost = { base: 1 + signers, reserves: 0 };
  if (tx.TransactionType === "EscrowFinish" && typeof tx.Fulfillment === "string") cost.base += 32 + Math.floor(tx.Fulfillment.length / 32); // 16 bytes = 32 hex digits
  if (typeof tx.TransactionType === "string" && tx.TransactionType.startsWith("ConfidentialMPT")) cost.base += 9;
  if (tx.TransactionType === "Batch") {
    cost.base += 1;
    for (const s of elements(tx.BatchSigners, "BatchSigner")) cost.base += Array.isArray(s.Signers) ? s.Signers.length : 1;
    for (const inner of elements(tx.RawTransactions, "RawTransaction")) {
      const c = feeCost(inner, 0);
      cost.base += c.base;
      cost.reserves += c.reserves;
    }
  }
  return cost;
};

/**
 * Fills only missing Fee, Sequence, LastLedgerSequence and, on a network whose id is above 1024 (Xahau), NetworkID. A
 * Fee above `maxFeeDrops` (default 100000 drops = 0.1 XRP, about 10,000x the reference fee) fails rather than clamps,
 * whether the caller or the node supplied it, so a hostile node can burn at most the cap.
 * The fee is the node's `open_ledger_fee`. With Xahau's `definitions` (hooks make the fee depend on the transaction) it is
 * asked for this very transaction with `signersCount` signers (`fee` with `tx_blob`). On any other ledger it is multiplied by what rippled charges
 * the transaction: more for `signersCount` signatures (set it before multisigning, since the fee is signed; count every
 * signature beside the account's own, so also `BatchSigners` yet to come and a `LoanSet`'s counterparty), an
 * `EscrowFinish` with a `Fulfillment`, a `Batch` (the `BatchSigners` it already has included). `AccountDelete`,
 * `AMMCreate` and `LedgerStateFix` cost one owner reserve increment, read from `server_state`: more than the default
 * `maxFeeDrops`, so they fail with `fee_too_high` until the caller allows it. A full open ledger does not raise theirs:
 * the node queues them for a later one.
 * Xahau's `definitions` without `networkId` (`NETWORK_PRESETS["xahau:mainnet"].networkId`) or a `NetworkID` on the
 * transaction fail with `bad_input` before any request, since Xahau refuses a transaction without one.
 */
export const autofill = (
  client: RpcClient | PromiseRpcClient,
  tx: TxJson,
  opts: { maxFeeDrops?: bigint; networkId?: number; definitions?: Definitions; signersCount?: number } = {},
): Effect.Effect<TxJson, ClientError> =>
  Effect.gen(function* () {
    const rpc = toEffectClient(client);
    const maxFeeDrops = opts.maxFeeDrops ?? DEFAULT_MAX_FEE_DROPS;
    const out: TxJson = { ...tx };
    const signersCount = opts.signersCount ?? 0;
    // No upper limit: rippled's 32 is per signer list, and a Batch may carry several.
    if (!Number.isSafeInteger(signersCount) || signersCount < 0) return yield* Effect.fail(err("bad_input", "autofill: signersCount must be a whole number, 0 or more"));
    const hookDefinitions = opts.definitions?.fieldByName.has("Hooks") ? opts.definitions : undefined;
    // Not read from the node (`server_info`'s network_id): NetworkID is what stops a signature from being replayed on
    // another network, so it comes from the caller, never from the node it is sent to.
    if (opts.networkId === undefined && out.NetworkID === undefined && hookDefinitions)
      return yield* Effect.fail(err("bad_input", "autofill: `definitions` are Xahau's but no `networkId` is set; pass the network's id (`NETWORK_PRESETS[key].networkId`)"));
    if (opts.networkId !== undefined && opts.networkId > NETWORK_ID_REQUIRED_ABOVE && out.NetworkID === undefined) out.NetworkID = opts.networkId;
    const needFee = out.Fee === undefined;
    const needLastLedger = out.LastLedgerSequence === undefined;
    let ledgerIndex: unknown;
    if (needFee || needLastLedger) {
      const feeParams =
        needFee && hookDefinitions
          ? // xahaud answers invalidTransaction to a probe without Sequence and Fee; their values do not change the answer.
            { tx_blob: yield* encode({ ...out, Sequence: out.Sequence ?? 0, Fee: out.Fee ?? "0", SigningPubKey: "", ...(signersCount > 0 && { Signers: Array.from({ length: signersCount }, () => PROBE_SIGNER) }) }, hookDefinitions).pipe(Effect.mapError((e) => err("bad_input", `fee: ${e.message}`))) }
          : undefined;
      const fee = yield* rpc.request("fee", feeParams).pipe(Effect.flatMap(asObject("fee")));
      if (needFee) {
        const drops = isRecord(fee.drops) ? fee.drops : {};
        const feeDrops = drops.open_ledger_fee;
        if (typeof feeDrops !== "string" || !/^\d+$/.test(feeDrops)) return yield* Effect.fail(err("no_result", "fee: missing drops.open_ledger_fee"));
        // A hook ledger priced this very transaction, its signers included.
        const cost = hookDefinitions ? { base: 1, reserves: 0 } : feeCost(out, signersCount);
        let total = BigInt(feeDrops) * BigInt(cost.base);
        if (cost.reserves > 0) {
          const answer = yield* rpc.request("server_state").pipe(Effect.flatMap(asObject("server_state")));
          const state = isRecord(answer.state) ? answer.state : {};
          const increment = isRecord(state.validated_ledger) ? state.validated_ledger.reserve_inc : undefined;
          if (!isPositiveInteger(increment)) return yield* Effect.fail(err("no_result", "server_state: missing or invalid validated_ledger.reserve_inc"));
          const reserves = BigInt(increment) * BigInt(cost.reserves);
          // rippled refuses a fee below its server load. Not `load_factor`, which adds the open ledger's escalation: often
          // 500 times, 100 XRP here, to skip a queue that takes the transaction without it.
          const { load_factor_server: load, load_base: normal } = state;
          total += isPositiveInteger(load) && isPositiveInteger(normal) && load > normal ? (reserves * BigInt(load) + BigInt(normal) - 1n) / BigInt(normal) : reserves;
        }
        out.Fee = String(total);
      }
      ledgerIndex = fee.ledger_current_index;
    }
    const finalFee = String(out.Fee);
    if (/^\d+$/.test(finalFee) && BigInt(finalFee) > maxFeeDrops)
      return yield* Effect.fail(err("fee_too_high", `fee: ${finalFee} drops exceeds the ${maxFeeDrops} drop cap (maxFeeDrops)`));
    if (needLastLedger) {
      if (!isLedgerIndex(ledgerIndex)) {
        const current = yield* rpc.request("ledger_current").pipe(Effect.flatMap(asObject("ledger_current")));
        ledgerIndex = current.ledger_current_index;
      }
      if (!isLedgerIndex(ledgerIndex)) return yield* Effect.fail(err("no_result", "missing or invalid ledger_current_index"));
      out.LastLedgerSequence = ledgerIndex + LAST_LEDGER_OFFSET;
    }
    if (out.Sequence === undefined) {
      if (out.TicketSequence !== undefined) {
        out.Sequence = 0; // a ticketed tx must carry Sequence 0
      } else {
        const info = yield* rpc
          .request("account_info", { account: out.Account, ledger_index: "current" })
          .pipe(Effect.flatMap(asObject("account_info")));
        const seq = isRecord(info.account_data) ? info.account_data.Sequence : undefined;
        if (!isAccountSequence(seq)) return yield* Effect.fail(err("no_result", "account_info: missing or invalid Sequence"));
        out.Sequence = seq;
      }
    }
    return out;
  });

/** Submits an already signed hex blob; does not sign. */
export const submit = (client: RpcClient | PromiseRpcClient, txBlob: string): Effect.Effect<SubmitResult, ClientError> =>
  /^(?:[0-9a-fA-F]{2})+$/.test(txBlob)
    ? toEffectClient(client)
        .request("submit", { tx_blob: txBlob })
        .pipe(
          Effect.flatMap(asObject("submit")),
          Effect.flatMap((r) =>
            typeof r.engine_result === "string"
              ? Effect.succeed({ ...r, engine_result: r.engine_result, engine_result_message: typeof r.engine_result_message === "string" ? r.engine_result_message : "" })
              : Effect.fail(err("no_result", "submit: missing engine_result")),
          ),
        )
    : Effect.fail(err("bad_input", "submit: tx_blob must be a non-empty even-length hex string"));
