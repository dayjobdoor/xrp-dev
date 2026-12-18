import { fileURLToPath } from "node:url";
import { bundle, expectPortable, ORACLES } from "../../core/test/bundle.js";
import { runInWorkerd } from "../../core/test/workerd.js";
import { expect, it } from "vite-plus/test";

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

// P02: `mppx` is the caller's (a peer dependency), so it stays out of the bundle.
it.each(["server", "client"])("P02 the mpp/%s entry carries no Node traces", (entry) => {
  expectPortable(path(`../src/${entry}.ts`), ORACLES, ["mppx"]);
});

it("P04 a client pays a server through mppx on workerd, both against one ledger", { timeout: 60_000 }, async () => {
  // `node:*` stays an import: mppx imports `node:util`, which workerd provides; bun's browser stub of it does not.
  expect(await runInWorkerd(bundle(path("portability/runner.ts"), ["node:*"]), {})).toEqual({
    offer: { status: 402, xrpl: true },
    paid: { status: 200, receipt: true, body: { data: "paid" }, delivered: "1000000" },
  });
});
