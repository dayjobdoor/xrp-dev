import { Effect } from "effect";
import { decodeAccountID } from "ripple-address-codec";
import * as oracle from "ripple-binary-codec";
import { sign } from "ripple-keypairs";
import { describe, expect, it } from "vite-plus/test";
import { ECDSA, Wallet as XrplWallet, multisign } from "xrpl";
import { publicKeyToAddress } from "../src/effect/address.js";
import { combineSigners, decode, encode, encodeForSigning, signerMatchesAccount, verifyTransaction, type TxJson } from "../src/effect/codec.js";
import { bytesToHex } from "../src/crypto.js";

const run = Effect.runPromise;
const failure = (e: Effect.Effect<unknown, { reason: string }>) => run(Effect.flip(e));
const tx = (account: string) => ({ TransactionType: "Payment", Account: account, Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1", Fee: "12", Sequence: 7, Flags: 0 });

describe("verifyTransaction / signerMatchesAccount", () => {
  // Not a signer: a multisigned transaction may not name one of its signers as its own Account.
  const THIRD = "rLNaPoKeeBjZe2qs6x52yVPZpZ8td4dc6w";
  const [a, b] = ["snoPBrXtMeMyMHUVTgbuqAfg1SUTb", "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"].map((s) => XrplWallet.fromSeed(s));

  it.each([
    ["03", "snoPBrXtMeMyMHUVTgbuqAfg1SUTb"],
    ["02", "spjjbwMsTH4r4gEAxKR79HGMooipq"],
  ])("single-signed blobs by a secp256k1 key starting %s verify and match their account", async (_, seed) => {
    const w = XrplWallet.fromSeed(seed);
    const { tx_blob } = w.sign(tx(w.address) as never);
    expect(await run(verifyTransaction(tx_blob))).toBe(true);
    expect(await run(signerMatchesAccount(tx_blob))).toBe(true);
    // b's key signing for w, as a regular key would; xrpl.js signs another account only with `masterAddress`.
    const byRegularKey = XrplWallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE", { masterAddress: w.address });
    expect(await run(signerMatchesAccount(byRegularKey.sign(tx(w.address) as never).tx_blob))).toBe(false);
  });

  it("multisigned: ascending Signers verify; reversed or duplicated do not", async () => {
    const t = tx(THIRD);
    const blob = multisign([a!, b!].map((w) => w.sign(t as never, true).tx_blob));
    expect(await run(verifyTransaction(blob))).toBe(true);
    const json = (await run(decode(blob))) as TxJson & { Signers: unknown[] };
    const reversed = await run(encode({ ...json, Signers: [...json.Signers].reverse() }));
    const duplicated = await run(encode({ ...json, Signers: [json.Signers[0], json.Signers[0]] }));
    expect(await run(verifyTransaction(reversed))).toBe(false);
    expect(await run(verifyTransaction(duplicated))).toBe(false);
  });

  it("multisigned: the transaction's own account may not be a signer", async () => {
    const blob = multisign([a!, b!].map((w) => w.sign(tx(a!.address) as never, true).tx_blob));
    expect(await run(verifyTransaction(blob))).toBe(false);
  });

  it("multisigned for a Delegate: the Account may be one of its signers, the Delegate itself may not", async () => {
    const signedBy = (account: string, Delegate: string) => multisign([a!, b!].map((w) => w.sign({ ...tx(account), Delegate } as never, true).tx_blob));
    expect(await run(verifyTransaction(signedBy(a!.address, THIRD)))).toBe(true);
    expect(await run(verifyTransaction(signedBy(THIRD, a!.address)))).toBe(false);
  });

  // The prefixes of xrpld 3.5.0's HashPrefix.h: a signature made in one role must not pass in another.
  it.each([
    ["CounterpartySignature", "CPT\0", "CPM\0"],
    ["SponsorSignature", "SPN\0", "SPM\0"],
  ])("a %s must verify under its role's prefix, with a key or with Signers", async (field, single, multi) => {
    const outer = (await run(decode(a!.sign(tx(a!.address) as never).tx_blob))) as TxJson;
    const fields = oracle.encodeForSigning(outer).slice(8); // without its own prefix, STX\0
    const signed = (prefix: string, suffix = "") => ({ SigningPubKey: b!.publicKey, TxnSignature: sign(bytesToHex(new TextEncoder().encode(prefix)) + fields + suffix, b!.privateKey) });
    const signers = (prefix: string) => ({ Signers: [{ Signer: { Account: b!.address, ...signed(prefix, bytesToHex(decodeAccountID(b!.address))) } }] });
    const verifies = async (signature: object) => run(verifyTransaction(await run(encode({ ...outer, [field]: signature }))));
    expect([await verifies(signed(single)), await verifies(signers(multi))]).toEqual([true, true]);
    expect([await verifies(signed("STX\0")), await verifies(signers("SMT\0")), await verifies({ SigningPubKey: "" })]).toEqual([false, false, false]);
    // Refused once fixCleanup3_5_0 is enabled.
    expect(await verifies({ ...signers(multi), SigningPubKey: "" })).toBe(false);
  });

  describe("is false once the blob is tampered with or malformed", () => {
    const single = async () => (await run(decode(a!.sign(tx(a!.address) as never).tx_blob))) as TxJson;
    const multi = async () => {
      const t = tx(THIRD);
      return (await run(decode(multisign([a!, b!].map((w) => w.sign(t as never, true).tx_blob))))) as TxJson & { Signers: { Signer: Record<string, unknown> }[] };
    };

    it.each<[string, (j: TxJson) => TxJson]>([
      ["Amount", (j) => ({ ...j, Amount: "2" })],
      ["Destination", (j) => ({ ...j, Destination: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh" })],
      ["Fee", (j) => ({ ...j, Fee: "13" })],
      ["Sequence", (j) => ({ ...j, Sequence: 8 })],
      ["a Memo", (j) => ({ ...j, Memos: [{ Memo: { MemoData: "AB" } }] })],
      ["no signature at all", (j) => ({ ...j, SigningPubKey: "", TxnSignature: undefined })],
      ["an empty Signers list", (j) => ({ ...j, SigningPubKey: "", TxnSignature: undefined, Signers: [] })],
      ["SigningPubKey together with Signers", (j) => ({ ...j, Signers: [{ Signer: { Account: b!.address, SigningPubKey: b!.publicKey, TxnSignature: j.TxnSignature } }] })],
      ["an ed25519 key with a secp256k1 signature", (j) => ({ ...j, SigningPubKey: b!.publicKey })],
    ])("single-signed: %s", async (_, mutate) => {
      expect(await run(verifyTransaction(await run(encode(mutate(await single())))))).toBe(false);
    });

    it.each(["AB", ""])("multisigned: TxnSignature %j together with Signers", async (TxnSignature) => {
      expect(await run(verifyTransaction(await run(encode({ ...(await multi()), TxnSignature }))))).toBe(false);
    });

    // A multisignature covers neither: its signers sign an empty SigningPubKey, and BatchSigners are not signed.
    it.each([
      ["no SigningPubKey", { SigningPubKey: undefined }],
      ["BatchSigners on another type than Batch", { BatchSigners: [{ BatchSigner: { Account: THIRD, SigningPubKey: a!.publicKey, TxnSignature: "00" } }] }],
      ["Signers holding a Memo", { Signers: [{ Memo: { MemoData: "AB" } }] }],
    ])("multisigned: %s", async (_, change) => {
      expect(await run(verifyTransaction(await run(encode({ ...(await multi()), ...change }))))).toBe(false);
    });

    it.each<[string, (j: TxJson) => TxJson]>([
      ["an empty SigningPubKey but no Signers", (j) => ({ ...j, Signers: undefined })],
      ["Signers and a TxnSignature", (j) => ({ ...j, TxnSignature: "AB" })],
      ["Signers and a SigningPubKey", (j) => ({ ...j, SigningPubKey: a!.publicKey })],
      ["Signers holding a Memo", (j) => ({ ...j, Signers: [{ Memo: { MemoData: "AB" } }] })],
    ])("combineSigners refuses a blob with %s, which is not multisigned", async (_, change) => {
      const blob = await run(encode(change(await multi())));
      expect((await failure(combineSigners([blob]))).reason).toBe("bad_type");
    });

    // The Account signs the Batch; what is wrong is in what only the Batch check reads.
    it.each<[string, TxJson]>([
      ["it has no RawTransactions", {}],
      ["an inner transaction has no Account", { RawTransactions: [{ RawTransaction: { TransactionType: "Payment" } }] }],
      ["its BatchSigners hold a Memo", { RawTransactions: [{ RawTransaction: { Account: THIRD } }], BatchSigners: [{ Memo: { MemoData: "AB" } }] }],
    ])("a Batch is false, not an error, when %s", async (_, { BatchSigners, ...fields }) => {
      const unsigned = { TransactionType: "Batch", Account: a!.address, Flags: 0x00010000, Fee: "10", Sequence: 7, SigningPubKey: a!.publicKey, ...fields };
      const TxnSignature = sign(bytesToHex(await run(encodeForSigning(unsigned))), a!.privateKey);
      expect(await run(verifyTransaction(await run(encode({ ...unsigned, TxnSignature, BatchSigners }))))).toBe(false);
    });

    it("multisigned: one signature that does not match its key", async () => {
      const j = await multi();
      j.Signers[1]!.Signer.TxnSignature = j.Signers[0]!.Signer.TxnSignature;
      expect(await run(verifyTransaction(await run(encode(j))))).toBe(false);
    });

    it("multisigned: a signer key that is not 33 bytes", async () => {
      const j = await multi();
      j.Signers[0]!.Signer.SigningPubKey = String(j.Signers[0]!.Signer.SigningPubKey).slice(2);
      expect(await run(verifyTransaction(await run(encode(j))))).toBe(false);
    });
  });

  it("a Number field in the pre-large-scale encoding decodes to the signed value but does not verify", async () => {
    const unsigned = { TransactionType: "LoanSet", Account: a!.address, LoanBrokerID: "AB".repeat(32), PrincipalRequested: "1", Fee: "10", Sequence: 7, SigningPubKey: a!.publicKey };
    const blob = await run(encode({ ...unsigned, TxnSignature: sign(bytesToHex(await run(encodeForSigning(unsigned))), a!.privateKey) }));
    expect(await run(verifyTransaction(blob))).toBe(true);
    // 1 as 10^15 x 10^-15 instead of 10^18 x 10^-18: its re-encoding is the signed bytes, the submitted ones are not.
    const legacy = blob.replace("0DE0B6B3A7640000FFFFFFEE", "00038D7EA4C68000FFFFFFF1");
    expect(legacy).not.toBe(blob);
    expect((await run(decode(legacy))).PrincipalRequested).toBe("1");
    expect(await run(verifyTransaction(legacy))).toBe(false);
  });

  it("multisigned: 32 Signers (rippled's limit) combine and verify, 33 do neither", async () => {
    const t = tx(THIRD);
    const wallets = Array.from({ length: 33 }, (_, i) => XrplWallet.fromEntropy(new Uint8Array(16).fill(i + 1), { algorithm: ECDSA.ed25519 }));
    const blobs = wallets.map((w) => w.sign(t as never, true).tx_blob);
    expect(await run(verifyTransaction((await run(combineSigners(blobs.slice(0, 32)))).tx_blob))).toBe(true);
    expect(await run(verifyTransaction(multisign(blobs)))).toBe(false);
    expect((await failure(combineSigners(blobs))).reason).toBe("out_of_range");
  });
});

describe("publicKeyToAddress", () => {
  it.each([`04${"11".repeat(32)}`, "00".repeat(33), "11".repeat(32), `02${"00".repeat(32)}`, "zz", `ED${"FF".repeat(32)}`])("rejects %s", async (key) => {
    await expect(run(publicKeyToAddress(key))).rejects.toMatchObject({ _tag: "AddressError" });
  });
});
