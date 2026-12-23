# Architecture

Read the Layering sections before changing `packages/core/src/effect/*`, `packages/wallet/src/effect.ts`, `src/client.ts`, or the return type of a public entry. Requirements are in [requirements.md](requirements.md), the reasons for the stack in [tech.md](tech.md).

## Packages and data flow

| Package | Duty | Depends on |
| --- | --- | --- |
| `packages/core` (`xrp-dev`) | crypto, address, codec, client, auth, name, xahau, the `effect/*` adapters. Holds no keys beyond the raw functions the wallet builds on | `@noble/curves`, `@noble/hashes`, `effect` |
| `packages/wallet` | seeds, Secret Numbers, PRF derivation, signing, `signingRefusal`, the xrpl-connect passkey adapter. The only package that holds keys | `xrp-dev` |
| `packages/mcp` | one tool registry and a JSON-RPC handler (`initialize`, `ping`, `server/discover`, `tools/list`, `tools/call`); the stdio launcher is `bin/mcp.ts` | `xrp-dev` |
| `packages/x402` | a Hono gate for x402 v2 `exact` payments, and MPP beside it through an mppx route the caller passes | `hono` (optional peer); mppx is the caller's, never imported |
| `packages/mpp` | the MPP `xrpl` method's `charge` (draft-xrpl-charge-00) for mppx: challenge, verification against the ledger, settlement, and a client that builds the Payment for a caller's wallet to sign | `xrp-dev`, `mppx` (optional peer) |

The flow of a transaction crosses the key boundary once:

1. A tool or app builds `tx_json`; `autofill` (client) adds Fee, Sequence and LastLedgerSequence from a node. Nothing is signed.
2. The signer adds `SigningPubKey` and signs inside `xrp-dev/wallet`. The codec produces the bytes to sign, and the wallet signs them.
3. `submit` sends a signed blob; `PasskeyAdapter.signAndSubmit` sends it from the browser straight to a public node.

The MCP server takes part in step 1 only. The wallet refuses to sign the transaction types listed in `signingRefusal` (`packages/wallet/src/index.ts`); `PasskeyAdapter.sign` and `signAndSubmit` apply it.

A package reaches another through its public name (`xrp-dev/*`), never through its `src/`. `xrp-dev/passkey` imports only types from `xrpl` and `xrpl-connect`. `xrp-dev/auth` declares its own `LoginWallet` shape so that it needs no peer.

## Layering

### Plain implementation

`crypto`, `address`, `codec`, `auth`, `name` and `wallet` are plain TypeScript. A function returns its value or throws `CryptoError` / `AddressError` / `CodecError` / `WalletError`. Those are plain `Error`s with `_tag`, `reason` and an optional `cause` (`packages/core/src/errors.ts`, `packages/wallet/src/errors.ts`). None of them imports `effect`.

- Tests and scripts enforce this. `portability.test.ts` (P03, in core and in wallet) bundles each plain entry with `effect` left external and fails on an import of it (in the wallet, only `index.ts`; its `effect` and `passkey` entries use `effect` by design). `scripts/check-bundles.ts` bundles every `exports` entry minified for the browser, prints its size and gzip size, and fails when one outgrows its budget or when an entry in its `CURVE_FREE` list carries the secp256k1 curve.
- Only `crypto.subtle` is asynchronous: HKDF in the wallet's passkey path (`Wallet.fromPrf`, `entropyFromPrf` return Promises) and the HMAC of `auth`.
- Key material: the wallet zeroes in a `finally` every `Uint8Array` it allocates itself (key, entropy, PRF output, the hash digests it derives keys from), however the call ends (`packages/wallet/test/zeroing.test.ts` looks for copies that survive). Do not keep one longer. Not covered: BigInts and strings, buffers inside `@noble/curves` while it signs, and the entropy copies inside core's `decodeSeed` (`Wallet.fromSeed`).
- A `Wallet` does not expose its secrets through `toJSON()` or `toString()`; `destroy()` zeroes the private key and every later `sign` fails with reason `destroyed`.
- Hashing is synchronous, so signing, address derivation and transaction hashing need no Promise. Bytes are `Uint8Array`; hex is an upper-case string.

### Effect adapters

`packages/core/src/effect/{crypto,address,codec}.ts` and `packages/wallet/src/effect.ts` are thin adapters over the plain functions, published as `xrp-dev/effect/*`. `effect/secp256k1.ts` and `effect/ed25519.ts` are not entries of their own: `effect/crypto.ts` re-exports them as the `secp256k1` and `ed25519` namespaces.

- `lift(ErrorClass)(f)` makes `f` return `Effect<T, ErrorClass>`; `lift(A, B)` allows either; `liftAsync` is the Promise version; `liftTotal` is for a function that cannot fail. A throw of a listed class is a typed failure, and any other throw is a defect. The declared error type is therefore true, so do not widen it.
- Every adapter call is annotated `/* @__PURE__ */`, and so is the `lift(...)` factory call. Without it a bundler keeps a top-level call, and `client` then pulls in the curves.
- Behavior tests run against the adapters (the differential tests against ripple-binary-codec, xrpl.js, Wycheproof and RFC 8032 are written in Effect); `packages/core/test/public-api.test.ts` and `plain-contracts.test.ts` cover the plain functions.

### Where Effect is the implementation

- `packages/core/src/effect/client.ts` is the JSON-RPC and WebSocket client (timeouts, interruption, socket bookkeeping). `src/client.ts` wraps it with `Effect.runPromise` for the Promise API (`Client`, `{ signal, timeoutMs }`); `submitAndWait` exists only there, written as Promise code over the Promise `RpcClient` of `src/client.ts` (the Effect one in `effect/client.ts` has the same name).
- `toEffectClient` turns a Promise client or an Effect client into the Effect one; `PasskeyAdapter`, `xrp-dev/mcp` and the Effect `autofill` / `submit` accept either.
- `xrp-dev/passkey` and the MCP tools are written in Effect and use the `xrp-dev/effect/*` entries.
- The client defaults to a 10 second deadline (`timeoutMs`) and a 5 MiB response cap (`maxBodyBytes`), and an error inside a 200 response becomes a typed `ClientError`. `autofill` fills only missing fields, sets LastLedgerSequence to the current ledger + 20, and fails when the fee exceeds `maxFeeDrops` (default 100000 drops). The fee follows rippled's `calculateBaseFee` per transaction type (`feeCost` in `src/effect/client.ts`): look there again when an amendment adds a type. `LoanSet` and `LoanPay` are not covered, since their cost depends on ledger entries. It adds `NetworkID` from the caller's `networkId` above 1024, never from the node (NetworkID is the replay protection between networks), and fails with `bad_input` for Xahau's tables without one. `submit` accepts only signed blobs.

### Build and dist

Wallet, mcp, x402 and mpp are private sources that `packages/core/scripts/assemble.ts` copies into `packages/core/dist/` (`xrp-dev/wallet`, `xrp-dev/effect/wallet`, `xrp-dev/passkey`, `xrp-dev/mcp`, `xrp-dev/x402`, `xrp-dev/mpp/server`, `xrp-dev/mpp/client`). Tests and snippets reach `xrp-dev/*` through that `dist`, so an old or incomplete `dist` makes a run fail for a reason that is not the change.

- `bun run build` at the repo root builds all five and assembles them. `bun run build` inside `packages/core` rebuilds core and copies back the siblings that were built before.
- The test preload (`test/bun-setup.ts`) fails when a part is missing from `dist` and warns when `dist` is older than a package's `src`.
- To move a bundle size on purpose, run `bun scripts/check-bundles.ts --update`, then record the new sizes in `CHANGELOG.md`.

## Crypto and codec specification

The XRP Ledger protocol freezes these values; a change is a bug.

### Constants

| Name | Value | Use |
| --- | --- | --- |
| Base58 alphabet | `rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz` | XRPL-specific; Base58Check checksum is SHA-256 twice |
| AccountID version | `0x00` (starts with `r`) | address |
| Family Seed version | `0x21` (starts with `s`) | secp256k1 seed |
| Ed25519 Seed prefix | `0x01 0xE1 0x4B` (starts with `sEd`) | ed25519 seed |
| X-address prefix | mainnet `0x05 0x44`, testnet `0x04 0x93` | XLS-5d |
| Single-signing prefix | `0x53545800` (`STX\0`) | `encodeForSigning` |
| Multi-signing prefix | `0x534D5400` (`SMT\0`); the signer's AccountID is appended | `encodeForMultisigning` |
| Batch approval prefix | `0x42434800` (`BCH\0`); the signer's AccountID is appended | `encodeForSigningBatch` |
| Transaction ID prefix | `0x54584E00` (`TXN\0`) | `hashTransaction` |
| ed25519 public key | 33 bytes, `0xED` prepended | same length as a compressed secp256k1 key |

The account ID is `ripemd160(sha256(publicKey))`. `publicKeyToAddress` rejects anything that is not 33 bytes with an `0xED` prefix or a valid compressed secp256k1 point.

### Signing

- secp256k1 signs `sha512Half(STX\0 ‖ serialization)`: RFC 6979 deterministic nonce, low-S, DER, with no extra prehash. Verification also enforces rippled's bounds: a 32-byte digest, a DER signature of 8 to 72 bytes, low-S.
- ed25519 signs `STX\0 ‖ serialization` itself, not a hash (RFC 8032). Verification is strict (`zip215: false`): S < L, canonical point encodings, no small-order public keys.
- secp256k1 seed to key (ripple-keypairs' scalar search): the root private key is the first `sha512Half(seed ‖ seq)` (`seq` a 32-bit counter from 0) that is nonzero and below the curve order; the intermediate is searched the same way over `sha512Half(root compressed public key ‖ accountIndex(0) ‖ subseq)`; the private key is `(root + intermediate) mod n`. An ed25519 key is `sha512Half(entropy)`.
- Secret Numbers (XLS-12) use 16 bytes of entropy as 8 blocks of 2 bytes, each followed by a one-digit checksum. The default algorithm is secp256k1.
- A passkey's PRF output (32 bytes) goes through HKDF-SHA256 to 16 bytes of entropy (`Wallet.fromPrf`, `entropyFromPrf`). The default PRF input, HKDF salt and info are `xrp-dev/prf/v1` (`packages/wallet/src/prf.ts`). They are frozen per version: changing one changes every address derived from a passkey. An app with its own scheme passes `derivation` (`prfInput`, `salt`, `info`); a new scheme needs a pinned vector from an independent oracle.
- In multisigning, `SigningPubKey` is empty and the signature goes into `Signers`.
- The wallet signs the decoded transaction that `signingRefusal` checked, never the caller's object again: nested objects (a Batch's inner transactions) can change between two reads.
- A `Batch` is signed by its own `Account` like any transaction. The other accounts in it sign `BCH\0` ‖ Account ‖ Sequence or Ticket ‖ Flags ‖ count ‖ inner transaction IDs ‖ their own AccountID into `BatchSigners` (rippled's `serializeBatch`).

### Codec

- Definitions are committed (`definitions.json` from rippled's `server_definitions`, `definitions.xahau.json` for Xahau), updated by `packages/core/scripts/definitions.ts`; tests run offline. A regeneration also moves `XRPL_PROTOCOL.capturedOn` (`src/protocol.ts`, or `XAHAU_PROTOCOL.capturedOn` in `src/xahau.ts`) and the SHA-256 pinned by W-K12 (`docs/testing.md`, Fixed vectors).
- Fields are ordered ascending by (type code, field code). A field ID is 1 byte if both codes are below 16, 2 bytes if one is 16 or more, 3 bytes if both are.
- Variable-length prefix: 0 to 192 is 1 byte, 193 to 12,480 is 2 bytes, 12,481 to 918,744 is 3 bytes; anything longer is `bad_length`.
- XRP amount: 64 bits, leading bit 0, the next bit the sign, at most 10^17 drops.
- Issued-currency amount: leading bit 1, sign, 8-bit exponent (offset +97, range −96 to 80), 54-bit mantissa normalized to 10^15 to 10^16−1; zero is `0x8000000000000000`; then a 20-byte currency and a 20-byte issuer.
- MPT amount: 33 bytes. The first byte is `0x60` (positive, MPT flag), then an 8-byte value (0 to 2^63−1) and a 24-byte MPT issuance ID. In JSON it is `{ mpt_issuance_id, value }`.
- Number: 12 bytes, a signed 64-bit mantissa then a signed 32-bit exponent, both big-endian. The mantissa is normalized to 10^18 to 2^63−1 and an overflowing digit is rounded at the last digit. Zero is mantissa 0 with exponent −2^31. Normalization and formatting follow ripple-binary-codec step for step.
- Int32 is signed 32-bit big-endian and a number in JSON.
- An Issue for XRP is 20 zero bytes. An issued currency is a 20-byte currency and a 20-byte issuer. MPT is a 20-byte issuer, `00…01` (20 bytes) and a 4-byte sequence (little-endian); in JSON `{ mpt_issuance_id }`.
- A 3-character currency code sits at bytes 12 to 14 of the 20; a 40-digit hex is taken as is; `"XRP"` as an issued currency is an error.
- An unknown field or a type mismatch is `unknown_field` / `bad_type`, never dropped.
