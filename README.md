# xrp-dev

XRPL SDK for workerd, Bun, browsers and Node (`xrp-dev`: plain functions and Promises, with an [Effect](https://effect.website) API under `xrp-dev/effect`; `xrp-dev/mcp`'s tools are Effects), published as the single npm package [`xrp-dev`](packages/core/README.md).

| Directory | Ships as |
| --- | --- |
| [`packages/core`](packages/core) | `xrp-dev`, `/crypto`, `/address`, `/codec`, `/client`, `/effect` and `/effect/{crypto,address,codec,client}`, `/xahau`, `/auth`, `/name`, `/name/server`. Holds no keys; entries in [requirements](docs/requirements.md) |
| [`packages/wallet`](packages/wallet) | `xrp-dev/wallet`, `xrp-dev/effect/wallet`, `xrp-dev/passkey`: the only key-holding code, plus an xrpl-connect passkey adapter |
| [`packages/mcp`](packages/mcp) | `xrp-dev/mcp`, bin `xrp-dev-mcp`: XRPL tools for MCP servers. Reads and prepares; never signs |
| [`packages/x402`](packages/x402) | `xrp-dev/x402`: Hono gate for x402 v2 exact payments, and MPP payments beside it (documented in the [core README](packages/core/README.md#x402-gate-xrp-devx402)) |
| [`packages/mpp`](packages/mpp) | `xrp-dev/mpp/server`, `xrp-dev/mpp/client`: the MPP `xrpl` charge for mppx, wire-compatible with xrpl-mpp-sdk (documented in the [core README](packages/core/README.md#mpp-xrpl-charge-xrp-devmppserver-xrp-devmppclient)) |
| [`skills`](skills) | Agent Skills for code that uses the package |

```sh
mise install     # bun and node, pinned in mise.toml
bun install
mise run check   # lint, typecheck, tests, bundle budgets, pack + consumer check
```

Contributing and release rules: [AGENTS.md](AGENTS.md). Changes: [CHANGELOG.md](CHANGELOG.md). MIT.
