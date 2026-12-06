import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "bun:test";
import { checkSnippet } from "./snippet.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../");
const skillsDir = join(root, "skills");
const skills = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

const tmp = mkdtempSync(join(root, "test/.skills-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const parse = (text: string) => {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const fm: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split("\n")) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]!] = kv[2]!;
  }
  return { fm, body: text.slice(m?.[0].length ?? 0) };
};

const markers: Record<string, string[][]> = {
  "xrpl-tx-build": [["AUTOFILL_OK Payment 10 5 1020", "AUTOFILL_OK TrustSet", "AUTOFILL_OK OfferCreate"], ["SUBMITTED tesSUCCESS", "CONFIRMED tesSUCCESS"]],
  "xrpl-codec-debug": [["DECODE_OK"], ["ORDER_OK"], ["AMOUNT_OK"], ["PREFIX_OK 53545800 534D5400"]],
};

describe("skills", () => {
  it("S00 finds the expected skills", () => {
    expect(skills.sort()).toEqual(Object.keys(markers).sort());
  });

  for (const name of skills) {
    const text = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
    const { fm, body } = parse(text);

    it(`S01 ${name}: frontmatter`, () => {
      expect(fm.name).toBe(name);
      expect(fm.description?.trim().length).toBeGreaterThan(0);
    });

    describe(`S02 ${name}: code blocks`, () => {
      const blocks = [...body.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!);
      it("has the expected number of blocks", () => expect(blocks.length).toBe(markers[name]!.length));

      blocks.forEach((src, i) => {
        it(`block ${i + 1} typechecks and runs`, async () => {
          const res = await checkSnippet(join(tmp, `${name}-${i}`), src);
          expect(res.typecheck).toBe("");
          expect(res.err).toBe("");
          expect(res.code).toBe(0);
          for (const marker of markers[name]![i]!) expect(res.out).toContain(marker);
        }, 180_000);
      });
    });
  }
});
