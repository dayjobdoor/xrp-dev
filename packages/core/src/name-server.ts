import { Effect } from "effect";
import { verifyLogin, type LoginCredential, type LoginFailure, type VerifyLoginParams } from "./auth.js";
import { asRecord, isRecord } from "./record.js";
import { NAME_MESSAGES, NameError, nameCode, nameError, parseName, type NameCode, type NameReason, type NameRules } from "./name.js";

export * from "./name.js";

// Server half of `xrp-dev/name`: a store over the app's table, race-safe binding, `loginWithName`. Re-exports the rules.

/** Effect form of `parseName`: the normalised name, or a `NameError`. */
export const validateName = (raw: unknown, rules?: NameRules): Effect.Effect<string, NameError> => {
  const parsed = parseName(raw, rules);
  return "name" in parsed ? Effect.succeed(parsed.name) : Effect.fail(nameError(parsed.reason));
};

/** What the store returns: the app's own row, as long as it carries the account and its name. */
export type NameRecord = { account: string; name: string };

/**
 * The app's side. `account` is the XRPL classic address. Back it with a table that has UNIQUE(account) and UNIQUE(name):
 * `create` must be ONE insert of both columns (no separate "reserve the name" step), so the database is what keeps two
 * racing sign-ups apart, and must throw when a UNIQUE constraint rejects it.
 */
export type NameStore<T extends NameRecord = NameRecord> = {
  findByAccount(account: string): Promise<T | null | undefined> | T | null | undefined;
  findByName(name: string): Promise<T | null | undefined> | T | null | undefined;
  create(row: { account: string; name: string }): Promise<T> | T;
};

export type ServerNameOptions = NameRules & {
  /** Copy per reason or login failure code; defaults to `NAME_MESSAGES` (English). */
  messages?: Partial<Record<NameReason | LoginFailure, string>>;
  /** Tells a UNIQUE rejection from other errors; defaults to `isUniqueViolation`. */
  isConflict?: (error: unknown) => boolean;
};

export type NameFailure = { code: NameCode; reason: NameReason; status: 400 | 409 | 428; message: string };

const failure = (reason: NameReason, opts: ServerNameOptions = {}): NameFailure => ({
  code: nameCode(reason),
  reason,
  status: reason === "required" ? 428 : reason === "taken" ? 409 : 400,
  message: opts.messages?.[reason] ?? NAME_MESSAGES[reason],
});

const UNIQUE = /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|duplicate key value|Duplicate entry/i;
const UNIQUE_CODES = new Set(["23505", "ER_DUP_ENTRY", "SQLITE_CONSTRAINT_UNIQUE"]);

/** SQLite/D1 ("UNIQUE constraint failed"), Postgres (23505) and MySQL (ER_DUP_ENTRY), anywhere along the `cause` chain (Drizzle wraps the driver's error). */
export const isUniqueViolation = (error: unknown, depth = 0): boolean => {
  if (!isRecord(error) || depth > 5) return false;
  const { message, code, cause } = error;
  return (typeof message === "string" && UNIQUE.test(message)) || (typeof code === "string" && UNIQUE_CODES.has(code)) || isUniqueViolation(cause, depth + 1);
};

/** Is `raw` free? The database's UNIQUE constraint still decides at `create`; this is the live check. */
export const checkNameAvailable = async (store: NameStore, raw: unknown, opts: ServerNameOptions = {}): Promise<{ name: string; available: boolean } | NameFailure> => {
  const parsed = parseName(raw, opts);
  if (!("name" in parsed)) return failure(parsed.reason, opts);
  return { name: parsed.name, available: !(await store.findByName(parsed.name)) };
};

/**
 * Hono handler for `GET ?name=`: `{ name, available }`, or `{ code: "name_invalid", reason, message }` (400).
 * Unauthenticated by nature: put a rate limit in front of it. Annotate the context: `nameAvailabilityHandler<Context<Env>>(...)`.
 */
export const nameAvailabilityHandler =
  <C extends { req: { query(key: string): string | undefined } }>(store: NameStore | ((c: C) => NameStore), opts?: ServerNameOptions) =>
  async (c: C): Promise<Response> => {
    const result = await checkNameAvailable(typeof store === "function" ? store(c) : store, c.req.query("name"), opts);
    return "code" in result ? Response.json({ code: result.code, reason: result.reason, message: result.message }, { status: result.status }) : Response.json(result);
  };

export type NameClaim<T extends NameRecord> = { store: NameStore<T>; account: string; name: unknown } & ServerNameOptions;

/**
 * Binds `name` to `account` in one `create`. A UNIQUE rejection means either this account was registered a moment ago
 * (returned as is, `created: false`) or the name belongs to someone else (`name_taken`).
 */
export const claimName = async <T extends NameRecord>({ store, account, name: raw, ...opts }: NameClaim<T>): Promise<{ user: T; created: boolean } | NameFailure> => {
  const parsed = parseName(raw, opts);
  if (!("name" in parsed)) return failure(parsed.reason, opts);
  try {
    return { user: await store.create({ account, name: parsed.name }), created: true };
  } catch (error) {
    if (!(opts.isConflict ?? isUniqueViolation)(error)) throw error;
    const raced = await store.findByAccount(account);
    return raced ? { user: raced, created: false } : failure("taken", opts);
  }
};

/**
 * Sign-up or sign-in of an account that proved its key: a registered account returns its row (any `name` sent is ignored,
 * names are immutable); a new one needs a valid free `name`.
 */
export const registerPasskeyAccount = async <T extends NameRecord>(p: NameClaim<T>): Promise<{ user: T; created: boolean } | NameFailure> => {
  const existing = await p.store.findByAccount(p.account);
  return existing ? { user: existing, created: false } : claimName(p);
};

export type LoginFailureResult = { code: LoginFailure; status: 400 | 401; message: string; reason?: undefined };

/**
 * `POST /login` in one call: `verifyLogin` (challenge + signature or proof) then `registerPasskeyAccount`. `body` is the
 * parsed JSON as it came in (`{ challenge, signature?, publicKey?, proof?, name? }`). `origin` is the app's own web origin
 * and `consumeChallenge` the optional single-use hook, both as for `verifyLogin`; the `name` the wallet signed is the one registered. On success the app sets its session
 * for `address`; on failure answer `{ code, reason, message }` with `status`.
 */
export const loginWithName = async <T extends NameRecord>(
  secret: string,
  store: NameStore<T>,
  p: { app: string; origin: string; body: unknown; consumeChallenge?: VerifyLoginParams["consumeChallenge"] } & ServerNameOptions,
): Promise<{ address: string; user: T; created: boolean } | NameFailure | LoginFailureResult> => {
  const reject = (code: LoginFailure, status: 400 | 401): LoginFailureResult => ({ code, status, message: p.messages?.[code] ?? NAME_MESSAGES[code] });
  const b = asRecord(p.body);
  const text = (key: string) => {
    const value = b[key];
    return typeof value === "string" ? value : undefined;
  };
  const challenge = text("challenge");
  if (challenge === undefined || (b.name !== undefined && typeof b.name !== "string")) return reject("invalid_request", 400);
  const proof = text("proof");
  const signature = text("signature");
  const publicKey = text("publicKey");
  const credential: LoginCredential | undefined =
    proof !== undefined ? { proof } : signature !== undefined && publicKey !== undefined ? { signature, publicKey } : undefined;
  if (!credential) return reject("invalid_request", 400);
  const name = text("name");
  const verified = await verifyLogin(secret, {
    app: p.app,
    origin: p.origin,
    challenge,
    ...(name !== undefined && { name }),
    ...(p.consumeChallenge && { consumeChallenge: p.consumeChallenge }),
    ...credential,
  });
  if ("code" in verified) return reject(verified.code, verified.code === "invalid_request" ? 400 : 401);
  const registered = await registerPasskeyAccount({ ...p, store, account: verified.address, name: b.name });
  return "code" in registered ? registered : { address: verified.address, ...registered };
};
