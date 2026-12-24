# Tech

Why the stack is what it is, what constrains it, and what was rejected. Layers and data flow are in [architecture.md](architecture.md). Dates are the day the decision was recorded.

## Stack

| Choice | Value | Source |
| --- | --- | --- |
| Language | TypeScript 7, strict, `types: []`, ES2022 + DOM lib | `package.json`, `packages/tsconfig.base.json` |
| Runtime and package manager | Bun 1.5; Node LTS (26, which CI pins) for builds and as a consumer | `mise.toml`, `ci.yml` |
| Build and test | Vite+ (`vp pack`, `vp test`, `vp lint`); every package's tests also run under `bun test`, with the root `test/` files (`test:bun`) | `package.json` |
| Install | `bun.lock` and the hoisted linker; the consumer probe reads the peers' and `effect`'s locked versions from the root `node_modules` | `bunfig.toml` |
| Curves and hashes | `@noble/curves`, `@noble/hashes` | `packages/core/package.json` |
| Effect | `effect` `^4.2.0`, a regular dependency of core | `packages/core/package.json` |
| Output | ESM only, `sideEffects: false`, `types` before `default` in `exports` | package manifests |
| Release | tarball from `bun pm pack`, published with npm trusted publishing (OIDC), no rebuild in the publish job | `AGENTS.md`, `publish.yml` |

## Decisions

- **Elliptic curves from noble, not in-house (D4, 2026-10-11).** The first decision was in-house BigInt curves with noble only as a test oracle. It was reversed: noble is audited and targets algorithmic constant time, while the in-house code was variable-time, unaudited and 2.7 to 6 times slower. One constraint remains. noble itself says no JavaScript library can guarantee constant time (JIT, GC), and BigInt copies of secret scalars cannot be erased. Signing therefore stays on the user's device. RIPEMD-160 is `@noble/hashes/legacy` (Web Crypto has none); secp256k1 is not in Web Crypto either.
- **ed25519 from noble, not Web Crypto.** Support for Ed25519 in Web Crypto across Bun, browsers and workerd was not verified on 2026-10-11. It may be swapped in once support is uniform. noble checks the cofactored verification equation, rippled's donna the cofactorless one.
- **Plain core, Effect where needed (D3, revised 2026-10-11).** The first decision was Effect everywhere. Now `crypto`, `address`, `codec`, `auth`, `name` and `wallet` are plain functions that throw, and Effect implements the client (timeouts, interruption, socket bookkeeping), the passkey adapter and the MCP handlers. Adapters fail with the same error instances, so one error type serves both APIs. The reason for the split is that a plain entry stays small and loads no `effect`.
- **One npm package, five source packages (D5, D7, 2026-10-11).** The earlier shape was separate packages (`@xrp-dev/passkey`, `@xrp-dev/codemode`, then a wallet, an MCP and a core package). They were merged because MCP and Code Mode each had a tool implementation and the two diverged (argument names, signing target). A server must also not import the key package, so `verifyTransaction` and `signerMatchesAccount` live in core.
- **The MCP server has its own JSON-RPC, no MCP SDK.** `xrp-dev/mcp` implements `initialize`, `ping`, `tools/list` and `tools/call`, with batches, and the same tools without a handshake for MCP 2026-07-28 (`server/discover`). `@modelcontextprotocol/sdk` is a devDependency of `packages/mcp` only, as the real client in test M01.
- **No server-side submit.** A design of 2026-10-11 (D1) allowed one authenticated MCP `submit` tool that takes only signed blobs. It is not in this repository: the MCP server never signs or submits (`AGENTS.md`), every tool is read-only (M02), and a signed blob is sent by the caller's own code or by `PasskeyAdapter.signAndSubmit` from the browser.
- **The MPP `xrpl` charge is implemented here, not run on xrpl-mpp-sdk (2026-12-19).** The SDK imports xrpl.js and constructs its `Client` itself, with no way to pass one in, so using xrp-dev underneath it would take a stand-in for xrpl.js's API. Rejected: that API takes and returns seeds and private keys (`Wallet.fromSeed`, `signPaymentChannelClaim`), which no package outside the wallet may, and the stand-in would have to copy xrpl.js's `autofill` and `submitAndWait` behavior on a money path. `xrp-dev/mpp/*` implements draft-xrpl-charge-00 on mppx (`^0.23.5 || ^0.24.0`: earlier clients pay a fresh challenge after `payment-expired`, which can pay twice) instead (`validate` and `broadcast`, not the deprecated `verify`), with the SDK's wire format and replay-store keys, and is tested against the SDK in both directions. Where the SDK departs from the draft, the draft wins when the wire allows: a blob's signature is verified before anything is claimed and the blob is checked again against what the ledger recorded, an answered challenge is `invalid-challenge`, errors carry no raw result code, the receipt's `externalId` is the challenge's. An undecided payment is mppx's `BroadcastOutcomeUnknownError` rather than an error of ours, so mppx decides the answer and its client can resend the credential. The `session` intent (payment channels) is not implemented.
- **workerd run directly, not through `@cloudflare/vitest-pool-workers`.** That pool requires vitest `^4.1` and cannot be combined with Vitest 5, so P04 bundles a runner Worker with `bun build` and runs it with `workerd serve` (no `nodejs_compat`, `compatibilityDate` 2026-09-25). `workerd` is a devDependency of core alone, whose `test/workerd.ts` the other packages' tests share, and there is no Miniflare.
- **`xrpl` and `xrpl-connect` are types only.** `xrp-dev/passkey` implements xrpl-connect's `WalletAdapter` and imports only its types from optional peers; nothing of them is bundled. The key is created on the device from the PRF output, without a host (xrpl-connect has an adapter for GHOSTSIG, a hosted passkey wallet, which differs here).
- **Only the wallet's own copies are wiped.** Zeroing covers what the wallet allocates; BigInts, strings and noble's internal buffers are not covered (see architecture.md).
- **Bundle size is a checked budget.** Each built entry is held to its measured size plus 3 % (`scripts/bundle-budgets.json`), because a stray top-level call in an adapter pulls the curves into `client`.

## Lessons from xrpl.js and xrpl-connect

| Item | Existing situation | Response |
| --- | --- | --- |
| Runtime switching | xrpl.js resolves Node and the browser conditionally with `@xrplf/isomorphic`; polyfills bloat on workerd | no conditional branches; Web Standard only (P02) |
| Byte arrays | assumes `Buffer` | `Uint8Array` / `DataView` only |
| WebSocket | uses `ws` on Node | the global `WebSocket`, replaceable in tests |
| Bundlers | `main` / `module` are read differently by each | emit only `types` and `default` in `exports` (ESM only) |
| Adapter | xrpl-connect declares `capabilities` on `WalletAdapter` | implement the same type; keep passkey-specific handling inside the adapter; use xrpl-connect only as a type |
| Dependencies | xrpl-connect has xrpl.js as a peer | no runtime dependency; types of `xrpl` and `xrpl-connect` through optional peers only. Named Flags objects are refused, since converting them needs xrpl.js |
