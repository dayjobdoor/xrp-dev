import { fileURLToPath } from "node:url";
import { expectPortable } from "../../core/test/bundle.js";
import { it } from "vite-plus/test";

// P02 for the library entry (the stdio bin is a Node CLI by design). `effect` stays out: its Base64 reaches for Node's
// Buffer only when `process.versions.node` is a string, and core's P02 covers the effect code core uses.
it("P02 the mcp entry carries no Node traces", () => {
  expectPortable(fileURLToPath(new URL("../src/index.ts", import.meta.url)), [/node_modules\/xrpl\b|from "xrpl"/, /ripple-/], ["effect"]);
});
