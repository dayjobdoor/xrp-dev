import { hkdfSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bundle, expectPortable, ORACLES } from "../../core/test/bundle.js";
import { runInWorkerd } from "../../core/test/workerd.js";
import * as keypairs from "ripple-keypairs";
import { describe, expect, it } from "vite-plus/test";
import { Wallet as XrplWallet } from "xrpl";

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

// P02: nothing Node-specific, and none of the test oracles, may end up in a bundle.
const ENTRIES = ["../src/index.ts", "../src/effect.ts", "../src/passkey.ts"];

describe("P02 bundles carry no Node traces", () => {
  it.each(ENTRIES)("%s", (rel) => {
    expectPortable(path(rel), ORACLES);
  });
});

// P03: the plain wallet is Effect-free. Bundled with `effect` left external, it must not import it (the Effect entry does).
describe("P03 the plain wallet imports no effect", () => {
  const external = (entry: string) => bundle(path(entry), ["effect"]);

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
    const multisigned = ["snoPBrXtMeMyMHUVTgbuqAfg1SUTb", "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"].map((seed) => {
      const tx = { ...payment("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"), Destination: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", Fee: "36" };
      return { seed, tx, tx_blob: XrplWallet.fromSeed(seed).sign(tx as never, true).tx_blob };
    });
    const addressOf = (entropy: Uint8Array, algorithm: "ed25519" | "ecdsa-secp256k1") =>
      keypairs.deriveAddress(keypairs.deriveKeypair(keypairs.generateSeed({ entropy, algorithm })).publicKey);
    // The package's HKDF parameters, computed with node:crypto rather than the package.
    const prfInput = new Array<number>(32).fill(7);
    const prfEntropy = new Uint8Array(hkdfSync("sha256", Uint8Array.from(prfInput), "xrp-dev/prf/v1", "xrp-dev/prf/v1", 16));
    const { Account: _filledByTheAdapter, ...passkeyTx } = payment("");

    const body = (await runInWorkerd(bundle(path("./portability/runner.ts")), {
      ed25519Zero: addressOf(new Uint8Array(16), "ed25519"),
      payments,
      multisigned,
      prf: { input: prfInput, entropyHex: Buffer.from(prfEntropy).toString("hex"), secp256k1: addressOf(prfEntropy, "ecdsa-secp256k1"), ed25519: addressOf(prfEntropy, "ed25519") },
      passkeyTx,
    })) as { failures: string[]; ran: number };
    expect(body.failures).toEqual([]);
    expect(body.ran).toBe(11);
  });
});
