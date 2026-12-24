import * as secretNumbersOracle from "@xrplf/secret-numbers";
import { Effect } from "effect";
import * as fc from "fast-check";
import * as keypairs from "ripple-keypairs";
import { describe, expect, it } from "vite-plus/test";
import { encode } from "xrp-dev/codec";
import { combineSigners, decode, signerMatchesAccount, verifyTransaction } from "xrp-dev/effect/codec";
import { type Batch, combineBatchSigners, hashes, multisign, signMultiBatch, walletFromSecretNumbers, Wallet as XrplWallet } from "xrpl";
import { bytesToHex } from "xrp-dev/effect/crypto";
import { entropyFromPrf, entropyToSeed, signingRefusal, toSecretNumbers, Wallet } from "../src/effect.js";

const run = Effect.runPromise;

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

describe("W-W01 keys from seeds", () => {
  it("fixed vectors", async () => {
    const secp = await run(Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb"));
    expect(secp.publicKey).toBe("0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020");
    expect(secp.address).toBe("rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh");
    const ed = await run(Wallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"));
    expect(ed.address).toBe("r9zRhGr7b6xPekLvT6wP4qNdWMryaumZS7");
    expect(await run(entropyToSeed(new Uint8Array(16), "ed25519"))).toBe("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE");
  });
  it("matches ripple-keypairs for random entropy, both algorithms", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.constantFrom("ed25519" as const, "secp256k1" as const), async (entropy, algorithm) => {
        const seed = await run(entropyToSeed(entropy, algorithm));
        const wallet = await run(Wallet.fromSeed(seed));
        const oracle = keypairs.deriveKeypair(seed);
        expect(wallet.publicKey).toBe(oracle.publicKey);
        expect(wallet.address).toBe(keypairs.deriveAddress(oracle.publicKey));
      }),
      { numRuns: 50 },
    );
  });
});

describe("W-W02 / W-W03 single signatures", () => {
  it.each([
    ["secp256k1", "snoPBrXtMeMyMHUVTgbuqAfg1SUTb"],
    ["ed25519", "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"],
  ])("%s: blob and hash equal xrpl.js, and verify", async (_, seed) => {
    const wallet = await run(Wallet.fromSeed(seed));
    const ours = await run(wallet.sign(payment(wallet.address)));
    const theirs = XrplWallet.fromSeed(seed).sign(payment(wallet.address) as never);
    expect(ours).toEqual({ tx_blob: theirs.tx_blob, hash: theirs.hash });
    expect(await run(verifyTransaction(ours.tx_blob))).toBe(true);
    expect(await run(signerMatchesAccount(ours.tx_blob))).toBe(true);
  });
});

describe("W-W04 multisign", () => {
  it("matches xrpl.js multisign for two signers", async () => {
    const a = await run(Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb"));
    const b = await run(Wallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"));
    const tx = { ...payment("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"), Destination: a.address, Fee: "36" };
    const ours = [await run(a.sign(tx, { multisign: true })), await run(b.sign(tx, { multisign: true }))];
    const theirs = [XrplWallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb"), XrplWallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE")].map(
      (w) => w.sign(tx as never, true).tx_blob,
    );
    expect(ours.map((s) => s.tx_blob)).toEqual(theirs);
    expect(await run(verifyTransaction(multisign(theirs)))).toBe(true);
    for (const blobs of [theirs, [...theirs].reverse()]) {
      const combined = await run(combineSigners(blobs));
      expect(combined).toEqual({ tx_blob: multisign(theirs), hash: hashes.hashSignedTx(multisign(theirs)) });
    }
  });
  it("combineSigners refuses blobs that do not belong together", async () => {
    const [a, b] = [await run(Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb")), await run(Wallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"))];
    const tx = { ...payment("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"), Destination: a.address, Fee: "36" };
    const byA = (await run(a.sign(tx, { multisign: true }))).tx_blob;
    const otherByB = (await run(b.sign({ ...tx, Amount: "2" }, { multisign: true }))).tx_blob;
    const single = (await run(a.sign(payment(a.address)))).tx_blob;
    for (const blobs of [[], [byA, otherByB], [byA, byA], [single]]) expect(await run(Effect.flip(combineSigners(blobs)))).toMatchObject({ _tag: "CodecError", reason: "bad_type" });
  });
  it("drops an input TxnSignature", async () => {
    const a = await run(Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb"));
    const tx = { ...payment("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"), Fee: "36" };
    const clean = await run(a.sign(tx, { multisign: true }));
    expect(await run(a.sign({ ...tx, TxnSignature: "AB" }, { multisign: true }))).toEqual(clean);
  });
});

describe("W-W09 Batch approvals", () => {
  const seeds = ["snoPBrXtMeMyMHUVTgbuqAfg1SUTb", "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"];
  const OUTER = "rLNaPoKeeBjZe2qs6x52yVPZpZ8td4dc6w";
  const inner = (account: string, extra = {}) => ({ RawTransaction: { ...payment(account), Destination: OUTER, Fee: "0", Flags: 0x40000000, SigningPubKey: "", ...extra } });

  it.each([
    ["a Sequence", { Sequence: 5 }],
    ["a Ticket", { Sequence: 0, TicketSequence: 9 }],
  ])("signBatch by two accounts matches xrpl.js for a Batch with %s", async (_, sequence) => {
    const theirs = seeds.map((s) => XrplWallet.fromSeed(s));
    const [a, b] = theirs.map((w) => w.address) as [string, string];
    const tx = { TransactionType: "Batch", Account: OUTER, Fee: "60", Flags: 0x00010000, ...sequence, RawTransactions: [inner(a), inner(b), inner(a, { Sequence: 8 })] };
    const signedByThem = theirs.map((w) => {
      const copy = structuredClone(tx) as unknown as Batch;
      signMultiBatch(w, copy);
      return copy;
    });
    const expected = (await run(decode(combineBatchSigners(signedByThem)))).BatchSigners;
    const ours = await Promise.all(seeds.map((s) => run(Wallet.fromSeed(s))));
    for (const [first, second] of [[ours[0]!, ours[1]!], [ours[1]!, ours[0]!]] as const)
      expect((await run(second.signBatch(await run(first.signBatch(tx))))).BatchSigners).toEqual(expected);
  });

  it("verifyTransaction takes an approval signed by the approving account's own signer list, and not a tampered one", async () => {
    const [outer, signer] = seeds.map((s) => XrplWallet.fromSeed(s)) as [XrplWallet, XrplWallet];
    const tx = { TransactionType: "Batch", Account: outer.address, Fee: "60", Sequence: 5, Flags: 0x00010000, RawTransactions: [inner(outer.address), inner(OUTER)] } as unknown as Batch;
    signMultiBatch(signer, tx, { batchAccount: OUTER, multisign: true });
    expect(await run(verifyTransaction(outer.sign(tx).tx_blob))).toBe(true);
    expect(await run(verifyTransaction(outer.sign({ ...tx, Flags: 0x00080000 }).tx_blob))).toBe(false);
    // rippled refuses an empty SigningPubKey there (fixCleanup3_5_0); the signatures do not cover it.
    const BatchSigners = tx.BatchSigners!.map(({ BatchSigner }) => ({ BatchSigner: { ...BatchSigner, SigningPubKey: "" } }));
    expect(await run(verifyTransaction(outer.sign({ ...tx, BatchSigners }).tx_blob))).toBe(false);
  });
});

describe("W-W05 Secret Numbers", () => {
  const numbers = "570521-598543-265488-209520-212450-201006-286214-581400";
  it("fixed vector (secp256k1 by default, like xrpl.js and Xaman) and checksum position", async () => {
    const secp = await run(Wallet.fromSecretNumbers(numbers));
    expect(secp.address).toBe("rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh");
    expect(secp.algorithm).toBe("secp256k1");
    expect((await run(Wallet.fromSecretNumbers(numbers, { algorithm: "ed25519" }))).address).toBe("rGWrZyQqhTp9Xu7G5Pkayo7bXjH4k4QYpf");
    const err = await run(Effect.flip(Wallet.fromSecretNumbers(numbers.replace(/581400$/, "581401"))));
    expect(err).toMatchObject({ reason: "bad_checksum", position: 8 });
    const first = await run(Effect.flip(Wallet.fromSecretNumbers(numbers.replace(/^570521/, "570522"))));
    expect(first).toMatchObject({ reason: "bad_checksum", position: 1 });
  });
  it("round-trips and matches @xrplf/secret-numbers and xrpl.js", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), async (entropy) => {
        const groups = await run(toSecretNumbers(entropy));
        expect(groups).toEqual(secretNumbersOracle.entropyToSecret(entropy));
        expect((await run(Wallet.fromSecretNumbers(groups))).address).toBe(walletFromSecretNumbers(groups).address);
        const ed = await run(Wallet.fromSecretNumbers(groups, { algorithm: "ed25519" }));
        expect(ed.address).toBe(new secretNumbersOracle.Account(groups).getAddress());
      }),
      // All ones: every group is 65535, the largest value.
      { numRuns: 100, examples: [[new Uint8Array(16).fill(0xff)]] },
    );
  });
});

describe("W-W06 PRF", () => {
  const prf = new Uint8Array(32).fill(7);
  it("is deterministic and sensitive to a one-bit change and to the salt", async () => {
    const a = await run(Wallet.fromPrf(prf));
    expect((await run(Wallet.fromPrf(prf.slice()))).address).toBe(a.address);
    const flipped = prf.slice();
    flipped[31]! ^= 1;
    expect((await run(Wallet.fromPrf(flipped))).address).not.toBe(a.address);
    expect((await run(Wallet.fromPrf(prf, { salt: new Uint8Array(32) }))).address).not.toBe(a.address);
  });
  // Pinned from an oracle that shares no code with the package: entropy = node:crypto hkdfSync("sha256", prf, salt, info, 16)
  // with salt = info = "xrp-dev/prf/v1"; addresses = ripple-keypairs deriveAddress(deriveKeypair(generateSeed({ entropy, algorithm }))).
  it.each([
    [7, "1faf505094ca37294ef5f03d252c3eb6", "rK5c3c1nbHXF2WQDJ1Pdicf3QBP57fWh2N", "rsqmN2r1UKMxZDupYKt5SA3dwh24CEjSDG"],
    [9, "becf842045be976731b04171409c422a", "rKGPScxUfLBjQDP6ZWudDHTirv8k2pMZBP", "r37SQWRD3GXJyxjffM1KoBpbot2MzFSqvB"],
  ])("PRF of 32 bytes of 0x0%i derives the pinned entropy and addresses", async (byte, entropyHex, secp, ed) => {
    const input = new Uint8Array(32).fill(byte);
    expect(bytesToHex(await run(entropyFromPrf(input))).toLowerCase()).toBe(entropyHex);
    expect((await run(Wallet.fromPrf(input))).address).toBe(secp);
    expect((await run(Wallet.fromPrf(input, { algorithm: "ed25519" }))).address).toBe(ed);
  });
  // Pinned from solobank's `frozen key derivation` vectors (its own implementation: WebCrypto HKDF + xrpl.js seeds): PRF = 0..31,
  // salt = SHA-256(rpId), info per algorithm. An app that passes these inputs gets the addresses it already has.
  it.each([
    ["ed25519", "solobank-xrpl-ed25519-v2", "sEdVcZNQV7iA5HiD1VmGhaiecPCGn1m", "r4VNiXdV7ZFGQH3spT2pKmjCnKiWNhmetL"],
    ["secp256k1", "solobank-xrpl-secp256k1-v2", "san3rnYyPpX8nhhcy5eshZnQ1WPCE", "rJmi4wZtrYNnTKQVQ93DqPJsTXDJCoEm1C"],
  ] as const)("reproduces another app's frozen %s derivation from salt and info", async (algorithm, info, seed, address) => {
    const prf = Uint8Array.from({ length: 32 }, (_, i) => i);
    const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pjq.jp")));
    const opts = { salt, info: new TextEncoder().encode(info), algorithm };
    expect((await run(Wallet.fromPrf(prf, opts))).address).toBe(address);
    expect(await run(entropyToSeed(await run(entropyFromPrf(prf, opts)), algorithm))).toBe(seed);
  });
});

// What `Wallet.sign` refuses is in wallet-plain.test.ts; these are the cases only a direct call or the passkey adapter's raw
// snapshot reaches (sign() decodes first, so names are canonical), and Xahau's Import, whose XPOP hides an XRPL transaction.
describe("signingRefusal", () => {
  /** An XPOP as an Import carries it: the hex of a JSON whose `transaction.blob` is the inner XRPL transaction. */
  const xpopOf = (blob: string) => bytesToHex(new TextEncoder().encode(JSON.stringify({ transaction: { blob } }))).toUpperCase();
  const xpop = (inner: Record<string, unknown>) => xpopOf(encode({ Account: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", Fee: "10", Sequence: 1, SigningPubKey: "", ...inner }));
  const refused = expect.stringMatching(/署名しません/);
  const unreadableXpop = "Import の XPOP を読めず、中の取引を確認できないため、署名しません。";
  it.each([
    ["a numeric TransactionType", { TransactionType: 5 }, refused],
    ["no TransactionType", {}, refused],
    ["an Import whose XPOP carries SetRegularKey", { TransactionType: "Import", Blob: xpop({ TransactionType: "SetRegularKey" }) }, refused],
    ["an Import whose XPOP carries SignerListSet", { TransactionType: "Import", Blob: xpop({ TransactionType: "SignerListSet", SignerQuorum: 0 }) }, refused],
    ["an Import whose XPOP is not hex JSON", { TransactionType: "Import", Blob: "DEADBEEF" }, refused],
    ["an Import without an XPOP", { TransactionType: "Import" }, refused],
    // Bytes 1-2 would read as Payment's code: a blob that does not open with TransactionType has no type to trust.
    ["an Import whose inner blob does not open with its TransactionType", { TransactionType: "Import", Blob: xpopOf("1400000000") }, unreadableXpop],
    ["an Import whose inner blob is one byte", { TransactionType: "Import", Blob: xpopOf("12") }, unreadableXpop],
    ["a Batch holding null", { TransactionType: "Batch", RawTransactions: [null] }, "Batch の 1 番目の取引を読めないため、署名しません。"],
    [
      "a Batch whose second transaction is SetRegularKey",
      { TransactionType: "Batch", RawTransactions: [{ RawTransaction: { TransactionType: "Payment" } }, { RawTransaction: { TransactionType: "SetRegularKey" } }] },
      "Batch の 2 番目の取引: SetRegularKey は口座の管理権限を変えるため、署名しません。",
    ],
    ["an AccountSet disabling the master key", { TransactionType: "AccountSet", SetFlag: 4 }, "AccountSet（asfDisableMaster） は口座の管理権限を変えるため、署名しません。"],
    ["a Payment", { TransactionType: "Payment" }, undefined],
    ["an Import whose XPOP carries the burn-to-mint AccountSet", { TransactionType: "Import", Blob: xpop({ TransactionType: "AccountSet", OperationLimit: 21337 }) }, undefined],
    ["an Import whose XPOP carries a Payment", { TransactionType: "Import", Blob: xpop({ TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1" }) }, undefined],
  ])("%s", (_, tx, expected) => {
    expect(signingRefusal(tx)).toEqual(expected);
  });
});

describe("W-W07 / W-W08 secrets stay inside", () => {
  it("serialisation and errors never contain the seed or private key", async () => {
    const seed = "snoPBrXtMeMyMHUVTgbuqAfg1SUTb";
    const wallet = await run(Wallet.fromSeed(seed));
    const privateKey = keypairs.deriveKeypair(seed).privateKey.slice(2);
    expect(Object.keys(wallet.toJSON())).toEqual(["address", "publicKey"]);
    expect(String(wallet)).toBe(`Wallet(${wallet.address})`);
    const shown = [JSON.stringify(wallet), String(wallet), JSON.stringify(Object.entries(wallet))].join("\n");
    expect(shown).not.toContain(seed);
    expect(shown.toUpperCase()).not.toContain(privateKey.toUpperCase());
    // Errors raised while the secret is in hand: a mistyped seed, and a refused signature.
    const mistyped = `${seed.slice(0, -1)}c`;
    const bad = await run(Effect.flip(Wallet.fromSeed(mistyped)));
    expect(`${bad.message} ${String(bad.cause)}`).not.toContain(mistyped);
    const refused = await run(Effect.flip(wallet.sign(payment("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"))));
    expect(`${refused.message} ${String(refused.cause)}`.toUpperCase()).not.toContain(privateKey.toUpperCase());
  });
  it("destroy() makes every later signature fail with `destroyed` (that the bytes are wiped is checked in zeroing.test.ts)", async () => {
    const wallet = await run(Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb"));
    const before = await run(wallet.signMessage(new Uint8Array([1])));
    expect(before).toBe(keypairs.sign("01", keypairs.deriveKeypair("snoPBrXtMeMyMHUVTgbuqAfg1SUTb").privateKey));
    wallet.destroy();
    expect((await run(Effect.flip(wallet.signMessage(new Uint8Array([1]))))).reason).toBe("destroyed");
  });
  it("a destroy() while sign() is running does not touch that signature's key and allows no later signs", async () => {
    const wallet = await run(Wallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"));
    // sign() reads the transaction after it holds its copy of the key, so a getter is the one way to destroy() in the middle of it.
    const tx = {
      ...payment(wallet.address),
      get Fee() {
        wallet.destroy();
        return "12";
      },
    };
    expect(await run(verifyTransaction((await run(wallet.sign(tx))).tx_blob))).toBe(true);
    expect((await run(Effect.flip(wallet.sign(payment(wallet.address))))).reason).toBe("destroyed");
  });
});

