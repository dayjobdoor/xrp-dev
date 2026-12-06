import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bundle, expectPortable } from "../../core/test/bundle.js";
import { runInWorkerd } from "../../core/test/workerd.js";
import * as keypairs from "ripple-keypairs";
import { describe, expect, it } from "vite-plus/test";
import { Wallet as XrplWallet } from "xrpl";

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

// P02: nothing Node-specific, and none of the test oracles, may end up in a bundle.
const ENTRIES = ["../src/index.ts", "../src/effect.ts", "../src/passkey.ts"];
// bun inlines dependencies, so xrpl.js shows up as its own text, never as an import. The ledger name and hosts in
// NETWORK_PRESETS ("xrpl:mainnet", "xrplcluster.com", "xrpl.org", "xrpl-labs.com") are allowed; any other "xrpl" is the library.
const ORACLES = [/xrpl(?!\.js|\.org|-labs\.com|cluster\.com|:(?:mainnet|testnet|devnet)|["'])/, /ripple-/];

describe("P02 bundles carry no Node traces", () => {
  it.each(ENTRIES)("%s", (rel) => {
    expectPortable(path(rel), ORACLES);
  });
});

// P03: the plain wallet is Effect-free. Bundled with `effect` left external, it must not import it (the Effect entry does).
describe("P03 the plain wallet imports no effect", () => {
  const external = (entry: string) =>
    spawnSync("bun", ["build", "--target=browser", "--format=esm", "--external", "effect", path(entry)], { encoding: "utf8", maxBuffer: 64 << 20 }).stdout;

  it("src/index.ts", () => {
    const out = external("../src/index.ts");
    expect(out.length).toBeGreaterThan(1000);
    expect(out).not.toMatch(/from\s+["']effect/);
  });

  it("src/effect.ts does (the check can fail)", () => {
    expect(external("../src/effect.ts")).toMatch(/from\s+["']effect/);
  });
});

// P04: the same code, bundled and run in workerd (no nodejs_compat), against xrpl.js-derived expectations.
const payment = (account: string) => ({
  TransactionType: "Payment",
  Account: account,
  Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
  Amount: "1000000",
  Fee: "12",
  Sequence: 7,
  LastLedgerSequence: 1000,
  Flags: 0,
});

describe("P04 workerd", () => {
  it("runner Worker reports no failures", async () => {
    const payments = ["snoPBrXtMeMyMHUVTgbuqAfg1SUTb", "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"].map((seed) => {
      const w = XrplWallet.fromSeed(seed);
      const tx = payment(w.address);
      return { seed, tx, ...w.sign(tx as never) };
    });
    const zero = keypairs.generateSeed({ entropy: new Uint8Array(16), algorithm: "ed25519" });

    const body = (await runInWorkerd(bundle(path("./portability/runner.ts")), {
      ed25519Zero: keypairs.deriveAddress(keypairs.deriveKeypair(zero).publicKey),
      payments,
    })) as { failures: string[]; ran: number };
    expect(body.failures).toEqual([]);
    expect(body.ran).toBeGreaterThan(0);
  });
});
