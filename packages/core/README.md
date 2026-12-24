# xrp-dev

XRPL SDK for plain TypeScript: hashing, secp256k1 / ed25519, classic and X-addresses, the binary codec and a JSON-RPC / WebSocket client. The main entry holds no wallet and no key storage. Wallets are `xrp-dev/wallet`; the MCP server is `xrp-dev/mcp` (bin `xrp-dev-mcp`). It runs unchanged on Cloudflare Workers (workerd), Bun, browsers and Node. Functions return values or throw, network calls return Promises, and an [Effect](https://effect.website) API of the same functions is under `xrp-dev/effect`.

> **Not independently audited as a whole:** SHA-256, SHA-512, secp256k1, ed25519 and RIPEMD-160 are [`@noble/curves`](https://github.com/paulmillr/noble-curves) and [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) (audited: Trail of Bits 2023 and Aug 2026, Cure53 2024, Kudelski 2023, per the noble README). The binary codec, address and seed code, JSON-RPC client and the glue between them are this repository's and have had no third-party audit.

## Security

noble targets algorithmic constant time. Its README: "_JIT-compiler_ and _Garbage Collector_ make 'constant time' extremely hard to achieve [timing attack] resistance in a scripting language", so no JavaScript library can promise constant-timeness, and "if your goal is absolute security, don't use any JS lib". Within those limits its secret-scalar multiplication uses a fixed operation sequence, data-oblivious table scans and scalar blinding; ed25519 signing only multiplies the blinded base point. Judge for yourself before signing for remote callers in a shared-host service. Signing on the key owner's own device is the safer default. Verification and hashing take only public inputs and are fine anywhere. JavaScript cannot erase BigInts, which noble uses for scalars; zeroing a `Uint8Array` does not remove those copies.

noble requires Node >= 20.19 and is ESM-only.

## Runtime

- Browsers need a secure context (HTTPS or localhost) for WebAuthn and for WebCrypto (`crypto.subtle`). Within this package only the server half of `xrp-dev/auth` (`createChallenge`, `verifyLogin`: HMAC) and the wallet's PRF derivation (`Wallet.fromPrf`, the passkey adapter: HKDF) and `xrp-dev/x402` (the SHA-256 invoice fingerprint) use `crypto.subtle`; hashing, addresses, the codec and signing do not.
- `AbortSignal.any` needs Node >= 20.3 (the package as a whole needs >= 20.19, noble's floor), Chrome 116, Safari 17.4 or Firefox 124.
- CORS: `PUBLIC_RPC_URLS.mainnet` and `.testnet` answer the preflight, so a browser can call them. devnet has no CORS-enabled public JSON-RPC: use `createWsClient` (WebSocket is not subject to CORS) or a same-origin proxy.
- Cloudflare Workers and mainnet: `PUBLIC_RPC_URLS.mainnet` (`xrplcluster.com`) rate-limits by IP address, and a Worker's requests leave from addresses that many Workers share. On 2026-12-13 every request from a Worker failed with the rippled error `rate limit: units quota (500000 per 3600s) exhausted`, while the same request from elsewhere succeeded. In a Worker, use `NETWORK_PRESETS["xrpl:mainnet"].ws` (`wss://s1.ripple.com/`) with `createWsClient`, or `createRpcClient({ url: "https://s1.ripple.com/" })`. Ripple's node sends no CORS headers, so it is not the browser default. The other presets answered a Worker over both JSON-RPC and WebSocket that day.
- Cloudflare Workers and WebSocket: a socket belongs to the request that opened it. A WebSocket client kept in module scope opens a new socket in each request that finds it holding another request's socket.

## Install

```sh
bun add xrp-dev   # or: npm i xrp-dev
```

`effect` (`^4.2.0`) is a regular dependency, installed with `xrp-dev` and shared with your own copy when the versions allow. You only touch it through `xrp-dev/effect`, `xrp-dev/mcp` and `xrp-dev/name/server` (`validateName` returns an Effect).

## Entry points

| Import | What |
| --- | --- |
| `xrp-dev` | crypto, address, codec and client: plain functions that throw, and Promises for the client. Also `XRPL_PROTOCOL` (the server and the day `definitions.json` was captured from it) and `XRPL_DEFINITION_COUNTS` (the sizes of its tables). No keys |
| `xrp-dev/crypto` | sha256 / sha512Half / ripemd160, base58, secp256k1, ed25519 |
| `xrp-dev/address` | classic addresses, X-addresses, seeds |
| `xrp-dev/codec` | `encode`, `decode`, signing blobs, `verifyTransaction`, each with optional `defs` (codec tables) last, and `hashTransaction`, which needs none. `xrpToDrops("12.5")` → `"12500000"` and `dropsToXrp("12500000")` (or a `bigint`) → `"12.5"`, exact: a part of a drop or a number with an exponent throws instead of rounding. `toRippleTime(date)` and `fromRippleTime(seconds)` convert the ledger's clock (`Expiration`, `CancelAfter`). `combineSigners(blobs)` merges multisigned blobs; `requiredBatchSigners(tx)` lists the accounts that must approve a `Batch`, and `encodeForSigningBatch(tx, signer)` gives the bytes each of them signs |
| `xrp-dev/client` | `Client` (xrpl.js style: `request`, `autofill`, `submit`, `submitAndWait`), or the functions `createRpcClient`, `createWsClient`, `createFailoverClient`, `autofill`, `submit`, `submitAndWait`, `paginate`; `NETWORK_PRESETS` |
| `xrp-dev/effect` | the Effect API: fallible and I/O functions return `Effect`s that fail with the same error classes, the hashes and `isValidClassicAddress` return `Effect`s that cannot fail, and `bytesToHex`, `base58Encode`, `ripemd160` and `isValid*Key` return values. Subpaths: `/effect/crypto`, `/effect/address`, `/effect/codec`, `/effect/wallet`, `/effect/client` |
| `xrp-dev/xahau` | `XAHAU_DEFINITIONS`: codec tables for Xahau, pass as `defs`, and to `autofill` beside the network's id: `autofill(client, tx, { definitions: XAHAU_DEFINITIONS, networkId: NETWORK_PRESETS["xahau:mainnet"].networkId })` (without `networkId` it rejects with `bad_input`: Xahau refuses a transaction without `NetworkID`). Types for the Xahau-only transactions (`Remit`, `URITokenMint`, `SetHook`, `Import`, ..., union `XahauTransaction`); each is assignable to `TxJson` |
| `xrp-dev/auth` | wallet sign-in: `createChallenge`, `verifyLogin` (server), `login(adapter, { app })` (browser); see [Wallet sign-in](#wallet-sign-in-xrp-devauth) |
| `xrp-dev/name` | one unique name per account: rules, client checks (`createNameChecker`, `registerWithName`). Browser-safe, no `effect` |
| `xrp-dev/name/server` | the server half: store helpers (`registerPasskeyAccount`, `loginWithName`), availability handler. Re-exports `xrp-dev/name` |
| `xrp-dev/wallet` | keys and signing: plain functions that throw `WalletError` (`Wallet.fromPrf` is a Promise). Not loaded by the entries above. See [its README](https://github.com/dayjobdoor/xrp-dev/tree/main/packages/wallet#readme) |
| `xrp-dev/passkey` | xrpl-connect passkey adapter. Needs the optional `xrpl` and `xrpl-connect` peers, types only. See [the wallet README](https://github.com/dayjobdoor/xrp-dev/tree/main/packages/wallet#readme) |
| `xrp-dev/mcp` | tool registry and JSON-RPC handler. Bin: `xrp-dev-mcp`. See [its README](https://github.com/dayjobdoor/xrp-dev/tree/main/packages/mcp#readme) |
| `xrp-dev/x402` | Hono gate for x402 v2 exact payments on XRPL (`requirePayment`). Needs the optional `hono` peer |
| `xrp-dev/mpp/server`, `xrp-dev/mpp/client` | the MPP `xrpl` charge for mppx: `charge` takes a payment of XRP, an issued currency or an MPT per request; see [MPP `xrpl` charge](#mpp-xrpl-charge-xrp-devmppserver-xrp-devmppclient). Needs the optional `mppx` peer |

The first five entries re-export their own error class (`CryptoError`, `AddressError`, `CodecError`, `ClientError`), so importing one is enough to catch and narrow its errors. `xrp-dev/wallet` throws `WalletError`.

```ts run
import { isValidClassicAddress } from "xrp-dev/address";
import { encode, hashTransaction } from "xrp-dev/codec";
import { Client, ClientError } from "xrp-dev/client";
import { Wallet } from "xrp-dev/wallet";

const tx = { TransactionType: "Payment", Account: "rrrrrrrrrrrrrrrrrrrrrhoLvTp", Destination: "rrrrrrrrrrrrrrrrrrrrBZbvji", Amount: "1", Fee: "10", Sequence: 1, SigningPubKey: "" };
const ok = isValidClassicAddress(tx.Account);
const hash = hashTransaction(encode(tx));

// Send a payment on the testnet: build, autofill, sign, submit and wait until it is validated.
const client = new Client("testnet");
const wallet = Wallet.fromEntropy(crypto.getRandomValues(new Uint8Array(16)));
try {
  const filled = await client.autofill({ TransactionType: "Payment", Account: wallet.address, Destination: tx.Destination, Amount: "1000000" });
  const result = await client.submitAndWait(wallet.sign(filled).tx_blob);
  console.log(result.transaction_result); // "tesSUCCESS", or a "tec…" code: applied, but it failed
} catch (e) {
  // reason: "http", "timeout", "rippled_error", "rejected", "expired", "aborted", ...; code: rippled's own ("actNotFound", "temBAD_FEE"), when the node sent one
  if (e instanceof ClientError) console.error(e.reason, e.code);
}
await client.disconnect();
```

`autofill` fills the fee rippled charges the transaction, up to `maxFeeDrops` (default 100000 drops, 0.1 XRP). `AccountDelete`, `AMMCreate` and `LedgerStateFix` cost one owner reserve increment (0.2 XRP), so pass a higher `maxFeeDrops` for them. For a multisigned transaction pass the number of signatures before anyone signs, then merge the blobs:

```ts
const filled = await autofill(client, tx, { signersCount: 2 });
const blobs = [alice, bob].map((wallet) => wallet.sign(filled, { multisign: true }).tx_blob);
await submitAndWait(client, combineSigners(blobs).tx_blob);
```

`paginate` reads a method that answers in pages, every page from the same validated ledger (a history such as `account_tx` spans ledgers, and goes on from where the page before ended); `createFailoverClient` tries the next node when one is unreachable (`timeout`, `http`, `closed`), overloaded or out of sync (`tooBusy`, `noNetwork`, ...):

```ts
const client = createFailoverClient([createRpcClient({ url: "https://xrplcluster.com/" }), createRpcClient({ url: "https://s1.ripple.com:51234/" })]);
for await (const line of paginate(client, "account_lines", { account }, "lines")) console.log(line);
```

`client.request("account_info", { account })` and xrpl.js' `client.request({ command: "account_info", account })` both resolve to the node's `result`, typed `unknown`: check the fields you read before using them. A `wss://` URL gives a WebSocket client; `"mainnet"`, `"testnet"` and `"devnet"` name the public nodes. Every call takes `{ signal }` to abort it (it rejects with `ClientError` reason `aborted`) and `autofill`, `submit`, `submitAndWait` take `{ timeoutMs }` to bound it (reason `timeout`). A client you write yourself is handed that `signal` as `request(method, params, { signal })`; ignore it and the call still stops waiting, but your request keeps running. A `WebSocket` client's `close()` / `disconnect()` is not final: a later request opens a new socket. On a WebSocket a timeout fails only the request that timed out; the socket is replaced after three timeouts in a row with nothing heard from the node in between. `maxBodyBytes` (default 5 MiB) caps one HTTP body or one WebSocket message; a WebSocket message over it fails the socket with `too_large`. `submitAndWait` takes `timeoutMs` as one deadline for the whole call; once the transaction is submitted, errors while polling are retried until that deadline, and only a `tem` first answer is `rejected` at once: a `tel` or `tef` answer (a resubmitted blob's `tefALREADY`, `tefPAST_SEQ`, `tefNO_TICKET` included) is waited for, since a node may keep the transaction and apply it later. The end is read from the account in a validated ledger: `expired` when it is past `LastLedgerSequence` with the Sequence or Ticket unused, `rejected` when the account's history names another transaction that used it. A client you write yourself must then answer `ledger`, `tx`, `account_info`, `ledger_entry` (for a Ticket) and `account_tx`.

Everything in `crypto`, `address` and `codec` is synchronous: a result is returned, and a failure throws the entry's error class (`AddressError`, `CodecError`, `CryptoError`). Only the client is asynchronous: its methods return Promises that reject with `ClientError` (`submitAndWait` rejects with `CodecError` for a blob that does not decode, before anything is sent; pass `{ definitions }` for a Xahau blob). The errors are plain `Error` subclasses with `_tag` and `reason`. `crypto`, `address`, `codec`, `auth`, `name` and `wallet` import no `effect`, so a bundle of those subpaths carries none of it; the client, the root `xrp-dev` entry (which re-exports the client) and `xrp-dev/name/server` do. For Effects, import from `xrp-dev/effect/...` instead; the functions and errors are the same, except that `Client`, `submitAndWait`, `paginate` and `createFailoverClient` exist only as Promise code (`xrp-dev/effect/client` has the Effect client). `PasskeyAdapter` and `xrp-dev/mcp` accept either client (`toEffectClient` from `xrp-dev/effect/client` converts one explicitly). 

### The node is the trust boundary

A result is final once a node reports `validated: true`: a quorum of the validators on that node's list (its UNL) signed the ledger. The client takes the node's word for it. It checks neither the validators' signatures nor the quorum, and `createFailoverClient` moves to another node only when one cannot serve; it does not compare answers. A node that lies, or that follows other validators, can report a payment that never happened. Use a node you trust, and run your own for anything that matters. Before you act on a large payment, look its hash up (`tx`) on a second node run by someone else, and require `validated: true` with the same `ledger_index` and result from both.

A `timeout` from `submitAndWait` is not a failure. `LastLedgerSequence` counts ledgers, not time, so when the network stops validating (for about an hour in February 2025) a transaction can still apply after it resumes. Call `submitAndWait` again with the same blob, which can apply only once. Sign a replacement only after `expired` or `rejected`.

## Wallet sign-in (`xrp-dev/auth`)

The server issues a challenge, the wallet signs a text that names it, the server checks both. A challenge is `<unix ms>.<random 128-bit nonce>.<HMAC>`; the HMAC covers `app`, `origin`, the time and the nonce, and the signed text names the app, the origin and, when the app passes one, the account `name` (so a relayed signature cannot register a different permanent name). `origin` is the web origin the page is served from (`https://app.example`): configure it, do not read it from the request. It is required on the server; the browser `login()` passes `location.origin` unless you give `origin`. A challenge from another app or origin, one older than 5 minutes and one in the format before the nonce fail with `challenge_invalid`.

**Replay:** without `consumeChallenge` the server is stateless and a captured signed login can be replayed until its challenge expires (5 minutes). To make a challenge single-use, pass `consumeChallenge(nonce, expiresAtMs)`; it is called once per correctly signed login and must return `false` (sync or async) if it has seen the nonce, which makes `verifyLogin` answer `challenge_used`. It must be atomic: with several servers use a database insert that fails on a duplicate, and delete rows after `expiresAtMs`.

```ts
import { createChallenge, verifyLogin } from "xrp-dev/auth";

const ORIGIN = "https://app.example";
const spent = new Map<string, number>(); // nonce -> expiresAtMs; a DB table with a UNIQUE nonce (insert-or-fail) works across servers
const consumeChallenge = (nonce: string, expiresAtMs: number) => {
  for (const [n, at] of spent) if (at < Date.now()) spent.delete(n);
  return spent.has(nonce) ? false : (spent.set(nonce, expiresAtMs), true);
};

app.get("/api/auth/challenge", async (c) => c.json({ challenge: await createChallenge(c.env.JWT_SECRET, { app: APP, origin: ORIGIN }) }));
app.post("/api/auth/login", async (c) => {
  const { challenge, signature, publicKey, proof, name } = await c.req.json<any>(); // never spread the body: it must not set `app`, `origin` or `now`
  const r = await verifyLogin(c.env.JWT_SECRET, { app: APP, origin: ORIGIN, challenge, signature, publicKey, proof, name, consumeChallenge }); // `{ address }` or `{ code }`; the credential is `{ signature, publicKey }` or `{ proof }` (TypeScript wants one of them; the body here is `any`)
  // set the session for r.address
});
```

Failures: `invalid_request` (no credential, or `proof` over 4096, `signature` over 160, `publicKey` over 66, `name` over 128 characters), `challenge_invalid`, `signature_invalid`, `challenge_used`.

## Unique names (`xrp-dev/name`)

Every app that signs up with a passkey binds one unique, immutable name to the account when it is created. The rules, the race-safe server flow and the client checks live here once; the app supplies a three-method store over its own table and the copy for the error codes. `xrp-dev/name` (rules and client, plain `Error`s, imports no `effect`) is what a browser bundle takes; `xrp-dev/name/server` adds the Effect-based `validateName` and the store helpers.

Table (SQLite/D1 shown; Postgres and MySQL work the same): `account` and `name` both `UNIQUE`, `name` stored normalised.

```sql
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE UNIQUE INDEX users_account_unique ON users (account);
CREATE UNIQUE INDEX users_name_unique ON users (name);
```

Server (Hono + Drizzle/D1; `create({ account, name })` must be a single insert and must throw on a UNIQUE violation, which is what keeps two racing sign-ups apart):

```ts
import { loginWithName, nameAvailabilityHandler, type NameStore } from "xrp-dev/name/server";

const store = (db: DrizzleD1Database): NameStore<User> => ({
  findByAccount: (account) => db.select().from(users).where(eq(users.account, account)).get(),
  findByName: (name) => db.select().from(users).where(eq(users.name, name)).get(),
  create: ({ account, name }) => db.insert(users).values({ account, name }).returning().get(),
});

app
  .get("/username", nameAvailabilityHandler<Context<Env>>((c) => store(c.get("db")), { reserved: ["gallery"] }))
  .post("/login", async (c) => {
    const r = await loginWithName(c.env.JWT_SECRET, store(c.get("db")), { app: APP, origin: ORIGIN, body: await c.req.json().catch(() => null), reserved: ["gallery"] });
    if ("code" in r) return c.json({ code: r.code, reason: r.reason, message: r.message }, r.status);
    // set the session for r.address (r.user.name, r.created) as before
    return c.json({ address: r.address, name: r.user.name });
  });
```

| Export | What |
| --- | --- |
| `parseName(raw, rules?)` | `{ name }` (trimmed, lower case) or `{ reason }`. `[a-z0-9_]`, 3-20 characters, no leading or trailing `_`, not reserved. `rules`: `{ min?, max?, reserved? }` (extra words) |
| `validateName(raw, rules?)` | `xrp-dev/name/server` only: the same as `Effect<string, NameError>`. `NameError` is a plain `Error` with `_tag`, `code` and `reason` |
| `RESERVED_NAMES`, `NAME_MIN`, `NAME_MAX` | the default rules: auth/ops words, route-like words, `vocab` |
| `registerPasskeyAccount({ store, account, name, ...opts })` | registered account: its row, `created: false`, `name` ignored. New account: needs a valid free `name`. `{ user, created }` or a failure |
| `claimName({ store, account, name, ...opts })` | the insert half: a UNIQUE rejection becomes `name_taken`, or the existing row when this account was just registered |
| `loginWithName(secret, store, { app, origin, body, consumeChallenge?, ...opts })` | `verifyLogin` + `registerPasskeyAccount` on a `POST /login` body; `{ address, user, created }` or `{ code, status, message, reason? }` |
| `checkNameAvailable(store, raw, opts?)`, `nameAvailabilityHandler(store, opts?)` | `{ name, available }`; the handler serves `GET ?name=` (rate-limit it: it is unauthenticated) |
| `isUniqueViolation(error)` | SQLite/D1, Postgres, MySQL; override with `opts.isConflict` |
| `checkNameAvailability(raw, { base?, path?, fetch?, signal? })` | browser: local rules, then `GET /api/auth/username?name=`. For a live check, not for the click |
| `registerWithName(raw, register, rules?)` | browser: local rules only, then `register(name)` is called synchronously (no `await` before it: Safari loses the click's user activation across a fetch and `navigator.credentials.create` fails with `NotAllowedError`). Then connect and `login(adapter, { app, name })` binds the name |
| `createNameChecker({ delayMs?, ...})` | debounced live check: `set(input)`, `get()`, `subscribe(fn)` (fits `useSyncExternalStore`), `destroy()`; states `idle`, `checking`, `available`, `taken`, `invalid`, `error` |
| `nameErrorFrom(error)` | a `NameError` from a `login()` failure (`LoginError` carries `status`, `code`, `reason`) |

Codes are stable; the copy is the app's (`opts.messages` on the server, a `reason` lookup in the UI). A failure is `{ code, reason }`: `name_required` (428, `required`), `name_invalid` (400, `too_short` / `too_long` / `bad_charset` / `bad_edge` / `reserved`), `name_taken` (409, `taken`); the client adds `name_check_failed` (`check_failed`; `NameError` only). `login()` sends `name` in the body and throws a `LoginError` on a non-2xx answer.

**Lost race:** the passkey is created before the server sees the name, so someone can take it in between. `login()` then fails with `name_taken` (`nameErrorFrom(error)?.reason === "taken"`) and the passkey is left without an account. That is accepted: show the error and let the user choose another name (the same passkey signs in with the new one, nothing is lost); `createNameChecker` makes it rare.

## x402 gate (`xrp-dev/x402`)

A Hono gate for x402 v2 `exact` payments on XRPL. It needs the optional `hono` peer; it has no Express and no xrpl.js dependency.

```ts run
import { Hono } from "hono";
import { chargeOnDelivery, requirePayment, type X402SettlementContext } from "xrp-dev/x402";

const gate = requirePayment({
  network: "xrpl:1", // required: "xrpl:0" mainnet, "xrpl:1" testnet, "xrpl:2" devnet. There is no default.
  payToAddress: "rYourAddress...",
  price: "1000000", // amount in the asset's smallest unit, as the facilitator expects it
  facilitatorUrl: "https://facilitator.example",
});

// The gate stores the settlement in `c.var.x402`; `chargeOnDelivery` needs the app typed with it.
const app = new Hono<{ Variables: { x402?: X402SettlementContext } }>();
app.use("/api/premium", gate); // the gate is plain middleware: it gates what `app.use` mounts it on
app.get("/api/premium", (c) => c.json({ ok: true }));

// Produce first, charge after: verify -> produce -> settle. Nothing is settled when produce() fails.
app.get("/api/report", (c) => chargeOnDelivery(c, gate, async () => ({ report: "..." })));
```

`requirePayment` throws at construction when `network`, `payToAddress`, `price` or a facilitator is missing, or when an XRP price is not a whole number of drops.

### Cards and other MPP methods (`mpp`)

Pass an [mppx](https://mpp.dev/guides/accept-card-payments) route as `mpp` and the same route also takes MPP payments, such as cards through Stripe's Shared Payment Tokens. `xrp-dev` does not depend on mppx: install `mppx` (and `stripe`) yourself.

```ts
import Stripe from "stripe";
import { Mppx, stripe } from "mppx/server";

const mppx = Mppx.create({
  methods: [stripe.spt({ client: new Stripe(env.STRIPE_SECRET_KEY), networkId: env.STRIPE_NETWORK_ID, paymentMethodTypes: ["card"] })],
  secretKey: env.MPP_SECRET_KEY,
});

const gate = requirePayment({
  network: "xrpl:0",
  payToAddress: "rYourAddress...",
  price: "1000000",
  facilitatorUrl: "https://facilitator.example",
  mpp: mppx.charge({ amount: "1", currency: "usd", decimals: 2 }), // $1.00 by card
});
app.use("/api/premium", gate);
```

- The `402` carries both offers: x402 in `PAYMENT-REQUIRED` (and the JSON body), MPP in `WWW-Authenticate: Payment`. With `html` on `stripe.spt`, a browser gets mppx's card page instead of the JSON body, with the x402 header still on it.
- A request with `Authorization: Payment ...` (`Payment-Authorization` when your mppx has `requiresAuth`) is charged through mppx before the handler runs; the response gets mppx's `Payment-Receipt`. `c.var.x402` stays unset, since no XRPL settlement happened. A request with `PAYMENT-SIGNATURE` takes the x402 path.
- A route whose mppx method settles `after-handler` is charged once the handler answered: the response is the receipted one, or mppx's `402` when that settlement fails and `500` when its outcome is unknown (both without the handler's headers). A method's management action (a session's channel open or voucher) is answered by mppx without running the handler.
- A paid response is `Cache-Control: no-store` and varies on `Authorization`, `Payment-Authorization` and `PAYMENT-SIGNATURE`, also when the handler returns its own `Response`. mppx's refusal of a credential is passed on as it is, with its own `no-store`.
- `chargeOnDelivery` offers x402 alone: it settles only after `produce()`, which an MPP charge cannot wait for.
- It runs on Cloudflare Workers too: mppx imports `node:util`, which workerd provides (tested under its default compatibility flags).

### Mounting

Mount the gate with `app.use(path, gate)`. It works the same under `app.route("/api", sub)`.

The gate has no `path` option: it would be compared against the full request path, so under a sub-app (`/api`) a `path: "/premium"` would never match and let every request through. `requirePayment` throws if it sees `path`.

### What the gate does

- **Invoice binding.** An invoice is stored with a fingerprint (SHA-256 of network, asset and issuer, amount, `payTo` and resource URL). A payment is accepted only when the fingerprint matches what this gate asks of this request now. An invoice issued by a cheap route cannot open a dear route, even when both gates share one `InvoiceStore`. A refused invoice stays valid for the gate that issued it. The fingerprint is kept in the stored rows' `extra` and is never sent to clients; a store must therefore persist `extra` (any JSON store does). An invoice stored without a fingerprint is refused.
- **OPTIONS.** Only a genuine CORS preflight (`OPTIONS` with both `Origin` and `Access-Control-Request-Method`) skips the gate. Every other `OPTIONS` is gated like a `GET`. Put `cors()` before the gate and do not serve content from an `OPTIONS` handler: anyone can send the two preflight headers.
- **Always settles.** There is no verify-only mode: a gate that verified and never settled would deliver for free for ever. `chargeOnDelivery` is the one place that verifies, produces and then settles.
- **Settlement result.** The gate delivers only when the facilitator answers `success` with a non-empty string `transaction` and, if it names a `network`, the gate's own. A `success: false` answer is a failed settlement (`402`, `settle_failed:...`), except an `errorReason` that starts with `submit_failed:` or `validation_failed:` or is `submit_missing_tx_hash`: the transaction may have been sent, so that answers `409 settlement_status_unknown` like the case below. A success without a transaction or on another network answers `409 settlement_status_unknown` (`retryable: false`): money may have moved, so the gate does not invite a second payment. The invoice stays claimed until it expires (`invoiceTtlSeconds`), so the same signature cannot be retried; the client asks for a new invoice. A settle the facilitator reports as not attempted and retryable answers `503` with `Retry-After`.
- **Payment options.** The `accepted` option in the payment header must match an issued row on scheme, network, amount, asset, `payTo`, timeout, invoice id and issuer, so two options that differ only by issuer are told apart.
- **Caching.** `402` responses, gate errors and paid responses carry `Cache-Control: no-store` and `Vary: PAYMENT-SIGNATURE` (with `mpp`, also on `Authorization` and `Payment-Authorization`), also when the handler returns its own `Response`.

### The facilitator is the trust boundary

The gate checks that the facilitator answered for this payment. It does not look at the ledger. That the transaction paid the right destination, the right amount and the right asset, and that it is in a validated ledger, is what the facilitator's `/verify` and `/settle` promise. Use a facilitator you trust, and run your own for anything that matters.

### Invoice stores

The default store keeps invoices in memory (at most 10,000; the oldest unpaid one is evicted) and is for one process. For several processes or a restart, pass `invoiceStore`:

```ts
type InvoiceStore = {
  put(invoiceId, reqs, { ttlSeconds }): void | Promise<void>;
  get(invoiceId): PaymentRequirements[] | undefined | Promise<...>;
  consume(invoiceId): void | Promise<void>;
  claim?(invoiceId, { ttlSeconds }): boolean | Promise<boolean>; // atomic
  release?(invoiceId): void | Promise<void>;
};
```

A store shared by several processes **must implement `claim`**. It is an atomic test-and-set: the first caller for an id gets `true`, every other caller gets `false` until the claim is released or its TTL ends. With Redis that is `SET claim:<id> 1 NX EX <ttlSeconds>`. The gate passes the invoice's TTL (`invoiceTtlSeconds`) as `ttlSeconds`. It calls it for each paid request, in addition to its in-process lock, and answers `409 payment_in_progress` when it returns `false`. Without `claim`, two processes can both verify, produce and deliver the same payment.

Implement `release` too (`DEL claim:<id>`): the gate calls it when the request ends, so a failed attempt can be retried at once instead of after the claim's TTL. A claim also ends with `consume`. After a settlement whose outcome is unknown the gate does not call `release`: the claim stays for the whole invoice TTL, so a different signed payment for the same invoice cannot settle again. A store without `claim` cannot hold it. The same goes for a `consume` that fails after the payment settled: the request is served, and the claim keeps the invoice shut.

## MPP `xrpl` charge (`xrp-dev/mpp/server`, `xrp-dev/mpp/client`)

The `xrpl` payment method of [MPP](https://mpp.dev/payment-methods/xrpl/charge), `charge` intent, for [mppx](https://github.com/wevm/mppx): one XRP Ledger `Payment` per paid request, in XRP, an issued currency or an MPT. It follows [draft-xrpl-charge-00](https://paymentauth.org/draft-xrpl-charge-00.html) and speaks the wire format of [`xrpl-mpp-sdk`](https://github.com/ripple/xrpl-mpp-sdk) (tested against 0.1.0-beta.4 in both directions), so either side may be the other implementation. It needs no xrpl.js and runs on Cloudflare Workers without `nodejs_compat`. Install `mppx` (`^0.23.5 || ^0.24.0`) yourself.

```ts
import { Mppx, Store } from "mppx/server";
import { charge } from "xrp-dev/mpp/server";

const mppx = Mppx.create({
  methods: [charge({ recipient: "rYourAddress...", network: "mainnet", store: Store.memory() })],
  secretKey: env.MPP_SECRET_KEY,
});

const result = await mppx.charge({ amount: "1000000" })(request); // 1 XRP, in drops
if (result.status === 402) return result.challenge;
return result.withReceipt(Response.json({ data: "paid" }));
```

```ts
import { Fetch } from "mppx/client";
import { charge } from "xrp-dev/mpp/client";
import { Wallet } from "xrp-dev/wallet";

const pay = Fetch.from({ methods: [charge({ wallet: Wallet.fromSeed(seed), network: "mainnet", maxAmount: "2000000" })] });
const res = await pay("https://api.example.com/paid");
```

- **Pull (default) and push.** The client signs and sends the blob, and the server submits it; a refused payer has spent nothing. With `mode: "push"` (or `context: { mode: "push" }` on one request) the client submits and sends the hash. Either way the server answers only once the payment is in a validated ledger (`minLedgerConfirmations`, default 1), and the receipt carries `txHash` (also the `reference`) and `ledgerIndex`.
- **What the server checks**, before it sends anything to the node: the challenge is this route's (amount, currency, recipient, and `destinationTag`, `sourceTag` when the route sets them) and has not expired; the Payment is from the account the credential's `did:pkh:xrpl:{network}:{address}` names, to the recipient, for the exact amount and asset, without `tfPartialPayment`, with an `InvoiceID` of SHA-512Half of the challenge id, or the `invoiceId` of a challenge xrpl-mpp-sdk issued with one (required for a hash unless `allowUnboundPushMode` is set, which lets any earlier payment with the same terms pass, and when the challenge names one; a blob without one is refused when its Sequence or Ticket is already spent, since anyone can read an earlier payment off the ledger); a blob also has a signature that verifies and a `LastLedgerSequence` (required) that cannot outlive `expires`; a hash is taken only for a challenge whose `expires` is within `maxChallengeLifetime`, so its age can be bounded. After validation it checks the Payment again as the ledger recorded it, against `delivered_amount`. Once a blob is submitted, only a `tem` answer ends it at once; a `tel` or `tef` answer is waited on like the rest (`tefALREADY`, `tefPAST_SEQ` or `tefNO_TICKET` may be the blob itself, already applied): the validated ledger decides, and a busy node is asked again until `pollTimeout`. A hash must also be validated after the challenge could have been issued, and a blob within `maxChallengeLifetime` (default 5 minutes). A route cannot set `methodDetails.invoiceId` (a type error, and an error on its first request): shared by several challenges, it would let a stranger who reads a payment's hash off the ledger present it before the payer does. To name an order, set `externalId`, which the receipt repeats, or a `destinationTag` of its own.
- **The store is the replay protection.** Each challenge and each transaction hash is claimed once, by a compare-and-set, for the longer of the time left until `expires` and `maxChallengeLifetime`, plus `pollTimeout` and a minute (a confirmed hash's record from its confirmation). It must be shared by every process that serves the realm and survive a restart: `Store.memory()` is for one process; otherwise use an atomic store of mppx, such as `Store.durableObject`, `Store.d1`, `Store.postgres`, or `Store.redis` given an `update`. The keys and records are xrpl-mpp-sdk's, so the two can share a store while you move from one to the other. A failure before a blob is sent, or on a hash, frees the claims so the credential can be sent again. A submitted blob keeps them, since it may still settle: sent again, the same credential is answered from the ledger instead of a second submit, and the payment buys one receipt however often it is looked up. A paid hash stays recorded as long as any later challenge could still take it.
- **Errors** are mppx's problem details on a `402`: `payment-expired` for an expired challenge, `invalid-challenge` for an already answered one, `malformed-credential`, and `verification-failed` with a reason that starts with a code: `[AMOUNT_MISMATCH]`, `[RECIPIENT_MISMATCH]`, `[SOURCE_MISMATCH]`, `[PARTIAL_PAYMENT]`, `[UNBOUND_PAYMENT]`, `[INVOICE_ID_MISMATCH]`, `[TAG_MISMATCH]`, `[INVALID_SIGNATURE]`, `[LAST_LEDGER_REQUIRED]`, `[LAST_LEDGER_TOO_LATE]`, `[CHALLENGE_TOO_SHORT]` (it expires before another ledger closes), `[NOT_A_PAYMENT]`, `[PAYMENT_TOO_OLD]`, `[REPLAY_DETECTED]` (a transaction already used for another challenge), `[SUBMISSION_FAILED]` (also a challenge whose terms are not this route's), or one of a ledger result such as `[INSUFFICIENT_BALANCE]`. A ledger result is described, never quoted. mppx's client answers a `verification-failed` by paying the fresh challenge again, so a payer whose payment fails on the ledger in pull mode pays a fee for each try. A payment that may still settle is therefore a `500` (`internal-payment-error`), not a `402` with a challenge: a submitted blob the ledger has not decided within `pollTimeout`, a node that stops answering, a hash the node does not know, or a hash for a challenge whose `expires` is beyond `maxChallengeLifetime` (keep the routes' `expires` within it). The payer sends the same credential again to have it settled, which works until the challenge's `expires`, and must not pay a fresh challenge meanwhile. After 0.24.0 mppx answers these cases with a `402` `payment-outcome-unknown` that carries no challenge, and its client sends the credential again by itself. Keep `expires` well above `pollTimeout`, so there is time left to.
- **`externalId` is not matched against the route**: a credential issued for one order also pays for another at the same price, once. Fulfil the order the receipt's `externalId` names, not the one in the request, or give each order its own `destinationTag`, which is matched.
- **When the network stops validating**, the node refuses new payments after two minutes, so nothing more is sent. A payment sent just before that can still settle when the network resumes. If the challenge's `expires` has passed by then, its credential is refused (`payment-expired`; the draft's section 9.1 requires it), so the payer paid and got nothing. mppx's client does not pay again on that answer since 0.23.5. Log these payments and look them up later. Refund a payment that settled only when no receipt names it: the payer may have sent the same credential again and been served. Count each hash once, since every undecided try is logged:

  ```ts
  mppx.on("payment.failed", ({ credential, error }) => {
    // The outcome is unknown: a 500, or after mppx 0.24.0 this error. A pull payment's hash is hashTransaction(blob), from xrp-dev/codec.
    if (error.status === 500 || error.name === "PaymentOutcomeUnknownError") console.error("undecided", credential?.payload);
  });
  // Served: never refund this hash.
  mppx.on("payment.success", ({ receipt }) => console.log("served", receipt.reference));
  ```

- **The node** is the public one of `network` unless `rpcUrl` says otherwise (`https://` JSON-RPC or `wss://`). Settlement rests on what it says, so a plaintext URL off loopback needs `allowInsecureTransport`, and before it settles anything the server checks that the node's `network_id` is `network`'s (a mainnet node may leave it out); a node on another network fails the request with a 500.
- **The client** refuses (throws `[CHALLENGE_REJECTED] ...`) before it signs: a challenge for another network than `network` (one key controls the same address on every network), a recipient outside `expectedRecipient`, an amount above `maxAmount` (the price; an issuer's transfer fee and the network fee come on top), a currency outside `allowedCurrencies`, an `expires` too close for the payment to be validated before it (two more ledgers in push mode, which pays before it presents), or, with `rpcUrl`, a node whose `network_id` is not the challenge's network or is missing (allowed for mainnet only). The time left is measured again after each wait on the node and on the signer. In push mode a lost answer to the submit throws `PaymentPendingError`: the payment may still be applied, so look its `hash` up (`tx`) before paying again. `wallet` is anything with `address` and `sign(tx)` returning `{ tx_blob, hash }`, such as a `Wallet` of `xrp-dev/wallet`; no seed is taken. For an issued currency or an MPT whose issuer charges a transfer fee, the Payment carries a `SendMax` that covers it (for an MPT, rounded up to a whole unit). The client does not search paths: it pays in the challenged token only.
- **Not included**, compared with xrpl-mpp-sdk: the `session` intent (payment channels), recipient setup (`prepareRecipient`, `autoTrustline`), the client's preflight and cross-issuer path finding, and its default `SourceTag`. The server does not check that the recipient holds the trustline or MPToken a charge needs (the draft's section 6.3): set it up before you charge in that token, or every payment fails on the ledger.

Repository and issues: <https://github.com/dayjobdoor/xrp-dev>. MIT.
