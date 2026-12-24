import { describe, expect, it } from "vite-plus/test";
import { CodecError, decode, encode, encodeForMultisigning, encodeForSigning, hashTransaction, signerMatchesAccount, verifyTransaction } from "xrp-dev/codec";
import { XAHAU_DEFINITIONS } from "xrp-dev/xahau";
import { Wallet, WalletError, entropyFromPrf, entropyToSeed, toSecretNumbers } from "../src/index.js";

const SEED = "snoPBrXtMeMyMHUVTgbuqAfg1SUTb";
const GENESIS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const GENESIS_KEY = "0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020";
const OTHER = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const payment = (account: string) => ({ TransactionType: "Payment", Account: account, Destination: OTHER, Amount: "1", Fee: "10", Sequence: 1 });

const reasonOf = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(WalletError);
    return (e as WalletError).reason;
  }
  throw new Error("did not throw");
};

/** A transaction whose TransactionType getter answers `first` on the first read and `later` on every read after it. */
const changingType = (account: string, first: string, later: string) => {
  let reads = 0;
  return Object.defineProperty(payment(account), "TransactionType", { enumerable: true, get: () => (reads++ === 0 ? first : later) });
};

describe("plain Wallet: synchronous, throws WalletError", () => {
  it("a seed gives the known address and a signed payment that verifies", () => {
    const wallet = Wallet.fromSeed(SEED);
    expect(wallet.address).toBe(GENESIS);
    const { tx_blob, hash } = wallet.sign(payment(wallet.address));
    expect(verifyTransaction(tx_blob)).toBe(true);
    expect(signerMatchesAccount(tx_blob)).toBe(true);
    expect(hashTransaction(tx_blob)).toBe(hash);
    expect(decode(tx_blob).SigningPubKey).toBe(wallet.publicKey);
  });

  it.each(["secp256k1", "ed25519"] as const)("%s: entropy, seed and Secret Numbers lead to the same account", (algorithm) => {
    const entropy = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const direct = Wallet.fromEntropy(entropy, { algorithm }).address;
    expect(Wallet.fromSeed(entropyToSeed(entropy, algorithm)).address).toBe(direct);
    expect(Wallet.fromSecretNumbers(toSecretNumbers(entropy), { algorithm }).address).toBe(direct);
  });

  it.each(["", " ", ", ", "-\n"])("Secret Numbers joined by %j give the wallet of their entropy", (separator) => {
    const entropy = new Uint8Array(16).map((_, i) => i * 17);
    expect(Wallet.fromSecretNumbers(toSecretNumbers(entropy).join(separator)).address).toBe(Wallet.fromEntropy(entropy).address);
  });

  // bad_key has no input that reaches it: derived scalars are valid by construction.
  it.each([
    ["a seed with a wrong checksum", () => Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTc"), "bad_seed"],
    ["text that is not a seed", () => Wallet.fromSeed("not a seed"), "bad_seed"],
    ["15 bytes of entropy", () => Wallet.fromEntropy(new Uint8Array(15)), "bad_entropy"],
    ["17 bytes of entropy for Secret Numbers", () => toSecretNumbers(new Uint8Array(17)), "bad_entropy"],
    ["15 bytes of entropy for a seed", () => entropyToSeed(new Uint8Array(15)), "bad_entropy"],
    ["one group of Secret Numbers", () => Wallet.fromSecretNumbers("123456"), "bad_secret_numbers"],
    ["seven groups", () => Wallet.fromSecretNumbers("570521-598543-265488-209520-212450-201006-286214"), "bad_secret_numbers"],
    ["nine groups", () => Wallet.fromSecretNumbers("570521-598543-265488-209520-212450-201006-286214-581400-000000"), "bad_secret_numbers"],
    ["a non-digit group", () => Wallet.fromSecretNumbers(["570521", "598543", "265488", "209520", "212450", "201006", "286214", "58140x"]), "bad_secret_numbers"],
    ["a short group", () => Wallet.fromSecretNumbers(["570521", "598543", "265488", "209520", "212450", "201006", "286214", "58140"]), "bad_secret_numbers"],
    ["a group above 65535 whose check digit fits", () => Wallet.fromSecretNumbers(["700007", "598543", "265488", "209520", "212450", "201006", "286214", "581400"]), "bad_checksum"],
    ["49 digits", () => Wallet.fromSecretNumbers("5705215985432654882095202124502010062862145814000"), "bad_secret_numbers"],
  ] as const)("%s throws WalletError", (_, f, reason) => {
    expect(reasonOf(f)).toBe(reason);
  });

  it("single-sign refuses a transaction for another Account or without one", () => {
    const wallet = Wallet.fromSeed(SEED);
    expect(reasonOf(() => wallet.sign(payment(OTHER)))).toBe("bad_tx");
    const { Account: _drop, ...bare } = payment(wallet.address);
    expect(reasonOf(() => wallet.sign(bare))).toBe("bad_tx");
  });

  it.each([
    ["numeric SetRegularKey", { TransactionType: 5 }, {}],
    ["numeric SignerListSet", { TransactionType: 12 }, {}],
    ["numeric Batch without inner transactions", { TransactionType: 71 }, {}],
    ["numeric AccountSet disabling the master key", { TransactionType: 3, SetFlag: 4 }, {}],
    ["named SetRegularKey", { TransactionType: "SetRegularKey" }, {}],
    ["named SignerListSet", { TransactionType: "SignerListSet" }, {}],
    ["Batch with an empty list", { TransactionType: "Batch", RawTransactions: [] }, {}],
    ["named DelegateSet", { TransactionType: "DelegateSet" }, {}],
    ["named AccountSet disabling the master key", { TransactionType: "AccountSet", SetFlag: 4 }, {}],
    ["Xahau SetHook", { TransactionType: "SetHook" }, { definitions: XAHAU_DEFINITIONS }],
    ["a Xahau Import whose XPOP cannot be read", { TransactionType: "Import", Blob: "DEADBEEF" }, { definitions: XAHAU_DEFINITIONS }],
  ] as const)("refuses %s with the reason `refused`, single-sign and multisign", (_, extra, opts) => {
    const wallet = Wallet.fromSeed(SEED);
    expect(reasonOf(() => wallet.sign({ ...payment(wallet.address), ...extra }, opts))).toBe("refused");
    expect(reasonOf(() => wallet.sign({ ...payment(wallet.address), ...extra }, { ...opts, multisign: true }))).toBe("refused");
  });

  describe("Batch", () => {
    const wallet = Wallet.fromSeed(SEED);
    const other = Wallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE");
    const inner = (extra: Record<string, unknown> = {}) => ({ RawTransaction: { ...payment(GENESIS), Fee: "0", Flags: 0x40000000, SigningPubKey: "", ...extra } });
    const batch = (...RawTransactions: unknown[]) => ({ TransactionType: "Batch", Account: GENESIS, Fee: "40", Sequence: 1, Flags: 0x00010000, RawTransactions });

    it("is signed when every inner transaction could be signed alone", () => {
      const { tx_blob } = wallet.sign(batch(inner({ Sequence: 2 }), inner({ Sequence: 3 })));
      expect(verifyTransaction(tx_blob)).toBe(true);
      expect(decode(tx_blob).RawTransactions).toEqual([inner({ Sequence: 2 }), inner({ Sequence: 3 })]);
    });

    it.each([
      ["SetRegularKey", inner({ TransactionType: "SetRegularKey" })],
      ["SetRegularKey by its number", inner({ TransactionType: 5 })],
      ["SignerListSet", inner({ TransactionType: "SignerListSet" })],
      ["DelegateSet", inner({ TransactionType: "DelegateSet" })],
      ["an AccountSet disabling the master key", inner({ TransactionType: "AccountSet", SetFlag: 4 })],
      ["another Batch", inner({ TransactionType: "Batch", RawTransactions: [inner()] })],
      ["an entry that is not a RawTransaction", { Memo: { MemoData: "AB" } }],
    ])("holding %s is refused, however it is signed", (_, bad) => {
      const tx = batch(inner({ Sequence: 2 }), bad);
      expect(reasonOf(() => wallet.sign(tx))).toBe("refused");
      expect(reasonOf(() => other.sign(tx, { multisign: true }))).toBe("refused");
      expect(reasonOf(() => other.signBatch(batch(inner({ Account: other.address }), bad)))).toBe("refused");
    });

    it("never signs an inner transaction it did not check, whenever a getter changes its answer", () => {
      const signedTypes = [1, 2, 3, 4, 5, 6].map((honestReads) => {
        let reads = 0;
        const changing = inner({ Sequence: 2 });
        Object.defineProperty(changing.RawTransaction, "TransactionType", { enumerable: true, get: () => (reads++ < honestReads ? "Payment" : "SetRegularKey") });
        try {
          const [first] = decode(wallet.sign(batch(changing, inner({ Sequence: 3 }))).tx_blob).RawTransactions as ReturnType<typeof inner>[];
          return first!.RawTransaction.TransactionType;
        } catch (e) {
          return (e as WalletError).reason;
        }
      });
      expect(signedTypes).toContain("Payment");
      expect(signedTypes).not.toContain("SetRegularKey");
    });

    it("of two accounts verifies only with the other account's approval, given before or after its own Account signs", () => {
      const tx = batch(inner({ Sequence: 2 }), inner({ Account: other.address, Destination: GENESIS }));
      const alone = wallet.sign(tx).tx_blob;
      expect(verifyTransaction(alone)).toBe(false);
      const { tx_blob } = wallet.sign(other.signBatch(tx));
      expect(verifyTransaction(tx_blob)).toBe(true);
      expect(encode(other.signBatch(decode(alone)))).toBe(tx_blob);
      // An approval of one Batch is none of another.
      const { BatchSigners } = other.signBatch(tx);
      expect(verifyTransaction(wallet.sign({ ...tx, Sequence: 9, BatchSigners }).tx_blob)).toBe(false);
    });

    it("does not verify with an approval more than it needs, nor with one under another account's name", () => {
      const tx = batch(inner({ Sequence: 2 }), inner({ Account: other.address }));
      const { BatchSigners } = other.signBatch(tx) as { BatchSigners: [{ BatchSigner: object }] };
      const misnamed = { BatchSigner: { ...BatchSigners[0].BatchSigner, Account: Wallet.fromEntropy(new Uint8Array(16).fill(3)).address } };
      expect(verifyTransaction(wallet.sign({ ...tx, BatchSigners }).tx_blob)).toBe(true);
      expect(verifyTransaction(wallet.sign({ ...tx, BatchSigners: [...BatchSigners, misnamed] }).tx_blob), "one more").toBe(false);
      expect(verifyTransaction(wallet.sign({ ...tx, BatchSigners: [misnamed] }).tx_blob), "misnamed").toBe(false);
    });

    it("verifies with 8 inner transactions, rippled's limit, and not with 9", () => {
      const eight = [2, 3, 4, 5, 6, 7, 8, 9].map((Sequence) => inner({ Sequence }));
      expect(verifyTransaction(wallet.sign(batch(...eight)).tx_blob)).toBe(true);
      expect(verifyTransaction(wallet.sign(batch(...eight, inner({ Sequence: 10 }))).tx_blob)).toBe(false);
    });

    it("signBatch drops an entry of an account the Batch does not need", () => {
      const third = Wallet.fromEntropy(new Uint8Array(16).fill(3));
      const fourth = Wallet.fromEntropy(new Uint8Array(16).fill(4));
      const stray = { BatchSigner: { Account: fourth.address, SigningPubKey: fourth.publicKey, TxnSignature: "AB" } };
      const tx = { ...batch(inner({ Account: other.address }), inner({ Account: third.address })), BatchSigners: [stray] };
      const signers = other.signBatch(tx).BatchSigners as { BatchSigner: { Account: string } }[];
      expect(signers.map((s) => s.BatchSigner.Account)).toEqual([other.address]);
    });

    it("signBatch throws for a Batch whose Sequence is still to be filled in, which would void the approval", () => {
      const { Sequence: _drop, ...unfilled } = batch(inner({ Account: other.address }), inner({ Sequence: 2 }));
      expect(() => other.signBatch(unfilled)).toThrow(CodecError);
    });

    it("signBatch refuses a Batch that needs no approval of this wallet, and any other transaction", () => {
      expect(reasonOf(() => wallet.signBatch(batch(inner(), inner({ Sequence: 2 }))))).toBe("bad_tx");
      expect(reasonOf(() => other.signBatch(batch(inner(), inner({ Sequence: 2 }))))).toBe("bad_tx");
      const third = Wallet.fromEntropy(new Uint8Array(16).fill(3));
      expect(reasonOf(() => third.signBatch(batch(inner(), inner({ Account: other.address }))))).toBe("bad_tx");
      expect(reasonOf(() => wallet.signBatch(payment(GENESIS)))).toBe("bad_tx");
    });
  });

  it("signs an AccountSet that sets a flag other than asfDisableMaster", () => {
    const wallet = Wallet.fromSeed(SEED);
    expect(verifyTransaction(wallet.sign({ ...payment(wallet.address), TransactionType: "AccountSet", SetFlag: 8 }).tx_blob)).toBe(true);
  });

  it("a TransactionType read as Payment first is signed as a Payment, whatever later reads say", () => {
    const wallet = Wallet.fromSeed(SEED);
    expect(decode(wallet.sign(changingType(wallet.address, "Payment", "SetRegularKey")).tx_blob).TransactionType).toBe("Payment");
  });

  it("a TransactionType read as SetRegularKey first is refused, whatever later reads say", () => {
    const wallet = Wallet.fromSeed(SEED);
    expect(reasonOf(() => wallet.sign(changingType(wallet.address, "SetRegularKey", "Payment")))).toBe("refused");
  });

  it("signs another Account's transaction as its Delegate, and not its own when another account is the Delegate", () => {
    const wallet = Wallet.fromSeed(SEED);
    const Account = "rLNaPoKeeBjZe2qs6x52yVPZpZ8td4dc6w";
    const { tx_blob } = wallet.sign({ ...payment(Account), Delegate: wallet.address });
    expect(verifyTransaction(tx_blob)).toBe(true);
    expect(decode(tx_blob)).toMatchObject({ Account, Delegate: wallet.address, SigningPubKey: wallet.publicKey });
    expect(reasonOf(() => wallet.sign({ ...payment(wallet.address), Delegate: OTHER }))).toBe("bad_tx");
  });

  it("multisign signs for another Account and adds this wallet's entry to Signers; the result is not signed again", () => {
    const wallet = Wallet.fromSeed(SEED);
    const { tx_blob } = wallet.sign({ ...payment(OTHER), Fee: "20" }, { multisign: true });
    expect(verifyTransaction(tx_blob)).toBe(true);
    const signers = decode(tx_blob).Signers as { Signer: { Account: string } }[];
    expect(signers.map((s) => s.Signer.Account)).toEqual([wallet.address]);
    expect(reasonOf(() => wallet.sign(decode(tx_blob), { multisign: true }))).toBe("bad_tx");
    expect(reasonOf(() => wallet.sign({ ...payment(OTHER), Signers: [] }, { multisign: true }))).toBe("bad_tx");
    expect(reasonOf(() => wallet.sign({ ...decode(tx_blob), Account: wallet.address }))).toBe("bad_tx");
  });

  const signingTx = { ...payment(GENESIS), SigningPubKey: GENESIS_KEY };
  it.each([
    ["single-signing data", encodeForSigning(signingTx)],
    ["multisigning data", encodeForMultisigning(signingTx, GENESIS)],
    ["bytes behind another hash prefix", new TextEncoder().encode("SMT\0 and then data")],
    ["nothing but a prefix, of the first and last letters", new TextEncoder().encode("AZA\0")],
  ])("signMessage refuses %s with bad_message", (_, data) => {
    expect(reasonOf(() => Wallet.fromSeed(SEED).signMessage(data))).toBe("bad_message");
  });

  it.each([
    ["text that starts like a prefix but has no zero byte", new TextEncoder().encode("STX sign-in nonce")],
    ["lower-case letters before a zero byte", new TextEncoder().encode("stx\0 nonce")],
    ["bytes below `A` before a zero byte", Uint8Array.of(1, 2, 3, 0, 4)],
  ])("signMessage signs %s", (_, data) => {
    expect(Wallet.fromSeed(SEED).signMessage(data)).toMatch(/^[0-9A-F]+$/);
  });
});

describe("plain Wallet: the passkey path is the only asynchronous one", () => {
  it.each([
    ["fromPrf with 31 bytes", () => Wallet.fromPrf(new Uint8Array(31))],
    ["entropyFromPrf with no bytes", () => entropyFromPrf(new Uint8Array(0))],
  ])("%s rejects with bad_prf", async (_, f) => {
    const e = await f().then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(WalletError);
    expect((e as WalletError).reason).toBe("bad_prf");
  });
});
