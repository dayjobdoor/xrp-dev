# Roadmap

Gaps found by reading one consuming app against `0.1.0-alpha.7`. The app works around each one in its own code, so a fix here lets that code go. Ordered by value for size.

| # | Gap | Where here | Workaround in the app | Change | Size |
| --- | --- | --- | --- | --- | --- |
| 1 | `ClientError` keeps no rippled error code: a node error becomes `` `${method}: ${error_message ?? error}` `` and a `rejected` submit embeds `engine_result` in the message | `request` (the `rippled_error` failure) in `packages/core/src/effect/client.ts`, `submitAndWait` in `packages/core/src/client.ts`, `ClientError` in `packages/core/src/errors.ts` | About 10 regexes over the message text | Add `code?: string` (rippled `error`, or `engine_result`) and keep the message | ~20 lines + tests |
| 2 | `createRpcClient` passes `redirect: "error"`, which workerd does not implement | `createRpcClient` in `packages/core/src/effect/client.ts` | A wrapped `fetch` that rewrites it to `redirect: "manual"` | Send `"manual"` and fail a 3xx as an `http` error (same guarantee: a signed request never follows a redirect) | a few lines |
| 3 | `NETWORK_PRESETS['xrpl:testnet']` points at `testnet.xrpl-labs.com`, a third party's node (rpc 502 and ws failing when the app checked; both answered on 2026-12-06) | `NETWORK_PRESETS` in `packages/core/src/effect/client.ts` | Overriding the node URL | Not a plain swap. Ripple's `https://s.altnet.rippletest.net:51234/` still answers the CORS preflight with 400 (2026-12-06), the reason the preset avoids it, so browsers would break. `ws` could move to `wss://s.altnet.rippletest.net:51233` (no CORS); the rpc outage is for failover (#8) | a few lines |
| 4 | `tel…` is treated as a final rejection (`/^te[mfl]/`), though it is a local, temporary refusal by the node (xrpl.js 5.4.0's `submitAndWait` stops early only on `tem`) | the `/^te[mfl]/` check in `submitAndWait` (`packages/core/src/client.ts`) and in `PasskeyAdapter.signAndSubmit` (`packages/wallet/src/passkey.ts`) | Reading `rejected` + `tel` as "retry" | Do not throw `rejected` for `tel`; wait or resubmit, or give it its own reason (`local`). Behavior change: CHANGELOG | ~10 lines |
| 5 | MCP tools cannot carry `title`, `outputSchema`, idempotent/openWorld hints or `structuredContent`; `handleJsonRpc` cannot add `instructions` or `serverInfo.title` | `defineTool` in `packages/mcp/src/tools.ts`, `handleJsonRpc` in `packages/mcp/src/index.ts` | Patching every reply by request id (~90 lines) | Add the fields to `defineTool`/`Tool`; when a handler returns an object, send `structuredContent` (wrap arrays as `{ result }`); accept `{ instructions, title }` in `handleJsonRpc` | ~80 lines + tests |
| 6 | No way to swap the signing policy, and no `Wallet.fromPrivateKey` | `Wallet.sign` and `signingRefusal` in `packages/wallet/src/index.ts` | Re-implementing key derivation, signing and the hash-prefix refusal (~230 lines) | `sign(tx, { refusal?: (tx) => string \| undefined })` defaulting to `signingRefusal`; `Wallet.fromPrivateKey(bytes, algorithm)` | ~40 lines; ~150 fewer in the app |
| 7 | Multisign returns only one signer's blob: no signer entry, no combine, no multisig fee | `Wallet.sign` (the `multisign` option) in `packages/wallet/src/index.ts` | Sorting by AccountID and combining; extracting the entry; computing the fee | `wallet.signerEntry(tx)`, `combineSigners(tx, entries)`, `autofill(..., { signersCount })` (fee as xrpl.js computes it) | ~60 lines + tests |
| 8 | No failover across nodes | none | A 38-line failover client | `createFailoverClient(nodes)`, deciding "unreachable" by #1's `code` | ~40 lines |
| 9 | No marker pagination pinned to one ledger | none | Four hand-written marker loops | `paginate(client, method, params, key, { maxPages })` pinned to the first page's `ledger_index` (and node, with #8) | ~50 lines |
| 10 | No Ripple-epoch or drops helpers | none | Own `rippleTime` (~20 call sites) and XRP/drops formatting | `toRippleTime`/`fromRippleTime`, `dropsToXrp`/`xrpToDrops` on `bigint` | ~30 lines |
| 11 | PRF evaluation is internal, and Secret Numbers parsing is reachable only through `Wallet.fromSecretNumbers` | `prfExtension` and `PasskeyAdapter` in `packages/wallet/src/passkey.ts`; `fromSecretNumbers` in `packages/wallet/src/secretNumbers.ts` (only `toSecretNumbers` and `Wallet.fromSecretNumbers` are public) | Repeating the WebAuthn PRF call and the Secret Numbers parsing | Export `evaluatePrf(credentialId, derivation)` and `fromSecretNumbers(input)` | ~10 lines each |

Already in `0.1.0-beta.0`: publishing to the `latest` dist-tag (on 2026-12-06 it still shows `0.1.0-alpha.0` while `alpha` is `0.1.0-alpha.7`), and `submitAndWait` looking a resubmission's `tefPAST_SEQ` / `tefNO_TICKET` up for 5 more validated ledgers instead of rejecting it on the first missed lookup.

## Shared account across apps (plan B: Related Origin Requests) and renamable names

Plan only, nothing implemented (written 2026-11-20). The plan names the apps that will use `xrp-dev`, and this is the only prose place in the repo that does; the other mention is `packages/wallet/test/wallet.test.ts`, which names two apps as pinned derivation inputs (`AGENTS.md`, Boundary). Done when step 5 passes.

The goal is that one passkey gives one XRPL address and one name in every app, and the name can be changed.

Plan B fits because the wallet key is derived on the client from the passkey PRF output (`Wallet.fromPrf`, salt `xrp-dev/prf/v1`). Only a page whose origin is allowed for the credential's `rpId` can run the PRF, so each app must run it itself. That rules out SSO through one auth origin (it would hold every key, and every signature would need a popup). B keeps signing local.

### Mechanism

1. Pick one RP ID, e.g. the domain of the canonical app. Serve `/.well-known/webauthn` there: `{"origins":["https://xrp.sh","https://pjq.jp","https://8102.jp", ...]}`.
2. Every app passes that RP ID to `PasskeyAdapter({ rpId })` and to `registerPasskey({ rp: { id } })` (both from `xrp-dev/passkey`; the options exist today).
3. Chrome 128+ and Safari 18+ honour the list. Firefox is not verified here; assume it does not. There is no automatic fallback: on an unsupported browser a non-canonical origin that passes the shared `rpId` gets a SecurityError. Each app must detect support (`PublicKeyCredential.getClientCapabilities()`, `relatedOrigins`) and either refuse those users or register under its own `rpId`. The second route yields a different address, so one person would hold two ledger accounts. Decision needed.
4. Browsers cap the number of distinct eTLD+1 labels in the list (reported as about 5; verify). Current labels: xrp (xrp.sh), pjq, 8102, the yatteruka punycode domain, 589 (workers.dev), plus xrpeco and xrpst if they get custom domains. That is already 5 to 6.
5. `*.589.workers.dev` hosts can share `rpId: "589.workers.dev"` without the file (workers.dev is on the Public Suffix List). Useful for dev stages only.

### Name ledger

- One ledger for all apps, reached by HTTP (or a Cloudflare service binding) with `NameStore` over `fetch`. It stores `(account, name)` only, never keys.
- Each app keeps its own users table keyed by `account`. The name is a display column fetched from, or mirrored from, the ledger.

### Rename

- Key everything on `account`, never on the name. Audit URLs that embed the name (xrpeco `/room/<name>`) and resolve a name to an account at the edge.
- `renameName({ store, account, name, ...opts })` in `xrp-dev/name/server` (next to `registerPasskeyAccount`) runs one `UPDATE ... WHERE account = ?`, and UNIQUE(name) decides races. `NameStore` has no update method today (`findByAccount`, `findByName`, `create`), so the contract grows by one. A fresh passkey signature over a challenge that includes the new name authorises it.
- The decided policy is no frequency limit, old name released immediately, no history. The accepted risk is that someone else can take a released name.
- After a rename call `PublicKeyCredential.signalCurrentUserDetails({ rpId, userId, name, displayName })` so the passkey manager shows the new name.

### Steps (in order)

0. Go/no-go check. Count the eTLD+1 labels and test the cap in Chrome and Safari. If over the cap, drop to plan A (one parent domain).
1. In xrp-dev, add `renameName` and tests; drop the "immutable" wording in `registerPasskeyAccount`'s doc comment, `xrp-dev/name`'s README section and `NameStore`.
2. In xrpeco, add a rename endpoint, UI and URL resolution; run on a dev stage.
3. Pick the RP ID domain; publish `/.well-known/webauthn`; set `rpId` in each app.
4. Ledger service and `NameStore` HTTP adapter; migrate each app to it.
5. Verify in Chrome and Safari: same address and name in two apps; rename visible in both.

### Open

- RP ID domain and the origin list.
- Ledger host (xrpdev Worker or a new one).
- Existing prod accounts: changing `rpId` changes their credentials and addresses. Users today: xrpeco 1, others unknown.
