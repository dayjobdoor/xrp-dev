# Testing

Which test proves which requirement, and the fixed vectors and oracles the tests rest on. Requirements are in [requirements.md](requirements.md). A test ID appears in the `describe` or `it` title of the file named here.

## Layers and runtimes

| Layer | Proves | Files | Run |
| --- | --- | --- | --- |
| P | portability: no Node traces in a bundle, plain entries load no `effect`, the same results on workerd | `packages/{core,wallet,mcp,x402,mpp}/test/portability.test.ts` (runners in `portability/runner.ts`, and x402's `runner-mpp.ts`; the bundling helper `packages/core/test/bundle.ts` is shared by all five, the workerd helper `packages/core/test/workerd.ts` by core, wallet, x402 and mpp) | `vp test` and `bun test` |
| W | library behavior: fixed vectors, differential tests against xrpl.js's libraries, property tests | `packages/core/test`, `packages/wallet/test/wallet.test.ts`, `wallet-plain.test.ts` | `vp test`, and the same files under `bun test` |
| K | the passkey adapter | `packages/wallet/test/passkey.test.ts` | `vp test` and `bun test` |
| M | the MCP registry and stdio server | `packages/mcp/test/registry.test.ts`, `stdio.test.ts` | `vp test` and `bun test` |
| S | the skills' frontmatter and code blocks | `test/skills.test.ts` | `bun test` |

`bun run test` runs `vp test` in every package; `bun run test:bun` runs every package's tests and the root `test/` under Bun (Bun 1.5). Package tests import `vite-plus/test` so one file runs under both; the root `test/` files import `bun:test` and run under Bun only. Tests reach `xrp-dev/*` through `packages/core/dist`, built first by both scripts.

For workerd (P04), the test bundles a runner Worker with `bun build` and runs it with `workerd serve` (`packages/core/test/workerd.ts`, default compatibility flags), passing it the fixed vectors and expected values produced on the host from xrpl.js's libraries (and, for the wallet's PRF path, from Node's `hkdfSync`); it expects 0 failures. The Worker's outbound fetches go to a stand-in node in the same workerd, so the runner also checks that `createRpcClient` sends a request and does not follow a 3xx.

## Oracles

DevDependencies only; none is a runtime dependency (P02 fails on one in a bundle).

Versions are in the `devDependencies` of the package manifests (`xrpl-mpp-sdk` in the root one).

| Oracle | Used for |
| --- | --- |
| `ripple-binary-codec` | codec encode / decode, signing blobs (also in `verify.test.ts`), definitions; it has no XChainBridge fields, so tests comparing with it skip those (W-K09, W-K11, W-K13) |
| `ripple-keypairs` | seeds, keys, signatures |
| `ripple-address-codec` | addresses and X-addresses |
| `@xrplf/secret-numbers` | Secret Numbers |
| `xrpl` | multi-signing (W-W04), Batch approvals (W-W09), transaction hashes (W-K11), ledger time (W-K20), wallets in the auth, name and verify tests |
| `xrpl-connect` | the real `WalletManager` around the passkey adapter (K05) |
| `mppx` | the real MPP server and client beside the x402 gate and around `xrp-dev/mpp`; only the Stripe API is a stub |
| `xrpl-mpp-sdk` | the reference implementation of the MPP `xrpl` charge, with the mppx and xrpl.js it installs under itself: pays `xrp-dev/mpp/server` and is paid by `xrp-dev/mpp/client` |
| `fast-check` | property tests |
| Wycheproof `ecdsa_secp256k1_sha256`, `ed25519` (vendored) | W-E02 |
| RFC 8032 section 7.1 (vendored) | W-E01 |

Vendored vectors are in `packages/core/test/vectors/`; its `README.md` records the source commit and license of each file.

## Fixed vectors

These values are asserted in the tests named in the last column.

| Input | Expected | Test |
| --- | --- | --- |
| SHA-256("abc") | `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad` | `crypto.test.ts` |
| SHA-512("abc") | `ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f` | `crypto.test.ts` |
| RIPEMD-160("") / ("abc") | `9c1185a5c5e9fc54612808977ee8f548b2258d31` / `8eb208f7e05d987a9b044a8e98c6b087f15a0bfc` | `crypto.test.ts` |
| seed `snoPBrXtMeMyMHUVTgbuqAfg1SUTb` (secp256k1) | public key `0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020`, address `rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh` | `address.test.ts`, `wallet.test.ts` |
| entropy of 16 zero bytes (ed25519) | seed `sEdSJHS4oiAdz7w2X2ni1gFiqtbJHqE`, address `r9zRhGr7b6xPekLvT6wP4qNdWMryaumZS7` | `wallet.test.ts` |
| `rHb9…` with tag 12345, mainnet | `XVPcpSm47b1CZkf5AkKM9a84dQHe3mTAxgxfLw2qYoe7Boa` | `address.test.ts` |
| `rHb9…` without tag, testnet | `TVK3SYvMLZR6rEtLDZh3saYHaqFSeMpn3Dz7EsmQC63VUwh` | `address.test.ts` |
| Secret Numbers `570521-598543-265488-209520-212450-201006-286214-581400` | secp256k1 (default, as xrpl.js and Xaman): `rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh`; ed25519 (the default of `Account` in `@xrplf/secret-numbers`): `rGWrZyQqhTp9Xu7G5Pkayo7bXjH4k4QYpf`; last block `581401` is a checksum error | `wallet.test.ts` |
| `definitions.json` | SHA-256 `209379dc345590d3affc02d1b5ef125b0be813a9f6e8797ec8638284a34695d1` | W-K12 |

## Tests by ID

### P: portability

| ID | Proves | Method |
| --- | --- | --- |
| P02 | no Node traces in an entry: a bundle has no `node:`, `require(`, `Buffer`, `process.`, and no test oracle | bundles each entry for the browser and scans the output. Core: `crypto`, `address`, `codec`, `client`, `effect/index`, `index`, `auth`, `name`, `name-server`, `xahau`; wallet: `index`, `effect`, `passkey`; `mcp` (its library entry, `effect` left out: Effect's Base64 uses Node's `Buffer` only when it finds Node), `x402` (`hono` left out, a peer) and `mpp/server`, `mpp/client` (`mppx` left out, a peer). The stdio bin of `mcp` is a Node CLI |
| P03 | the plain entries (core: `crypto`, `address`, `codec`, `auth`, `name`; wallet: `index.ts` only) import no `effect` | bundles each with `effect` external |
| P04 | the fixed vectors and differential cases give the same results on workerd; the x402 gate challenges (402) and settles (200, `PAYMENT-RESPONSE`), as middleware and through `chargeOnDelivery`, in a Hono app on workerd; with an mppx Stripe route it offers both protocols and takes a card (200, `Payment-Receipt`); the `xrpl` charge client pays its server through mppx (402, then 200 with a receipt naming the settled hash) | runner Worker under `workerd serve`, 0 failures; x402: `packages/x402/test/portability/runner.ts` (stub facilitator) and `runner-mpp.ts` (real mppx, stub Stripe API); mpp: `packages/mpp/test/portability/runner.ts` (real mppx, `test/fake-ledger.ts` behind `fetch`) |

The `types: []` setting of `packages/tsconfig.base.json`, run by `bun run typecheck`, makes a Node global a type error; no test carries an ID for it.

### W: core

| ID | Proves | Input and oracle |
| --- | --- | --- |
| W-C01 | SHA-256, SHA-512, `sha512Half` | the fixed vectors; `sha512Half` is the first 32 bytes of SHA-512 |
| W-C02 | RIPEMD-160 | fixed reference vectors |
| W-C03 | Base58 round trip, leading zero bytes | property test |
| W-C04 | Base58Check tampering is detected | one changed character gives `bad_checksum` |
| W-C05 | hex without the engine's `Uint8Array.fromHex` and `toHex` (Node up to 24) | the same bytes and digits as with them |
| W-E01 | ed25519 known answers | RFC 8032 section 7.1 |
| W-E02 | invalid input is rejected | Wycheproof verdicts for secp256k1 and ed25519 |
| W-E03 | known answers and rippled canonicality | pinned secp256k1 vector; mutated DER, out-of-range r / s, lengths outside 8 to 72, high-S all fail verification; small-order ed25519 key and S ≥ L fail |
| W-E04 | shape of secp256k1 signatures | deterministic (RFC 6979), low-S; a high-S signature does not verify |
| W-E05 | out-of-range keys | 0, a private key ≥ n give `CryptoError`; with a public key off the curve `verify` and `isValidPublicKey` answer `false` |
| W-A01 | address from a public key | the genesis key; property test against ripple-keypairs' `deriveAddress` for random ed25519 and secp256k1 seeds |
| W-A02 | X-address round trip | the fixed vectors; with and without tag, both networks; differential against ripple-address-codec |
| W-A03 | invalid addresses are rejected | wrong length, characters outside the alphabet, checksum mismatch, a seed given as an address |
| W-K01 | serialization matches xrpl.js byte for byte | every transaction and ledger entry of `codec-fixtures.json`: encode and decode round trip |
| W-K02 | random transactions match | fast-check generators against ripple-binary-codec, 3000 runs in ten batches |
| W-K03 | field order | reordering input keys does not change the output |
| W-K04 | variable-length prefix boundaries | 192, 193, 12,480, 12,481, 918,744 give 1, 2, 2, 3, 3 bytes; 918,745 is an error |
| W-K05 | XRP amounts | limits at 10^17 drops; negatives and decimals are errors |
| W-K06 | issued-currency amounts | matches the oracle; too many digits and out-of-range exponents are errors |
| W-K07 | currency codes | `USD` placement, 40-digit hex, `XRP` as an issued currency is an error |
| W-K08 | unknown fields and type mismatches | `unknown_field`, `bad_type`; never dropped |
| W-K09 | serialization for signing | starts with `53545800`, no `TxnSignature`, matches the oracle |
| W-K10 | serialization for multi-signing | starts with `534D5400`, ends with the signer's AccountID, matches the oracle |
| W-K11 | transaction hash | matches xrpl.js's `hashes.hashSignedTx` on the fixtures |
| W-K12 | the definitions snapshot is the pinned one | SHA-256 of `definitions.json`; every field, enum value and result code of the pinned ripple-binary-codec is in it |
| W-K13 | every serialized field type | a sample of each type per field in `definitions.json`, matching the oracle; fails when a type has no sample; fields the oracle lacks (XChainBridge) decode back to their samples |
| W-K14 | Number | matches the oracle in encode and decode; rounding near 2^63, 10^18; invalid strings and short data are errors |
| W-K15 | Int32 | matches the oracle including both ends; out of range, decimals, strings are errors |
| W-K16 | MPT amounts and Issue | 0 to 2^63−1 matches the oracle; negatives, decimals, 2^63, extra keys, wrong-length IDs are errors; decode rejects a negative sign, extra flags, out-of-range values |
| W-K17 | hand-built transactions of the newer types | VaultCreate, VaultDeposit, LoanSet, MPTokenIssuanceCreate, MPT Payment, OfferCreate, Loan and Vault entries match the oracle |
| W-K18 | `FeeAmountDelta` is a signed XRP delta | matches the oracle's `SignedAmount` |
| W-K19 | `xrpToDrops` and `dropsToXrp` are exact | fixed values (past 2^53 drops); xrpl.js' `xrpToDrops` on random decimals, and `dropsToXrp` undoes it; an exponent or a part of a drop is an error, never rounded |
| W-R01 | shape of the RPC request | a fake `fetch` receives a POST of `{ method, params: [params] }` |
| W-R02 | errors inside a 200 response | `result.status = "error"` is `rippled_error` with rippled's `error` as `code`; a missing result is `no_result` |
| W-R03 | deadline and body size | no response errors at `timeoutMs`; a body over the cap errors before it is read in full |
| W-R04 | WebSocket request matching | out-of-order replies are matched by id; a disconnect errors every pending request |
| W-K20 | `toRippleTime` and `fromRippleTime` | match xrpl.js at both ends of the UInt32; anything outside is an error |
| W-R05 | `autofill` | with a fake client: Fee from the node, Sequence from `account_info`, LastLedgerSequence from the current ledger; fields already set are kept; the fee per transaction type and signer count is rippled 3.5.0's |
| W-R06 | `createFailoverClient`, `paginate` | with fake nodes: a node that is unreachable or says it cannot serve (`tooBusy`, `amendmentBlocked`) is skipped, a refusal is an answer; every page names the first page's ledger, or for NFT offers the one looked up before it, except for history methods |

### W: wallet

| ID | Proves | Method |
| --- | --- | --- |
| W-W01 | keys from a seed (both algorithms) | fixed vectors; ripple-keypairs |
| W-W02 | secp256k1 signing | deterministic; the blob matches xrpl.js's (so low-S as ripple-keypairs signs, which W-E04 checks directly); `verifyTransaction` is true |
| W-W03 | ed25519 signing | the blob matches xrpl.js's, which signs the serialization itself, not a hash |
| W-W04 | multi-signing | `SigningPubKey` empty, signature in `Signers`; same blob as xrpl.js's multisign, also after `combineSigners`, in any order of signers |
| W-W05 | Secret Numbers | fixed vectors, per-block checksums, the position of a wrong block in the error, round trip, differential against `@xrplf/secret-numbers` |
| W-W06 | derivation from a PRF output | the same output gives the same address, a one-bit difference another, a different salt another; HKDF matches values derived with Node's `hkdfSync` |
| W-W07 | secrets do not leak | `JSON.stringify(wallet)` and `String(wallet)` contain neither the seed nor the private key hex, nor do the errors of a mistyped seed and a refused signature |
| W-W08 | `destroy()` | `sign` fails with `destroyed`; that the private-key bytes are 0 is checked in `zeroing.test.ts` |
| W-W09 | Batch approvals | `signBatch` by two accounts gives the `BatchSigners` of xrpl.js's `signMultiBatch` and `combineBatchSigners`; `verifyTransaction` needs every approval and refuses one of another Batch |

### K: passkey adapter

| ID | Proves |
| --- | --- |
| K02 | `isAvailable()` is true when the browser reports PRF or says nothing about it, and false when `navigator.credentials` is missing or the client reports no PRF; `connect` rejects when the authenticator returns no PRF result |
| K03 | connect and sign; a fake `credentials.get` returns a fixed PRF output, the address matches W-W06 and the `tx_blob` verifies |
| K04 | after `disconnect` the key is forgotten: `getAccount()` is null and `sign` fails |
| K05 | the adapter runs under the real xrpl-connect `WalletManager` |
| K06 | a WebAuthn call waits for the window's focus (Firefox refuses it without) |

### M: MCP

| ID | Proves | Method |
| --- | --- | --- |
| M01 | a real MCP client can list and call the tools | `@modelcontextprotocol/sdk` client, `tools/list`, `tools/call` |
| M02 | every tool is read-only | `annotations.readOnlyHint === true` on each tool |
| M03 | no tool takes a key | no schema key names a seed, secret, private key, entropy or PRF |
| M04 | the stdio server starts | `bin/mcp.ts` as a child process answers `initialize` and `tools/list` |
| M05 | invalid input | a schema violation is a tool error and the handler is not called |
| M06 | MCP 2026-07-28 | `server/discover`, `tools/list` and `tools/call` with the version in `_meta`; another version is `-32022`, a missing field `-32602`, a removed method `-32601` |
| M08 | stdio offers no `submit` | the `tools/list` of M04 has no `submit` |

### S: skills

| ID | Proves | Method |
| --- | --- | --- |
| S00 | the expected skills exist | `skills/` is searched |
| S01 | frontmatter | `name` matches the directory name and a `description` exists |
| S02 | code blocks run | each `ts` block of `SKILL.md` is type-checked and run with `test/snippet.ts` against `test/fake-rippled.ts` |

## Tests without an ID

| File | Proves |
| --- | --- |
| `packages/wallet/test/zeroing.test.ts` | key, entropy and PRF output the wallet allocates leave no live copy (architecture.md, Plain implementation) |
| `packages/core/test/public-api.test.ts`, `plain-contracts.test.ts` | each module's plain functions and the Promise client return a value or throw their own error class (`plain-contracts`: which reason); the Effect adapters give the same values, or fail with the same class and reason |
| `packages/wallet/test/wallet-plain.test.ts` | the plain `Wallet` is synchronous except the PRF path; bad input and its reason, the signing refusals of `signingRefusal` through `sign()`, the account a key may sign for, the `signMessage` prefix check |
| `packages/core/test/client-promise.test.ts`, `test/ws-client.test.ts` | the Promise client, `submitAndWait`, `createFailoverClient` and `paginate` (W-R06), and the WebSocket client against a real socket (Bun only) |
| `packages/core/test/verify.test.ts` | `verifyTransaction`, `signerMatchesAccount`, `publicKeyToAddress` |
| `packages/core/test/auth.test.ts`, `name.test.ts` | sign-in challenge and login verification; name rules and server helpers |
| `packages/core/test/xahau.test.ts` | Xahau definitions and `autofill` with them (refused without a network id, before any request); encoding is checked by round trip only, with no blob from xahaud as a fixed vector |
| `packages/x402/test/gate.test.ts` | the x402 gate: payment requirement, invoice binding, settlement |
| `packages/x402/test/mpp.test.ts` | MPP beside x402: one 402 with both offers, a card paid through mppx, a forged credential refused, the card page for a browser, `chargeOnDelivery` offering x402 alone, `no-store` and `Vary` on a handler's own `Response`, a receipt settled after the handler (or its 402, without the unpaid handler's headers), a method's management action answered without running the handler, with `no-store` and `Vary`, the paid handler not run when that action fails, the card page's service worker, a card credential after another `Authorization` scheme, mppx's receipt kept over a handler's own |
| `test/readme.test.ts` | each README example fenced `ts run` type-checks and runs with `test/snippet.ts` against `test/fake-rippled.ts` |
| `test/mpp.test.ts` | the `xrpl` charge: pays and is paid by xrpl-mpp-sdk (pull and push); the server pays once for a credential sent twice, refuses a blob that does not match its challenge or whose signature does not verify before submitting it, takes a hash only for the payer's own payment bound to the challenge, in the exact currency code and validated after the challenge was issued, refuses a transaction already used for another challenge, answers 500 for a hash the node does not know and takes it once the node does, answers 500 while a submitted blob is undecided so that mppx's client does not pay again, takes the payer's hash while a stranger presents it, refuses an earlier payment's blob read off the ledger, takes a currency code written as hex or as 3 characters, keeps asking a busy node, refuses a `delivered_amount` below the challenge or another MPT issuance, takes a hash validated after an older challenge was issued, waits for the validated result after a provisional answer (`ter`, and `tel`, which a node may still apply), takes a `tem` answer as final with nothing applied, settles a blob the payer had already submitted itself (`tefALREADY`) or answered `tefPAST_SEQ`, checks the route and the expiry again at broadcast for a credential already validated, fails a blob past its `LastLedgerSequence` once the payer's Sequence is still unused and keeps waiting while it is spent, reads API version 2 answers, reports a ledger failure without its raw result, refuses a node on another network before anything is claimed or sent, refuses a blob without `LastLedgerSequence` before submitting it, answers 500 for a hash for a challenge whose `expires` is beyond `maxChallengeLifetime`, frees the challenge when the store fails on the transaction's claim, or loses the answer of a claim it wrote, records the submission before the broadcast (a store failing there sends nothing), settles a submitted blob whose wait ran out, once, when the same credential comes again, serves a payment whose record as paid was written but not answered, but not on another request's record, names an undecided payment to mppx (`BroadcastOutcomeUnknownError`), sends nothing while the network validates nothing, and refuses a price that is not whole drops or MPT units; the client names a push payment whose answer was lost (`PaymentPendingError`), refuses challenges outside its bounds, a node on another network or, for testnet, one that does not name its network and, in push mode, a challenge expiring within two ledgers, before signing, pays an MPT challenge and covers an issuer's transfer fee (issued currency, and MPT between two holders, rounded up). `packages/mpp/test/method.test.ts`: exact decimal comparison, exponent notation included. The ledger is `test/fake-ledger.ts` behind a real HTTP and WebSocket port (Bun only) |
