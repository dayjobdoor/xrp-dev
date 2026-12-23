import { concatBytes } from "../crypto/hex.js";
import { CodecError } from "../errors.js";
import { isRecord } from "../record.js";
import { type Definitions, type Field, XRPL_DEFINITIONS } from "./definitions.js";
import { numberBytes } from "./number.js";
import { HASH_BYTES, MAX_DEPTH, NO_ACCOUNT, accountBytes, amountBytes, currencyBytes, throwCodec, hexBytes, int32, isXrpCurrency, uint, uint64 } from "./values.js";

const OBJECT_END = Uint8Array.of(0xe1);
const ARRAY_END = Uint8Array.of(0xf1);


/** Variable-length prefix: 1 byte up to 192, 2 up to 12480, 3 up to 918744. */
const withLength = (body: Uint8Array, field: string): Uint8Array => {
  const n = body.length;
  let prefix: number[];
  if (n <= 192) prefix = [n];
  else if (n <= 12480) prefix = [193 + ((n - 193) >> 8), (n - 193) & 0xff];
  else if (n <= 918744) prefix = [241 + ((n - 12481) >> 16), ((n - 12481) >> 8) & 0xff, (n - 12481) & 0xff];
  else return throwCodec("bad_length", `${n} bytes exceeds the 918744-byte variable-length limit`, field);
  return concatBytes(Uint8Array.from(prefix), body);
};

const array = (value: unknown, field: string): readonly unknown[] =>
  Array.isArray(value) ? value : throwCodec("bad_type", "expected an array", field);

/** `{ currency }` (XRP), `{ currency, issuer }`, or `{ mpt_issuance_id }`: issuer, the no-account marker and the sequence little-endian. */
const issue = (value: unknown, field: string): Uint8Array => {
  if (!isRecord(value)) return throwCodec("bad_type", "expected {currency, issuer?} or {mpt_issuance_id}", field);
  const shape = Object.keys(value).sort().join();
  if (shape === "mpt_issuance_id") {
    const id = hexBytes(value.mpt_issuance_id, field, 24);
    return concatBytes(id.subarray(4), NO_ACCOUNT, id.slice(0, 4).reverse());
  }
  if (shape !== "currency" && shape !== "currency,issuer") return throwCodec("bad_type", "expected {currency}, {currency, issuer} or {mpt_issuance_id}", field);
  const currency = currencyBytes(value.currency, field);
  if (shape === "currency") return isXrpCurrency(currency) ? currency : throwCodec("bad_type", "an issued currency needs an issuer", field);
  if (isXrpCurrency(currency)) return throwCodec("bad_type", "XRP has no issuer", field);
  return concatBytes(currency, accountBytes(value.issuer, field));
};

const BRIDGE_PARTS = ["LockingChainDoor", "LockingChainIssue", "IssuingChainDoor", "IssuingChainIssue"] as const;

const xchainBridge = (value: unknown, field: string): Uint8Array => {
  if (!isRecord(value) || Object.keys(value).sort().join() !== [...BRIDGE_PARTS].sort().join())
    return throwCodec("bad_type", `expected ${BRIDGE_PARTS.join(", ")}`, field);
  const parts: Uint8Array[] = [];
  for (const name of BRIDGE_PARTS) {
    if (name.endsWith("Door")) parts.push(Uint8Array.of(20), accountBytes(value[name], field));
    else parts.push(issue(value[name], field));
  }
  return concatBytes(...parts);
};

const HOP_KEYS = [
  ["account", 0x01],
  ["currency", 0x10],
  ["mpt_issuance_id", 0x40],
  ["issuer", 0x20],
] as const;

const hop = (value: unknown, field: string): Uint8Array => {
  // rippled adds `type`/`type_hex` to hops; they are derived from the other keys, so they are ignored.
  const keys = isRecord(value) ? Object.keys(value).filter((k) => k !== "type" && k !== "type_hex" && value[k] !== undefined) : [];
  if (!isRecord(value) || keys.length === 0 || keys.some((k) => !HOP_KEYS.some(([n]) => n === k)))
    return throwCodec("bad_type", "a path hop has account, currency or mpt_issuance_id, and/or issuer", field);
  if (value.currency !== undefined && value.mpt_issuance_id !== undefined) return throwCodec("bad_type", "a path hop has currency or mpt_issuance_id, not both", field);
  let type = 0;
  const parts: Uint8Array[] = [];
  for (const [name, bit] of HOP_KEYS) {
    if (value[name] === undefined) continue;
    type |= bit;
    if (name === "mpt_issuance_id") parts.push(hexBytes(value[name], field, 24));
    else parts.push((name === "currency" ? currencyBytes : accountBytes)(value[name], field));
  }
  return concatBytes(Uint8Array.of(type), ...parts);
};

/** Paths joined by 0xFF, set terminated by 0x00. */
const pathSet = (value: unknown, field: string): Uint8Array => {
  const parts: Uint8Array[] = [];
  for (const path of array(value, field)) {
    const hops = array(path, field);
    if (hops.length === 0) return throwCodec("bad_length", "a path needs at least one hop", field);
    for (const h of hops) parts.push(hop(h, field));
    parts.push(Uint8Array.of(0xff));
  }
  if (parts.length === 0) return throwCodec("bad_length", "a path set needs at least one path", field);
  parts.pop();
  parts.push(Uint8Array.of(0x00));
  return concatBytes(...parts);
};

const stArray = (value: unknown, field: string, d: Definitions): Uint8Array => {
  const parts: Uint8Array[] = [];
  for (const element of array(value, field)) {
    const keys = isRecord(element) ? Object.keys(element) : [];
    const inner = keys.length === 1 ? d.fieldByName.get(keys[0]!) : undefined;
    if (!isRecord(element) || keys.length !== 1) return throwCodec("bad_type", "array elements must be single-key objects like { Memo: {...} }", field);
    if (inner === undefined) return throwCodec("unknown_field", `unknown field ${keys[0]}`, keys[0]!);
    if (inner.type !== "STObject") return throwCodec("bad_type", `${inner.name} is not an object field`, inner.name);
    parts.push(inner.header, encodeObject(element[inner.name], false, d), OBJECT_END);
  }
  parts.push(ARRAY_END);
  return concatBytes(...parts);
};

const integer = (f: Field, value: unknown, width: 1 | 2 | 4, d: Definitions): Uint8Array => {
  const names = d.enumByField.get(f.name);
  if (names === undefined) return uint(value, width, f.name);
  // decode rejects codes outside the table, so a number is accepted only when it round-trips.
  if (typeof value === "number" && !names.name.has(value)) return throwCodec("bad_type", `unknown ${f.name} code ${value}`, f.name);
  if (typeof value !== "string") return uint(value, width, f.name);
  const code = names.code.get(value);
  return code === undefined ? throwCodec("bad_type", `unknown ${f.name} ${JSON.stringify(value)}`, f.name) : uint(code, width, f.name);
};

const body = (f: Field, value: unknown, d: Definitions): Uint8Array => {
  switch (f.type) {
    case "UInt8":
      return integer(f, value, 1, d);
    case "UInt16":
      return integer(f, value, 2, d);
    case "UInt32":
      return integer(f, value, 4, d);
    case "UInt64":
      return uint64(value, f.name);
    case "Int32":
      return int32(value, f.name);
    case "Number":
      return numberBytes(value, f.name);
    case "Hash128":
    case "Hash160":
    case "Hash192":
    case "Hash256":
      return hexBytes(value, f.name, HASH_BYTES[f.type]);
    case "Amount":
      return amountBytes(value, f.name);
    case "Blob":
      return hexBytes(value, f.name);
    case "AccountID":
      return accountBytes(value, f.name);
    case "Currency":
      return currencyBytes(value, f.name);
    case "Issue":
      return issue(value, f.name);
    case "XChainBridge":
      return xchainBridge(value, f.name);
    case "PathSet":
      return pathSet(value, f.name);
    case "STArray":
      return stArray(value, f.name, d);
    case "STObject":
      return encodeObject(value, false, d);
    case "Vector256":
      return concatBytes(...array(value, f.name).map((h) => hexBytes(h, f.name, 32)));
    case "Unsupported":
      return throwCodec("bad_type", `${f.name} has a type the codec does not support`, f.name);
  }
};

/**
 * Fields in canonical order. `signingOnly` drops non-signing fields (top level only,
 * like rippled). `undefined` and non-serialized (e.g. `hash`) fields are skipped; anything
 * else unknown is an error rather than silently dropped.
 */
const encodeFields = (json: unknown, signingOnly: boolean, d: Definitions): Uint8Array => {
  if (!isRecord(json)) throw new CodecError({ reason: "bad_type", message: "expected an object" });
  const present: Field[] = [];
  for (const [name, value] of Object.entries(json)) {
    if (value === undefined) continue;
    const f = d.fieldByName.get(name);
    if (f === undefined) return throwCodec("unknown_field", `unknown field ${name}`, name);
    if (f.isSerialized && name.endsWith("EndMarker")) return throwCodec("bad_type", `${name} is a wire marker, not a field`, name);
    if (f.isSerialized && (!signingOnly || f.isSigning)) present.push(f);
  }
  present.sort((a, b) => a.ordinal - b.ordinal);
  const parts: Uint8Array[] = [];
  for (const f of present) {
    const bytes = body(f, json[f.name], d);
    parts.push(f.header, f.isVL ? withLength(bytes, f.name) : bytes);
    if (f.type === "STObject") parts.push(OBJECT_END);
  }
  return concatBytes(...parts);
};

let depth = 0;

export const encodeObject = (json: unknown, signingOnly: boolean, d: Definitions = XRPL_DEFINITIONS): Uint8Array => {
  if (depth > MAX_DEPTH) return throwCodec("bad_length", "objects nested too deeply", "json");
  depth++;
  try {
    return encodeFields(json, signingOnly, d);
  } finally {
    depth--;
  }
};
