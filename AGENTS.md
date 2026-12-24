# xrp-dev

XRPL SDK for workerd, Bun, browsers and Node, published as one npm package, `xrp-dev`. `packages/core` is the published package; `packages/wallet`, `packages/mcp`, `packages/x402` and `packages/mpp` are private sources that `packages/core/scripts/assemble.ts` copies into core's `dist/` (entries: `docs/architecture.md`, Build and dist). Docs: [requirements](docs/requirements.md), [architecture](docs/architecture.md), [tech](docs/tech.md), [testing](docs/testing.md), [maintenance](docs/maintenance.md). License: MIT.

## Boundary

- Only `packages/wallet` holds keys; no API outside it accepts or returns a seed or private key, except the raw functions the wallet builds on (`secp256k1.sign`, `encodeSeed`, ...), and the MCP server never signs or submits (`docs/requirements.md`, Boundaries).
- A package imports only its dependencies, never another package's `src/`. Consumers (the apps that use `xrp-dev`) are not referenced from here; the one exception is the shared-account plan in `ROADMAP.md`, and `wallet.test.ts` names two apps only as the pinned inputs of their frozen derivations.
- Secrets never go into the repo; releases are keyless (below).

## Docs

- Read `AGENTS.md`, then only the matching `docs/*`: what ships in `docs/requirements.md`, duties and frozen specs in `docs/architecture.md`, stack choices and rejected options in `docs/tech.md`, which test proves what in `docs/testing.md`, the release procedure in `docs/maintenance.md`; planned work in `ROADMAP.md`.
- `docs/` holds intent; code, manifests and CI hold runtime facts. When they disagree, the code wins, and you fix the doc in the same change.
- Adding or removing a requirement is a human decision; syncing a doc to the code is not.

## Conventions

- For layering (plain core, Effect adapters, the client, the wallet, dist), read `docs/architecture.md` (Layering) before touching `src/effect/*`, `packages/wallet/src/effect.ts` or the return type of a public entry.
- Never change the key derivation constants in `packages/wallet/src/prf.ts`; rules in `docs/architecture.md` (Signing).
- `signingRefusal` messages of `xrp-dev/wallet` stay Japanese. They are behavior covered by tests.
- Types say only what the runtime checks. An answer from a node, a server or a hand-written client is `unknown` until a guard narrows it, and failure is the library's error; no `as T` on it. A type assertion carries its reason at that line and lives in one guard. An adapter's declared error type is true (`lift(CodecError)(f)`: `f` throws nothing else).
- Comments say why, never narrate a change ("now", "no longer", "was"); history is in the commit and `CHANGELOG.md`. A sentence naming a mechanism (Effect, WebCrypto, a peer dependency) is re-read when the mechanism changes. Plain functions "throw", Effect entries "fail", the Promise client "rejects".
- Tests check behavior; no tests of types, wiring or mirrors of the implementation. A test added with a fix fails without the fix.
- A change updates `CHANGELOG.md` under the next version heading in the same commit, with what a user sees or must do (the pre-commit hook and CI only check the file changed; when no user could notice, `SKIP_CHANGELOG=1` for the hook and the `skip-changelog` label on the pull request). Bundle sizes in it come from `scripts/check-bundles.ts`.
- The READMEs keep their not-audited warning (`docs/requirements.md`, Boundaries).

## Verify

`mise run check` is the gate (its tasks are in `mise.toml`; the `check` job of `ci.yml` and the `verify` job of `publish.yml` run the same commands; `ci.yml` also runs the packed tarball on Node 20.19, and `changelog.yml` checks the changelog on pull requests). It also packs the tarball, runs publint and attw, installs it into a throwaway project and runs the consumer probe (`scripts/check-packages.ts`).

`bun run build` builds core, wallet, mcp, x402 and mpp and assembles them (also what `prepare` runs). `bun.lock` and the hoisted linker (`bunfig.toml`) are required. `check-packages.ts` reads the peers' and `effect`'s locked versions (an `effect` override pins the consumer) from the root `node_modules`.

## Release

Keyless, through `publish.yml`; agents never run `npm publish`. The procedure is in `docs/maintenance.md`.
