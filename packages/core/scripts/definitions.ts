// Regenerates src/codec/definitions.json from a live rippled `server_definitions`.
// Usage: bun scripts/definitions.ts [rpc-url] [--out xahau]   (default: the ledger's `definitionsSource`; writes
//        definitions.json, or definitions.xahau.json for --out xahau)
// Same shape ripple-binary-codec ships: only the five tables the codec reads.
// After a real change, set XRPL_PROTOCOL.capturedOn in src/protocol.ts (for --out xahau, XAHAU_PROTOCOL.capturedOn in
// src/xahau.ts) to today's date.

import { XRPL_PROTOCOL } from "../src/protocol.ts";
import { XAHAU_PROTOCOL } from "../src/xahau.ts";

const KEYS = ["TYPES", "LEDGER_ENTRY_TYPES", "FIELDS", "TRANSACTION_RESULTS", "TRANSACTION_TYPES"] as const;
// The source of each output, so `--out xahau` without a URL cannot write the XRPL's tables into Xahau's file.
const SOURCES: Record<string, string> = { "": XRPL_PROTOCOL.definitionsSource, xahau: XAHAU_PROTOCOL.definitionsSource };

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const name = outIdx >= 0 ? args.splice(outIdx, 2)[1] : undefined;
// Without a name this would silently overwrite definitions.json with another ledger's tables.
if (outIdx >= 0 && (name === undefined || name.startsWith("--"))) throw new Error("--out needs a name, e.g. --out xahau");
const source = SOURCES[name ?? ""];
if (source === undefined) throw new Error(`--out ${name}: unknown ledger; known: ${Object.keys(SOURCES).filter(Boolean).join(", ")}`);
const url = args[0] ?? source;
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
