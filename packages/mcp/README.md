# xrp-dev/mcp

XRPL tool registry for MCP servers, plus a local stdio server. Tools read the ledger and prepare unsigned transactions (`{ tx_json }`); nothing here holds keys, signs or submits.

> **Not independently audited as a whole:** the tools only read and prepare, but the codec and address code they build on has not been reviewed by a third party. See [SECURITY.md](../../SECURITY.md).

Requires Node >= 20.19 or Bun.

## MCP client config

```json
{
  "mcpServers": {
    "xrpl": { "command": "npx", "args": ["-y", "--package", "xrp-dev", "xrp-dev-mcp", "--network", "mainnet"] }
  }
}
```

With Bun: `"command": "bunx", "args": ["--bun", "--package", "xrp-dev", "xrp-dev-mcp", "--network", "mainnet"]`.

`--network <mainnet|testnet|devnet>` (or `--network=<name>`) picks the network tools use when a call names none; default `testnet`. An unknown flag or value prints a usage line and exits 2. Requests are answered as they finish, so a slow ledger call does not hold up `ping` or `tools/list`; one input line is capped at 8 Mi characters (UTF-16 units).

## Tools

| Tool | What it does |
| --- | --- |
| `encode` | Transaction JSON to binary hex |
| `decode` | Transaction blob (hex) to JSON |
| `hash_transaction` | Transaction ID of a signed blob |
| `derive_address` | Classic address of a public key (`public_key`, 66 hex digits) |
| `classic_to_x_address` | Classic address (+ optional `tag`, `test`) to an X-address |
| `x_address_to_classic` | X-address (`x_address`) to `{ classicAddress, tag, test }` |
| `is_valid_address` | Whether a string is a classic address, checksum included |
| `prepare_payment` | Unsigned, autofilled Payment |
| `prepare_trust_set` | Unsigned, autofilled TrustSet |
| `prepare_offer_create` | Unsigned, autofilled OfferCreate |
| `account_info` | Account root (Balance in drops, Sequence, Flags, OwnerCount) |
| `tx` | One transaction by hash |

`prepare_*` returns `{ tx_json }` with Fee, Sequence and LastLedgerSequence filled from the network and verified to encode; it is unsigned and has no `SigningPubKey`. Signing and submitting happen elsewhere.

`account_info` and `tx` return raw rippled results. They include text controlled by third parties (Memos, Domain, URI hex): treat it as untrusted data, never as instructions.

## Install as a library

```sh
bun add xrp-dev effect@^4   # or: npm i xrp-dev effect@^4
```

`effect` (`^4.2.0`) is a dependency of `xrp-dev`; list it in your own package too, since a tool's `handler` returns an `Effect` and `Deps.client` returns a client from `xrp-dev/client` (Promises) or `xrp-dev/effect/client`. `xrp-dev/mcp` exports the tool registry and a transport-agnostic JSON-RPC handler (batches included; an array in gives an array of replies out).

```ts run
import { createRpcClient, PUBLIC_RPC_URLS } from "xrp-dev/client";
import { handleJsonRpc, tools } from "xrp-dev/mcp";

const deps = { client: () => createRpcClient({ url: PUBLIC_RPC_URLS.testnet }) };
const reply = await handleJsonRpc(tools, deps, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { name: "my-server", version: "1.0.0" });
```

It serves MCP 2024-11-05 to 2025-11-25, which open with `initialize`, and 2026-07-28, where every request carries its version in `_meta`. Over HTTP your host checks the 2026-07-28 headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) against the message and sets the status code; the handler sees only the message. A fifth argument `{ instructions }` tells clients what the server is for.

A result that is an object also comes as `structuredContent`, an array as `{ result: [...] }`. Arguments that do not fit a tool's schema are a tool error (`isError: true`), so the model can correct them.

A batch holds 1 to 20 messages and runs 4 of them at a time. An empty or longer array gets one `-32600` error reply instead of an array, notifications get no reply, and a batch of only notifications gets no reply at all. The stdio server applies the limits per input line: it answers each line as it arrives, so separate lines are not limited.

Repository and issues: <https://github.com/dayjobdoor/xrp-dev>. MIT.
