import { Effect, Result, Schema as S } from "effect";
import type { Deps, Tool } from "./tools.js";

export { defineTool, tools } from "./tools.js";
export type { Deps, Tool, ToolFailure } from "./tools.js";

// Versions a client settles with `initialize`, newest first.
const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
// Versions without a handshake: each request names its own in `_meta`.
const STATELESS_VERSIONS = ["2026-07-28"];
const META = "io.modelcontextprotocol/";
const VERSION_KEY = `${META}protocolVersion`;
const CAPABILITIES_KEY = `${META}clientCapabilities`;
// A registry changes only when the server is deployed. "private", because a host may pass different tools to different callers.
const CACHE = { ttlMs: 300_000, cacheScope: "private" };

const Request = S.Struct({
  jsonrpc: S.Literal("2.0"),
  id: S.optionalKey(S.Union([S.String, S.Number])),
  method: S.String,
  params: S.optionalKey(S.Unknown),
});
const InitializeParams = S.Struct({ protocolVersion: S.String });
const Meta = S.Struct({ _meta: S.Record(S.String, S.Unknown) });
const ToolCall = S.Struct({ name: S.String, arguments: S.optionalKey(S.Unknown) });

/** The decoded value, or `undefined` when the input does not match. */
const parse = <T, I>(schema: S.Codec<T, I>, input: unknown): T | undefined => Result.getOrUndefined(S.decodeUnknownResult(schema)(input));

export type Reply =
  | { jsonrpc: "2.0"; id: string | number; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string; data?: unknown } };

export interface ServerInfo {
  name: string;
  version: string;
  /** A name for people; clients show it in place of `name`. */
  title?: string;
}

export interface HandlerOptions {
  /** What the server is for and how to use its tools together; clients may add it to the model's prompt. */
  instructions?: string;
}

const ok = (id: string | number, result: unknown): Reply => ({ jsonrpc: "2.0", id, result });
const fail = (id: string | number | null, code: number, message: string): Reply => ({ jsonrpc: "2.0", id, error: { code, message } });

const toolError = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

/** The value as text for the model and, unless it is a scalar, as `structuredContent`, which before 2026-07-28 must be an object: an array is wrapped as `{ result }`. */
const toolResult = (value: unknown) => ({
  isError: false,
  content: [{ type: "text", text: typeof value === "string" ? value : (JSON.stringify(value) ?? "null") }],
  ...(typeof value === "object" && value !== null && { structuredContent: Array.isArray(value) ? { result: value } : value }),
});

const MAX_BATCH = 20;
const BATCH_CONCURRENCY = 4;

/** `Promise.all(items.map(fn))` with at most `limit` calls in flight; results keep input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * One JSON-RPC message in, the reply out; `undefined` for a notification, which gets no reply.
 * An array is a batch (2025-03-26 requires them): replies come back as an array, without the notifications' entries.
 * A batch holds 1 to MAX_BATCH messages (an empty or longer one gets a single -32600 reply, not an array) and runs BATCH_CONCURRENCY of them at a time.
 * Serves both kinds of client: those that open with `initialize` (2024-11-05 to 2025-11-25: initialize, ping, tools/list,
 * tools/call) and those that name their version in every request's `_meta` (2026-07-28: server/discover, tools/list,
 * tools/call). Over HTTP the 2026-07-28 headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) and the status codes are
 * the host's to check and set: this function sees only the message.
 */
export async function handleJsonRpc<D extends Deps>(
  tools: readonly Tool<D>[],
  deps: D,
  input: unknown,
  serverInfo: ServerInfo,
  options: HandlerOptions = {},
): Promise<Reply | Reply[] | undefined> {
  const handle = (message: unknown) => handleMessage(tools, deps, message, serverInfo, options);
  if (!Array.isArray(input)) return handle(input);
  if (input.length === 0 || input.length > MAX_BATCH) return fail(null, -32600, "Invalid Request");
  const replies = (await mapLimit(input, BATCH_CONCURRENCY, handle)).filter((r) => r !== undefined);
  return replies.length > 0 ? replies : undefined;
}

const listTools = <D>(tools: readonly Tool<D>[]) => ({
  tools: tools.map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({ name, title, description, inputSchema, outputSchema, annotations })),
});

/** `reply` wraps the tool's result, an error of the tool included, the way the client's protocol version wants it. */
async function callTool<D extends Deps>(tools: readonly Tool<D>[], deps: D, id: string | number, params: unknown, reply: (result: object) => Reply): Promise<Reply> {
  const call = parse(ToolCall, params);
  const tool = call && tools.find((t) => t.name === call.name);
  if (!call || !tool) return fail(id, -32602, "Unknown tool");
  const checked = tool.validate(call.arguments);
  // A tool error, not -32602: clients show the model tool errors, and it can correct its arguments (SEP-1303).
  if ("error" in checked) return reply(toolError(checked.error));
  try {
    const result = await Effect.runPromise(Effect.result(tool.handler(checked.args, deps)));
    return reply(Result.isFailure(result) ? toolError(result.failure.message) : toolResult(result.success));
  } catch (e) {
    console.error(`tool ${tool.name} crashed`, e);
    return fail(id, -32603, "Internal error");
  }
}

async function handleMessage<D extends Deps>(
  tools: readonly Tool<D>[],
  deps: D,
  input: unknown,
  serverInfo: ServerInfo,
  options: HandlerOptions,
): Promise<Reply | undefined> {
  const request = parse(Request, input);
  if (!request) return fail(null, -32600, "Invalid Request");
  const { id, method, params } = request;
  if (id === undefined) return undefined;
  const meta = parse(Meta, params)?._meta;
  if (method === "server/discover" || (meta && VERSION_KEY in meta)) return handleStateless(tools, deps, { id, method, params, meta: meta ?? {} }, serverInfo, options);

  switch (method) {
    case "initialize": {
      const asked = parse(InitializeParams, params)?.protocolVersion;
      const protocolVersion = asked && HANDSHAKE_VERSIONS.includes(asked) ? asked : HANDSHAKE_VERSIONS[0];
      return ok(id, { protocolVersion, capabilities: { tools: {} }, serverInfo, ...options });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, listTools(tools));
    case "tools/call":
      return callTool(tools, deps, id, params, (result) => ok(id, result));
    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

/** A request of 2026-07-28 or later: it carries its version and the client's capabilities, and its result says it is complete and who answered. */
async function handleStateless<D extends Deps>(
  tools: readonly Tool<D>[],
  deps: D,
  { id, method, params, meta }: { id: string | number; method: string; params: unknown; meta: Record<string, unknown> },
  serverInfo: ServerInfo,
  options: HandlerOptions,
): Promise<Reply> {
  const requested = meta[VERSION_KEY];
  if (typeof requested !== "string") return fail(id, -32602, `Invalid params: _meta["${VERSION_KEY}"] is required`);
  if (!STATELESS_VERSIONS.includes(requested))
    return { jsonrpc: "2.0", id, error: { code: -32022, message: "Unsupported protocol version", data: { supported: STATELESS_VERSIONS, requested } } };
  const capabilities = meta[CAPABILITIES_KEY];
  if (typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities)) return fail(id, -32602, `Invalid params: _meta["${CAPABILITIES_KEY}"] is required`);

  const complete = (result: object) => ok(id, { ...result, resultType: "complete", _meta: { [`${META}serverInfo`]: serverInfo } });
  switch (method) {
    case "server/discover":
      return complete({ supportedVersions: STATELESS_VERSIONS, capabilities: { tools: {} }, ...options, ...CACHE });
    case "tools/list":
      return complete({ ...listTools(tools), ...CACHE });
    case "tools/call":
      return callTool(tools, deps, id, params, complete);
    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}
