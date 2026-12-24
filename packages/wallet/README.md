# xrp-dev/wallet

The only key-holding package of [xrp-dev](https://github.com/dayjobdoor/xrp-dev/tree/main/packages): derive XRPL wallets from entropy, seeds, Secret Numbers or a passkey, sign transactions (refusing the ones that hand the account to another key), and an [xrpl-connect](https://www.npmjs.com/package/xrpl-connect) passkey adapter. Built on [`xrp-dev`](https://www.npmjs.com/package/xrp-dev); runs on workerd, Bun, browsers and Node.

> **Not independently audited as a whole:** the curves and RIPEMD-160 come from [`@noble/curves`](https://github.com/paulmillr/noble-curves) / [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) through `xrp-dev` (audited, per the noble README: Trail of Bits 2023 and Aug 2026, Cure53 2024, Kudelski 2023; algorithmic constant time, which JavaScript cannot fully guarantee). The key derivation, seed and Secret Numbers code, transaction checks, passkey adapter and glue are this repository's and have had no third-party audit. Sign on the key owner's own device rather than in a service that signs for remote callers.

## Install

```sh
bun add xrp-dev   # or: npm i xrp-dev
```

Published as a subpath of `xrp-dev`, not its own package. `xrp-dev/wallet` is plain TypeScript: functions return values and throw [`WalletError`](#walleterror-reasons) (`sign` and `signBatch` also throw `CodecError`), and only the passkey's HKDF is asynchronous (`Wallet.fromPrf`, `entropyFromPrf`). The same functions returning `Effect`s are under `xrp-dev/effect/wallet`, a thin adapter over them (`effect` is a regular dependency of `xrp-dev`, nothing to add); `xrp-dev/wallet` itself imports no `effect`. `WalletError` is a plain `Error` with `_tag`, `reason` and, for `bad_checksum`, `position`. `signingRefusal` and `xrp-dev/passkey` are the same in both. For `xrp-dev/passkey` only, `xrpl-connect` `^1.0.0` and `xrpl` `^4 || ^5 || ^6` are optional and used for types only (never loaded at runtime; xrpl 6 itself needs Node 22.12 or later). ESM-only.

## Wallet

Every function returns its value or throws a [`WalletError`](#walleterror-reasons); `sign` and `signBatch` also throw the `CodecError` of `xrp-dev/codec` for a transaction the codec cannot serialize.

```ts run
import { Wallet } from "xrp-dev/wallet";

const wallet = Wallet.fromSeed("snoPBrXtMeMyMHUVTgbuqAfg1SUTb");
const { tx_blob, hash } = wallet.sign({
  TransactionType: "Payment",
  Account: wallet.address,
  Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
  Amount: "1000000",
  Fee: "12",
  Sequence: 7,
  LastLedgerSequence: 1000,
});
wallet.destroy();
```

| Constructor | Input | Notes |
| --- | --- | --- |
| `Wallet.fromEntropy(entropy, { algorithm? })` | 16 bytes | `algorithm`: `"secp256k1"` (default, like xrpl.js and Xaman) or `"ed25519"`. Your buffer is not zeroed; it is yours. |
| `Wallet.fromSeed(seed)` | `s…` seed string | Algorithm comes from the seed. |
| `Wallet.fromSecretNumbers(input, { algorithm? })` | 48 digits (a string with any or no separators, or an array of 8 groups) | XLS-12 Secret Numbers. |
| `await Wallet.fromPrf(prf, { salt?, info?, algorithm? })` | 32+ byte WebAuthn PRF output | HKDF-SHA256, salt and info default to `xrp-dev/prf/v1`, to 16 bytes of entropy. |

A wallet exposes `address`, `publicKey` and `algorithm`. Its `toJSON`, `toString` and `util.inspect` show the address and public key only.

- `sign(tx, { multisign?, definitions? })` returns `{ tx_blob, hash }`. With `multisign: true` it adds this wallet's entry to `Signers` (the transaction's `Account` is another account); a transaction that already has `Signers` is rejected; merge the signers' blobs with `combineSigners` from `xrp-dev/codec`. The single-sign path signs for this wallet's address only: it must be the transaction's `Delegate`, or its `Account` when there is none (else `bad_tx`). It does not autofill: set `Fee`, `Sequence` and `LastLedgerSequence` (`autofill` from `xrp-dev/client`). `Flags` must be a number. `definitions` are the codec tables of the ledger: pass `XAHAU_DEFINITIONS` (from `xrp-dev/xahau`) for Xahau; the refusals below are checked on the transaction decoded with them, so use only tables you trust: ones that rename a type hide it from the refusals.
- `signBatch(tx, { definitions? })` approves a `Batch` that another account submits; see [Batch](#batch).
- `signMessage(bytes)` returns the hex signature, byte-compatible with ripple-keypairs' `sign`. It refuses bytes that start with an XRPL hash prefix (`STX\0`, `SMT\0`, …; three upper-case letters and a zero byte): a signature over those is a valid transaction. Refusal is `bad_message`.
- `destroy()` zeroes the key bytes the wallet owns (a `Uint8Array`; BigInt copies made inside the curve code cannot be erased); every later sign throws `destroyed`. A sign already in flight finishes with its own copy of the key.

### Helpers

- `await entropyFromPrf(prf, { salt?, info? }?)`: the PRF → 16-byte entropy step of `fromPrf`, e.g. to show the Secret Numbers backup of a passkey account.
- `entropyToSeed(entropy, algorithm?)`: the classic `s…` backup string.
- `toSecretNumbers(entropy)`: the 8 six-digit groups for 16 bytes of entropy.

### Refusals

`signingRefusal(tx)` returns a message (Japanese, as the app shows it) or `undefined`. It refuses:

- `SetRegularKey`, `SignerListSet`, `DelegateSet`: they hand control of the account to another key. `SetHook` (Xahau): it installs code that can block or emit transactions for the account. `Import` (Xahau): refused when the XPOP's inner XRPL transaction is `SetRegularKey` or `SignerListSet` (Xahau carries the keying over to the account) or when the XPOP cannot be read. An inner `AccountSet`, the standard burn-to-mint transaction, stays signable: Xahau carries only the account's own mainnet flags over.
- `AccountSet` with `SetFlag: 4` (`asfDisableMaster`).
- `Batch`: when any inner transaction is one of the above, is itself a `Batch`, or cannot be read. The message names its position.
- Any transaction whose `TransactionType` is not a string (fail closed).

`Wallet.sign` and `signBatch` apply this to what they actually sign: they encode your object once, decode the blob, check the decoded JSON and sign that, so numeric type codes (`5`, `12`, …) and getters that change between reads, also inside a Batch, cannot slip through. A refusal is `WalletError` reason `refused`. `PasskeyAdapter` applies the same refusals before it prompts. They hold for every signer in this package and are not configurable.

### Batch

A `Batch` applies up to 8 transactions together. The refusals look only at who controls the account: show every inner transaction to the user before signing. Each inner transaction is unsigned and pays no fee of its own, and `autofill` does not fill it: set `Fee: "0"`, `SigningPubKey: ""`, `Flags` with `0x40000000` (`tfInnerBatchTxn`) and its `Sequence`, which for the Batch's own account follows the Batch's.

```ts
import type { TxJson } from "xrp-dev/codec";

const inner = (tx: TxJson) => ({ RawTransaction: { ...tx, Fee: "0", SigningPubKey: "", Flags: 0x40000000 } });
const batch = await autofill(client, {
  TransactionType: "Batch", Account: alice.address, Sequence: 7, Flags: 0x00010000, // tfAllOrNothing
  RawTransactions: [
    inner({ TransactionType: "Payment", Account: alice.address, Destination: bob.address, Amount: "3", Sequence: 8 }),
    inner({ TransactionType: "Payment", Account: bob.address, Destination: alice.address, Amount: "5", Sequence: 21 }),
  ],
}, { signersCount: 1 }); // one approval besides Alice's own signature
const { tx_blob } = alice.sign(bob.signBatch(batch));
```

Every other account with a transaction in the Batch approves it with `signBatch`, which returns the transaction with that account's entry in `BatchSigners`; pass it from one account to the next. `requiredBatchSigners(tx)` in `xrp-dev/codec` lists them. An approval covers the Batch's account, sequence, flags and all inner transactions, not its fee.

## Passkey adapter

`xrp-dev/passkey` is a `WalletAdapter` for xrpl-connect. The key is derived on the device from the passkey's WebAuthn PRF output (secp256k1 by default, `algorithm: "ed25519"` optional) and never leaves the browser.

```ts
import { PasskeyAdapter, registerPasskey } from "xrp-dev/passkey";
import { createRpcClient, PUBLIC_RPC_URLS } from "xrp-dev/client";
import { WalletManager } from "xrpl-connect";

const { credentialId, account } = await registerPasskey({
  rp: { name: "My app" },
  user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "me", displayName: "Me" },
});
// `account.secretNumbers` is the only backup besides the passkey itself: show it once.

const adapter = new PasskeyAdapter({
  network: { id: "testnet", name: "Testnet", wss: "wss://s.altnet.rippletest.net:51233" },
  client: createRpcClient({ url: PUBLIC_RPC_URLS.testnet }),
  credentialId,
});

const walletManager = new WalletManager({ adapters: [adapter], network: "testnet" });
const { address } = await walletManager.connect("xrp-dev-passkey");
```

- `registerPasskey({ rp, user, credentials?, algorithm?, derivation? })` creates a resident, user-verified passkey with PRF enabled and returns `{ credentialId, account: { address, secretNumbers, algorithm } }`. It leaves no unusable passkey behind: a browser that reports no PRF support (`getClientCapabilities`) is refused before anything is created; an authenticator that only reports `enabled` is asked once more with the new credential; when no PRF result arrives the credential is reported to the OS with `signalUnknownCredential` (best effort) and the call throws a `PasskeyError`. `rp.id` is the passkey's RP ID (the page's domain when omitted); give `PasskeyAdapter` the same value as `rpId` to use the passkey from another origin that the RP ID allows.
- `PasskeyAdapter` options: `network` and `client` (required; the client of `xrp-dev/client`, or the Effect one of `xrp-dev/effect/client`), `rpId` (the RP ID the passkey was created with, `rp.id` of `registerPasskey`; the page's domain when omitted), `credentialId` (limits `connect` to one passkey), `credentials` (defaults to `navigator.credentials`; for tests), `algorithm` (`"secp256k1"` default or `"ed25519"`; must match how the account was created), `derivation` (see below), `networkId` (`NetworkPreset.networkId`; above 1024 it is added to every transaction; Xahau's, 21337 and 21338, need `definitions: XAHAU_DEFINITIONS` from `xrp-dev/xahau`, and another id takes the tables it is given) and `definitions` (codec tables; Xahau's without a `networkId`, or a pair contradicting a network of `NETWORK_PRESETS`, throws `PasskeyError` at construction).
- `connect()` asks for the passkey once to learn the address and public key, remembers which credential was used, and keeps no secret. A `network` other than the configured one is refused before any prompt.
- `sign`, `signAndSubmit` and `signMessage` each run a fresh user-verified ceremony for that credential, derive the key, check that it is the connected account (another passkey is a `PasskeyError`; nothing is signed), sign, and wipe the key. A dismissed prompt is a `PasskeyError` whose message ends with the browser's reason. Every ceremony, and `registerPasskey`'s creation, waits (up to 10 s) for the window's focus first: Firefox and its derivatives refuse a WebAuthn call without it, and a macOS passkey sheet that has just closed has not returned the focus yet. `focused(call, waitMs?)` is exported from `xrp-dev/passkey` for apps that call WebAuthn themselves. `sign` snapshots the transaction once, refuses dangerous types, any `Delegate` and a foreign `Account` before prompting, fills a missing `Account` with the connected address, and autofills `Fee`, `Sequence` and `LastLedgerSequence` through `client`.
- `signAndSubmit` submits through `client`. If submit times out, the connection closes or the node answers `tem`/`tef`/`tel`, it throws a `PasskeyError` whose `hash` and `tx_blob` are the signed transaction. After a timeout or a `tef`/`tel` answer (only `tem` is final) the transaction may still be applied: look `hash` up with the `tx` method before signing again, or the next `Sequence` pays twice.
- Page-load restore: `WalletManager` stores `serializeReconnectOptions()` (public data only: `address`, `publicKey`, `credentialId`, `algorithm`, a fingerprint of the `derivation` inputs) and `reconnect()` hands it back to `connect()`, which then restores the account **without a prompt**. Missing fields, an `algorithm` or `derivation` inputs other than the adapter's, a credential other than its `credentialId` option, or an `address` that is not the address of the stored `publicKey`, make it fail (the manager then returns `null`) instead of prompting. The restored address is only what was stored: every signature still derives the key and refuses when it is not that address, so a tampered store cannot produce a signature for a wrong account.
- `disconnect()` forgets the account; `getAccount()` returns it (`null` when disconnected).

### Runtime

Browsers need a secure context (HTTPS or localhost) and an authenticator with the PRF extension; `isAvailable()` says false without WebAuthn. Which public nodes a browser can call directly (CORS) is in the core README, [Runtime](../core/README.md#runtime).

## WalletError reasons

`bad_seed`, `bad_entropy` (not 16 bytes), `bad_secret_numbers` (not 48 digits in 8 groups of 6), `bad_checksum` (with a 1-based `position`), `bad_prf` (under 32 bytes), `bad_message` (hash prefix), `bad_tx` (`Signers` already present, the transaction's `Delegate` or else its `Account` is not this wallet, or `signBatch` of a transaction that needs no approval of this wallet), `refused` (a refusal above), `destroyed`, and `bad_key` (the curve code rejected a key; no valid input reaches it). A transaction the codec cannot serialize, or a Batch to approve without a `Sequence` or `TicketSequence`, throws `CodecError` instead.

## Security notes

- Passkey signing prompts for every signature. A page that holds a connected adapter cannot spend without a user-verified ceremony each time.
- Zeroing is best-effort. The key, entropy, PRF and hash-digest byte arrays this package allocates are wiped as soon as they are used, also on failures (`test/zeroing.test.ts` looks for copies that survive). Not erasable: JavaScript BigInts and strings (seeds, Secret Numbers, intermediate curve values), buffers inside `@noble/curves` (secp256k1's nonce generator while it signs), the bytes that `xrp-dev/address` decodes a seed into for `Wallet.fromSeed`, and copies a garbage collector may have made. Treat the page's JavaScript context as the trust boundary.
- Never send seeds or private keys to a server.

### Reproducing another app's derivation

The default derivation (PRF input, HKDF salt and info all `xrp-dev/prf/v1`) is fixed for this package's versions. An app that already derives its accounts differently passes the same inputs and gets the same addresses: `derivation: { prfInput, salt, info }` on `registerPasskey` and `PasskeyAdapter`, `{ salt, info }` on `Wallet.fromPrf` and `entropyFromPrf`. `wallet.test.ts` pins one such scheme (salt = SHA-256 of the RP ID, info per algorithm) against its own frozen vectors. Changing any input changes every address derived from the passkey.

Repository and issues: <https://github.com/dayjobdoor/xrp-dev>. MIT.
