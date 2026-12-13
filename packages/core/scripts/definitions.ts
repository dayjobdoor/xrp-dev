// Regenerates src/codec/definitions.json from a live rippled `server_definitions`.
// Usage: bun scripts/definitions.ts [rpc-url] [--out <name>]   (default: https://s1.ripple.com:51234/, writes definitions.json;
//        --out xahau writes definitions.xahau.json)
// Same shape ripple-binary-codec ships: only the five tables the codec reads.
// After a real change, set XRPL_PROTOCOL.capturedOn in src/protocol.ts (for --out xahau, XAHAU_PROTOCOL.capturedOn in
// src/xahau.ts) to today's date.
// This file is run with `bun`, outside the package tsconfig, so the two globals are named here.
declare const process: { argv: string[] };
declare const Bun: { write(path: URL, data: string): Promise<number> };

const KEYS = ["TYPES", "LEDGER_ENTRY_TYPES", "FIELDS", "TRANSACTION_RESULTS", "TRANSACTION_TYPES"] as const;

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const name = outIdx >= 0 ? args.splice(outIdx, 2)[1] : undefined;
// Without a name this would silently overwrite definitions.json with another ledger's tables.
if (outIdx >= 0 && (name === undefined || name.startsWith("--"))) throw new Error("--out needs a name, e.g. --out xahau");
const url = args[0] ?? "https://s1.ripple.com:51234/";
const res = await fetch(url, { method: "POST", body: JSON.stringify({ method: "server_definitions" }) });
if (!res.ok) throw new Error(`server_definitions: HTTP ${res.status}`);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const body: unknown = await res.json();
const result = isRecord(body) && isRecord(body.result) ? body.result : undefined;
if (result?.status !== "success") throw new Error(`server_definitions: ${JSON.stringify(body)}`);

const out = Object.fromEntries(KEYS.map((k) => [k, result[k]]));
const missing = KEYS.filter((k) => out[k] === undefined);
if (missing.length) throw new Error(`server_definitions lacks ${missing.join(", ")}`);

const path = new URL(`../src/codec/definitions${name ? `.${name}` : ""}.json`, import.meta.url);
await Bun.write(path, JSON.stringify(out, null, 2) + "\n");
console.log(`wrote ${path.pathname} (server hash ${String(result.hash)})`);
