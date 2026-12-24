import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { autofill, NETWORK_PRESETS, type RpcClient } from "../src/effect/client.js";
import { decode, encode } from "../src/effect/codec.js";
import { XRPL_DEFINITIONS } from "../src/codec.js";
import { type Import, type Invoke, XAHAU_DEFINITIONS } from "../src/xahau.js";

const run = Effect.runPromise;
const account = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const importTx: Import = { TransactionType: "Import", Account: account, Blob: "00", Sequence: 0, Fee: "10", NetworkID: 21338, SigningPubKey: "" };

describe("Xahau definitions", () => {
  it("round-trips an Import; the XRPL tables refuse it", async () => {
    const blob = await run(encode(importTx, XAHAU_DEFINITIONS));
    expect(await run(decode(blob, XAHAU_DEFINITIONS))).toEqual(importTx);
    await expect(run(encode(importTx))).rejects.toMatchObject({ _tag: "CodecError", reason: "unknown_field", field: "Blob" });
  });

  it("encodes hook parameters", async () => {
    const tx = {
      TransactionType: "SetHook",
      Account: account,
      Fee: "10",
      Sequence: 1,
      SigningPubKey: "",
      Hooks: [{ Hook: { HookHash: "AB".repeat(32), HookNamespace: "CD".repeat(32), HookOn: "0".repeat(64), HookParameters: [{ HookParameter: { HookParameterName: "43", HookParameterValue: "01" } }] } }],
    };
    expect(await run(decode(await run(encode(tx, XAHAU_DEFINITIONS)), XAHAU_DEFINITIONS))).toEqual(tx);
  });

  it("round-trips an Invoke with transaction-level hook parameters and memos", async () => {
    const tx: Invoke = {
      TransactionType: "Invoke",
      Account: account,
      Fee: "10",
      Sequence: 1,
      SigningPubKey: "",
      HookParameters: [{ HookParameter: { HookParameterName: "43", HookParameterValue: "01" } }],
      Memos: [{ Memo: { MemoData: "AB" } }],
    };
    expect(await run(decode(await run(encode(tx, XAHAU_DEFINITIONS)), XAHAU_DEFINITIONS))).toEqual(tx);
  });
});

/** A node that answers `fee` and records what it was asked. */
const node = (drops: Record<string, string>) => {
  const asked: { method: string; params?: object }[] = [];
  const client: RpcClient = {
    request: (method: string, params?: object) => {
      asked.push({ method, ...(params && { params }) });
      return Effect.succeed({ drops, ledger_current_index: 100, account_data: { Sequence: 5 } });
    },
  };
  return { client, asked };
};

describe("autofill", () => {
  const payment = { TransactionType: "Payment", Account: account, Destination: "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", Amount: "1", Sequence: 5 };

  it("adds NetworkID above 1024 only", async () => {
    const { client } = node({ open_ledger_fee: "10" });
    expect((await run(autofill(client, payment, { networkId: NETWORK_PRESETS["xahau:testnet"].networkId }))).NetworkID).toBe(21338);
    expect((await run(autofill(client, payment, { networkId: 1025 }))).NetworkID).toBe(1025);
    expect((await run(autofill(client, payment, { networkId: 1024 }))).NetworkID).toBeUndefined();
    expect((await run(autofill(client, { ...payment, NetworkID: 7 }, { networkId: 21338 }))).NetworkID).toBe(7);
  });

  it("refuses Xahau's tables without a network id before asking the node, since Xahau refuses a transaction without NetworkID", async () => {
    const { client, asked } = node({ base_fee: "34", open_ledger_fee: "34" });
    await expect(run(autofill(client, payment, { definitions: XAHAU_DEFINITIONS }))).rejects.toMatchObject({ _tag: "ClientError", reason: "bad_input" });
    expect(asked).toEqual([]);
    expect((await run(autofill(client, { ...payment, NetworkID: 21337 }, { definitions: XAHAU_DEFINITIONS }))).NetworkID).toBe(21337);
    // A network whose id is at or below 1024 (a standalone node) says so with its id and carries no NetworkID.
    expect((await run(autofill(client, payment, { definitions: XAHAU_DEFINITIONS, networkId: 0 }))).NetworkID).toBeUndefined();
  });

  // xahaud charges an AccountDelete one owner reserve whoever signs, so the price of one signature cannot be derived here.
  it("asks for the fee of a multisigned Xahau transaction with its signers in the probe", async () => {
    const { client, asked } = node({ base_fee: "54", open_ledger_fee: "54" });
    const out = await run(autofill(client, payment, { definitions: XAHAU_DEFINITIONS, networkId: 21337, signersCount: 2 }));
    expect(out.Fee).toBe("54");
    expect(out.Signers).toBeUndefined();
    const probe = await run(decode((asked[0]!.params as { tx_blob: string }).tx_blob, XAHAU_DEFINITIONS));
    expect(probe.Signers).toHaveLength(2);
  });

  // xahaud's open_ledger_fee is its base_fee, hooks included, times the open ledger's load.
  it("with Xahau's definitions asks for the open ledger's fee of this transaction", async () => {
    const { client, asked } = node({ base_fee: "34", open_ledger_fee: "68" });
    const { Sequence: _omit, ...unsequenced } = payment;
    const out = await run(autofill(client, unsequenced, { definitions: XAHAU_DEFINITIONS, networkId: NETWORK_PRESETS["xahau:testnet"].networkId }));
    expect(out.Fee).toBe("68");
    // xahaud rejects a probe without Sequence and Fee (invalidTransaction), so the blob must carry placeholders.
    const probe = await run(decode((asked[0]!.params as { tx_blob: string }).tx_blob, XAHAU_DEFINITIONS));
    expect(probe).toMatchObject({ ...unsequenced, Sequence: 0, Fee: "0", SigningPubKey: "" });
    expect(probe.Signers).toBeUndefined();
  });

  it.each([["without definitions", {}], ["with XRPL's definitions", { definitions: XRPL_DEFINITIONS }]])("%s pays the open ledger's fee, which follows the load", async (_, opts) => {
    const { client } = node({ base_fee: "10", open_ledger_fee: "5000" });
    expect((await run(autofill(client, payment, opts))).Fee).toBe("5000");
  });
});
