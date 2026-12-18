import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientError, type Network, type RpcClient } from "xrp-dev/effect";
import { Wallet } from "xrp-dev-wallet";
import { Effect, Schema as S } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { defineTool, handleJsonRpc, tools, type Deps } from "../src/index.js";

const info = { name: "t", version: "0" };
const SEED = "snoPBrXtMeMyMHUVTgbuqAfg1SUTb";

// A rippled stand-in that records every call.
const fake = (answers: Record<string, unknown> = {}) => {
  const calls: { method: string; params: object | undefined; network: Network | undefined }[] = [];
  const deps: Deps = {
    client: (network): RpcClient => ({
      request: <T>(method: string, params?: object) => {
        calls.push({ method, params, network });
        return method in answers ? Effect.succeed(answers[method] as T) : Effect.fail(new ClientError({ reason: "rippled_error", message: `${method}: no answer` }));
      },
    }),
  };
  return { calls, deps };
};
const ACCOUNT = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const ISSUER = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const NETWORK = { fee: { drops: { open_ledger_fee: "10" }, ledger_current_index: 100 }, account_info: { account_data: { Sequence: 7 } } };

const call = (deps: Deps, name: string, args: unknown) =>
  handleJsonRpc(tools, deps, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, info);
const rawText = (reply: Awaited<ReturnType<typeof call>>) => (reply as { result: { content: { text: string }[] } }).result.content[0]!.text;
const textOf = (reply: Awaited<ReturnType<typeof call>>) => JSON.parse(rawText(reply));

const keysOf = (v: unknown): string[] =>
  typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : [];

describe("registry", () => {
  it("M01: a real MCP client lists and calls the tools", async () => {
    const { deps } = fake();
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://mcp.test/"), {
        fetch: async (_url, init) => {
          const reply = await handleJsonRpc(tools, deps, JSON.parse(String(init?.body)), info);
          return reply ? Response.json(reply) : new Response(null, { status: 202 });
        },
      }),
    );
    expect(client.getServerVersion()?.name).toBe("t");
    const listed = (await client.listTools()).tools.map((t) => t.name);
    expect(listed).toEqual(expect.arrayContaining(["encode", "decode", "hash_transaction", "derive_address", "prepare_payment", "account_info", "tx"]));
    const out = await client.callTool({ name: "is_valid_address", arguments: { address: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh" } });
    expect(out.content).toEqual([{ type: "text", text: "true" }]);
  });

  it("M02: every tool is read-only", () => {
    for (const t of tools) expect(t.annotations.readOnlyHint, t.name).toBe(true);
  });

  it("M03: no schema key names a seed, secret, private key, entropy or PRF", () => {
    for (const t of tools) expect(keysOf(t.inputSchema).filter((k) => /seed|secret|private|entropy|prf/i.test(k)), t.name).toEqual([]);
  });

  it.each([[{}], [{ n: 1.5 }], [{ n: "1" }], [undefined]])("M05: the arguments %j are -32602 and the handler is not called", async (args) => {
    let called = 0;
    const spy = defineTool({ name: "spy", description: "", schema: S.Struct({ n: S.Int }), handler: () => Effect.sync(() => ++called) });
    const reply = await handleJsonRpc([spy], fake().deps, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "spy", arguments: args } }, info);
    expect(reply).toMatchObject({ error: { code: -32602 } });
    expect(called).toBe(0);
  });

  it.each([
    ["decode", { tx_blob: "not hex!" }],
    ["tx", { transaction: "not a hash" }],
    ["prepare_payment", { account: "x", destination: "y", amount: "1" }],
    ["account_info", { account: ACCOUNT, network: "nope" }],
    ["account_info", { account: ACCOUNT, ledger_index: -5 }],
    ["prepare_offer_create", { account: ACCOUNT, taker_gets: "1", taker_pays: "2", expiration: -1 }],
  ])("M05: %s refuses %j with -32602 before any rippled call", async (name, args) => {
    const { deps, calls } = fake(NETWORK);
    expect(await call(deps, name, args)).toMatchObject({ error: { code: -32602 } });
    expect(calls).toEqual([]);
  });

  it.each([
    ["a notification", { jsonrpc: "2.0", method: "notifications/initialized" }, undefined],
    ["ping", { jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 1, result: {} }],
    [
      "initialize with a version it does not speak",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999" } },
      { jsonrpc: "2.0", id: 1, result: expect.objectContaining({ protocolVersion: "2025-06-18", serverInfo: info }) },
    ],
    ["an unknown method", { jsonrpc: "2.0", id: 1, method: "resources/list" }, { jsonrpc: "2.0", id: 1, error: expect.objectContaining({ code: -32601 }) }],
    ["an empty batch", [], { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }],
    [
      "an unknown tool",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} } },
      { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool" } },
    ],
  ])("answers %s like the agent does", async (_, message, reply) => {
    expect(await handleJsonRpc(tools, fake().deps, message, info)).toEqual(reply);
  });

  it("reports a tool failure as isError and a crash as -32603", async () => {
    const { deps } = fake();
    const decodeBad = await call(deps, "decode", { tx_blob: "00" });
    expect(decodeBad).toMatchObject({ result: { isError: true } });
    const boom = defineTool({ name: "boom", description: "", schema: S.Struct({}), handler: () => Effect.die("x") });
    expect(await handleJsonRpc([boom], deps, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boom" } }, info)).toMatchObject({ error: { code: -32603 } });
  });

  /** A rippled whose calls hang until `answer[i]()`; `started(n)` resolves when the n-th call starts. */
  const held = () => {
    const answer: (() => void)[] = [];
    const waiting = new Map<number, () => void>();
    let open = 0;
    const deps: Deps = {
      client: (): RpcClient => ({
        request: <T>() =>
          Effect.promise(
            () =>
              new Promise<T>((resolve) => {
                open++;
                answer.push(() => (open--, resolve(NETWORK.account_info as T)));
                waiting.get(answer.length)?.();
              }),
          ),
      }),
    };
    const started = (n: number) => (answer.length >= n ? Promise.resolve() : new Promise<void>((resolve) => waiting.set(n, resolve)));
    return { deps, answer, started, inFlight: () => open };
  };

  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
  const accountInfo = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "account_info", arguments: { account: ACCOUNT } } });

  it("batch: runs at most 4 members at a time and replies in batch order, without the notifications", async () => {
    const { deps, answer, started, inFlight } = held();
    const replies = handleJsonRpc(tools, deps, [accountInfo(0), notification, accountInfo(2), accountInfo(3), accountInfo(4), accountInfo(5)], info);
    await started(4);
    await Promise.resolve();
    expect(inFlight()).toBe(4);
    answer[0]!();
    await started(5);
    expect(inFlight()).toBe(4);
    // Answered last to first: the reply order is the batch's, not the completion order.
    answer[4]!();
    answer[3]!();
    answer[2]!();
    answer[1]!();
    expect(((await replies) as { id: number }[]).map((r) => r.id)).toEqual([0, 2, 3, 4, 5]);
  });

  it("batch: refuses over 20 members, and stays silent for one of notifications only", async () => {
    const { deps } = fake(NETWORK);
    const tooMany = await handleJsonRpc(tools, deps, Array.from({ length: 21 }, (_, i) => accountInfo(i)), info);
    expect(tooMany).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    expect(await handleJsonRpc(tools, deps, Array.from({ length: 20 }, () => notification), info)).toBeUndefined();
  });
});

describe("tools", () => {
  it("encode, decode and hash_transaction agree on a signed payment", async () => {
    const wallet = Wallet.fromSeed(SEED);
    const tx = { TransactionType: "Payment", Account: wallet.address, Destination: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", Amount: "1", Fee: "10", Sequence: 1 };
    const { tx_blob, hash } = wallet.sign(tx);
    const { deps } = fake();
    expect(textOf(await call(deps, "decode", { tx_blob }))).toMatchObject({ Account: wallet.address, Amount: "1" });
    expect(rawText(await call(deps, "hash_transaction", { tx_blob }))).toBe(hash);
    const encoded = rawText(await call(deps, "encode", { tx_json: textOf(await call(deps, "decode", { tx_blob })) }));
    expect(encoded).toBe(tx_blob);
  });

  it("deriveAddress and isValidAddress", async () => {
    const wallet = Wallet.fromSeed(SEED);
    const { deps } = fake();
    expect(rawText(await call(deps, "derive_address", { public_key: wallet.publicKey }))).toBe(wallet.address);
    expect(textOf(await call(deps, "is_valid_address", { address: `${wallet.address.slice(0, -1)}x` }))).toBe(false);
  });

  // The mainnet row is the fixed vector of docs/testing.md; the testnet row is ripple-address-codec's.
  it.each([
    [false, "XVPcpSm47b1CZkf5AkKM9a84dQHe3mTAxgxfLw2qYoe7Boa"],
    [true, "TVK3SYvMLZR6rEtLDZh3saYHaqFSeMfyuiuZdqF49Mhpsws"],
  ])("X-addresses with test: %s", async (test, x) => {
    const { deps } = fake();
    expect(rawText(await call(deps, "classic_to_x_address", { address: ACCOUNT, tag: 12345, test }))).toBe(x);
    expect(textOf(await call(deps, "x_address_to_classic", { x_address: x }))).toEqual({ classicAddress: ACCOUNT, tag: 12345, test });
  });

  it.each([[`04${"11".repeat(32)}`], ["00".repeat(33)]])("derive_address refuses %s, 33 bytes that are not a public key", async (public_key) => {
    expect(await call(fake().deps, "derive_address", { public_key })).toMatchObject({ result: { isError: true } });
  });

  it("prepare_offer_create passes expiration", async () => {
    const { deps } = fake(NETWORK);
    const args = { account: ACCOUNT, taker_gets: "1", taker_pays: "2", expiration: 800000000 };
    expect(textOf(await call(deps, "prepare_offer_create", args)).tx_json).toMatchObject({ Expiration: 800000000 });
  });

  it.each([
    ["prepare_payment", { account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", amount: "1000000", destination_tag: 3 }, "Payment"],
    ["prepare_trust_set", { account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", currency: "USD", issuer: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", limit: "100" }, "TrustSet"],
    ["prepare_offer_create", { account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", taker_gets: "1000000", taker_pays: { currency: "USD", issuer: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", value: "1" } }, "OfferCreate"],
  ])("%s autofills, never signs, and reads the chosen network", async (name, args, type) => {
    const { deps, calls } = fake(NETWORK);
    const out = textOf(await call(deps, name, { ...args, network: "devnet" }));
    expect(out.tx_json).toMatchObject({ TransactionType: type, Fee: "10", Sequence: 7, LastLedgerSequence: 120 });
    expect(out.tx_json.SigningPubKey).toBeUndefined();
    expect(out.tx_json.TxnSignature).toBeUndefined();
    expect(out.signingHash).toBeUndefined();
    expect(out.signingData).toBeUndefined();
    expect(calls.every((c) => c.network === "devnet")).toBe(true);
    expect(calls.map((c) => c.method)).not.toContain("submit");
  });

  it.each([
    ["a Destination with a bad checksum", "prepare_payment", { account: ACCOUNT, destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYf", amount: "1" }],
    ["a non-numeric IOU value", "prepare_payment", { account: ACCOUNT, destination: ISSUER, amount: { currency: "USD", issuer: ISSUER, value: "abc" } }],
    ["a non-numeric trust limit", "prepare_trust_set", { account: ACCOUNT, currency: "USD", issuer: ISSUER, limit: "abc" }],
    ["XRP as the trust-line currency", "prepare_trust_set", { account: ACCOUNT, currency: "XRP", issuer: ISSUER, limit: "1" }],
  ])("%s is a tool error, not a prepared transaction", async (_, name, args) => {
    const { deps } = fake(NETWORK);
    expect(await call(deps, name, args)).toMatchObject({ result: { isError: true } });
  });

  it("refuses a transaction blob over 2 MiB before decoding it", async () => {
    expect(await call(fake().deps, "decode", { tx_blob: "AA".repeat(2_097_153) })).toMatchObject({ error: { code: -32602 } });
  });

  it("reads: account_info and tx go to the client; a rippled error is a tool error", async () => {
    const { deps, calls } = fake({ account_info: { account_data: { Balance: "5" } } });
    expect(textOf(await call(deps, "account_info", { account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh" }))).toEqual({ account_data: { Balance: "5" } });
    expect(calls[0]).toEqual({ method: "account_info", params: { account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", ledger_index: "validated" }, network: undefined });
    const hash = "A".repeat(64);
    expect(await call(deps, "tx", { transaction: hash })).toMatchObject({ result: { isError: true, content: [{ text: "tx: no answer" }] } });
    expect(calls[1]).toMatchObject({ method: "tx", params: { transaction: hash } });
  });
});

describe("a client that returns Promises (xrp-dev/client)", () => {
  const promiseDeps = (answers: Record<string, unknown>): Deps => ({
    client: () => ({ request: async (method: string) => (method in answers ? answers[method] : Promise.reject(new Error(`${method}: no answer`))) }) as never,
  });

  it("serves a read tool and a prepare tool, the same as the Effect client", async () => {
    const deps = promiseDeps({ ...NETWORK, tx: { validated: true } });
    expect(textOf(await call(deps, "tx", { transaction: "A".repeat(64) }))).toEqual({ validated: true });
    const prepared = textOf(await call(deps, "prepare_payment", { account: ACCOUNT, destination: ISSUER, amount: "1000000" }));
    expect(prepared.tx_json).toMatchObject({ Account: ACCOUNT, Fee: "10", Sequence: 7 });
  });

  it("reports a failing request as a tool error, not a crash", async () => {
    const reply = await call(promiseDeps({}), "tx", { transaction: "A".repeat(64) });
    expect(reply).toMatchObject({ result: { isError: true } });
  });
});
