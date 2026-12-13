import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "bun:test";
import { checkSnippet } from "./snippet.ts";

// A README example runs as written when its fence says `ts run`. Examples that need a browser, a database or a
// listening server stay plain `ts`.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../");
const READMES = ["packages/core/README.md", "packages/wallet/README.md", "packages/mcp/README.md"];
const tmp = mkdtempSync(join(root, "test/.skills-readme-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("README examples marked `ts run`", () => {
  for (const readme of READMES) {
    const blocks = [...readFileSync(join(root, readme), "utf8").matchAll(/```ts run\n([\s\S]*?)```/g)].map((m) => m[1]!);
    it(`${readme} has at least one`, () => expect(blocks.length).toBeGreaterThan(0));

    blocks.forEach((src, i) => {
      it(`${readme} block ${i + 1} typechecks and runs`, async () => {
        const res = await checkSnippet(join(tmp, `${readme.split("/")[1]}-${i}`), src);
        expect(res.typecheck).toBe("");
        expect(res.err).toBe("");
        expect(res.code).toBe(0);
      }, 180_000);
    });
  }
});
