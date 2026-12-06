# Maintenance: releases

Read before bumping a version or touching `.github/workflows/publish.yml`.

Releases are keyless (npm trusted publishing over OIDC, `.github/workflows/publish.yml`). To release, bump `version` in the four `packages/*/package.json` (the bin inlines mcp's version, wallet depends on core's), add `## <version> (date)` to `CHANGELOG.md` (a heading still saying `unreleased` fails `plan`) and push to `main`. `plan` publishes only when npm lacks that exact version. `verify` packs and checks the tarball and uploads it. The `npm-publish` environment's reviewers approve the publish job, which publishes that exact tarball (no rebuild), tags `v<version>` and creates a GitHub Release from the CHANGELOG section. Until 1.0 every release goes to dist-tag `latest`; from 1.0 a prerelease id picks it (`alpha`, `beta`, else `next`). A ruleset on `main` blocks force-push and deletion and requires the `check` CI job (admin bypass: direct pushes still work); `v*` tags are immutable. Agents never run `npm publish`.

First publish only, by hand with a `dayjobdoor`-owned npm account (the first publisher becomes the maintainer): `npm whoami`, `mise run dryrun`, then `cd packages/core && npm publish --access public --tag latest`, then `npm trust github` for repo `dayjobdoor/xrp-dev` and workflow `publish.yml` (npm >= 11.15).
