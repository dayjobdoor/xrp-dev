import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expectPortable } from "../../core/test/bundle.js";
import { runInWorkerd } from "../../core/test/workerd.js";
import { expect, it } from "vite-plus/test";

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

// P02: `hono` is the caller's (a peer dependency), so it stays out of the bundle.
it("P02 the x402 entry carries no Node traces", () => {
  expectPortable(path("../src/index.ts"), [/node_modules\/xrpl\b|from "xrpl"/, /ripple-/], ["hono"]);
});

it("P04 the gate challenges and settles on workerd", { timeout: 60_000 }, async () => {
  const built = spawnSync("bun", ["build", "--target=browser", "--format=esm", path("portability/runner.ts")], { encoding: "utf8" });
  expect(built.status, built.stderr).toBe(0);
  const settled = { challenge: 402, paymentRequired: true, paid: 200, paymentResponse: true };
  expect(await runInWorkerd(built.stdout, {})).toEqual({
    "/paid": { ...settled, body: { transaction: "ABC123" } },
    "/deliver": { ...settled, body: { delivered: true } },
  });
});
