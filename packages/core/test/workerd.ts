import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workerdBin: string = createRequire(import.meta.url)("workerd").default;

// The Worker's outbound fetches all reach this stand-in node: `/redirect` answers 302, `/ws` is a WebSocket answering
// every command with a rippled success, anything else a JSON-RPC rippled success.
const node = `export default { fetch(r) {
  const path = new URL(r.url).pathname;
  if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "http://node/" } });
  if (path !== "/ws") return Response.json({ result: { status: "success" } });
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (ev) => server.send(JSON.stringify({ id: JSON.parse(ev.data).id, type: "response", status: "success", result: { status: "success" } })));
  return new Response(null, { status: 101, webSocket: client });
} };`;

/**
 * Runs `script` (an ESM Worker, no nodejs_compat, default compatibility flags) in workerd, POSTs `body` `runs` times to
 * the same isolate, returns the parsed JSON reply of the last one. A later run catches state that one request leaves
 * behind for the next, such as a socket kept in module scope.
 */
export const runInWorkerd = async (script: string, body: unknown, runs = 1): Promise<unknown> => {
  const dir = mkdtempSync(join(tmpdir(), "workerd-"));
  writeFileSync(join(dir, "runner.js"), script);
  writeFileSync(join(dir, "node.js"), node);
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (modules = [(name = "runner.js", esModule = embed "runner.js")], compatibilityDate = "2026-09-25", globalOutbound = "node")),
    (name = "node", worker = (modules = [(name = "node.js", esModule = embed "node.js")], compatibilityDate = "2026-09-25"))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]);`,
  );
  // workerd binds a free port itself and names it on the control pipe once it listens.
  const proc = spawn(workerdBin, ["serve", "--control-fd=3", join(dir, "config.capnp")], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  let err = "";
  proc.stderr!.on("data", (d) => (err += d));
  try {
    const port = await new Promise<string>((ok, fail) => {
      // Before the test's own timeout, which would skip the `finally` below and leave the process behind.
      setTimeout(() => fail(new Error(`workerd reported no port: ${err}`)), 30_000).unref();
      let control = "";
      proc.stdio[3]!.on("data", (d) => {
        control += d;
        const port = /"port":\s*(\d+)/.exec(control)?.[1];
        if (port !== undefined) ok(port);
      });
      proc.on("error", fail);
      proc.on("exit", () => fail(new Error(`workerd did not start: ${err}`)));
    });
    const post = () => globalThis.fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(body) });
    let res = await post();
    for (let run = 1; run < runs; run++) {
      await res.body?.cancel();
      res = await post();
    }
    return await res.json();
  } finally {
    proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
};
