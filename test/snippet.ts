import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../");

const run = (cmd: string[], cwd: string) =>
  new Promise<{ out: string; err: string; code: number | null }>((done) => {
    const p = spawn(cmd[0]!, cmd.slice(1), { cwd });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => done({ out, err, code }));
  });

/**
 * Writes a doc snippet to `dir`, type-checks it, then runs it with an offline rippled (test/fake-rippled.ts) in place of
 * `fetch`, so an example that talks to a public node runs as written.
 */
export const checkSnippet = async (dir: string, src: string) => {
  mkdirSync(dir);
  writeFileSync(join(dir, "snippet.ts"), src);
  // Examples declare values to show a call; unused ones are not a defect here.
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ extends: join(root, "packages/tsconfig.base.json"), compilerOptions: { types: [], noEmit: true, noUnusedLocals: false, noUnusedParameters: false }, files: ["snippet.ts"] }),
  );
  const tsc = await run(["bunx", "tsc", "-p", "tsconfig.json"], dir);
  const res = await run(["bun", "--preload", join(root, "test/fake-rippled.ts"), join(dir, "snippet.ts")], dir);
  return { typecheck: tsc.out + tsc.err, out: res.out, err: res.err, code: res.code };
};
