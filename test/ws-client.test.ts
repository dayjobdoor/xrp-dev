import { afterAll, describe, expect, it } from "bun:test";
import { createWsClient } from "xrp-dev/client";

// The core suite drives the WebSocket client with a hand-written FakeWS. This one talks to a real socket, which only
// Bun can serve (`vp test` runs under Node), so it lives with the other Bun-only tests.
let connections = 0;
const server = Bun.serve({
  // Not the default wildcard address: another process may hold the same port on loopback, and would answer instead.
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("websocket only", { status: 426 })),
  websocket: {
    open: () => void connections++,
    message(ws, raw) {
      const { id, command } = JSON.parse(String(raw)) as { id: number; command: string };
      if (command === "hangup") return ws.close();
      if (command === "hold") return;
      ws.send(JSON.stringify({ id, status: "success", result: command === "big" ? { v: "x".repeat(500) } : { command } }));
    },
  },
});
afterAll(() => server.stop(true));
const url = `ws://127.0.0.1:${server.port}`;

describe("ws client against a real socket", () => {
  it("opens a new socket for the request after the server closed the old one", async () => {
    const client = createWsClient({ url, timeoutMs: 2000 });
    const before = connections;
    expect(await client.request("a")).toEqual({ command: "a" });
    await expect(client.request("hangup")).rejects.toMatchObject({ reason: "closed" });
    expect(await client.request("b")).toEqual({ command: "b" });
    expect(connections - before).toBe(2);
    await client.close();
  });

  it("fails every pending request when the connection drops", async () => {
    const client = createWsClient({ url, timeoutMs: 2000 });
    const dropped = expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ reason: "closed" }) });
    expect(await Promise.allSettled([client.request("hold"), client.request("hold"), client.request("hangup")])).toEqual([dropped, dropped, dropped]);
    await client.close();
  });

  it("fails a message over maxBodyBytes with too_large and recovers on a new socket", async () => {
    const client = createWsClient({ url, timeoutMs: 2000, maxBodyBytes: 200 });
    await expect(client.request("big")).rejects.toMatchObject({ reason: "too_large" });
    expect(await client.request("small")).toEqual({ command: "small" });
    await client.close();
  });
});
