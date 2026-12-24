import { Effect } from "effect";
import * as fc from "fast-check";
import * as oracle from "ripple-address-codec";
import { deriveAddress } from "ripple-keypairs";
import { describe, expect, it } from "vite-plus/test";
import {
  classicToXAddress,
  decodeAccountId,
  decodeSeed,
  deriveAccountId,
  encodeAccountId,
  encodeSeed,
  isValidClassicAddress,
  parseClassicAddress,
  publicKeyToAddress,
  xAddressToClassic,
} from "../src/effect/address.js";
import { bytesToHex, ed25519, secp256k1, sha512Half } from "../src/crypto.js";
import { base58CheckEncode, hexToBytes } from "../src/effect/crypto.js";

const run = Effect.runPromise;
const GENESIS_PUB = "0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020";
const GENESIS = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";

describe("W-A01 public key to address", () => {
  it("genesis", async () => {
    const id = await run(deriveAccountId(await run(hexToBytes(GENESIS_PUB))));
    expect(await run(encodeAccountId(id))).toBe(GENESIS);
  });
  // Keys from this library, not ripple-keypairs' deriveKeypair: 200 of those take seconds, a minute on a busy machine.
  it.each([
    ["ed25519", (key: Uint8Array) => `ED${bytesToHex(ed25519.getPublicKey(key))}`],
    ["secp256k1", (key: Uint8Array) => bytesToHex(secp256k1.getPublicKey(key))],
  ])("the address of any %s key is ripple-keypairs' address", async (_, publicKeyOf) => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), async (entropy) => {
        const publicKey = publicKeyOf(sha512Half(entropy));
        expect(await run(publicKeyToAddress(publicKey))).toBe(deriveAddress(publicKey));
      }),
      { numRuns: 200 },
    );
  });
  it("AccountID encoding matches ripple-address-codec", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), async (id) => {
        const address = await run(encodeAccountId(id));
        expect(address).toBe(oracle.encodeAccountID(id));
        expect(await run(decodeAccountId(address))).toEqual(id);
      }),
    );
  });
});

describe("W-A02 X-address", () => {
  it("fixed vectors", async () => {
    expect(await run(classicToXAddress({ address: GENESIS, tag: 12345, test: false }))).toBe("XVPcpSm47b1CZkf5AkKM9a84dQHe3mTAxgxfLw2qYoe7Boa");
    expect(await run(classicToXAddress({ address: GENESIS, tag: false, test: true }))).toBe("TVK3SYvMLZR6rEtLDZh3saYHaqFSeMpn3Dz7EsmQC63VUwh");
    expect(await run(xAddressToClassic("XVPcpSm47b1CZkf5AkKM9a84dQHe3mTAxgxfLw2qYoe7Boa"))).toEqual({ classicAddress: GENESIS, tag: 12345, test: false });
  });
  it("matches ripple-address-codec for any tag and network", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), fc.oneof(fc.constant(false as const), fc.nat({ max: 0xffffffff })), fc.boolean(), async (id, tag, test) => {
        const classic = oracle.encodeAccountID(id);
        const x = await run(classicToXAddress({ address: classic, tag, test }));
        expect(x).toBe(oracle.classicAddressToXAddress(classic, tag, test));
        expect(await run(xAddressToClassic(x))).toEqual({ classicAddress: classic, tag, test });
      }),
    );
  });
});

describe("X-address edge cases", () => {
  const xRaw = (prefix: number[], flag: number, tag: number[], reserved: number[]) =>
    run(base58CheckEncode(Uint8Array.of(...prefix, ...new Uint8Array(20).fill(7), flag, ...tag, ...reserved)));
  const MAIN = [0x05, 0x44];

  it.each([-1, 1.5, NaN, 2 ** 32])("classicToXAddress rejects tag %s as bad_tag", async (tag) => {
    expect((await run(Effect.flip(classicToXAddress({ address: GENESIS, tag, test: false })))).reason).toBe("bad_tag");
  });

  it.each([
    ["flag 1 with non-zero reserved bytes", MAIN, 1, [1, 0, 0, 0], [0, 0, 0, 1], "bad_tag"],
    ["flag 2", MAIN, 2, [0, 0, 0, 0], [0, 0, 0, 0], "bad_tag"],
    ["flag 0 with a tag", MAIN, 0, [1, 0, 0, 0], [0, 0, 0, 0], "bad_tag"],
    ["a foreign prefix", [0x00, 0x00], 0, [0, 0, 0, 0], [0, 0, 0, 0], "bad_version"],
  ])("xAddressToClassic rejects %s", async (_, prefix, flag, tag, reserved, reason) => {
    expect((await run(Effect.flip(xAddressToClassic(await xRaw(prefix, flag, tag, reserved))))).reason).toBe(reason);
  });

  it("xAddressToClassic rejects a 30-byte payload as bad_length", async () => {
    const short = await run(base58CheckEncode(Uint8Array.of(...MAIN, ...new Uint8Array(28))));
    expect((await run(Effect.flip(xAddressToClassic(short)))).reason).toBe("bad_length");
  });

  it("tag 0 and the maximum tag are real tags, distinct from no tag", async () => {
    const zero = await run(classicToXAddress({ address: GENESIS, tag: 0, test: false }));
    expect(zero).not.toBe(await run(classicToXAddress({ address: GENESIS, tag: false, test: false })));
    expect(await run(xAddressToClassic(zero))).toEqual({ classicAddress: GENESIS, tag: 0, test: false });
    const max = await run(classicToXAddress({ address: GENESIS, tag: 4294967295, test: false }));
    expect(await run(xAddressToClassic(max))).toEqual({ classicAddress: GENESIS, tag: 4294967295, test: false });
  });

  it("decodeAccountId refuses an X-address with a version error", async () => {
    const x = await run(classicToXAddress({ address: GENESIS, tag: 1, test: false }));
    expect((await run(Effect.flip(decodeAccountId(x)))).reason).toBe("bad_version");
  });
});

describe("W-A03 invalid addresses", () => {
  it.each([
    ["a 19-byte account with a valid checksum", Effect.runSync(base58CheckEncode(new Uint8Array(20)))],
    ["a 20-byte account under another version byte", Effect.runSync(base58CheckEncode(Uint8Array.of(1, ...new Uint8Array(20))))],
    ["a character missing", GENESIS.slice(0, -1)],
    ["character outside the alphabet", `${GENESIS.slice(0, -1)}0`],
    ["checksum mismatch", `${GENESIS.slice(0, -1)}${GENESIS.endsWith("h") ? "j" : "h"}`],
    ["a seed passed as an address", "snoPBrXtMeMyMHUVTgbuqAfg1SUTb"],
  ])("%s", async (_, address) => {
    expect(await run(isValidClassicAddress(address))).toBe(false);
    expect((await run(Effect.flip(parseClassicAddress(address))))._tag).toBe("AddressError");
  });

  it("parse returns a valid address unchanged", async () => {
    expect(await run(parseClassicAddress(GENESIS))).toBe(GENESIS);
  });
});

describe("seeds", () => {
  it("decodes both families and matches ripple-address-codec", async () => {
    expect((await run(decodeSeed("sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE"))).algorithm).toBe("ed25519");
    expect((await run(decodeSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb"))).algorithm).toBe("secp256k1");
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.constantFrom("ed25519" as const, "secp256k1" as const), async (entropy, algorithm) => {
        const seed = await run(encodeSeed(entropy, algorithm));
        expect(seed).toBe(oracle.encodeSeed(entropy, algorithm));
        expect(await run(decodeSeed(seed))).toEqual({ entropy, algorithm });
      }),
    );
  });
});
