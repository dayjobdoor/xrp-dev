import { fileURLToPath } from "node:url";
import { expectPortable } from "../../core/test/bundle.js";
import { it } from "vite-plus/test";

// P02: `hono` is the caller's (a peer dependency), so it stays out of the bundle.
it("P02 the x402 entry carries no Node traces", () => {
  expectPortable(fileURLToPath(new URL("../src/index.ts", import.meta.url)), [/node_modules\/xrpl\b|from "xrpl"/, /ripple-/], ["hono"]);
});
