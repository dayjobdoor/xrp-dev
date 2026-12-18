// Wallet half of the P04 runner Worker: bundled by portability.test.ts, run in workerd without nodejs_compat.
import { verifyTransaction } from "xrp-dev/codec";
import { entropyFromPrf, Wallet } from "../../src/index.js";
import { PasskeyAdapter } from "../../src/passkey.js";

interface Expected {
  ed25519Zero: string;
  payments: { seed: string; tx: Record<string, unknown>; tx_blob: string; hash: string }[];
  multisigned: { seed: string; tx: Record<string, unknown>; tx_blob: string }[];
  prf: { input: number[]; entropyHex: string; secp256k1: string; ed25519: string };
  /** A transaction for the passkey adapter to sign, without `Account`: the adapter fills in the connected one. */
  passkeyTx: Record<string, unknown>;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const GENESIS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const NUMBERS = "570521-598543-265488-209520-212450-201006-286214-581400";

export default {
  async fetch(request: Request): Promise<Response> {
    const expected = (await request.json()) as Expected;
    const failures: string[] = [];
    let ran = 0;
    const check = async (name: string, actual: () => Promise<unknown>, want: unknown) => {
      ran++;
      try {
        const got = await actual();
        if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
      } catch (e) {
        failures.push(`${name}: threw ${String(e)}`);
      }
    };

    await check("genesis seed", async () => {
      const w = Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb");
      return [w.publicKey, w.address];
    }, ["0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020", GENESIS]);
    await check("ed25519 zero entropy", async () => Wallet.fromEntropy(new Uint8Array(16), { algorithm: "ed25519" }).address, expected.ed25519Zero);
    await check("secret numbers secp256k1", async () => Wallet.fromSecretNumbers(NUMBERS).address, GENESIS);
    await check("secret numbers ed25519", async () => Wallet.fromSecretNumbers(NUMBERS, { algorithm: "ed25519" }).address, "rGWrZyQqhTp9Xu7G5Pkayo7bXjH4k4QYpf");

    for (const p of expected.payments) {
      await check(`sign ${p.seed.slice(0, 5)}`, async () => {
        const signed = Wallet.fromSeed(p.seed).sign(p.tx);
        return { ...signed, verified: verifyTransaction(signed.tx_blob) };
      }, { tx_blob: p.tx_blob, hash: p.hash, verified: true });
    }
    for (const m of expected.multisigned) {
      await check(`multisign ${m.seed.slice(0, 5)}`, async () => Wallet.fromSeed(m.seed).sign(m.tx, { multisign: true }).tx_blob, m.tx_blob);
    }

    // The PRF path is the one that needs WebCrypto (HKDF through crypto.subtle).
    const prf = Uint8Array.from(expected.prf.input);
    await check("PRF entropy", async () => hex(await entropyFromPrf(prf)), expected.prf.entropyHex);
    await check("PRF addresses", async () => [(await Wallet.fromPrf(prf)).address, (await Wallet.fromPrf(prf, { algorithm: "ed25519" })).address], [expected.prf.secp256k1, expected.prf.ed25519]);
    await check("passkey adapter connects and signs", async () => {
      const credential = { rawId: new Uint8Array([1, 2, 3]).buffer, getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: prf.slice().buffer } } }) };
      const adapter = new PasskeyAdapter({
        network: { id: "testnet", name: "Testnet", wss: "wss://s.altnet.rippletest.net:51233" },
        client: { request: async () => Promise.reject(new Error("no request is expected")) },
        credentials: { get: async () => credential, create: async () => credential } as never,
      });
      const { address } = await adapter.connect();
      const signed = await adapter.sign(expected.passkeyTx as never);
      return { address, verified: verifyTransaction(signed.tx_blob!) };
    }, { address: expected.prf.secp256k1, verified: true });

    return Response.json({ failures, ran });
  },
};
