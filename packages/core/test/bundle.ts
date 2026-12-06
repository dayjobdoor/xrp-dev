import { spawnSync } from "node:child_process";

/** `bun build --target=browser` of one entry; the bundle as text. */
export const bundle = (entry: string): string => {
  const r = spawnSync("bun", ["build", "--target=browser", "--format=esm", entry], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`bun build ${entry} failed: ${r.stderr}`);
  return r.stdout;
};

export const NODE_TRACES = [/node:/, /require\(/, /\bBuffer\b/, /process\./];

/** Bundle `entry` and assert it carries no Node trace and none of `oracles`. */
export const expectPortable = (entry: string, oracles: RegExp[]): void => {
  // Effect's runtime probes for AsyncResource behind optional chaining; it is skipped where `process` is absent.
  const out = bundle(entry).replaceAll('globalThis.process?.getBuiltinModule?.("node:async_hooks")', "");
  if (out.length <= 1000) throw new Error(`${entry}: bundle suspiciously small (${out.length})`);
  for (const re of [...NODE_TRACES, ...oracles]) if (re.test(out)) throw new Error(`${entry}: bundle matches ${re}`);
};
