// A rippled stand-in with a little ledger behind it, for the MPP charge tests: XRP payments move balances and spend
// sequences, a submitted transaction is validated by the next `tx` lookup (which closes the ledger it is in), and answers come in
// API version 1 (fields on the result) or 2 (`tx_json`, `DeliverMax`), as the request asks. Web Standard only, so the
// workerd runner (packages/mpp/test/portability) bundles it too; `jsonRpc` is the HTTP face, `answer` serves a WebSocket.
// `account_info` and the ticket `ledger_entry` at a numeric `ledger_index` answer for that ledger, as rippled's history does.
import { decode, hashTransaction, signerMatchesAccount, verifyTransaction } from "xrp-dev/codec";

type Tx = Record<string, unknown>;
interface Account {
  balance: bigint;
  sequence: number;
  flags?: number;
  transferRate?: number;
  /** Ticket sequences the account holds, as if a TicketCreate set them aside before the test. */
  tickets?: number[];
}
interface Record_ {
  tx: Tx;
  ledger: number;
  result: string;
  delivered: unknown;
}

const RESERVE = 1_000_000n;

export const createLedger = (accounts: Record<string, Partial<Account> & { balance: bigint }>) => {
  const state = new Map<string, Account>(Object.entries(accounts).map(([address, a]) => [address, { sequence: 1, ...a }]));
  const txs = new Map<string, Record_>();
  /** Each account's next Sequence from a ledger on, so a lookup at an older ledger does not see a later spend. */
  const sequences = new Map<string, [ledger: number, next: number][]>([...state].map(([address, a]) => [address, [[-Infinity, a.sequence]]]));
  /** The ledger each `account:ticket` was spent in. */
  const spentTickets = new Map<string, number>();
  /** MPT issuances by id, as `ledger_entry` answers them. */
  const issuances = new Map<string, { Issuer: string; TransferFee?: number }>();
  /** Every blob `submit` received, in order, applied or not. */
  const submitted: Tx[] = [];
  let validated = 1000;
  /** When set, the next lookups of these hashes answer `txnNotFound` (a node that has not seen them yet). */
  const unseen = new Map<string, number>();
  /** The next this many `tx` lookups answer `tooBusy`; `provisional` replaces the next `submit`'s answer (still applied);
   * `rejected` is the next `submit`'s answer, with nothing applied (a `tem`); `refused` is the RPC error the next `submit`
   * gets instead of an answer, with nothing applied; `apiVersion` is what a request without
   * `api_version` gets; `autoClose` closes a ledger on every `ledger` request; `halted` is a network that has validated
   * nothing for two minutes, when rippled refuses what needs the open ledger. */
  const load: { busy: number; provisional?: string; rejected?: string; refused?: string; apiVersion: 1 | 2; networkId?: number; autoClose?: boolean; halted?: boolean } = { busy: 0, apiVersion: 1, networkId: 1 };

  const error = (error: string, error_message: string) => ({ error, error_message });

  const apply = (tx: Tx, hash: string): string => {
    const from = state.get(String(tx.Account));
    if (!from) return "terNO_ACCOUNT";
    if (txs.has(hash)) return "tefALREADY";
    const ticket = tx.TicketSequence;
    if (typeof ticket === "number") {
      if (!from.tickets?.includes(ticket)) return ticket < from.sequence ? "tefNO_TICKET" : "terPRE_TICKET";
    } else {
      if (typeof tx.Sequence !== "number" || tx.Sequence < from.sequence) return "tefPAST_SEQ";
      if (tx.Sequence > from.sequence) return "terPRE_SEQ";
    }
    if (typeof tx.LastLedgerSequence === "number" && tx.LastLedgerSequence <= validated) return "tefMAX_LEDGER";
    const fee = BigInt(String(tx.Fee));
    if (typeof ticket === "number") {
      from.tickets = from.tickets!.filter((t) => t !== ticket);
      spentTickets.set(`${String(tx.Account)}:${ticket}`, validated + 1);
    } else {
      from.sequence += 1;
      sequences.get(String(tx.Account))!.push([validated + 1, from.sequence]);
    }
    from.balance -= fee;
    let result = "tesSUCCESS";
    const amount = tx.Amount;
    const to = state.get(String(tx.Destination));
    if (!to) result = "tecNO_DST";
    else if (typeof amount === "string") {
      if (from.balance - BigInt(amount) < RESERVE) result = "tecUNFUNDED_PAYMENT";
      else {
        from.balance -= BigInt(amount);
        to.balance += BigInt(amount);
      }
    }
    txs.set(hash, { tx, ledger: validated + 1, result, delivered: result === "tesSUCCESS" ? amount : undefined });
    return result;
  };

  const txAnswer = (rec: Record_, hash: string, apiVersion: unknown) => {
    const meta = { TransactionResult: rec.result, ...(rec.delivered === undefined ? {} : { delivered_amount: rec.delivered }) };
    const common = { hash, ledger_index: rec.ledger, validated: rec.ledger <= validated, meta };
    if (apiVersion !== 2) return { ...rec.tx, ...common };
    const { Amount, ...rest } = rec.tx;
    return { ...common, tx_json: rest.TransactionType === "Payment" ? { ...rest, DeliverMax: Amount } : rec.tx };
  };

  /** The `result` of one request, or `{ error, error_message }`. */
  const handle = (method: string, p: Record<string, unknown> = {}): Record<string, unknown> => {
    if (load.halted && method === "submit") submitted.push(decode(String(p.tx_blob)));
    if (load.halted && (method === "ledger_current" || method === "submit" || method === "fee")) return error("noCurrent", "Current ledger is unavailable.");
    switch (method) {
      case "ping":
        return {};
      case "server_info":
        return { info: { build_version: "2.4.0", ...(load.networkId === undefined ? {} : { network_id: load.networkId }), load_factor: 1, validated_ledger: { seq: validated, base_fee_xrp: 0.00001, reserve_base_xrp: 1, reserve_inc_xrp: 0.2 } } };
      case "server_state":
        return { state: { load_base: 256, load_factor: 256, validated_ledger: { seq: validated, base_fee: 10, reserve_base: 1_000_000, reserve_inc: 200_000 } } };
      case "fee":
        return { ledger_current_index: validated + 1, drops: { base_fee: "10", median_fee: "5000", minimum_fee: "10", open_ledger_fee: "10" } };
      case "ledger_current":
        return { ledger_current_index: validated + 1 };
      case "ledger":
        if (load.autoClose) validated += 1;
        return { ledger_index: validated, validated: true, ledger: { ledger_index: String(validated), close_time: 800_000_000 } };
      case "account_info": {
        const a = state.get(String(p.account));
        if (!a) return error("actNotFound", "Account not found.");
        const sequence = typeof p.ledger_index === "number" ? (sequences.get(String(p.account))!.filter(([at]) => at <= Number(p.ledger_index)).pop()?.[1] ?? a.sequence) : a.sequence;
        const data = { Account: p.account, Balance: String(a.balance), Sequence: sequence, Flags: a.flags ?? 0, OwnerCount: 0, ...(a.transferRate ? { TransferRate: a.transferRate } : {}) };
        return { account_data: data, ledger_current_index: validated + 1, validated: false };
      }
      case "ledger_entry": {
        if (typeof p.ticket === "object" && p.ticket !== null) {
          const { account, ticket_seq } = p.ticket as { account?: unknown; ticket_seq?: unknown };
          const at = typeof p.ledger_index === "number" ? p.ledger_index : Infinity;
          const held = state.get(String(account))?.tickets?.includes(Number(ticket_seq)) || (spentTickets.get(`${String(account)}:${String(ticket_seq)}`) ?? -Infinity) > at;
          return held ? { node: { LedgerEntryType: "Ticket", Account: account, TicketSequence: ticket_seq }, validated: true } : error("entryNotFound", "Entry not found.");
        }
        const issuance = typeof p.mpt_issuance === "string" ? issuances.get(p.mpt_issuance) : undefined;
        return issuance ? { node: { LedgerEntryType: "MPTokenIssuance", ...issuance }, validated: true } : error("entryNotFound", "Entry not found.");
      }
      case "account_lines":
        return state.has(String(p.account)) ? { account: p.account, lines: [] } : error("actNotFound", "Account not found.");
      case "submit": {
        let tx: Tx;
        try {
          tx = decode(String(p.tx_blob));
        } catch {
          return error("invalidTransaction", "fails local checks: Invalid serialized transaction.");
        }
        submitted.push(tx);
        if (load.refused !== undefined) {
          const refused = load.refused;
          load.refused = undefined;
          return error(refused, "refused by the node");
        }
        if (!verifyTransaction(String(p.tx_blob))) return error("invalidTransaction", "fails local checks: Invalid signature.");
        const hash = hashTransaction(String(p.tx_blob));
        // A key that is not the account's (its master key: regular keys are not modelled) applies nothing. Multisigned blobs carry no key.
        const badAuth = tx.SigningPubKey !== "" && !signerMatchesAccount(String(p.tx_blob));
        if (load.rejected !== undefined || badAuth) {
          const engine_result = badAuth ? "tefBAD_AUTH" : load.rejected!;
          if (!badAuth) load.rejected = undefined;
          return { engine_result, engine_result_message: engine_result, tx_blob: p.tx_blob, tx_json: { ...tx, hash }, accepted: false, applied: false };
        }
        const applied = apply(tx, hash);
        const engine_result = load.provisional ?? applied;
        load.provisional = undefined;
        return { engine_result, engine_result_message: engine_result, tx_blob: p.tx_blob, tx_json: { ...tx, hash }, accepted: true, applied: !engine_result.startsWith("te") };
      }
      case "tx": {
        if (load.busy > 0) {
          load.busy -= 1;
          return error("tooBusy", "The server is too busy to help you now.");
        }
        if ([...txs.values()].some((rec) => rec.ledger > validated)) validated += 1;
        const hash = String(p.transaction).toUpperCase();
        const misses = unseen.get(hash) ?? 0;
        const rec = txs.get(hash);
        if (misses > 0) unseen.set(hash, misses - 1);
        if (!rec || misses > 0) return error("txnNotFound", "Transaction not found.");
        return txAnswer(rec, hash, p.api_version ?? load.apiVersion);
      }
      default:
        return error("unknownCmd", `the fake ledger does not answer ${method}`);
    }
  };

  /** JSON-RPC over HTTP, as rippled answers it. */
  const jsonRpc = async (request: Request): Promise<Response> => {
    const { method, params } = (await request.json()) as { method: string; params?: Record<string, unknown>[] };
    const result = handle(method, params?.[0]);
    return Response.json({ result: "error" in result ? { status: "error", ...result } : { status: "success", ...result } });
  };

  /** A WebSocket message's reply, as rippled answers it. */
  const answer = (message: string): string => {
    const { id, command, ...params } = JSON.parse(message) as { id: unknown; command: string } & Record<string, unknown>;
    const result = handle(command, params);
    return JSON.stringify("error" in result ? { id, type: "response", status: "error", ...result, request: { command } } : { id, type: "response", status: "success", result });
  };

  /** A transaction validated `age` ledgers ago, as if paid outside this test's flow. */
  const record = (tx: Tx, hash: string, age = 0, delivered = tx.Amount) => txs.set(hash.toUpperCase(), { tx, ledger: validated - age, result: "tesSUCCESS", delivered });

  return { handle, jsonRpc, answer, record, state, submitted, txs, unseen, load, issuances };
};

export type FakeLedger = ReturnType<typeof createLedger>;
