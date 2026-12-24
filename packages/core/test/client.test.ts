import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { Effect, Fiber } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { ClientError } from "../src/errors.js";
import { autofill, createRpcClient, createWsClient, submit, type PromiseRpcClient, type RpcClient } from "../src/effect/client.js";
import { Client, createWsClient as createWsPromiseClient } from "../src/client.js";
import { decode } from "../src/codec.js";
import { XAHAU_DEFINITIONS } from "../src/xahau.js";

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(e));
const json = (b: unknown, init?: ResponseInit) => new Response(JSON.stringify(b), init);
const fakeFetch = (f: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  ((url: string, init: RequestInit) => Promise.resolve(f(url, init))) as unknown as typeof globalThis.fetch;

describe("rpc client", () => {
  it("W-R01 posts method and [params]", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const c = createRpcClient({
      url: "http://x/",
      fetch: fakeFetch((url, init) => ((seen = { url, init }), json({ result: { status: "success", a: 1 } }))),
    });
    expect(await Effect.runPromise(c.request("ping", { b: 2 }))).toEqual({ status: "success", a: 1 });
    expect(seen!.url).toBe("http://x/");
    expect(seen!.init.method).toBe("POST");
    expect(JSON.parse(seen!.init.body as string)).toEqual({ method: "ping", params: [{ b: 2 }] });
    await Effect.runPromise(c.request("ping"));
    expect(JSON.parse(seen!.init.body as string).params).toEqual([{}]);
  });

  it("uses the global fetch looked up at call time", async () => {
    const c = createRpcClient({ url: "http://x/" });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch(() => json({ result: { ok: 1 } })));
    onTestFinished(() => fetch.mockRestore());
    expect(await Effect.runPromise(c.request("m"))).toEqual({ ok: 1 });
  });

  it("W-R02 maps errors", async () => {
    const mk = (r: () => Response) => createRpcClient({ url: "http://x/", fetch: fakeFetch(r) });
    const reason = async (c: RpcClient) => (await run(c.request("m"))).reason;
    expect(await reason(mk(() => json({}, { status: 503 })))).toBe("http");
    expect(await reason(mk(() => new Response("nope")))).toBe("bad_json");
    expect(await reason(mk(() => json({ result: { status: "error", error: "actNotFound" } })))).toBe("rippled_error");
    expect(await reason(mk(() => json({ result: { error: "x" } })))).toBe("rippled_error");
    expect(await reason(mk(() => json({})))).toBe("no_result");
    expect(await reason(mk(() => json({ result: "str" })))).toBe("no_result");
    expect(await reason(mk(() => json(null)))).toBe("no_result");
    const e = await run(mk(() => json({ result: { status: "error", error: "actNotFound", error_message: "Account not found." } })).request("account_info"));
    expect(e).toMatchObject({ reason: "rippled_error", code: "actNotFound", message: "account_info: Account not found." });
    expect((await run(mk(() => json({}, { status: 503 })).request("m"))).code).toBeUndefined();
  });

  it("W-R03 times out via AbortSignal", async () => {
    const f = ((_u: string, init: RequestInit) =>
      new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof globalThis.fetch;
    const c = createRpcClient({ url: "http://x/", fetch: f, timeoutMs: 20 });
    expect((await run(c.request("m"))).reason).toBe("timeout");
  });

  it("timeout starts when the effect runs, and interruption aborts the fetch", async () => {
    const signals: AbortSignal[] = [];
    const abortedWhenFetched: boolean[] = [];
    const f = ((_u: string, init: RequestInit) => (abortedWhenFetched.push(init.signal!.aborted), Promise.resolve(json({ result: { status: "success" } })))) as unknown as typeof globalThis.fetch;
    const c = createRpcClient({ url: "http://x/", fetch: f, timeoutMs: 40 });
    const eff = c.request("m");
    // A 40 ms signal made with `eff` fires before this longer one made after it.
    await new Promise((r) => AbortSignal.timeout(50).addEventListener("abort", r));
    // Not the outcome: on a busy machine the request's own 40 ms may pass before its answer is read.
    await Effect.runPromiseExit(eff);
    expect(abortedWhenFetched).toEqual([false]);

    const hang = ((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(new Error("x"))))) as unknown as typeof globalThis.fetch;
    const fiber = Effect.runFork(createRpcClient({ url: "http://x/", fetch: (u, i) => ((signals.push(i!.signal!), hang(u as string, i!))) as never, timeoutMs: 5000 }).request("m"));
    await tick();
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(signals[0]!.aborted).toBe(true);
  });

  it("never follows a redirect with a signed request", async () => {
    let followed = 0;
    const server = createServer((req, res) => {
      if (req.url === "/") return res.writeHead(307, { location: "/other" }).end();
      followed++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: { ok: 1 } }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const c = createRpcClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      expect((await run(c.request("submit", { tx_blob: "00" }))).reason).toBe("http");
      expect(followed).toBe(0);
    } finally {
      server.close();
    }
  });

  it("W-R03 oversize body fails before fully read, and stops the download", async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        pulled++;
        ctl.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const c = createRpcClient({ url: "http://x/", fetch: fakeFetch(() => new Response(body)) });
    expect((await run(c.request("m"))).reason).toBe("too_large");
    expect(pulled).toBeLessThan(10);
    expect(cancelled).toBe(true);
  });

  it("reads a character whose bytes arrive in two chunks", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ result: { memo: "é" } }));
    const split = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(bytes.slice(0, split));
        ctl.enqueue(bytes.slice(split));
        ctl.close();
      },
    });
    const c = createRpcClient({ url: "http://x/", fetch: fakeFetch(() => new Response(body)) });
    expect(await Effect.runPromise(c.request("m"))).toEqual({ memo: "é" });
  });
});

class FakeWS {
  static last: FakeWS;
  sent: { id: number; command: string; [field: string]: unknown }[] = [];
  closed = false;
  private l: Record<string, ((e: object) => void)[]> = {};
  constructor(public url: string) {
    FakeWS.last = this;
    queueMicrotask(() => this.emit("open", {}));
  }
  addEventListener(t: string, f: (e: object) => void) {
    (this.l[t] ??= []).push(f);
  }
  emit(t: string, e: object) {
    this.l[t]?.forEach((f) => f(e));
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.closed = true;
    this.emit("close", {});
  }
}
// Drains the microtasks the fake socket and the fibers queue; no wall-clock wait.
const tick = () => new Promise((r) => setImmediate(r));
const ws = (timeoutMs?: number) =>
  createWsClient({ url: "ws://x", WebSocket: FakeWS as unknown as typeof WebSocket, ...(timeoutMs ? { timeoutMs } : {}) });

describe("ws client", () => {
  it("W-R04 matches out-of-order ids", async () => {
    const c = ws();
    const a = Effect.runPromise(c.request("a", { p: 1 }));
    const b = Effect.runPromise(c.request("b"));
    await tick();
    const [m1, m2] = FakeWS.last.sent;
    expect(m1).toMatchObject({ command: "a", p: 1 });
    FakeWS.last.emit("message", { data: JSON.stringify({ id: m2.id, status: "success", result: { v: "b" } }) });
    FakeWS.last.emit("message", { data: JSON.stringify({ id: m1.id, status: "success", result: { v: "a" } }) });
    expect(await a).toEqual({ v: "a" });
    expect(await b).toEqual({ v: "b" });
  });

  it("maps rippled errors", async () => {
    const c = ws();
    const p = run(c.request("a"));
    await tick();
    FakeWS.last.emit("message", { data: JSON.stringify({ id: FakeWS.last.sent[0].id, status: "error", error: "bad", error_message: "Bad." }) });
    expect(await p).toMatchObject({ reason: "rippled_error", code: "bad", message: "a: Bad." });
  });

  it("W-R04 close fails pending as closed", async () => {
    const c = ws();
    const p = run(c.request("a"));
    await tick();
    await Effect.runPromise(c.close());
    expect((await p).reason).toBe("closed");
    expect(FakeWS.last.closed).toBe(true);
  });

  it("a socket replaced after close() neither fails nor answers its successor's requests", async () => {
    const c = ws();
    const first = run(c.request("a"));
    await tick();
    const stale = FakeWS.last;
    stale.close = () => {
      stale.closed = true; // real sockets fire `close` later
    };
    await Effect.runPromise(c.close());
    expect((await first).reason).toBe("closed");
    const p = Effect.runPromise(c.request("b"));
    await tick();
    const fresh = FakeWS.last;
    expect(fresh).not.toBe(stale);
    stale.emit("message", { data: JSON.stringify({ id: fresh.sent[0].id, status: "success", result: { from: "stale" } }) });
    stale.emit("close", {});
    fresh.emit("message", { data: JSON.stringify({ id: fresh.sent[0].id, status: "success", result: { from: "fresh" } }) });
    expect(await p).toEqual({ from: "fresh" });
  });

  it("params cannot override id or command", async () => {
    const c = ws();
    const p = Effect.runPromise(c.request("account_info", { command: "submit", id: 99 }));
    await tick();
    const sent = FakeWS.last.sent[0];
    expect(sent.command).toBe("account_info");
    expect(sent.id).not.toBe(99);
    FakeWS.last.emit("message", { data: JSON.stringify({ id: sent.id, status: "success", result: {} }) });
    await p;
  });

  it("times out when the socket never opens", async () => {
    class Silent extends FakeWS {
      constructor(url: string) {
        super(url);
        this.emit = () => {};
      }
    }
    const c = createWsClient({ url: "ws://x", WebSocket: Silent as unknown as typeof WebSocket, timeoutMs: 20 });
    expect((await run(c.request("a"))).reason).toBe("timeout");
  });

  // Opens only when the test says so, like a socket still connecting.
  class Gated extends FakeWS {
    gated = true;
    emit(t: string, e: object) {
      if (t === "open" && this.gated) return;
      super.emit(t, e);
    }
    release() {
      this.gated = false;
      this.emit("open", {});
    }
  }
  const gatedWs = (timeoutMs: number) => createWsClient({ url: "ws://x", WebSocket: Gated as unknown as typeof WebSocket, timeoutMs });

  it("does not send a request that was interrupted while connecting", async () => {
    const c = gatedWs(5000);
    const fiber = Effect.runFork(c.request("submit", { tx_blob: "AB" }));
    await tick();
    const sock = FakeWS.last as Gated;
    await Effect.runPromise(Fiber.interrupt(fiber));
    sock.release();
    await tick();
    expect(sock.sent).toEqual([]);
  });

  it("does not send a request that timed out while connecting", async () => {
    const c = gatedWs(20);
    const p = run(c.request("submit", { tx_blob: "AB" }));
    const sock = FakeWS.last as Gated;
    sock.close = () => {
      sock.closed = true; // real sockets fire `close` later, after the connect callback can still run
    };
    expect((await p).reason).toBe("timeout");
    sock.release();
    await tick();
    expect(sock.sent).toEqual([]);
  });

  it("opens a fresh socket after three requests in a row timed out on a silent one", async () => {
    const c = gatedWs(15);
    const first = run(c.request("a"));
    const dead = FakeWS.last;
    expect((await first).reason).toBe("timeout");
    expect((await run(c.request("b"))).reason).toBe("timeout");
    expect(dead.closed).toBe(false);
    expect(FakeWS.last).toBe(dead);
    expect((await run(c.request("c"))).reason).toBe("timeout");
    expect(dead.closed).toBe(true);
    const next = run(c.request("d"));
    expect(FakeWS.last).not.toBe(dead);
    expect((await next).reason).toBe("timeout");
  });

  it("waits 10 s for an answer by default", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    let failed: unknown;
    const pending = run(ws().request("a")).then((e) => (failed = e));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(failed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ reason: "timeout" });
  });

  it("a timeout fails only its own request and keeps the socket", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const c = ws(600);
    const slow = run(c.request("slow"));
    vi.advanceTimersByTime(300);
    const fast = Effect.runPromise(c.request("fast"));
    const sock = FakeWS.last;
    vi.advanceTimersByTime(300);
    expect((await slow).reason).toBe("timeout");
    expect(sock.closed).toBe(false);
    // "fast" has 300 ms of its own budget left; the node answers inside it.
    sock.emit("message", { data: JSON.stringify({ id: sock.sent.find((m) => m.command === "fast")?.id, status: "success", result: { ok: 1 } }) });
    expect(await fast).toEqual({ ok: 1 });
    expect(sock.closed).toBe(false);
  });

  it("any parsed message, a late answer or one for nobody, counts as a sign of life; text that is not JSON does not", async () => {
    const c = ws(15);
    expect((await run(c.request("a"))).reason).toBe("timeout");
    const sock = FakeWS.last;
    // Each message below comes after two timeouts in a row; a third without one would recycle the socket.
    expect((await run(c.request("b"))).reason).toBe("timeout");
    sock.emit("message", { data: JSON.stringify({ id: sock.sent[0].id, status: "success", result: {} }) });
    expect((await run(c.request("c"))).reason).toBe("timeout");
    expect((await run(c.request("d"))).reason).toBe("timeout");
    sock.emit("message", { data: JSON.stringify({ type: "ledgerClosed" }) });
    expect((await run(c.request("e"))).reason).toBe("timeout");
    expect((await run(c.request("f"))).reason).toBe("timeout");
    expect(sock.closed).toBe(false);
    sock.emit("message", { data: "not json" });
    expect((await run(c.request("g"))).reason).toBe("timeout");
    expect(sock.closed).toBe(true);
  });

  it("recycling a dead socket fails the other requests waiting on it as closed", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const c = ws(600);
    const silent = ["a", "b", "c"].map((method) => run(c.request(method)));
    vi.advanceTimersByTime(300);
    const waiting = run(c.request("w"));
    const sock = FakeWS.last;
    vi.advanceTimersByTime(300);
    expect((await Promise.all(silent)).map((e) => e.reason)).toEqual(["timeout", "timeout", "timeout"]);
    expect(sock.closed).toBe(true);
    // Half of its own time was left.
    expect((await waiting).reason).toBe("closed");
  });

  // workerd: a socket opened while serving one request throws on send and close in every later one.
  it("a socket that throws on send is left to its own requests, and the request goes out on a new one", async () => {
    const c = ws();
    const first = Effect.runPromise(c.request("a"));
    await tick();
    const foreign = FakeWS.last;
    foreign.send = () => {
      throw new Error("Cannot perform I/O on behalf of a different request.");
    };
    foreign.close = () => {
      throw new Error("Cannot perform I/O on behalf of a different request.");
    };
    const second = Effect.runPromise(c.request("b"));
    await tick();
    const fresh = FakeWS.last;
    expect(fresh).not.toBe(foreign);
    expect(fresh.sent).toMatchObject([{ command: "b" }]);
    // Each socket answers only what it carried, whatever the id says.
    foreign.emit("message", { data: JSON.stringify({ id: fresh.sent[0].id, status: "success", result: { from: "foreign" } }) });
    fresh.emit("message", { data: JSON.stringify({ id: fresh.sent[0].id, status: "success", result: { from: "fresh" } }) });
    foreign.emit("message", { data: JSON.stringify({ id: 1, status: "success", result: { from: "foreign" } }) });
    expect(await second).toEqual({ from: "fresh" });
    expect(await first).toEqual({ from: "foreign" });
    // The foreign socket closing later fails nothing of the new one's.
    const third = Effect.runPromise(c.request("c"));
    await tick();
    foreign.emit("close", {});
    fresh.emit("message", { data: JSON.stringify({ id: fresh.sent[1].id, status: "success", result: { from: "fresh" } }) });
    expect(await third).toEqual({ from: "fresh" });
    await Effect.runPromise(c.close());
    expect(fresh.closed).toBe(true);
  });

  // A request on the current socket may be a submit already sent: failing it would tell the caller to sign again.
  it.each([
    ["an oversized message", (sock: FakeWS) => sock.emit("message", { data: "x".repeat(200) }), "too_large"],
    ["closing", (sock: FakeWS) => sock.emit("close", {}), "closed"],
  ])("a replaced socket fails only the requests it carried on %s; requests sent together all go out on one new socket", async (_, event, reason) => {
    const c = createWsClient({ url: "ws://x", WebSocket: FakeWS as unknown as typeof WebSocket, maxBodyBytes: 100, timeoutMs: 1000 });
    const carried = run(c.request("a"));
    await tick();
    const foreign = FakeWS.last;
    foreign.send = () => {
      throw new Error("Cannot perform I/O on behalf of a different request.");
    };
    const b = Effect.runPromise(c.request("b"));
    const d = Effect.runPromise(c.request("d"));
    await tick();
    const fresh = FakeWS.last;
    expect(fresh.sent).toMatchObject([{ command: "b" }, { command: "d" }]);
    event(foreign);
    expect(await carried).toMatchObject({ reason });
    for (const m of fresh.sent) fresh.emit("message", { data: JSON.stringify({ id: m.id, status: "success", result: { from: m.command } }) });
    expect(await Promise.all([b, d])).toEqual([{ from: "b" }, { from: "d" }]);
    expect(fresh.closed).toBe(false);
  });

  describe("message size cap", () => {
    const capped = (maxBodyBytes: number) =>
      createWsClient({ url: "ws://x", WebSocket: FakeWS as unknown as typeof WebSocket, maxBodyBytes, timeoutMs: 1000 });
    const reply = (sock: FakeWS, id: number, v: string) => sock.emit("message", { data: JSON.stringify({ id, status: "success", result: { v } }) });

    it("a message over the cap fails the socket with too_large and closes it", async () => {
      const c = capped(100);
      const a = run(c.request("a"));
      const b = run(c.request("b"));
      await tick();
      const sock = FakeWS.last;
      reply(sock, sock.sent[0].id, "x".repeat(200));
      expect(await a).toMatchObject({ reason: "too_large" });
      expect(await b).toMatchObject({ reason: "too_large" });
      expect(sock.closed).toBe(true);
      // The next request opens a new socket.
      const next = Effect.runPromise(c.request("c"));
      await tick();
      expect(FakeWS.last).not.toBe(sock);
      reply(FakeWS.last, FakeWS.last.sent[0].id, "ok");
      expect(await next).toEqual({ v: "ok" });
    });

    it("a message at the cap is accepted; the cap counts bytes, not characters", async () => {
      const body = (v: string) => JSON.stringify({ id: 1, status: "success", result: { v } });
      const cap = body("x".repeat(50)).length;
      const c = capped(cap);
      const ok = Effect.runPromise(c.request("a"));
      await tick();
      FakeWS.last.emit("message", { data: body("x".repeat(50)) });
      expect(await ok).toEqual({ v: "x".repeat(50) });

      const c2 = capped(cap);
      const wide = run(c2.request("a"));
      await tick();
      // 50 two-byte characters: as many UTF-16 units as before, twice the bytes.
      FakeWS.last.emit("message", { data: body("é".repeat(50)) });
      expect(await wide).toMatchObject({ reason: "too_large" });
    });

    it("binary messages are measured too", async () => {
      const c = capped(10);
      const p = run(c.request("a"));
      await tick();
      FakeWS.last.emit("message", { data: new ArrayBuffer(11) });
      expect(await p).toMatchObject({ reason: "too_large" });
      const q = run(c.request("b"));
      await tick();
      FakeWS.last.emit("message", { data: new Uint8Array(11) });
      expect(await q).toMatchObject({ reason: "too_large" });
    });

    it("the Promise client and Client take the cap as well", async () => {
      const c = createWsPromiseClient({ url: "ws://x", WebSocket: FakeWS as unknown as typeof WebSocket, maxBodyBytes: 100 });
      const p = c.request("a").catch((e: unknown) => e);
      await tick();
      reply(FakeWS.last, FakeWS.last.sent[0].id, "x".repeat(200));
      expect(await p).toMatchObject({ reason: "too_large" });

      const client = new Client("wss://x", { WebSocket: FakeWS as unknown as typeof WebSocket, maxBodyBytes: 100 });
      const q = client.request("a").catch((e: unknown) => e);
      await tick();
      reply(FakeWS.last, FakeWS.last.sent[0].id, "x".repeat(200));
      expect(await q).toMatchObject({ reason: "too_large" });
    });

    it("by default the cap is 5 MiB, far above a normal reply", async () => {
      const c = ws();
      const p = Effect.runPromise(c.request("a"));
      await tick();
      reply(FakeWS.last, FakeWS.last.sent[0].id, "x".repeat(100_000));
      expect(((await p) as { v: string }).v).toHaveLength(100_000);
      const big = run(c.request("b"));
      await tick();
      FakeWS.last.emit("message", { data: "x".repeat(5 * 1024 * 1024 + 1) });
      expect(await big).toMatchObject({ reason: "too_large" });
    });
  });
});

const stub = (handlers: Record<string, unknown>) => {
  const calls: { method: string; params: unknown }[] = [];
  const client: RpcClient = {
    request: (method: string, params?: object) => {
      calls.push({ method, params });
      return Effect.succeed(handlers[method]);
    },
  };
  return { client, calls };
};

describe("autofill / submit", () => {
  const h = {
    fee: { drops: { open_ledger_fee: "12" }, ledger_current_index: 100 },
    account_info: { account_data: { Sequence: 7 } },
  };
  it("W-R05 fills missing fields", async () => {
    const { client, calls } = stub(h);
    const out = await Effect.runPromise(autofill(client, { Account: "rA", TransactionType: "Payment" }));
    expect(out).toEqual({ Account: "rA", TransactionType: "Payment", Fee: "12", Sequence: 7, LastLedgerSequence: 120 });
    expect(calls.find((c) => c.method === "account_info")!.params).toEqual({ account: "rA", ledger_index: "current" });
  });

  it("W-R05 never overwrites and skips needless calls", async () => {
    const { client, calls } = stub(h);
    const tx = { Account: "rA", Fee: "99", Sequence: 1, LastLedgerSequence: 5 };
    expect(await Effect.runPromise(autofill(client, tx))).toEqual(tx);
    expect(calls).toEqual([]);
    expect(await Effect.runPromise(autofill(client, { Account: "rA", Fee: "99", Sequence: 1 }))).toEqual({ Account: "rA", Fee: "99", Sequence: 1, LastLedgerSequence: 120 });
  });

  it("sends Sequence and Fee in the fee probe when the transaction has the keys set to undefined", async () => {
    const { client, calls } = stub(h);
    const tx = { TransactionType: "Payment", Account: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Destination: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", Amount: "1", Fee: undefined, Sequence: undefined };
    await Effect.runPromise(autofill(client, tx, { definitions: XAHAU_DEFINITIONS, networkId: 21337 }));
    const probe = (calls.find((c) => c.method === "fee")!.params as { tx_blob: string }).tx_blob;
    expect(decode(probe, XAHAU_DEFINITIONS)).toMatchObject({ Fee: "0", Sequence: 0 });
  });

  // Expected drops from each transactor's calculateBaseFee in rippled 3.5.0, at a base fee of 12 and an increment of 200000.
  const inner = (TransactionType: string) => ({ RawTransaction: { TransactionType } });
  it.each([
    ["a payment with 3 signers", { TransactionType: "Payment" }, 3, "48"],
    ["an EscrowFinish without a fulfillment", { TransactionType: "EscrowFinish" }, 0, "12"],
    ["an EscrowFinish with a 36-byte fulfillment", { TransactionType: "EscrowFinish", Fulfillment: "AB".repeat(36) }, 0, "420"],
    ["a Batch of two", { TransactionType: "Batch", RawTransactions: [inner("Payment"), inner("OfferCreate")] }, 0, "48"],
    [
      "a Batch with a single and a multisigned BatchSigner",
      { TransactionType: "Batch", RawTransactions: [inner("Payment")], BatchSigners: [{ BatchSigner: { TxnSignature: "AB" } }, { BatchSigner: { Signers: [{}, {}] } }] },
      0,
      "72",
    ],
    ["a Batch two signer lists of 17 have yet to approve", { TransactionType: "Batch", RawTransactions: [inner("Payment"), inner("Payment")] }, 34, "456"],
    ["a Batch of two AMMCreates", { TransactionType: "Batch", RawTransactions: [inner("AMMCreate"), inner("AMMCreate")] }, 0, "400024"],
    ["an AMMCreate, whoever signs", { TransactionType: "AMMCreate" }, 2, "200000"],
    ["an AccountDelete", { TransactionType: "AccountDelete" }, 0, "200000"],
    ["a ConfidentialMPTSend", { TransactionType: "ConfidentialMPTSend" }, 0, "120"],
  ])("W-R05 charges %s what rippled does", async (_, tx, signersCount, fee) => {
    const { client } = stub({ ...h, server_state: { state: { validated_ledger: { reserve_inc: 200_000 } } } });
    expect((await Effect.runPromise(autofill(client, { Account: "rA", ...tx }, { signersCount, maxFeeDrops: 10n ** 6n }))).Fee).toBe(fee);
  });

  it("scales an owner reserve fee by the node's server load, rounded up so it is never short, and not by a full open ledger", async () => {
    const { client } = stub({ ...h, server_state: { state: { load_base: 256, load_factor: 130_533, load_factor_server: 385, validated_ledger: { reserve_inc: 200_000 } } } });
    expect((await Effect.runPromise(autofill(client, { Account: "rA", TransactionType: "AccountDelete" }, { maxFeeDrops: 10n ** 6n }))).Fee).toBe("300782"); // 200000 × 385 / 256 = 300781.25
  });

  it("does not spend an owner reserve on a fee unless the caller allows it, and refuses a node that does not name it", async () => {
    const tx = { Account: "rA", TransactionType: "AccountDelete" };
    const { client } = stub({ ...h, server_state: { state: { validated_ledger: { reserve_inc: 200_000 } } } });
    expect((await run(autofill(client, tx))).reason).toBe("fee_too_high");
    for (const state of [undefined, {}, ...["200000", -1, 0, 1.5].map((reserve_inc) => ({ validated_ledger: { reserve_inc } }))])
      expect((await run(autofill(stub({ ...h, server_state: { state } }).client, tx, { maxFeeDrops: 10n ** 9n }))).reason).toBe("no_result");
  });

  it.each([-1, 1.5, NaN])("refuses signersCount %s before asking the node", async (signersCount) => {
    const { client, calls } = stub(h);
    expect((await run(autofill(client, { Account: "rA" }, { signersCount }))).reason).toBe("bad_input");
    expect(calls).toEqual([]);
  });

  it("falls back to ledger_current", async () => {
    const { client } = stub({ ...h, fee: { drops: { open_ledger_fee: "12" } }, ledger_current: { ledger_current_index: 50 } });
    const out = await Effect.runPromise(autofill(client, { Account: "rA" }));
    expect(out.LastLedgerSequence).toBe(70);
  });

  it("TicketSequence: Sequence 0, no account_info", async () => {
    const { client, calls } = stub(h);
    const out = await Effect.runPromise(autofill(client, { Account: "rA", TicketSequence: 3 }));
    expect(out.Sequence).toBe(0);
    expect(calls.map((c) => c.method)).not.toContain("account_info");
  });

  it("fails when the node's fee exceeds the cap, overridable", async () => {
    const { client } = stub({ ...h, fee: { drops: { open_ledger_fee: "100001" }, ledger_current_index: 100 } });
    expect((await run(autofill(client, { Account: "rA" }))).reason).toBe("fee_too_high");
    expect((await Effect.runPromise(autofill(client, { Account: "rA" }, { maxFeeDrops: 200_000n }))).Fee).toBe("100001");
  });

  it("caps a caller-supplied Fee too, and keeps one within the cap", async () => {
    const { client } = stub(h);
    const base = { Account: "rA", Sequence: 1, LastLedgerSequence: 5 };
    expect((await run(autofill(client, { ...base, Fee: "99999000000" }))).reason).toBe("fee_too_high");
    expect((await Effect.runPromise(autofill(client, { ...base, Fee: "100000" }))).Fee).toBe("100000");
  });

  it.each([NaN, Infinity, 2 ** 60, 0, -5, 1.5, "100", 4_294_967_276, 2 ** 32, 2 ** 32 - 1])("rejects ledger_current_index %s from the node", async (bad) => {
    const { client } = stub({ ...h, fee: { drops: { open_ledger_fee: "12" }, ledger_current_index: bad }, ledger_current: { ledger_current_index: bad } });
    expect((await run(autofill(client, { Account: "rA" }))).reason).toBe("no_result");
  });

  it.each(["-5", "1.5", "", "1e3"])("rejects open_ledger_fee %j from the node", async (bad) => {
    const { client } = stub({ ...h, fee: { drops: { open_ledger_fee: bad }, ledger_current_index: 100 } });
    expect((await run(autofill(client, { Account: "rA" }))).reason).toBe("no_result");
  });

  it.each([NaN, Infinity, 0, -1, 1.5, 2 ** 32, 2 ** 60, "7"])("rejects an account Sequence %s from the node", async (bad) => {
    const { client } = stub({ ...h, account_info: { account_data: { Sequence: bad } } });
    expect(await run(autofill(client, { Account: "rA" }))).toMatchObject({ reason: "no_result", message: expect.stringContaining("Sequence") });
  });

  it.each([1, 2 ** 32 - 1])("accepts account Sequence %s", async (seq) => {
    const { client } = stub({ ...h, account_info: { account_data: { Sequence: seq } } });
    expect((await Effect.runPromise(autofill(client, { Account: "rA" }))).Sequence).toBe(seq);
  });

  it("accepts the highest ledger that keeps LastLedgerSequence a UInt32, from either call", async () => {
    const top = 2 ** 32 - 1 - 20;
    const viaFee = stub({ ...h, fee: { drops: { open_ledger_fee: "12" }, ledger_current_index: top } });
    expect((await Effect.runPromise(autofill(viaFee.client, { Account: "rA" }))).LastLedgerSequence).toBe(2 ** 32 - 1);
    const viaCurrent = stub({ ...h, fee: { drops: { open_ledger_fee: "12" } }, ledger_current: { ledger_current_index: top } });
    expect((await Effect.runPromise(autofill(viaCurrent.client, { Account: "rA" }))).LastLedgerSequence).toBe(2 ** 32 - 1);
  });

  it("a caller-supplied LastLedgerSequence is left untouched, whatever the node says about the ledger", async () => {
    for (const ledger of [100, 2 ** 32, "junk"]) {
      const { client, calls } = stub({ ...h, fee: { drops: { open_ledger_fee: "12" }, ledger_current_index: ledger }, ledger_current: { ledger_current_index: ledger } });
      const out = await Effect.runPromise(autofill(client, { Account: "rA", LastLedgerSequence: 2 ** 32 - 1 }));
      expect(out, String(ledger)).toMatchObject({ Fee: "12", Sequence: 7, LastLedgerSequence: 2 ** 32 - 1 });
      expect(calls.map((c) => c.method), String(ledger)).not.toContain("ledger_current");
    }
  });

  it("submit sends tx_blob and rejects non-hex without calling", async () => {
    const { client, calls } = stub({ submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" } });
    expect((await Effect.runPromise(submit(client, "AB12"))).engine_result).toBe("tesSUCCESS");
    expect(calls).toEqual([{ method: "submit", params: { tx_blob: "AB12" } }]);
    for (const bad of ["", "xyz", "ABC"]) expect((await run(submit(client, bad))).reason).toBe("bad_input");
    expect(calls).toHaveLength(1);
  });
});

describe("websocket client, Promise API", () => {
  it("close() and Client's disconnect() resolve, and a pending request rejects with `closed`", async () => {
    const c = createWsPromiseClient({ url: "ws://x", WebSocket: FakeWS as unknown as typeof WebSocket });
    const pending = c.request("a").then(() => undefined, (e: unknown) => e as { reason: string });
    await tick();
    await c.close();
    expect((await pending)?.reason).toBe("closed");
    expect(FakeWS.last.closed).toBe(true);

    const client = new Client("wss://x", { WebSocket: FakeWS as unknown as typeof WebSocket });
    const held = client.request("a").then(() => undefined, (e: unknown) => e as { reason: string });
    await tick();
    await client.disconnect();
    expect((await held)?.reason).toBe("closed");
    expect(FakeWS.last.closed).toBe(true);
  });
});

describe("a Promise client where an Effect client is expected", () => {
  const promiseClient = (handlers: Record<string, unknown>): { request: (m: string) => Promise<unknown> } => ({
    request: async (method: string) => (method in handlers ? handlers[method] : Promise.reject(new Error(`${method}: no answer`))),
  });

  it("autofill and submit accept it", async () => {
    const c = promiseClient({
      fee: { drops: { open_ledger_fee: "12" }, ledger_current_index: 100 },
      account_info: { account_data: { Sequence: 7 } },
      submit: { engine_result: "tesSUCCESS", engine_result_message: "ok" },
    });
    expect(await Effect.runPromise(autofill(c, { Account: "rA", TransactionType: "Payment" }))).toMatchObject({ Fee: "12", Sequence: 7, LastLedgerSequence: 120 });
    expect((await Effect.runPromise(submit(c, "1200"))).engine_result).toBe("tesSUCCESS");
    // A Promise from another realm (an iframe, a vm context) is not an `instanceof Promise` here.
    const foreign = { request: () => runInNewContext("Promise.resolve({ engine_result: 'tesSUCCESS' })") as Promise<unknown> };
    expect((await Effect.runPromise(submit(foreign, "1200"))).engine_result).toBe("tesSUCCESS");
  });

  it("a rejection that is not a ClientError and a synchronous throw fail as http; a ClientError keeps its reason", async () => {
    const reasonOf = async (c: PromiseRpcClient) => (await run(submit(c, "1200"))).reason;
    expect(await reasonOf(promiseClient({}))).toBe("http");
    expect(await reasonOf({ request: () => { throw new Error("sync"); } })).toBe("http");
    expect(await reasonOf({ request: () => Promise.reject(undefined) })).toBe("http");
    const timeout = new ClientError({ reason: "timeout", message: "slow" });
    expect(await reasonOf({ request: () => Promise.reject(timeout) })).toBe("timeout");
  });
});
