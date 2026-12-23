# Requirements

What `xrp-dev` ships, what it does not, and how a change is judged done. How it works is in [architecture.md](architecture.md), why the stack is what it is in [tech.md](tech.md), which test proves what in [testing.md](testing.md).

## What ships

One npm package, `xrp-dev`, built from five source packages: `packages/core` (published), `packages/wallet`, `packages/mcp`, `packages/x402` and `packages/mpp` (private; `packages/core/scripts/assemble.ts` copies them into core's `dist/`). The entries are the `exports` of `packages/core/package.json`:

| Import | Ships |
| --- | --- |
| `xrp-dev`, `/crypto`, `/address`, `/codec`, `/client` | hashing, secp256k1 / ed25519, classic and X-addresses, seed codecs, the binary codec, exact XRP/drops conversion, a JSON-RPC / WebSocket client. No key storage |
| `xrp-dev/effect`, `/effect/crypto`, `/effect/address`, `/effect/codec`, `/effect/client`, `/effect/wallet` | the same functions as Effects that fail with the same error classes |
| `xrp-dev/xahau` | codec tables for Xahau and types for its transactions |
| `xrp-dev/auth` | wallet sign-in with a server-issued challenge that the wallet signs |
| `xrp-dev/name`, `/name/server` | one unique name per account |
| `xrp-dev/wallet` | seeds, Secret Numbers (XLS-12), keys derived from a passkey PRF output, signing |
| `xrp-dev/passkey` | an xrpl-connect `WalletAdapter` over the wallet |
| `xrp-dev/mcp`, bin `xrp-dev-mcp` | a tool registry, a JSON-RPC handler and a stdio server |
| `xrp-dev/x402` | a Hono gate for x402 v2 `exact` payments on XRPL; with an mppx route (`mpp`), the same route also takes MPP payments such as Stripe cards |
| `xrp-dev/mpp/server`, `/mpp/client` | the MPP `xrpl` payment method, `charge` intent ([draft-xrpl-charge-00](https://paymentauth.org/draft-xrpl-charge-00.html)), for mppx: the server issues challenges and verifies and settles payments, the client pays through a wallet the caller passes. Wire-compatible with xrpl-mpp-sdk; the `session` intent is not implemented |

The codec is driven by definition tables (`definitions.json`, a snapshot of `server_definitions`; `definitions.xahau.json` for Xahau), so a new transaction or ledger-entry type needs only new definitions.

The MCP tools are `encode`, `decode`, `hash_transaction`, `derive_address`, `classic_to_x_address`, `x_address_to_classic`, `is_valid_address`, `prepare_payment`, `prepare_trust_set`, `prepare_offer_create`, `account_info` and `tx`. `prepare_*` fills Fee, Sequence and LastLedgerSequence and returns `{ tx_json }`, unsigned and without `SigningPubKey`.

## Runtimes

The same code runs on Cloudflare Workers (workerd, without `nodejs_compat`), Bun, browsers and Node. `engines.node` is `>=20.19` in core, wallet, mcp and mpp.

Core uses only Web Standard APIs: ES2022, `Uint8Array` / `DataView`, `TextEncoder` / `TextDecoder`, `fetch`, `WebSocket`, `crypto.subtle` / `crypto.getRandomValues`, `AbortSignal`, `BigInt`. It does not use `node:*`, `Buffer`, `process`, `require`, `ws` or conditional exports. The bin of `xrp-dev-mcp` starts with `#!/usr/bin/env node` and runs under Node and Bun.

Browsers need a secure context for WebAuthn and `crypto.subtle`. A passkey wallet needs an authenticator that supports the PRF extension. A passkey whose PRF output is lost cannot restore its address, so an app that derives keys from a passkey shows a Secret Numbers backup when it creates the account.

## Boundaries

- Only `packages/wallet` holds keys. No API outside it accepts or returns a seed or a private key. The main entry keeps only the raw functions the wallet builds on (`crypto`'s `sign` / `getPublicKey` / `addScalars` / `isValidPrivateKey`, the seed codecs in `address`).
- The MCP server reads and computes, and prepares unsigned transactions. It never signs or submits. No tool takes a seed, private key, entropy or PRF output.
- `xrp-dev/mpp/client` signs through the `sign(tx)` of a wallet the caller passes and takes no seed or key. `xrp-dev/mpp/server` submits only the signed blob a payer sent for its challenge.
- A plain entry (`crypto`, `address`, `codec`, `auth`, `name`, `wallet`) loads no `effect`.
- A package imports its dependencies, never another package's `src/`.
- Runtime dependencies of core are `@noble/curves`, `@noble/hashes` and `effect`. `xrpl`, `xrpl-connect`, `hono` and `mppx` are optional peers: `xrpl` and `xrpl-connect` only for types of `xrp-dev/passkey`, `hono` for `xrp-dev/x402`, `mppx` for `xrp-dev/mpp/*`.
- `xrp-dev/wallet` refuses to sign `SetRegularKey`, `SignerListSet`, `DelegateSet`, `SetHook`, an `AccountSet` that sets `asfDisableMaster`, a Xahau `Import` whose XPOP cannot be read or whose inner transaction hands over the account's keys, and a `Batch` that holds one of these, another `Batch` or a transaction it cannot read. The refusal messages stay Japanese.
- Secrets never enter the repository. Releases are keyless (npm trusted publishing).
- Not independently audited as a whole. The curves and hashes are noble's (audited, see its README); the codec, address and seed code, client, wallet, MCP, x402 and MPP code are this repository's and have not been reviewed by a third party. The READMEs say so until that review exists.
- Ledger-native passkey signing (XLS-83d) is not supported.

## Done

A change is done when `mise run check` passes. It runs lint, typecheck, the tests under `vp test` and `bun test`, the bundle budget check and the package check; the `check` job of `ci.yml` and the `verify` job of `publish.yml` run the same commands.

- The entries P02 bundles (core's `crypto`, `address`, `codec`, `client`, `effect`, main, `auth`, `name`, `name/server`, `xahau`; wallet's `index`, `effect`, `passkey`) carry no Node trace and no test oracle; the plain ones (`crypto`, `address`, `codec`, `auth`, `name`, and the wallet's `index`) also import no `effect` (P03). P02 also bundles `mcp`, `x402` and `mpp`, which are outside P03; x402 and mpp also run on workerd (P04).
- Fixed vectors and differential tests against xrpl.js's libraries pass on Node and Bun, and the portability runner passes on workerd (P04, W-\*).
- The `xrpl` charge pays and is paid by xrpl-mpp-sdk in both directions, pull and push (`test/mpp.test.ts`).
- Every built entry stays within its size budget in `scripts/bundle-budgets.json`; `client`, `effect/client`, `name`, `x402` and `mpp/client` carry no secp256k1 curve.
- The packed tarball passes publint and attw, installs into a throwaway project, and a consumer probe imports every subpath and runs the bin (`scripts/check-packages.ts`). `ci.yml` runs the probe also on Node 20.19.
- A change updates `CHANGELOG.md` under the next version heading with what a user sees or must do.
- A release is published only when npm lacks that exact version, from the tarball `verify` checked, after a reviewer approves the `npm-publish` environment.
