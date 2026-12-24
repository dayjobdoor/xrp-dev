import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  Client,
  ClientError,
  autofill,
  createFailoverClient,
  decode,
  paginate,
  submit,
  PUBLIC_RPC_URLS,
  bytesToHex,
  ed25519,
  encode,
  encodeForSigning,
  hashTransaction,
  publicKeyToAddress,
  submitAndWait,
  type RpcClient,
  type TxJson,
} from "../src/index.js";
import { XAHAU_DEFINITIONS } from "../src/xahau.js";

const key = new Uint8Array(32).fill(7);
const publicKey = "ED" + bytesToHex(ed25519.getPublicKey(key));
const signedBlob = (extra: TxJson = {}) => {
  const tx: TxJson = {
    TransactionType: "Payment",
    Account: publicKeyToAddress(publicKey),
    Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
    Amount: "1",
    Fee: "10",
    Sequence: 1,
    LastLedgerSequence: 100,
    SigningPubKey: publicKey,
    ...extra,
  };
  return encode({ ...tx, TxnSignature: bytesToHex(ed25519.sign(encodeForSigning(tx), key)) });
};

// A node stand-in: `answers[method]` is a value, or a function of the call number.
type Answer = unknown | ((n: number) => unknown);
const node = (answers: Record<string, Answer>) => {
  const calls: string[] = [];
  const asked: { method: string; params: object | undefined }[] = [];
  const counts: Record<string, number> = {};
  const client: RpcClient = {
    request: async (method: string, params?: object) => {
      calls.push(method);
      asked.push({ method, params });
      counts[method] = (counts[method] ?? 0) + 1;
      const a = answers[method];
      const v = typeof a === "function" ? (a as (n: number) => unknown)(counts[method]!) : a;
      if (v instanceof Error) throw v;
      return v;
    },
  };
  return { client, calls, asked };
};
const notFound = new ClientError({ reason: "rippled_error", message: "tx: Transaction not found.", code: "txnNotFound" });
// What the account says about the Sequence 1 that `signedBlob` uses, and the account's history naming who used it.
const ACCOUNT = publicKeyToAddress(publicKey);
const sequenceUnused = { account_info: { account_data: { Account: ACCOUNT, Sequence: 1 } } };
const sequenceUsed = { account_info: { account_data: { Account: ACCOUNT, Sequence: 2 } } };
const usedBy = (hash: string, field: Record<string, number> = { Sequence: 1 }) => ({ account_tx: { transactions: [{ validated: true, tx: { Account: ACCOUNT, ...field, hash } }] } });
const OTHER_HASH = "AB".repeat(32);
const reasonOf = async (p: Promise<unknown>) => ((await p.then(() => undefined, (e: unknown) => e)) as ClientError).reason;
const fast = { intervalMs: 5 };
// Runs `start` on fake timers and returns what it rejected with once `ms` of clock have passed; fails if it is still pending then.
const within = async (ms: number, start: () => Promise<unknown>) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  let settled: { e: unknown } | undefined;
  start().then(() => (settled = { e: undefined }), (e: unknown) => (settled = { e }));
  await vi.advanceTimersByTimeAsync(ms);
  expect(settled, `still pending after ${ms} ms`).toBeDefined();
  return settled!.e;
};

describe("submitAndWait", () => {
  it("polls until the transaction is validated and returns its result", async () => {
    const blob = signedBlob();
    const { client, calls } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: (n: number) => ({ ledger_index: 50 + n }),
      tx: (n: number) => (n < 3 ? notFound : { validated: true, meta: { TransactionResult: "tesSUCCESS" }, ledger_index: 53 }),
    });
    const r = await submitAndWait(client, blob, fast);
    expect(r).toMatchObject({ hash: hashTransaction(blob), engine_result: "tesSUCCESS", transaction_result: "tesSUCCESS" });
    expect(calls.filter((c) => c === "submit")).toHaveLength(1);
    expect(calls.filter((c) => c === "tx")).toHaveLength(3);
  });

  it("waits with timeoutMs: Infinity instead of timing out at once", async () => {
    const { client } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 1 },
      tx: (n: number) => (n < 3 ? notFound : { validated: true, meta: { TransactionResult: "tesSUCCESS" } }),
    });
    const slow = { request: async (...args: Parameters<typeof client.request>) => (await new Promise((r) => setTimeout(r, 5)), client.request(...args)) };
    expect((await submitAndWait(slow, signedBlob(), { intervalMs: 5, timeoutMs: Infinity })).transaction_result).toBe("tesSUCCESS");
  });

  it("decodes a Xahau-only transaction with `definitions`", async () => {
    const blob = encode(
      { TransactionType: "Invoke", Account: publicKeyToAddress(publicKey), Fee: "10", Sequence: 1, SigningPubKey: publicKey, HookParameters: [{ HookParameter: { HookParameterName: "43", HookParameterValue: "01" } }] },
      XAHAU_DEFINITIONS,
    );
    const { client } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 50 },
      tx: { validated: true, meta: { TransactionResult: "tesSUCCESS" } },
    });
    expect((await submitAndWait(client, blob, { ...fast, definitions: XAHAU_DEFINITIONS })).transaction_result).toBe("tesSUCCESS");
  });

  it("a tec code is a validated outcome: it resolves and says so", async () => {
    const { client } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 60 },
      tx: { validated: true, meta: { TransactionResult: "tecUNFUNDED_PAYMENT" } },
    });
    expect((await submitAndWait(client, signedBlob(), fast)).transaction_result).toBe("tecUNFUNDED_PAYMENT");
  });

  // Rejecting here would tell a caller whose transaction applied to sign it again.
  it("a validated answer without meta still resolves, its result unknown", async () => {
    const { client } = node({ submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" }, ledger: { ledger_index: 60 }, tx: { validated: true } });
    expect((await submitAndWait(client, signedBlob(), fast)).transaction_result).toBe("unknown");
  });

  it("temBAD_FEE is rejected at once, without polling: a malformed transaction never applies", async () => {
    const { client, calls } = node({ submit: { engine_result: "temBAD_FEE", engine_result_message: "no" } });
    expect(await submitAndWait(client, signedBlob(), fast).catch((e: unknown) => e)).toMatchObject({ reason: "rejected", code: "temBAD_FEE" });
    expect(calls).toEqual(["submit"]);
  });

  it.each(["telINSUF_FEE_P", "tefMAX_LEDGER", "terQUEUED"])("%s is provisional: a transaction the node keeps and applies later resolves", async (code) => {
    const { client } = node({
      submit: { engine_result: code, engine_result_message: "not now" },
      ledger: { ledger_index: 60 },
      tx: (n: number) => (n < 2 ? notFound : { validated: true, meta: { TransactionResult: "tesSUCCESS" } }),
    });
    expect(await submitAndWait(client, signedBlob(), fast)).toMatchObject({ engine_result: code, transaction_result: "tesSUCCESS" });
  });

  it("expires when the validated ledger passes LastLedgerSequence with the Sequence unused, as that very ledger says", async () => {
    const { client, asked } = node({ submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" }, ledger: (n: number) => ({ ledger_index: 98 + n }), tx: notFound, ...sequenceUnused });
    expect(await reasonOf(submitAndWait(client, signedBlob(), fast))).toBe("expired");
    expect(asked).toContainEqual({ method: "account_info", params: { account: ACCOUNT, ledger_index: 101 } });
  });

  it("a validated transaction the lookup cannot find (a node without that ledger's history) is not reported as expired", async () => {
    const blob = signedBlob();
    const { client } = node({ submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" }, ledger: { ledger_index: 101 }, tx: notFound, ...sequenceUsed, ...usedBy(hashTransaction(blob)) });
    expect(await within(60, () => submitAndWait(client, blob, { intervalMs: 5, timeoutMs: 60 }))).toMatchObject({ reason: "timeout" });
  });

  it("without LastLedgerSequence, a Sequence another transaction used is rejected, whatever the node first answered", async () => {
    const { client } = node({ submit: { engine_result: "terQUEUED", engine_result_message: "queued" }, ledger: { ledger_index: 60 }, tx: notFound, ...sequenceUsed, ...usedBy(OTHER_HASH) });
    const e = (await submitAndWait(client, signedBlob({ LastLedgerSequence: undefined }), { intervalMs: 5, timeoutMs: 2_000 }).then(() => undefined, (x: unknown) => x)) as ClientError;
    expect(e.reason).toBe("rejected");
    expect(e.message).toContain(OTHER_HASH);
  });

  it("without LastLedgerSequence, an unused Sequence keeps the wait going until the transaction is found", async () => {
    const { client } = node({
      submit: { engine_result: "terQUEUED", engine_result_message: "queued" },
      ledger: { ledger_index: 60 },
      tx: (n: number) => (n < 3 ? notFound : { validated: true, meta: { TransactionResult: "tesSUCCESS" } }),
      ...sequenceUnused,
    });
    expect((await submitAndWait(client, signedBlob({ LastLedgerSequence: undefined }), fast)).transaction_result).toBe("tesSUCCESS");
  });

  // An `expired` caller signs again, so a Sequence that is used must never read as expired, whatever the history shows.
  it("a used Sequence the history does not name is not expired past LastLedgerSequence, also after a failed look at the account", async () => {
    const { client } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 101 },
      tx: notFound,
      account_info: (n: number) => (n === 1 ? new ClientError({ reason: "closed", message: "websocket closed" }) : sequenceUsed.account_info),
      account_tx: { transactions: [] },
    });
    expect(await within(60, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 60 }))).toMatchObject({ reason: "timeout" });
  });

  it("an account that is not in the ledger past LastLedgerSequence, and whose history does not name the transaction, expires", async () => {
    const { client } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 101 },
      tx: notFound,
      account_info: new ClientError({ reason: "rippled_error", message: "account_info: Account not found.", code: "actNotFound" }),
      account_tx: { transactions: [] },
    });
    expect(await within(60, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 60 }))).toMatchObject({ reason: "expired" });
  });

  it.each<[string, RpcClient]>([
    ["the submit is in flight, with a client that ignores its signal", { request: () => new Promise(() => {}) }],
    ["it sleeps between looks", node({ submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" }, ledger: { ledger_index: 1 }, tx: notFound }).client],
    ["a look is in flight, with a client that ignores its signal", { request: (method) => (method === "submit" ? Promise.resolve({ engine_result: "tesSUCCESS", engine_result_message: "ok" }) : new Promise(() => {})) }],
    [
      "a look is in flight",
      {
        request: (method, _p, o) =>
          method === "submit"
            ? Promise.resolve({ engine_result: "tesSUCCESS", engine_result_message: "ok" })
            : new Promise((_, reject) => o?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
      },
    ],
  ])("an abort while %s ends the wait at once", async (_, client) => {
    const ac = new AbortController();
    const e = await within(10, () => (setTimeout(() => ac.abort(), 5), submitAndWait(client, signedBlob(), { intervalMs: 1_000, timeoutMs: 10_000, signal: ac.signal })));
    expect(e).toMatchObject({ _tag: "ClientError", reason: "aborted" });
  });

  it("a transaction validated between the two reads is not reported as expired", async () => {
    // The ledger is already past LastLedgerSequence when read, but the tx lookup that follows finds it validated.
    const { client } = node({
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 500 },
      tx: { validated: true, meta: { TransactionResult: "tesSUCCESS" } },
    });
    expect((await submitAndWait(client, signedBlob(), fast)).transaction_result).toBe("tesSUCCESS");
  });

  it("any other error from the node is not mistaken for 'not found yet': it is retried, and named when the deadline comes", async () => {
    const boom = new ClientError({ reason: "rippled_error", message: "tx: Internal error" });
    const { client, calls } = node({ submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" }, ledger: { ledger_index: 1 }, tx: boom });
    const e = (await within(60, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 60 }))) as ClientError;
    expect(e.reason).toBe("timeout");
    expect(e.cause).toBe(boom);
    expect(calls.filter((c) => c === "tx").length).toBeGreaterThan(1);
  });

  describe("transient errors while polling", () => {
    const sub = { submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" } };
    const done = { validated: true, meta: { TransactionResult: "tesSUCCESS" } };
    const dropped = new ClientError({ reason: "closed", message: "websocket closed" });

    it("do not reject the call after the submit: it keeps asking", async () => {
      const blob = signedBlob();
      const { client, calls } = node({
        ...sub,
        ledger: (n: number) => (n === 1 ? new ClientError({ reason: "http", message: "ledger: HTTP 503" }) : { ledger_index: 50 }),
        tx: (n: number) => (n === 1 ? dropped : n === 2 ? new ClientError({ reason: "timeout", message: "tx: request timed out" }) : n === 3 ? notFound : done),
      });
      const r = await submitAndWait(client, blob, fast);
      expect(r.transaction_result).toBe("tesSUCCESS");
      expect(calls.filter((c) => c === "submit")).toHaveLength(1);
    });

    it("give up only at the call's own deadline, with the last error as the cause", async () => {
      const { client } = node({ ...sub, ledger: dropped, tx: notFound });
      const e = await within(30, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 30 }));
      expect(e).toBeInstanceOf(ClientError);
      expect((e as ClientError).reason).toBe("timeout");
      expect((e as ClientError).cause).toBe(dropped);
    });

    it("an error in the submit itself still rejects", async () => {
      const { client, calls } = node({ submit: dropped });
      expect(await reasonOf(submitAndWait(client, signedBlob(), fast))).toBe("closed");
      expect(calls).toEqual(["submit"]);
    });

    it("an abort during the retries is an abort, not a timeout", async () => {
      const ac = new AbortController();
      // The caller aborts while the second look at the ledger fails, so the retry that follows meets the abort.
      const { client } = node({ ...sub, ledger: (n: number) => (n === 2 && ac.abort(), dropped), tx: notFound });
      expect(await reasonOf(submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 10_000, signal: ac.signal }))).toBe("aborted");
    });

    it.each([new TypeError("a bug in the client"), new ClientError({ reason: "bad_input", message: "tx: bad request" })])("%s while looking surfaces at once instead of being retried", async (failure) => {
      const { client, calls } = node({ ...sub, ledger: { ledger_index: 50 }, tx: failure });
      await expect(submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 2_000 })).rejects.toBe(failure);
      expect(calls.filter((c) => c === "tx")).toHaveLength(1);
    });
  });

  describe("timeoutMs is one deadline for the whole call", () => {
    const sub = { engine_result: "tesSUCCESS", engine_result_message: "ok" };
    const reason = (e: unknown) => (e as ClientError).reason;

    it("cuts off a poll that never answers, even when the client ignores its signal", async () => {
      const client: RpcClient = {
        request: (method: string) => (method === "submit" ? Promise.resolve(sub) : new Promise(() => {})),
      };
      expect(reason(await within(30, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 30 })))).toBe("timeout");
    });

    it("counts the sleeps: it does not sleep past the deadline", async () => {
      const { client } = node({ submit: sub, ledger: { ledger_index: 1 }, tx: notFound });
      // Sleeping the whole 3 s interval would leave the call unsettled at the 30 ms deadline.
      expect(reason(await within(30, () => submitAndWait(client, signedBlob({ LastLedgerSequence: undefined }), { intervalMs: 3000, timeoutMs: 30 })))).toBe("timeout");
    });

    // Asking again at once would hammer the node, and public nodes rate-limit by IP.
    it("sleeps intervalMs between looks", async () => {
      const { client, calls } = node({ submit: sub, ledger: { ledger_index: 1 }, tx: notFound });
      expect(reason(await within(25, () => submitAndWait(client, signedBlob(), { intervalMs: 10, timeoutMs: 20 })))).toBe("timeout");
      expect(calls.filter((c) => c === "tx")).toHaveLength(2);
    });

    it("hands each poll an abort signal that fires at the deadline", async () => {
      let fired = false;
      const client: RpcClient = {
        request: (method: string, _p?: object, o?: { signal?: AbortSignal }) => {
          if (method === "submit") return Promise.resolve(sub);
          o?.signal?.addEventListener("abort", () => (fired = true));
          return new Promise(() => {});
        },
      };
      expect(reason(await within(40, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 40 })))).toBe("timeout");
      expect(fired).toBe(true);
    });
  });

  describe("a resubmission the node already knows", () => {
    const validated = (result: string) => ({ validated: true, meta: { TransactionResult: result }, ledger_index: 70 });

    it.each(["tefALREADY", "tefPAST_SEQ", "tefNO_TICKET"])("%s: looks the transaction up by hash and returns the ledger's result", async (code) => {
      const blob = signedBlob();
      const { client, asked } = node({
        submit: { engine_result: code, engine_result_message: "known" },
        ledger: { ledger_index: 70 },
        tx: validated("tesSUCCESS"),
      });
      const r = await submitAndWait(client, blob, fast);
      expect(r).toMatchObject({ hash: hashTransaction(blob), engine_result: code, transaction_result: "tesSUCCESS" });
      expect(asked).toContainEqual({ method: "tx", params: { transaction: hashTransaction(blob) } });
    });

    it("tefALREADY waits when the transaction is known but not validated yet", async () => {
      const { client } = node({
        submit: { engine_result: "tefALREADY", engine_result_message: "known" },
        ledger: { ledger_index: 60 },
        tx: (n: number) => (n < 3 ? { validated: false } : validated("tesSUCCESS")),
      });
      expect((await submitAndWait(client, signedBlob(), fast)).transaction_result).toBe("tesSUCCESS");
    });

    it("tefPAST_SEQ spent by this very transaction, which the lookup misses at first (another node, one still writing the ledger), resolves once it is found", async () => {
      const blob = signedBlob();
      const { client } = node({
        submit: { engine_result: "tefPAST_SEQ", engine_result_message: "past" },
        ledger: (n: number) => ({ ledger_index: 60 + n }),
        tx: (n: number) => (n < 3 ? notFound : validated("tesSUCCESS")),
        ...sequenceUsed,
        ...usedBy(hashTransaction(blob)),
      });
      expect((await submitAndWait(client, blob, fast)).transaction_result).toBe("tesSUCCESS");
    });

    it.each([
      ["tefPAST_SEQ", {}, { ...sequenceUsed, ...usedBy(OTHER_HASH) }],
      [
        "tefNO_TICKET",
        { Sequence: 0, TicketSequence: 5 },
        {
          ledger_entry: new ClientError({ reason: "rippled_error", message: "ledger_entry: Entry not found.", code: "entryNotFound" }),
          // Newest first: a later transaction on another Ticket comes before the one that used Ticket 5.
          account_tx: { transactions: [{ validated: true, tx: { Account: ACCOUNT, Sequence: 0, TicketSequence: 7, hash: "CD".repeat(32) } }, ...usedBy(OTHER_HASH, { Sequence: 0, TicketSequence: 5 }).account_tx.transactions] },
        },
      ],
    ])("%s used by another transaction in a validated ledger is rejected, long before LastLedgerSequence", async (code, fields, account) => {
      // The node that refused the blob keeps it and answers it as not validated.
      const { client, calls } = node({ submit: { engine_result: code, engine_result_message: "spent" }, ledger: { ledger_index: 60 }, tx: { validated: false }, ...account });
      const e = (await submitAndWait(client, signedBlob({ LastLedgerSequence: 10_000, ...fields }), { intervalMs: 5, timeoutMs: 2_000 }).then(() => undefined, (x: unknown) => x)) as ClientError;
      expect(e.reason).toBe("rejected");
      expect(e.message).toContain(OTHER_HASH);
      expect(calls.filter((c) => c === "submit")).toHaveLength(1);
    });

    it("finds the transaction that used the Sequence on a later page of the account's history, in API version 2's shape", async () => {
      const older = { validated: true, hash: "CD".repeat(32), tx_json: { Account: ACCOUNT, Sequence: 3 } };
      // Sequence 0 is below 1 but says nothing about the order: a Ticket was used.
      const ticketed = { validated: true, hash: "EF".repeat(32), tx_json: { Account: ACCOUNT, Sequence: 0, TicketSequence: 9 } };
      const user = { validated: true, hash: OTHER_HASH, tx_json: { Account: ACCOUNT, Sequence: 1 } };
      const { client, asked } = node({
        submit: { engine_result: "tefPAST_SEQ", engine_result_message: "spent" },
        ledger: { ledger_index: 60 },
        tx: notFound,
        ...sequenceUsed,
        account_tx: (n: number) => (n === 1 ? { transactions: [ticketed, older], marker: { ledger: 50, seq: 1 } } : { transactions: [user] }),
      });
      const e = (await submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 2_000 }).then(() => undefined, (x: unknown) => x)) as ClientError;
      expect(e.reason).toBe("rejected");
      expect(e.message).toContain(OTHER_HASH);
      const history = { account: ACCOUNT, ledger_index_min: -1, ledger_index_max: 60, forward: false, limit: 200 };
      expect(asked.filter((a) => a.method === "account_tx").map((a) => a.params)).toEqual([history, { ...history, marker: { ledger: 50, seq: 1 } }]);
    });

    it.each([
      ["its own Sequence", { Sequence: 1 }],
      ["a Ticket", { Sequence: 0, TicketSequence: 9 }],
    ])("a Sequence that a TicketCreate paid with %s set aside for a Ticket is rejected, naming the TicketCreate", async (_, funding) => {
      // The TicketCreate took Sequences 2 to 4 for Tickets; the blob's Sequence 3 can never apply.
      const tickets = [
        { ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: ACCOUNT, Sequence: 5 } } },
        ...[2, 3, 4].map((t) => ({ CreatedNode: { LedgerEntryType: "Ticket", NewFields: { Account: ACCOUNT, TicketSequence: t } } })),
      ];
      const ticketCreate = { validated: true, tx: { Account: ACCOUNT, TransactionType: "TicketCreate", TicketCount: 3, hash: OTHER_HASH, ...funding }, meta: { TransactionResult: "tesSUCCESS", AffectedNodes: tickets } };
      const { client } = node({
        submit: { engine_result: "tefPAST_SEQ", engine_result_message: "spent" },
        ledger: { ledger_index: 60 },
        tx: notFound,
        account_info: { account_data: { Account: ACCOUNT, Sequence: 5 } },
        account_tx: { transactions: [ticketCreate] },
      });
      const e = (await submitAndWait(client, signedBlob({ Sequence: 3, LastLedgerSequence: 10_000 }), { intervalMs: 5, timeoutMs: 2_000 }).then(() => undefined, (x: unknown) => x)) as ClientError;
      expect(e.reason).toBe("rejected");
      expect(e.message).toContain(OTHER_HASH);
    });

    // A caller told `rejected` signs a new transaction, so a wrong one here pays twice.
    it.each([
      ["another account's transaction with the same Sequence", { validated: true, tx: { Account: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Sequence: 1, hash: OTHER_HASH } }],
      ["a transaction that is not validated", { validated: false, tx: { Account: ACCOUNT, Sequence: 1, hash: OTHER_HASH } }],
      [
        "a TicketCreate that set other Sequences aside",
        {
          validated: true,
          tx: { Account: ACCOUNT, TransactionType: "TicketCreate", Sequence: 6, TicketCount: 1, hash: OTHER_HASH },
          meta: {
            TransactionResult: "tesSUCCESS",
            AffectedNodes: [{ ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: ACCOUNT } } }, { CreatedNode: { LedgerEntryType: "Ticket", NewFields: { Account: ACCOUNT, TicketSequence: 7 } } }],
          },
        },
      ],
    ])("does not take %s for the one that used the Sequence", async (_, entry) => {
      const { client, calls } = node({ submit: { engine_result: "tefPAST_SEQ", engine_result_message: "past" }, ledger: { ledger_index: 60 }, tx: notFound, ...sequenceUsed, account_tx: { transactions: [entry] } });
      expect(await within(60, () => submitAndWait(client, signedBlob(), { intervalMs: 5, timeoutMs: 60 }))).toMatchObject({ reason: "timeout" });
      expect(calls).toContain("account_tx");
    });

    it("a Ticket still in the ledger past LastLedgerSequence expires, also when the first look at it failed", async () => {
      const { client } = node({
        submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
        ledger: { ledger_index: 101 },
        tx: notFound,
        ledger_entry: (n: number) => (n === 1 ? new ClientError({ reason: "closed", message: "websocket closed" }) : { node: { LedgerEntryType: "Ticket", Account: ACCOUNT, TicketSequence: 5 } }),
        account_tx: { transactions: [] },
      });
      expect(await within(60, () => submitAndWait(client, signedBlob({ Sequence: 0, TicketSequence: 5 }), { intervalMs: 5, timeoutMs: 60 }))).toMatchObject({ reason: "expired" });
    });

    it("an account gone from the ledger (an AccountDelete that applied) is not expired while its history names this transaction", async () => {
      const blob = signedBlob();
      const { client } = node({
        submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
        ledger: { ledger_index: 101 },
        tx: notFound,
        account_info: new ClientError({ reason: "rippled_error", message: "account_info: Account not found.", code: "actNotFound" }),
        ...usedBy(hashTransaction(blob)),
      });
      expect(await within(60, () => submitAndWait(client, blob, { intervalMs: 5, timeoutMs: 60 }))).toMatchObject({ reason: "timeout" });
    });

    it("tefALREADY that the lookup cannot find yet expires like any other wait", async () => {
      const { client } = node({ submit: { engine_result: "tefALREADY", engine_result_message: "known" }, ledger: (n: number) => ({ ledger_index: 98 + n }), tx: notFound, ...sequenceUnused });
      expect(await reasonOf(submitAndWait(client, signedBlob(), fast))).toBe("expired");
    });
  });

  it("a blob that does not decode throws CodecError before anything is sent", async () => {
    const { client, calls } = node({});
    await expect(submitAndWait(client, "zz")).rejects.toMatchObject({ _tag: "CodecError" });
    expect(calls).toEqual([]);
  });

  it("a blob whose Number was rewritten to an equal, unnormalized one throws CodecError before anything is sent", async () => {
    const { client, calls } = node({});
    const blob = signedBlob({ TransactionType: "VaultCreate", Asset: { currency: "XRP" }, AssetsMaximum: "1000", Destination: undefined, Amount: undefined });
    // 1000 as 10^18 * 10^-15, then as 10^15 * 10^-12: rippled reads both, and hashes the first.
    const rewritten = blob.replace("0DE0B6B3A7640000FFFFFFF1", "00038D7EA4C68000FFFFFFF4");
    expect(decode(rewritten)).toEqual(decode(blob));
    expect(rewritten).not.toBe(blob);
    await expect(submitAndWait(client, rewritten)).rejects.toMatchObject({ _tag: "CodecError" });
    expect(calls).toEqual([]);
  });
});

describe("W-R06 createFailoverClient", () => {
  const down = (reason: ClientError["reason"]) => new ClientError({ reason, message: reason });

  it.each([
    ["timeout", down("timeout")],
    ["http", down("http")],
    ["closed", down("closed")],
    ["tooBusy", new ClientError({ reason: "rippled_error", message: "ping: busy", code: "tooBusy" })],
    ["amendmentBlocked", new ClientError({ reason: "rippled_error", message: "ping: blocked", code: "amendmentBlocked" })],
  ])("moves on when a node fails with %s, and stays with the one that answered", async (_, failure) => {
    const a = node({ ping: failure });
    const b = node({ ping: { from: "b" } });
    const client = createFailoverClient([a.client, b.client]);
    expect(await client.request("ping")).toEqual({ from: "b" });
    expect(await client.request("ping")).toEqual({ from: "b" });
    expect([a.calls.length, b.calls.length]).toEqual([1, 2]);
  });

  it.each([
    ["a refusal", notFound],
    ["more than the size cap", down("too_large")],
  ])("stays with a node that answered with %s, instead of waiting for the dead one again", async (_, answer) => {
    const [a, b] = [node({ tx: down("timeout") }), node({ tx: answer })];
    const client = createFailoverClient([a.client, b.client]);
    for (let i = 0; i < 2; i++) await expect(client.request("tx")).rejects.toBe(answer);
    expect([a.calls.length, b.calls.length]).toEqual([1, 2]);
  });

  it("hands the caller's signal to every node, also through paginate", async () => {
    const { signal } = new AbortController();
    const seen: unknown[] = [];
    const a: RpcClient = { request: async (_m, _p, options) => (seen.push(options?.signal), Promise.reject(down("http"))) };
    const b: RpcClient = { request: async (_m, _p, options) => (seen.push(options?.signal), { lines: [], ledger_index: 5 }) };
    for await (const _ of paginate(createFailoverClient([a, b]), "account_lines", {}, "lines", { signal }));
    expect(seen).toEqual([signal, signal]);
  });

  it("goes back to the first node after another one answered with broken JSON, which may be a broken node", async () => {
    const [a, b] = [node({ tx: down("timeout") }), node({ tx: down("bad_json") })];
    const client = createFailoverClient([a.client, b.client]);
    await expect(client.request("tx")).rejects.toMatchObject({ reason: "bad_json" });
    await expect(client.request("tx")).rejects.toMatchObject({ reason: "bad_json" });
    expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
  });

  it("asks each node once, then rejects with the last error; an empty list is refused", async () => {
    const [a, b] = [node({ ping: down("http") }), node({ ping: down("timeout") })];
    await expect(createFailoverClient([a.client, b.client]).request("ping")).rejects.toMatchObject({ reason: "timeout" });
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
    expect(() => createFailoverClient([])).toThrow(ClientError);
  });

  it("does not try another node for an aborted request", async () => {
    const stop = new AbortController();
    const a: RpcClient = { request: async () => (stop.abort(), Promise.reject(down("closed"))) };
    const b = node({ ping: {} });
    await expect(createFailoverClient([a, b.client]).request("ping", undefined, { signal: stop.signal })).rejects.toMatchObject({ reason: "aborted" });
    expect(b.calls).toEqual([]);
  });

  it.each([
    ["createFailoverClient", (client: RpcClient, signal: AbortSignal) => createFailoverClient([client]).request("ping", undefined, { signal })],
    ["paginate", (client: RpcClient, signal: AbortSignal) => paginate(client, "account_lines", {}, "lines", { signal }).next()],
    ["paginate's look at the ledger", (client: RpcClient, signal: AbortSignal) => paginate(client, "nft_sell_offers", {}, "offers", { signal }).next()],
  ])("%s stops waiting on an abort when the client ignores its signal, and sends nothing for a signal already aborted", async (_, call) => {
    let sent = 0;
    const deaf: RpcClient = { request: () => (sent++, new Promise(() => {})) };
    const stop = new AbortController();
    const waiting = reasonOf(call(deaf, stop.signal));
    stop.abort();
    expect(await waiting).toBe("aborted");
    expect(await reasonOf(call(deaf, stop.signal))).toBe("aborted");
    expect(sent).toBe(1);
  });
});

describe("W-R06 paginate", () => {
  const all = async (pages: AsyncIterable<unknown>) => {
    const out: unknown[] = [];
    for await (const entry of pages) out.push(entry);
    return out;
  };

  // ledger_data names its ledger as a string.
  it.each([77, "77"])("reads every page from the ledger of the first one (ledger_index %j)", async (ledger_index) => {
    const { client, asked } = node({ account_lines: (n: number) => (n < 3 ? { lines: [n], ledger_index, marker: `m${n}` } : { lines: [n], ledger_index }) });
    expect(await all(paginate(client, "account_lines", { account: ACCOUNT }, "lines"))).toEqual([1, 2, 3]);
    expect(asked.map((a) => a.params)).toEqual([
      { account: ACCOUNT, ledger_index: "validated" },
      { account: ACCOUNT, ledger_index: 77, marker: "m1" },
      { account: ACCOUNT, ledger_index: 77, marker: "m2" },
    ]);
  });

  it("names the first page's ledger by its hash when the node gives one", async () => {
    const { client, asked } = node({ account_lines: (n: number) => ({ lines: [n], ledger_index: 77, ledger_hash: "AB", ...(n < 3 && { marker: n }) }) });
    await all(paginate(client, "account_lines", { ledger_index: "closed" }, "lines"));
    expect(asked.map((a) => a.params)).toEqual([{ ledger_index: "closed" }, { ledger_hash: "AB", marker: 1 }, { ledger_hash: "AB", marker: 2 }]);
  });

  // rippled's nft_sell_offers answers { nft_id, offers, validated, marker }, without a ledger.
  it("reads every page of an NFT's offers from one ledger, which their answers do not name", async () => {
    const { client, asked } = node({ ledger: { ledger_hash: "AB", ledger_index: 77 }, nft_sell_offers: (n: number) => ({ offers: [n], validated: true, ...(n < 3 && { marker: `m${n}` }) }) });
    expect(await all(paginate(client, "nft_sell_offers", { nft_id: "CD" }, "offers"))).toEqual([1, 2, 3]);
    expect(asked).toEqual([
      { method: "ledger", params: { ledger_index: "validated" } },
      { method: "nft_sell_offers", params: { nft_id: "CD", ledger_hash: "AB" } },
      { method: "nft_sell_offers", params: { nft_id: "CD", ledger_hash: "AB", marker: "m1" } },
      { method: "nft_sell_offers", params: { nft_id: "CD", ledger_hash: "AB", marker: "m2" } },
    ]);
    const open = node({ ledger: { ledger_current_index: 78 } }).client;
    await expect(all(paginate(open, "nft_sell_offers", { nft_id: "CD", ledger_index: "current" }, "offers"))).rejects.toMatchObject({ reason: "bad_input" });
  });

  it("does not narrow account_tx to one ledger, and keeps a ledger_hash", async () => {
    const answer = (n: number) => ({ transactions: [n], state: [n], offers: [n], ledger_index: 5, ledger_index_min: 1, ledger_index_max: 9, ...(n === 1 && { marker: { ledger: 9, seq: 1 } }) });
    const { client, asked } = node({ account_tx: answer, ledger_data: answer, nft_sell_offers: answer });
    await all(paginate(client, "account_tx", { account: ACCOUNT }, "transactions"));
    await all(paginate(client, "ledger_data", { ledger_hash: "AB" }, "state"));
    await all(paginate(client, "nft_sell_offers", { nft_id: "CD", ledger_hash: "AB" }, "offers"));
    const marker = { ledger: 9, seq: 1 };
    expect(asked).toEqual([
      { method: "account_tx", params: { account: ACCOUNT } },
      { method: "account_tx", params: { account: ACCOUNT, marker } },
      { method: "ledger_data", params: { ledger_hash: "AB" } },
      { method: "ledger_data", params: { ledger_hash: "AB", marker } },
      { method: "nft_sell_offers", params: { nft_id: "CD", ledger_hash: "AB" } },
      { method: "nft_sell_offers", params: { nft_id: "CD", ledger_hash: "AB", marker } },
    ]);
  });

  it("keeps account_tx of the validated ledger to the ledger that was", async () => {
    const { client, asked } = node({ account_tx: (n: number) => ({ transactions: [n], ledger_index_min: 77, ledger_index_max: 77, ...(n === 1 && { marker: "m" }) }) });
    await all(paginate(client, "account_tx", { ledger_index: "validated" }, "transactions"));
    expect(asked.map((a) => a.params)).toEqual([{ ledger_index: "validated" }, { ledger_index: 77, marker: "m" }]);
  });

  it("ends at a page whose marker is null", async () => {
    expect(await all(paginate(node({ account_lines: { lines: [1], ledger_index: 5, marker: null } }).client, "account_lines", {}, "lines"))).toEqual([1]);
  });

  it("asks for no page the caller does not reach", async () => {
    const { client, calls } = node({ account_lines: (n: number) => ({ lines: [n], ledger_index: 5, marker: n }) });
    for await (const line of paginate(client, "account_lines", {}, "lines")) if (line === 2) break;
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["an answer without the array", { lines: "x" }, "no_result"],
    ["an answer that is not an object", null, "no_result"],
    ["a page that names no ledger", (n: number) => ({ lines: [n], ...(n === 1 && { marker: "m" }) }), "bad_input"],
    ["a marker that does not advance", { lines: [], ledger_index: 5, marker: "same" }, "no_result"],
    ["a second page of the open ledger", { lines: [], ledger_current_index: 5, marker: "m" }, "bad_input"],
    ["a second page of the open ledger as ledger_data numbers it", { lines: [], ledger_index: 5, ledger_current_index: 5, marker: "m" }, "bad_input"],
  ])("fails on %s", async (_, answer, reason) => {
    await expect(all(paginate(node({ account_lines: answer }).client, "account_lines", {}, "lines"))).rejects.toMatchObject({ reason });
  });
});

describe("Client", () => {
  const recorder = () => {
    const seen: { url: string; body: { method: string; params: unknown[] } }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      seen.push({ url, body });
      return Response.json({ result: { status: "success", echoed: body.method } });
    }) as unknown as typeof globalThis.fetch;
    return { seen, fetch };
  };

  it("request takes (method, params) or xrpl.js' { command, ...params } with options, and resolves to the result", async () => {
    const { seen, fetch } = recorder();
    const client = new Client("http://node.invalid/", { fetch });
    expect(await client.request("account_info", { account: "rA" })).toMatchObject({ echoed: "account_info" });
    expect(await client.request({ command: "account_info", account: "rA", ledger_index: "validated" })).toMatchObject({ echoed: "account_info" });
    expect(seen[0]!.body).toEqual({ method: "account_info", params: [{ account: "rA" }] });
    expect(seen[1]!.body).toEqual({ method: "account_info", params: [{ account: "rA", ledger_index: "validated" }] });
    expect(await reasonOf(client.request({ command: "account_info" }, { signal: AbortSignal.abort() }))).toBe("aborted");
  });

  it("a network name selects the public node, and connect() pings", async () => {
    const { seen, fetch } = recorder();
    await new Client("testnet", { fetch }).connect();
    expect(seen[0]!.url).toBe(PUBLIC_RPC_URLS.testnet);
    expect(seen[0]!.body.method).toBe("ping");
  });

  it("is usable wherever an RpcClient is expected, and has autofill / submit / submitAndWait", async () => {
    const answers: Record<string, unknown> = {
      fee: { drops: { open_ledger_fee: "12" }, ledger_current_index: 100 },
      account_info: { account_data: { Sequence: 7 } },
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
      ledger: { ledger_index: 60 },
      tx: { validated: true, meta: { TransactionResult: "tesSUCCESS" } },
    };
    const fetch = (async (_url: string, init: RequestInit) => Response.json({ result: { status: "success", ...(answers[JSON.parse(init.body as string).method] as object) } })) as unknown as typeof globalThis.fetch;
    const client = new Client("http://node.invalid/", { fetch });
    expect(await client.autofill({ Account: "rA", TransactionType: "Payment" })).toMatchObject({ Fee: "12", Sequence: 7 });
    expect((await client.submit(signedBlob())).engine_result).toBe("tesSUCCESS");
    expect((await client.submitAndWait(signedBlob(), fast)).transaction_result).toBe("tesSUCCESS");
    await client.disconnect();
  });
});

describe("answers that are not what the type says", () => {
  const tx = { Account: "rA", TransactionType: "Payment" };

  // Rows are wrapped: an array row is spread into the arguments, so a bare `[]` would arrive as nothing.
  it.each<[unknown]>([[null], ["x"], [5], [[]], [undefined], [{}]])("autofill rejects with ClientError no_result, not a TypeError, when an answer is %j", async (bad) => {
    expect(await reasonOf(autofill(node({ fee: bad, account_info: { account_data: { Sequence: 1 } } }).client, tx)), "fee").toBe("no_result");
    expect(await reasonOf(autofill(node({ fee: { drops: { open_ledger_fee: "10" }, ledger_current_index: 5 }, account_info: bad }).client, tx)), "account_info").toBe("no_result");
  });

  it("autofill rejects with no_result when fee.drops is not an object", async () => {
    expect(await reasonOf(autofill(node({ fee: { drops: null, ledger_current_index: 5 }, account_info: { account_data: { Sequence: 1 } } }).client, tx))).toBe("no_result");
  });

  it.each([null, {}, { engine_result: 5 }, "tesSUCCESS"])("submit rejects the answer %j, which has no engine_result", async (bad) => {
    expect(await reasonOf(submit(node({ submit: bad }).client, "AB"))).toBe("no_result");
  });

  it("submit fills a missing engine_result_message", async () => {
    expect(await submit(node({ submit: { engine_result: "tesSUCCESS", applied: true } }).client, "AB")).toEqual({ engine_result: "tesSUCCESS", engine_result_message: "", applied: true });
  });
});
