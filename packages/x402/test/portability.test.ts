import { fileURLToPath } from "node:url";
import { bundle, expectPortable, ORACLES } from "../../core/test/bundle.js";
import { runInWorkerd } from "../../core/test/workerd.js";
import { expect, it } from "vite-plus/test";

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

// P02: `hono` is the caller's (a peer dependency), so it stays out of the bundle.
it("P02 the x402 entry carries no Node traces", () => {
  expectPortable(path("../src/index.ts"), ORACLES, ["hono"]);
});

/** `node:*` stays an import: mppx imports `node:util`, which workerd provides; bun's browser stub of it does not. */
const buildWorker = (rel: string) => bundle(path(rel), ["node:*"]);

it("P04 the gate challenges and settles on workerd", { timeout: 60_000 }, async () => {
  const settled = { challenge: 402, paymentRequired: true, paid: 200, paymentResponse: true };
  expect(await runInWorkerd(buildWorker("portability/runner.ts"), {})).toEqual({
    "/paid": { ...settled, body: { transaction: "ABC123" } },
    "/deliver": { ...settled, body: { delivered: true } },
  });
});

it("P04 with an mppx Stripe route, the gate offers both protocols and takes a card on workerd", { timeout: 60_000 }, async () => {
  expect(await runInWorkerd(buildWorker("portability/runner-mpp.ts"), {})).toEqual({
    offer: { status: 402, x402: true, mpp: true },
    card: { status: 200, receipt: true, body: { data: "paid" }, intents: 1 },
  });
});
