// P04 runner: this package's client pays its server through mppx, under workerd's default compatibility flags (no
// nodejs_compat). The node both talk to is test/fake-ledger.ts, reached through `fetch`.
import { Receipt } from "mppx";
import { Fetch } from "mppx/client";
import { Mppx, Store } from "mppx/server";
import { entropyToSeed, Wallet } from "xrp-dev/wallet";
import { createLedger } from "../../../../test/fake-ledger.js";
import { charge as clientCharge } from "../../src/client.js";
import { charge as serverCharge } from "../../src/server.js";

const NODE = "https://node.test/";
const payer = Wallet.fromSeed(entropyToSeed(new Uint8Array(16).fill(1)));
const recipient = Wallet.fromEntropy(new Uint8Array(16).fill(2)).address;

export default {
  async fetch(): Promise<Response> {
    const ledger = createLedger({ [payer.address]: { balance: 100_000_000n }, [recipient]: { balance: 50_000_000n } });
    const outbound = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return request.url.startsWith(NODE) ? ledger.jsonRpc(request) : outbound(request);
    }) as typeof fetch;
    const mppx = Mppx.create({ methods: [serverCharge({ recipient, network: "testnet", rpcUrl: NODE, store: Store.memory(), pollInterval: 1 })], secretKey: "k".repeat(32) });
    const shop = async (request: Request) => {
      const result = await mppx.charge({ amount: "1000000" })(request);
      return result.status === 402 ? result.challenge : result.withReceipt(Response.json({ data: "paid" }));
    };
    const buyer = Fetch.from({ fetch: async (input: RequestInfo | URL, init?: RequestInit) => shop(new Request(input, init)), methods: [clientCharge({ wallet: payer, network: "testnet", rpcUrl: NODE })] });

    const offer = await shop(new Request("http://shop.test/paid"));
    const paid = await buyer("http://shop.test/paid");
    const [settled] = [...ledger.txs.values()];
    return Response.json({
      offer: { status: offer.status, xrpl: /method="xrpl"/.test(offer.headers.get("WWW-Authenticate") ?? "") },
      paid: { status: paid.status, receipt: Receipt.fromResponse(paid).reference === [...ledger.txs.keys()][0], body: await paid.json(), delivered: settled?.delivered },
    });
  },
};
