import * as ed25519 from "./ed25519.js";
import { sha512Half } from "./hash.js";
import * as secp256k1 from "./secp256k1.js";

const ED25519_PREFIX = 0xed;

// rippled accepts only 33-byte keys: 02/03 (secp256k1, compressed) or ED (ed25519). The signed bytes are `data` itself
// (ed25519) or its SHA-512-Half (secp256k1).
export const verifySignature = (signature: Uint8Array, data: Uint8Array, publicKey: Uint8Array): boolean =>
  publicKey.length !== 33
    ? false
    : publicKey[0] === ED25519_PREFIX
      ? ed25519.verify(signature, data, publicKey.subarray(1))
      : publicKey[0] === 2 || publicKey[0] === 3
        ? secp256k1.verify(signature, sha512Half(data), publicKey)
        : false;
