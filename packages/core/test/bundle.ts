import { spawnSync } from "node:child_process";

/** `bun build --target=browser` of one entry, leaving `external` packages out; the bundle as text. */
export const bundle = (entry: string, external: string[] = []): string => {
  const r = spawnSync("bun", ["build", "--target=browser", "--format=esm", ...external.flatMap((e) => ["--external", e]), entry], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`bun build ${entry} failed: ${r.stderr}`);
  return r.stdout;
};

export const NODE_TRACES = [/node:/, /require\(/, /\bBuffer\b/, /process\./];
// Test-only code that must never reach a bundle. Not a bare /xrpl/: the public testnet URL (xrpl-labs.com) contains it.
export const ORACLES = [/node_modules\/xrpl\b|from "xrpl"/, /ripple-/];

/** Bundle `entry` (without `external`) and assert it carries no Node trace and none of `oracles`. */
export const expectPortable = (entry: string, oracles: RegExp[], external: string[] = []): void => {
  // Effect's runtime probes for AsyncResource behind optional chaining; it is skipped where `process` is absent.
  const out = bundle(entry, external).replaceAll('globalThis.process?.getBuiltinModule?.("node:async_hooks")', "");
  if (out.length <= 1000) throw new Error(`${entry}: bundle suspiciously small (${out.length})`);
  for (const re of [...NODE_TRACES, ...oracles]) if (re.test(out)) throw new Error(`${entry}: bundle matches ${re}`);
};
