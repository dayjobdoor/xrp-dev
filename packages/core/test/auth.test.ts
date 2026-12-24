import { sign as keypairSign } from "ripple-keypairs";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { Wallet as XrplWallet, multisign } from "xrpl";
import {
  CHALLENGE_TTL_MS,
  createChallenge,
  isFreshChallenge,
  login,
  loginMessage,
  LoginError,
  loginProofTx,
  verifyLogin,
  verifyMessage,
  verifyProofTx,
} from "../src/auth.js";
import { decode, encode, verifyTransaction } from "../src/codec.js";

const SECRET = "test-secret";
const APP = "TEST APP";
const ORIGIN = "https://app.example";
const hex = (text: string) => Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, "0")).join("");
const scope = (challenge: string, name?: string) => ({ app: APP, origin: ORIGIN, challenge, ...(name !== undefined && { name }) });

describe("challenge", () => {
  const now = 1_700_000_000_000;
  const opts = { app: APP, origin: ORIGIN, now };

  it("a fresh challenge passes; 5 min + 1 ms later it does not", async () => {
    const c = await createChallenge(SECRET, opts);
    expect(await isFreshChallenge(SECRET, c, { ...opts, now: now + CHALLENGE_TTL_MS })).toBe(true);
    expect(await isFreshChallenge(SECRET, c, { ...opts, now: now + CHALLENGE_TTL_MS + 1 })).toBe(false);
  });

  it("rejects a tampered MAC, nonce or time, another app, origin or secret, and a challenge from the future", async () => {
    const c = await createChallenge(SECRET, opts);
    const [issuedAt, nonce, mac] = c.split(".") as [string, string, string];
    const flip = (h: string) => `${h.slice(0, -1)}${h.endsWith("0") ? "1" : "0"}`;
    expect(await isFreshChallenge(SECRET, `${issuedAt}.${nonce}.${flip(mac)}`, opts)).toBe(false);
    expect(await isFreshChallenge(SECRET, `${issuedAt}.${flip(nonce)}.${mac}`, opts)).toBe(false);
    expect(await isFreshChallenge(SECRET, `${Number(issuedAt) + 1}.${nonce}.${mac}`, opts)).toBe(false);
    // The same bytes written otherwise: a server that records spent challenges by their text must not see a new one.
    expect(await isFreshChallenge(SECRET, `${issuedAt}.${nonce}.${mac.toLowerCase()}`, opts)).toBe(false);
    expect(await isFreshChallenge(SECRET, `${c}.00`, opts)).toBe(false);
    expect(await isFreshChallenge(SECRET, c, { ...opts, app: "OTHER APP" })).toBe(false);
    expect(await isFreshChallenge(SECRET, c, { ...opts, origin: "https://evil.example" })).toBe(false);
    expect(await isFreshChallenge("other-secret", c, opts)).toBe(false);
    expect(await isFreshChallenge(SECRET, c, { ...opts, now: now - 1 })).toBe(false);
  });

  it("a challenge that expires while its MAC is checked is not fresh", async () => {
    const c = await createChallenge(SECRET, opts);
    const issuedAt = Number(c.split(".")[0]);
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(issuedAt + CHALLENGE_TTL_MS).mockReturnValue(issuedAt + CHALLENGE_TTL_MS + 1);
    onTestFinished(() => now.mockRestore());
    expect(await isFreshChallenge(SECRET, c, { app: opts.app, origin: opts.origin })).toBe(false);
  });

  it("two challenges issued in the same millisecond differ, and carry a 128-bit nonce", async () => {
    const [a, b] = [await createChallenge(SECRET, opts), await createChallenge(SECRET, opts)];
    expect(a).not.toBe(b);
    expect(a.split(".")[1]).toMatch(/^[0-9A-F]{32}$/);
  });

  it("refuses a challenge with two parts instead of three", async () => {
    const old = `${now}.${"ab".repeat(32)}`;
    expect(await isFreshChallenge(SECRET, old, opts)).toBe(false);
  });

  it("needs an origin", async () => {
    await expect(createChallenge(SECRET, { app: APP } as never)).rejects.toThrow(TypeError);
    await expect(createChallenge(SECRET, { app: APP, origin: "" })).rejects.toThrow(TypeError);
  });
});

describe("loginMessage", () => {
  it("names the app, the origin and, when given, the name", () => {
    expect(loginMessage(scope("c"))).toBe(`${APP} login\nOrigin: ${ORIGIN}\nChallenge: c`);
    expect(loginMessage(scope("c", "dave"))).toBe(`${APP} login\nOrigin: ${ORIGIN}\nName: dave\nChallenge: c`);
  });
});

describe("verifyMessage", () => {
  const seeds = { secp256k1: "snoPBrXtMeMyMHUVTgbuqAfg1SUTb", ed25519: "sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE" };

  for (const [algorithm, seed] of Object.entries(seeds)) {
    it(`${algorithm}: returns the address, and undefined for a flipped byte`, async () => {
      const wallet = XrplWallet.fromSeed(seed);
      const message = loginMessage(scope("1.abc"));
      const signature = keypairSign(hex(message), wallet.privateKey);
      expect(verifyMessage({ message, signature, publicKey: wallet.publicKey })).toBe(wallet.address);
      const flipped = `${signature.slice(0, 10)}${signature[10] === "0" ? "1" : "0"}${signature.slice(11)}`;
      expect(verifyMessage({ message, signature: flipped, publicKey: wallet.publicKey })).toBeUndefined();
      expect(verifyMessage({ message: `${message}x`, signature, publicKey: wallet.publicKey })).toBeUndefined();
    });
  }
});

describe("loginProofTx", () => {
  // xrpl-connect's XamanAdapter.sign() throws below 32570 and sends `multisign: true` for an empty SigningPubKey
  it("meets Xaman's sign() contract: absolute LastLedgerSequence, SigningPubKey left to the wallet", () => {
    const tx = loginProofTx({ ...scope("1.abc"), account: "rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY" });
    expect(tx.LastLedgerSequence).toBeGreaterThanOrEqual(32570);
    expect(tx.LastLedgerSequence).toBeLessThanOrEqual(4294967295);
    expect(tx).not.toHaveProperty("SigningPubKey");
  });
});

describe("verifyProofTx", () => {
  const wallet = XrplWallet.fromSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE");
  const proof = (challenge: string, over: Record<string, unknown> = {}, name?: string) => ({
    ...loginProofTx({ ...scope(challenge, name), account: wallet.address }),
    ...over,
  });

  it("returns the address of a master-key signature over the proof", async () => {
    const { tx_blob } = wallet.sign(proof("1.abc") as never);
    expect(verifyProofTx(tx_blob, scope("1.abc"))).toBe(wallet.address);
  });

  it("refuses another challenge, app, origin or name, Sequence 1, a nonzero Fee, and another TransactionType", async () => {
    const { tx_blob } = wallet.sign(proof("1.abc") as never);
    expect(verifyProofTx(tx_blob, scope("1.xyz"))).toBeUndefined();
    expect(verifyProofTx(tx_blob, { ...scope("1.abc"), app: "OTHER" })).toBeUndefined();
    expect(verifyProofTx(tx_blob, { ...scope("1.abc"), origin: "https://evil.example" })).toBeUndefined();
    expect(verifyProofTx(tx_blob, scope("1.abc", "dave"))).toBeUndefined();
    expect(verifyProofTx(wallet.sign(proof("1.abc", {}, "dave") as never).tx_blob, scope("1.abc"))).toBeUndefined();
    expect(verifyProofTx(wallet.sign(proof("1.abc", { Sequence: 1 }) as never).tx_blob, scope("1.abc"))).toBeUndefined();
    expect(verifyProofTx(wallet.sign(proof("1.abc", { Fee: "10" }) as never).tx_blob, scope("1.abc"))).toBeUndefined();
    const payment = { TransactionType: "Payment", Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1" };
    expect(verifyProofTx(wallet.sign(proof("1.abc", payment) as never).tx_blob, scope("1.abc"))).toBeUndefined();
  });

  it("refuses a blob signed by a regular key", async () => {
    const regular = XrplWallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb");
    const { tx_blob } = new XrplWallet(regular.publicKey, regular.privateKey, { masterAddress: wallet.address }).sign(proof("1.abc") as never);
    expect(verifyProofTx(tx_blob, scope("1.abc"))).toBeUndefined();
  });

  it("refuses garbage", async () => {
    expect(verifyProofTx("zz", scope("1.abc"))).toBeUndefined();
  });

  it("refuses a proof whose signature does not verify", () => {
    const tx = decode(wallet.sign(proof("1.abc") as never).tx_blob);
    const signature = String(tx.TxnSignature);
    const forged = encode({ ...tx, TxnSignature: `${signature.slice(0, -2)}${signature.endsWith("00") ? "01" : "00"}` });
    expect(verifyProofTx(forged, scope("1.abc"))).toBeUndefined();
  });

  it("refuses a signed AccountSet without the login memo", () => {
    const { Memos: _, ...memoless } = proof("1.abc");
    expect(verifyProofTx(wallet.sign(memoless as never).tx_blob, scope("1.abc"))).toBeUndefined();
  });

  it("refuses a multisigned blob even when the proof is otherwise valid and every Signer signed it", () => {
    const other = XrplWallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb");
    const multi = proof("1.abc", { Account: "rLNaPoKeeBjZe2qs6x52yVPZpZ8td4dc6w" });
    const blob = multisign([wallet, other].map((w) => w.sign(multi as never, true).tx_blob));
    expect(verifyTransaction(blob)).toBe(true);
    expect(verifyProofTx(blob, scope("1.abc"))).toBeUndefined();
  });
});

describe("verifyLogin", () => {
  const wallet = XrplWallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb");
  const signed = async (name?: string) => {
    const challenge = await createChallenge(SECRET, { app: APP, origin: ORIGIN });
    const signature = keypairSign(hex(loginMessage(scope(challenge, name))), wallet.privateKey);
    return { app: APP, origin: ORIGIN, challenge, signature, publicKey: wallet.publicKey, ...(name !== undefined && { name }) };
  };

  it("maps each failure to its code", async () => {
    const good = await signed();
    expect(await verifyLogin(SECRET, good)).toEqual({ address: wallet.address });
    const { signature: _, ...unsigned } = good;
    expect(await verifyLogin(SECRET, unsigned as never)).toEqual({ code: "invalid_request" });
    const { publicKey: _key, ...keyless } = good;
    expect(await verifyLogin(SECRET, keyless as never)).toEqual({ code: "invalid_request" });
    expect(await verifyLogin(SECRET, { ...good, challenge: "1.00" })).toEqual({ code: "challenge_invalid" });
    expect(await verifyLogin(SECRET, { ...good, challenge: 7 as never })).toEqual({ code: "challenge_invalid" });
    expect(await verifyLogin(SECRET, { ...good, signature: "00" })).toEqual({ code: "signature_invalid" });
  });

  it("accepts a proof transaction", async () => {
    const { challenge } = await signed();
    const { tx_blob } = wallet.sign(loginProofTx({ ...scope(challenge), account: wallet.address }) as never);
    expect(await verifyLogin(SECRET, { app: APP, origin: ORIGIN, challenge, proof: tx_blob })).toEqual({ address: wallet.address });
  });

  it("fails with challenge_invalid for another origin or app, and with signature_invalid for another signed origin", async () => {
    const good = await signed();
    expect(await verifyLogin(SECRET, { ...good, origin: "https://evil.example" })).toEqual({ code: "challenge_invalid" });
    expect(await verifyLogin(SECRET, { ...good, app: "OTHER APP" })).toEqual({ code: "challenge_invalid" });
    const challenge = await createChallenge(SECRET, { app: APP, origin: ORIGIN });
    const signature = keypairSign(hex(loginMessage({ ...scope(challenge), origin: "https://evil.example" })), wallet.privateKey);
    expect(await verifyLogin(SECRET, { app: APP, origin: ORIGIN, challenge, signature, publicKey: wallet.publicKey })).toEqual({ code: "signature_invalid" });
  });

  it("ignores a `now` smuggled in with the request body", async () => {
    const good = await signed();
    const issuedAt = Number(good.challenge.split(".")[0]);
    const now = vi.spyOn(Date, "now").mockReturnValue(issuedAt + 6 * 60_000);
    onTestFinished(() => now.mockRestore());
    expect(await verifyLogin(SECRET, { ...good, now: issuedAt + 1 } as typeof good)).toEqual({ code: "challenge_invalid" });
  });

  it("binds the name: the signature of one name does not carry another", async () => {
    const good = await signed("dave");
    expect(await verifyLogin(SECRET, good)).toEqual({ address: wallet.address });
    expect(await verifyLogin(SECRET, { ...good, name: "mallory" })).toEqual({ code: "signature_invalid" });
    const { name: _, ...nameless } = good;
    expect(await verifyLogin(SECRET, nameless)).toEqual({ code: "signature_invalid" });
  });

  it("rejects oversized proof, signature, publicKey and name before any crypto", async () => {
    const good = await signed();
    const long = (n: number) => "0".repeat(n);
    expect(await verifyLogin(SECRET, { ...good, signature: long(161) })).toEqual({ code: "invalid_request" });
    expect(await verifyLogin(SECRET, { ...good, publicKey: long(67) })).toEqual({ code: "invalid_request" });
    expect(await verifyLogin(SECRET, { ...good, name: "a".repeat(129) })).toEqual({ code: "invalid_request" });
    expect(await verifyLogin(SECRET, { app: APP, origin: ORIGIN, challenge: good.challenge, proof: long(4097) })).toEqual({ code: "invalid_request" });
  });

  describe("consumeChallenge", () => {
    it("without the hook a signed login replays within the TTL", async () => {
      const good = await signed();
      expect(await verifyLogin(SECRET, good)).toEqual({ address: wallet.address });
      expect(await verifyLogin(SECRET, good)).toEqual({ address: wallet.address });
    });

    it("a second use answers challenge_used (sync or async hook), with the nonce and expiry", async () => {
      const good = await signed();
      const seen = new Map<string, number>();
      const consumeChallenge = async (nonce: string, expiresAtMs: number) => !seen.has(nonce) && (seen.set(nonce, expiresAtMs), true);
      expect(await verifyLogin(SECRET, { ...good, consumeChallenge })).toEqual({ address: wallet.address });
      expect(await verifyLogin(SECRET, { ...good, consumeChallenge })).toEqual({ code: "challenge_used" });
      const [nonce, expiresAt] = [...seen][0]!;
      expect(nonce).toBe(good.challenge.split(".")[1]);
      expect(expiresAt).toBeGreaterThan(Date.now());
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + CHALLENGE_TTL_MS);
      expect(await verifyLogin(SECRET, { ...(await signed()), consumeChallenge: () => false })).toEqual({ code: "challenge_used" });
    });

    it("a challenge that expires while the hook runs answers challenge_invalid, so a hook that drops expired nonces cannot accept it again", async () => {
      const good = await signed();
      const consumeChallenge = (_nonce: string, expiresAtMs: number) => {
        const now = vi.spyOn(Date, "now").mockReturnValue(expiresAtMs + 1);
        onTestFinished(() => now.mockRestore());
        return true;
      };
      expect(await verifyLogin(SECRET, { ...good, consumeChallenge })).toEqual({ code: "challenge_invalid" });
    });

    it("is not asked about a bad challenge or a bad signature, so unsigned requests cannot spend a challenge", async () => {
      const good = await signed();
      const calls: string[] = [];
      const consumeChallenge = (nonce: string) => (calls.push(nonce), true);
      await verifyLogin(SECRET, { ...good, signature: "00", consumeChallenge });
      await verifyLogin(SECRET, { ...good, challenge: "1.00", consumeChallenge });
      await verifyLogin(SECRET, { ...good, origin: "https://evil.example", consumeChallenge });
      expect(calls).toEqual([]);
    });
  });
});

describe("login (browser)", () => {
  const wallet = XrplWallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb");
  const adapter = {
    capabilities: { signMessage: true },
    signMessage: async (message: string) => ({ signature: keypairSign(hex(message), wallet.privateKey), publicKey: wallet.publicKey }),
  };
  const server = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/auth/challenge")) return Response.json({ challenge: await createChallenge(SECRET, { app: APP, origin: ORIGIN }) });
    const body = JSON.parse(String(init?.body));
    const verified = await verifyLogin(SECRET, { app: APP, origin: ORIGIN, ...body });
    return "code" in verified ? Response.json({ code: verified.code, message: verified.code }, { status: 401 }) : Response.json({ ...verified, ...(body.name !== undefined && { name: body.name }) });
  };

  it("signs a message naming the origin and the name, which the server accepts", async () => {
    const signed: string[] = [];
    const spy = { ...adapter, signMessage: async (m: string) => (signed.push(m), adapter.signMessage(m)) };
    const result = await login(spy as never, { app: APP, origin: ORIGIN, name: "dave", fetch: server as never });
    expect(result).toEqual({ address: wallet.address, name: "dave" });
    expect(signed[0]).toMatch(new RegExp(`^${APP} login\\nOrigin: ${ORIGIN}\\nName: dave\\nChallenge: `));
  });

  it("a wallet that cannot sign messages signs the proof transaction, which the server accepts; no account or no blob rejects", async () => {
    const proofWallet = (getAccount: () => Promise<{ address: string } | null>, sign: (tx: object) => Promise<{ tx_blob?: string }>) => ({ capabilities: { signMessage: false }, getAccount, sign, signMessage: async () => { throw new Error("must not be called"); } });
    const signs = async (tx: object) => wallet.sign(tx as never);
    expect(await login(proofWallet(async () => ({ address: wallet.address }), signs) as never, { app: APP, origin: ORIGIN, fetch: server as never })).toEqual({ address: wallet.address });
    await expect(login(proofWallet(async () => null, signs) as never, { app: APP, origin: ORIGIN, fetch: server as never })).rejects.toThrow("not connected");
    await expect(login(proofWallet(async () => ({ address: wallet.address }), async () => ({})) as never, { app: APP, origin: ORIGIN, fetch: server as never })).rejects.toThrow("did not return a signed transaction");
  });

  it("by default posts to this site's /api/auth with the global fetch, for the page's own origin", async () => {
    const urls: string[] = [];
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (urls.push(url), server(url, init)));
    onTestFinished(() => void vi.unstubAllGlobals());
    expect(await login(adapter as never, { app: APP })).toEqual({ address: wallet.address });
    expect(urls).toEqual(["/api/auth/challenge", "/api/auth/login"]);
  });

  it("without an origin outside a browser rejects before the wallet is asked", async () => {
    let asked = false;
    const spy = { ...adapter, signMessage: async (m: string) => ((asked = true), adapter.signMessage(m)) };
    await expect(login(spy as never, { app: APP, fetch: server as never })).rejects.toThrow(/origin is required/);
    expect(asked).toBe(false);
  });

  it("rejects a login answer that names no address", async () => {
    const noAddress = (async (url: string, init?: RequestInit) => (url.endsWith("/api/auth/login") ? Response.json({}) : server(url, init))) as never;
    await expect(login(adapter as never, { app: APP, origin: ORIGIN, fetch: noAddress })).rejects.toMatchObject({ name: "LoginError", status: 200 });
  });

  it("a page claiming another origin is refused", async () => {
    await expect(login(adapter as never, { app: APP, origin: "https://evil.example", fetch: server as never })).rejects.toMatchObject({ status: 401, code: "signature_invalid" });
  });

  it("never signs a challenge the server did not send, and reports a JSON null as a LoginError", async () => {
    let signed = false;
    const spy = { ...adapter, signMessage: async (m: string) => ((signed = true), adapter.signMessage(m)) };
    const answer = (status: number, json: unknown) => (async () => Response.json(json, { status })) as never;
    await expect(login(spy as never, { app: APP, origin: ORIGIN, fetch: answer(200, {}) })).rejects.toBeInstanceOf(LoginError);
    await expect(login(spy as never, { app: APP, origin: ORIGIN, fetch: answer(200, { challenge: 7 }) })).rejects.toBeInstanceOf(LoginError);
    await expect(login(spy as never, { app: APP, origin: ORIGIN, fetch: answer(200, null) })).rejects.toBeInstanceOf(LoginError);
    await expect(login(spy as never, { app: APP, origin: ORIGIN, fetch: answer(500, null) })).rejects.toMatchObject({ name: "LoginError", status: 500, message: "HTTP 500" });
    expect(signed).toBe(false);
  });
});
