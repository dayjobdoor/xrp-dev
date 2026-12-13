import { CodecError } from "../errors.js";
import { isRecord } from "../record.js";
import xrplRaw from "./definitions.json" with { type: "json" };

/** The field types the codec serializes. Any other type name in a definitions table becomes `"Unsupported"`. */
const SERIALIZED_TYPES = [
  "UInt8", "UInt16", "UInt32", "UInt64", "Int32", "Number",
  "Hash128", "Hash160", "Hash192", "Hash256",
  "Amount", "Blob", "AccountID", "Currency", "Issue", "XChainBridge", "PathSet", "STArray", "STObject", "Vector256",
] as const;
export type FieldType = (typeof SERIALIZED_TYPES)[number] | "Unsupported";
const isSerializedType = (t: string): t is Exclude<FieldType, "Unsupported"> => (SERIALIZED_TYPES as readonly string[]).includes(t);

export interface Field {
  readonly name: string;
  readonly type: FieldType;
  readonly ordinal: number; // (type code << 16) | field code: the canonical sort key
  readonly header: Uint8Array;
  readonly isVL: boolean;
  readonly isSerialized: boolean;
  readonly isSigning: boolean;
}

interface RawField {
  readonly nth: number;
  readonly type: string;
  readonly isVLEncoded: boolean;
  readonly isSerialized: boolean;
  readonly isSigningField: boolean;
}

/** XRPL field ID: 1 byte if both codes < 16, 2 if one is, 3 if neither. */
const fieldHeader = (type: number, nth: number): Uint8Array =>
  type < 16 ? (nth < 16 ? Uint8Array.of((type << 4) | nth) : Uint8Array.of(type << 4, nth)) : nth < 16 ? Uint8Array.of(nth, type) : Uint8Array.of(0, type, nth);

export interface Enum {
  readonly code: ReadonlyMap<string, number>;
  readonly name: ReadonlyMap<number, string>;
}

/** The tables the codec reads. One per ledger (XRPL, Xahau, ...); pass it as the last argument of encode/decode. */
export interface Definitions {
  readonly fieldByName: ReadonlyMap<string, Field>;
  /** Only serialized fields: they are the only ones that appear on the wire. */
  readonly fieldByOrdinal: ReadonlyMap<number, Field>;
  /** Fields whose integer value is shown by name. */
  readonly enumByField: ReadonlyMap<string, Enum>;
}

/** The five tables of a `server_definitions` response. */
export interface RawDefinitions {
  readonly TYPES: Readonly<Record<string, number>>;
  readonly FIELDS: unknown;
  readonly TRANSACTION_TYPES: Readonly<Record<string, number>>;
  readonly LEDGER_ENTRY_TYPES: Readonly<Record<string, number>>;
  readonly TRANSACTION_RESULTS: Readonly<Record<string, number>>;
}

// This file cannot import ./values.js (it imports this one and a cycle would read it before it is initialised).
const bad = (message: string): never => {
  throw new CodecError({ reason: "bad_type", message: `definitions: ${message}` });
};

const isCodeTable = (v: unknown): v is Readonly<Record<string, number>> => isRecord(v) && Object.values(v).every((c) => Number.isInteger(c));

const isRawField = (v: unknown): v is RawField =>
  isRecord(v) &&
  Number.isInteger(v.nth) &&
  typeof v.type === "string" &&
  typeof v.isVLEncoded === "boolean" &&
  typeof v.isSerialized === "boolean" &&
  typeof v.isSigningField === "boolean";

const toField = (types: Readonly<Record<string, number>>, entry: unknown): Field => {
  if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isRawField(entry[1]))
    return bad("FIELDS must be [name, { nth, type, isVLEncoded, isSerialized, isSigningField }] pairs");
  const name: string = entry[0];
  const f = entry[1];
  if (!Object.hasOwn(types, f.type)) return bad(`field ${name} has type ${f.type}, which is not in TYPES`);
  const typeCode = types[f.type]!;
  return {
    name,
    type: isSerializedType(f.type) ? f.type : "Unsupported",
    ordinal: typeCode * 65536 + f.nth,
    header: fieldHeader(typeCode, f.nth),
    isVL: f.isVLEncoded,
    // Xahau's server_definitions marks the object/array end markers as not serialized; they are on the wire on both ledgers.
    isSerialized: f.isSerialized || name.endsWith("EndMarker"),
    isSigning: f.isSigningField,
  };
};

const makeEnum = (table: Readonly<Record<string, number>>): Enum => ({
  code: new Map(Object.entries(table)),
  name: new Map(Object.entries(table).map(([k, v]) => [v, k])),
});

// Delegation permissions are not in server_definitions: rippled's granular ones, then every tx type + 1.
const GRANULAR_PERMISSIONS = {
  TrustlineAuthorize: 65537,
  TrustlineFreeze: 65538,
  TrustlineUnfreeze: 65539,
  AccountDomainSet: 65540,
  AccountEmailHashSet: 65541,
  AccountMessageKeySet: 65542,
  AccountTransferRateSet: 65543,
  AccountTickSizeSet: 65544,
  PaymentMint: 65545,
  PaymentBurn: 65546,
  MPTokenIssuanceLock: 65547,
  MPTokenIssuanceUnlock: 65548,
};

/** Throws `CodecError` when `raw` is not the five tables of a `server_definitions` response, or a field names a type missing from `TYPES`. */
export const makeDefinitions = (raw: RawDefinitions): Definitions => {
  const input: unknown = raw; // the declared type is what a caller should pass; a JSON blob may not be
  if (!isRecord(input)) return bad("expected an object");
  const { TYPES, FIELDS, TRANSACTION_TYPES, LEDGER_ENTRY_TYPES, TRANSACTION_RESULTS } = input;
  if (!isCodeTable(TYPES)) return bad("TYPES must map names to integer codes");
  if (!isCodeTable(TRANSACTION_TYPES)) return bad("TRANSACTION_TYPES must map names to integer codes");
  if (!isCodeTable(LEDGER_ENTRY_TYPES)) return bad("LEDGER_ENTRY_TYPES must map names to integer codes");
  if (!isCodeTable(TRANSACTION_RESULTS)) return bad("TRANSACTION_RESULTS must map names to integer codes");
  if (!Array.isArray(FIELDS)) return bad("FIELDS must be an array");
  const fields = FIELDS.map((e) => toField(TYPES, e));
  return {
    fieldByName: new Map(fields.map((f) => [f.name, f])),
    fieldByOrdinal: new Map(fields.filter((f) => f.isSerialized).map((f) => [f.ordinal, f])),
    enumByField: new Map([
      ["TransactionType", makeEnum(TRANSACTION_TYPES)],
      ["LedgerEntryType", makeEnum(LEDGER_ENTRY_TYPES)],
      ["TransactionResult", makeEnum(TRANSACTION_RESULTS)],
      [
        "PermissionValue",
        makeEnum({ ...GRANULAR_PERMISSIONS, ...Object.fromEntries(Object.entries(TRANSACTION_TYPES).map(([k, v]) => [k, v + 1])) }),
      ],
    ]),
  };
};

export const XRPL_DEFINITIONS: Definitions = makeDefinitions(xrplRaw);

/** UInt64 fields rippled shows as decimal rather than hex. */
export const DECIMAL_UINT64_FIELDS: ReadonlySet<string> = new Set([
  "MaximumAmount",
  "OutstandingAmount",
  "MPTAmount",
  "LockedAmount",
  "ConfidentialOutstandingAmount",
]);
