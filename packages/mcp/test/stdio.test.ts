import { spawn } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import { PUBLIC_RPC_URLS } from "xrp-dev/effect";
import pkg from "../package.json" with { type: "json" };

const BIN = new URL("../bin/mcp.ts", import.meta.url).pathname;
const FAKE_RIPPLED = new URL("./fake-rippled.preload.ts", import.meta.url).pathname;
const ACCOUNT = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const accountInfo = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "account_info", arguments: { account: ACCOUNT } } };
const MAX_LINE = 8 * 1024 * 1024;
const parseError = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
/** A ping of exactly `length` characters. */
const paddedPing = (id: number, length: number) => {
  const head = `{"jsonrpc":"2.0","id":${id},"method":"ping","params":{"p":"`;
  return `${head}${"x".repeat(length - head.length - 3)}"}}`;
};
// Spans many reads: a 3-byte character cut between two of them must reach the handler whole.
const LONG_METHOD = "あ".repeat(300_000);

// One child per test, with rippled faked: writes the requests, closes stdin, and collects the newline-delimited replies.
const talk = (requests: unknown[], args: string[] = [], end = "\n", env: Record<string, string> = {}) =>
  new Promise<{ replies: unknown[]; code: number | null }>((resolve) => {
    const child = spawn("bun", ["--preload", FAKE_RIPPLED, BIN, ...args], { env: { ...process.env, ...env } });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => (out += c));
    child.on("close", (code) => resolve({ replies: out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)), code }));
    child.stdin.write(requests.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + end);
    child.stdin.end();
  });

describe("stdio server", () => {
  it("M04, M08: answers initialize with the manifest version, tools/list without submit, a tool call and a batch", async () => {
    const { replies } = await talk([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      "{not json",
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "is_valid_address", arguments: { address: ACCOUNT } } },
      [{ jsonrpc: "2.0", id: 4, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 5, method: "ping" }],
      { jsonrpc: "2.0", id: 6, method: LONG_METHOD },
    ]);
    expect(replies).toHaveLength(6);
    // Replies are written as each request finishes, so match by id, not by position.
    const byId = (id: number | null) => replies.find((r) => typeof r === "object" && r !== null && "id" in r && r.id === id);
    // An older version it speaks is kept, not raised to the newest.
    expect(byId(1)).toMatchObject({ result: { protocolVersion: "2025-06-18", serverInfo: { name: "xrp-dev-mcp", version: pkg.version } } });
    const tool = (name: string) => ({ result: { tools: expect.arrayContaining([expect.objectContaining({ name })]) } });
    expect(byId(2)).toMatchObject(tool("prepare_payment"));
    expect(byId(2)).not.toMatchObject(tool("submit"));
    expect(byId(null)).toMatchObject({ error: { code: -32700 } });
    expect(byId(3)).toMatchObject({ result: { content: [{ text: "true" }] } });
    expect(replies).toContainEqual([
      { jsonrpc: "2.0", id: 4, result: {} },
      { jsonrpc: "2.0", id: 5, result: {} },
    ]);
    expect(byId(6)).toEqual({ jsonrpc: "2.0", id: 6, error: { code: -32601, message: `Method not found: ${LONG_METHOD}` } });
  }, 30_000);

  it("answers a final message that has no trailing newline", async () => {
    const { replies } = await talk([{ jsonrpc: "2.0", id: 7, method: "ping" }], [], "");
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 7, result: {} }]);
  }, 30_000);

  it.each([
    [["--network=mainnet"], "mainnet"],
    [["--network", "mainnet"], "mainnet"],
    [[], "testnet"],
  ])("serves the network chosen by %j", async (args, network) => {
    const { replies } = await talk([accountInfo], args);
    // A reply of another shape throws on this access and fails the test. Not toMatchObject with
    // expect.any first: bun test then hands back the matcher in place of the text.
    const [{ result }] = replies as [{ result: { content: [{ text: string }] } }];
    expect(JSON.parse(result.content[0].text)).toMatchObject({ url: PUBLIC_RPC_URLS[network as "mainnet" | "testnet"] });
  }, 30_000);

  it.each([["--netwrok", "mainnet"], ["--network", "moonnet"], ["--network"], ["mainnet"]])("exits 2 on the bad arguments %j instead of serving testnet", async (...args) => {
    const { code } = await talk([], args);
    expect(code).toBe(2);
  }, 30_000);

  it("answers ping while a tool call is still waiting on rippled", async () => {
    const { replies } = await talk([accountInfo, { jsonrpc: "2.0", id: 2, method: "ping" }], [], "\n", { FAKE_RIPPLED_HOLD: "1" });
    expect(replies).toMatchObject([{ id: 2 }, { id: 1 }]);
  }, 30_000);

  it.each([
    ["a line over 8 MiB", ["x".repeat(9 * 1024 * 1024), { jsonrpc: "2.0", id: 3, method: "ping" }], "\n", [parseError, { jsonrpc: "2.0", id: 3, result: {} }]],
    ["a request one character over 8 MiB", [paddedPing(4, MAX_LINE + 1), { jsonrpc: "2.0", id: 3, method: "ping" }], "\n", [parseError, { jsonrpc: "2.0", id: 3, result: {} }]],
    ["a final request over 8 MiB without a newline", [paddedPing(4, 9 * 1024 * 1024)], "", [parseError]],
  ])("refuses %s with one parse error and serves what follows", async (_, requests, end, expected) => {
    const { replies } = await talk(requests, [], end);
    expect(replies).toEqual(expected);
  }, 30_000);
});
