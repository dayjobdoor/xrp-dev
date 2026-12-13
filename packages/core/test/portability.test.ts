import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bundle, expectPortable } from "./bundle.js";
import { runInWorkerd } from "./workerd.js";
import { describe, expect, it } from "vite-plus/test";
import { Wallet as XrplWallet } from "xrpl";
import type { TxJson } from "../src/effect/codec.js";

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

// P02: nothing Node-specific, and none of the test oracles, may end up in a bundle.
const ENTRIES = ["crypto", "address", "codec", "client", "effect/index", "auth", "name", "name-server", "xahau"]
  .map((n) => `../src/${n}.ts`)
  .concat("../src/index.ts");
// Not a bare /xrpl/: the public testnet URL (xrpl-labs.com) legitimately contains it.
const ORACLES = [/node_modules\/xrpl\b|from "xrpl"/, /ripple-/];

describe("P02 bundles carry no Node traces", () => {
  it.each(ENTRIES)("%s", (rel) => {
    expectPortable(path(rel), ORACLES);
  });
});

// P03: the plain entries are the small, Effect-free path. Bundled with `effect` left external, none of them may import it
// (the Effect entries and the client are the only ones that do; `index` re-exports the client, so it is not listed).
describe("P03 plain entries import no effect", () => {
  it.each(["crypto", "address", "codec", "auth", "name"])("%s", (name) => {
    const r = spawnSync("bun", ["build", "--target=browser", "--format=esm", "--external", "effect", path(`../src/${name}.ts`)], { encoding: "utf8", maxBuffer: 64 << 20 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(1000);
    expect(r.stdout).not.toMatch(/from\s+["']effect/);
  });

  it("the Effect adapters do (the check can fail)", () => {
    const r = spawnSync("bun", ["build", "--target=browser", "--format=esm", "--external", "effect", path("../src/effect/codec.ts")], { encoding: "utf8", maxBuffer: 64 << 20 });
    expect(r.stdout).toMatch(/from\s+["']effect/);
  });
});

// P04: the same code, bundled and run in workerd (no nodejs_compat), against xrpl.js-derived expectations.
const payment = (account: string): TxJson => ({
  TransactionType: "Payment",
  Account: account,
  Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
  Amount: "1000000",
  Fee: "12",
  Sequence: 7,
  LastLedgerSequence: 1000,
  Flags: 0,
});

// The first 10 fixtures of each kind (W-K01 holds that every fixture encodes byte-for-byte).
const sample = (fixtures: { binary: string; json: TxJson }[]) => fixtures.slice(0, 10);

describe("P04 workerd", () => {
  it("runner Worker reports no failures", async () => {
    const seeds = ["snoPBrXtMeMyMHUVTgbuqAfg1SUTb", "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"];
    const payments = seeds.map((seed) => {
      const w = XrplWallet.fromSeed(seed);
      const tx = payment(w.address);
      return { seed, tx_blob: w.sign(tx as never).tx_blob };
    });
    const fixtures = JSON.parse(readFileSync(path("./vectors/codec-fixtures.json"), "utf8")) as Record<string, { binary: string; json: TxJson }[]>;
    const codec = [...sample(fixtures.transactions!), ...sample(fixtures.accountState!)];
    expect(codec.length).toBeGreaterThan(0);

    // Two runs: the second finds the module-scope socket the first one opened.
    const body = (await runInWorkerd(bundle(path("./portability/runner.ts")), { payments, codec }, 2)) as { failures: string[]; ran: number };
    expect(body.failures).toEqual([]);
    expect(body.ran).toBeGreaterThan(0);
  });
});
