import { defineConfig } from "vite-plus";

// The property tests sign and verify thousands of times: 5 s is too tight on a loaded machine or CI runner.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 },
  // One ESM entry per subpath, with shared chunks between them; definitions.json is inlined into its chunk.
  pack: {
    entry: [
      "src/index.ts", "src/crypto.ts", "src/address.ts", "src/codec.ts", "src/client.ts", "src/auth.ts", "src/name.ts", "src/name-server.ts", "src/xahau.ts",
      "src/effect/index.ts", "src/effect/crypto.ts", "src/effect/address.ts", "src/effect/codec.ts", "src/effect/client.ts",
    ],
    format: "esm",
    platform: "neutral",
    dts: true,
    clean: true,
    tsconfig: "tsconfig.json",
  },
});
