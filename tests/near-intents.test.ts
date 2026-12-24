import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARBITRUM, ARBITRUM_USDC, issueToken, nearIntentsSetup, settleNearIntents } from "../lib/near-intents";
import { handleFacilitator } from "../lib/http";
import { memoryStore } from "../lib/store";

const SELLER = "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf";
const DEPOSIT = "0x4d3fe0d490c302FdBEA63a87f99Ba12f988eAd4F";
const BUYER = "0x2527D02599Ba641c19Fea793Cd0f9A6e8457c317";
const URL_ = "https://seller.test/api/series";
const TX = `0x${"ab".repeat(32)}`;
const KEY = Buffer.alloc(32, 7);
const env = { NEAR_INTENTS_TOKEN_KEY: `k1:${KEY.toString("base64url")}`, FACILITATOR_PAY_TO: SELLER } as any;
const setup = (await nearIntentsSetup(memoryStore(), env))!;

const requirements = () =>
  ({
    scheme: "exact",
    network: ARBITRUM,
    amount: "20062",
    asset: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    payTo: "x402:unresolved",
    maxTimeoutSeconds: 600,
    extra: {
      assetTransferMethod: "transaction-proof",
      bindingMode: "instrument",
      assetDeliveryMethod: "near-intents",
      paymentFlow: "upfront",
      destination: {
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: "10000",
        recipient: SELLER,
      },
    },
  }) as any;

const quotePayload = (over: any = {}) => ({
  x402Version: 2,
  resource: { url: URL_ },
  accepted: requirements(),
  payload: { type: "quote", refundTo: BUYER, ...over },
});

const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
const log = (value: bigint, to = DEPOSIT) => ({
  address: ARBITRUM_USDC,
  topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(BUYER), pad(to)],
  data: `0x${value.toString(16).padStart(64, "0")}`,
});

interface World {
  receipt?: any;
  head?: number;
  status?: string | string[];
  quoteRequest?: any;
  quoteStatus?: number;
  rpcDown?: boolean;
}

/** 1Click and Arbitrum as this test wants them, with every call recorded. */
function world(w: World = {}) {
  const calls: { url: string; body: any }[] = [];
  let polls = 0;
  const receipt = w.receipt === undefined ? { status: "0x1", blockNumber: "0x64", logs: [log(20062n)] } : w.receipt;
  const f = vi.fn(async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), body });
    const j = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (String(url).endsWith("/v0/quote")) return j({ quote: { amountIn: "20062", depositAddress: DEPOSIT, deadline: "2099-01-01T00:00:00Z" } }, w.quoteStatus ?? 201);
    if (String(url).endsWith("/v0/deposit/submit")) return j({});
    if (String(url).includes("/v0/status")) {
      const list = Array.isArray(w.status) ? w.status : [w.status ?? "SUCCESS"];
      const status = list[Math.min(polls++, list.length - 1)];
      return j({
        status,
        quoteResponse: {
          quoteRequest: {
            recipient: SELLER,
            destinationAsset: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near",
            amount: "10000",
            swapType: "EXACT_OUTPUT",
            refundTo: BUYER,
            ...w.quoteRequest,
          },
        },
        swapDetails: { destinationChainTxHashes: [{ hash: "solTx" }] },
      });
    }
    if (w.rpcDown) throw new Error("down");
    return j({ jsonrpc: "2.0", id: 1, result: body.method === "eth_blockNumber" ? `0x${(w.head ?? 1000).toString(16)}` : receipt });
  });
  let t = Date.parse("2026-12-22T00:00:00Z");
  return {
    calls,
    advance: (ms: number) => (t += ms),
    deps: { store: memoryStore(() => t), fetch: f as any, now: () => t, sleep: async (ms: number) => void (t += ms) },
  };
}

async function quoted(w: ReturnType<typeof world>) {
  const r = await settleNearIntents(setup, quotePayload(), requirements(), w.deps);
  const accepted = requirements();
  accepted.payTo = r.extra.depositAddress;
  accepted.amount = r.extra.amountIn;
  accepted.extra.refundDeadline = r.extra.refundDeadline;
  accepted.extra.operationToken = r.extra.operationToken;
  return { x402Version: 2, resource: { url: URL_ }, accepted, payload: { transactionId: TX } } as any;
}

describe("quote", () => {
  it("asks 1Click for an exact output to the seller and returns the terms with a token", async () => {
    const w = world();
    const r = await settleNearIntents(setup, quotePayload(), requirements(), w.deps);
    expect(r).toMatchObject({ success: false, errorReason: "requirements_unresolved", network: ARBITRUM, transaction: "" });
    expect(r.extra).toMatchObject({ depositAddress: DEPOSIT, amountIn: "20062", refundDeadline: "2026-12-22T00:10:00Z" });
    expect(w.calls[0].body).toMatchObject({
      dry: false,
      swapType: "EXACT_OUTPUT",
      depositType: "ORIGIN_CHAIN",
      refundType: "ORIGIN_CHAIN",
      amount: "10000",
      recipient: SELLER,
      refundTo: BUYER,
      slippageTolerance: 50,
      deadline: "2026-12-22T00:10:00Z",
    });
    const [, expiry] = r.extra.operationToken.split(".");
    expect(Number(expiry)).toBeGreaterThanOrEqual(Date.parse("2026-12-23T00:10:00Z") / 1000);
  });

  it("signs exactly the JCS binding of the specification", () => {
    const expiry = 1790244600;
    const d = requirements().extra.destination;
    const text =
      `{"amount":"20062","asset":"${ARBITRUM_USDC}","depositMemo":"","destination":{"amount":"10000","asset":"${d.asset}","network":"${d.network}","recipient":"${SELLER}"},` +
      `"domain":"x402:exact:near-intents:operation-token:1","expiry":"1790244600","network":"${ARBITRUM}","payTo":"${DEPOSIT.toLowerCase()}","requestHash":"","resource":"${URL_}"}`;
    const mac = createHmac("sha256", KEY).update(text).digest("base64url");
    expect(issueToken(setup, { payTo: DEPOSIT, amount: "20062", resource: URL_, requirements: requirements() }, expiry)).toBe(`k1.${expiry}.${mac}`);
  });

  it("clamps the slippage and refuses a bad refund address", async () => {
    const w = world();
    await settleNearIntents(setup, quotePayload({ slippageTolerance: 5000 }), requirements(), w.deps);
    expect(w.calls[0].body.slippageTolerance).toBe(300);
    const r = await settleNearIntents(setup, quotePayload({ refundTo: "0x1" }), requirements(), w.deps);
    expect(r.errorReason).toBe("invalid_exact_near_intents_quote_request");
  });

  it("serves only listed recipients", async () => {
    const w = world();
    const req = requirements();
    req.extra.destination.recipient = "11111111111111111111111111111111";
    expect((await settleNearIntents(setup, quotePayload(), req, w.deps)).errorReason).toBe("pay_to_not_allowed");
    expect(w.calls).toHaveLength(0);
  });

  it("limits quotes and reports a missing quote", async () => {
    const w = world();
    for (let i = 0; i < 30; i++) await settleNearIntents(setup, quotePayload(), requirements(), w.deps);
    expect((await settleNearIntents(setup, quotePayload(), requirements(), w.deps)).errorReason).toBe("rate_limited");
    const none = world({ quoteStatus: 400 });
    expect((await settleNearIntents(setup, quotePayload(), requirements(), none.deps)).errorReason).toBe("invalid_exact_near_intents_quote_unavailable");
  });
});

it("makes one key and keeps it when none is given", async () => {
  const store = memoryStore();
  const only = { FACILITATOR_PAY_TO: SELLER } as any;
  const [a, b] = await Promise.all([nearIntentsSetup(store, only), nearIntentsSetup(store, only)]);
  expect(a!.keys[0].key).toHaveLength(32);
  expect(b!.keys).toEqual(a!.keys);
});

it("serves JIN's address when no recipient is set, and none when it is empty", async () => {
  expect([...(await nearIntentsSetup(memoryStore(), {} as any))!.recipients]).toEqual(["4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf"]);
  expect(await nearIntentsSetup(memoryStore(), { FACILITATOR_PAY_TO: "" } as any)).toBeNull();
});

describe("settlement", () => {
  it("settles once after delivery, without the token in the receipt", async () => {
    const w = world({ status: ["PENDING_DEPOSIT", "PROCESSING", "SUCCESS"] });
    const p = await quoted(w);
    const r = await settleNearIntents(setup, p, requirements(), w.deps);
    expect(r).toEqual({
      success: true,
      network: ARBITRUM,
      transaction: TX,
      payer: BUYER.toLowerCase(),
      amount: "20062",
      extra: { destinationNetwork: requirements().extra.destination.network, destinationTxHash: "solTx", destinationAmount: "10000" },
    });
    expect((await settleNearIntents(setup, p, requirements(), w.deps)).errorReason).toBe("duplicate_settlement");
  });

  it("lets one of two concurrent presentations through", async () => {
    const w = world();
    const p = await quoted(w);
    const rs = await Promise.all([1, 2].map(() => settleNearIntents(setup, p, requirements(), w.deps)));
    expect(rs.filter((r) => r.success)).toHaveLength(1);
  });

  it("answers pending, records nothing, and settles on a later call", async () => {
    const w = world({ status: [...Array(11).fill("PROCESSING"), "SUCCESS"] });
    const p = await quoted(w);
    const r = await settleNearIntents(setup, p, requirements(), w.deps);
    expect(r).toMatchObject({ success: false, errorReason: "settlement_pending", transaction: TX, extra: { status: "PROCESSING" } });
    expect((await settleNearIntents(setup, p, requirements(), w.deps)).success).toBe(true);
  });

  it.each(["REFUNDED", "FAILED", "KYT_BLOCKED"])("fails on %s", async (status) => {
    const w = world({ status });
    const r = await settleNearIntents(setup, await quoted(w), requirements(), w.deps);
    expect(r).toMatchObject({ success: false, errorReason: "invalid_exact_near_intents_payment_failed", extra: { status, refundTo: BUYER } });
  });

  it.each([
    ["amount", (p: any) => (p.accepted.amount = "1")],
    ["deposit address", (p: any) => (p.accepted.payTo = BUYER)],
    ["resource", (p: any) => (p.resource.url = "https://seller.test/other")],
    ["token", (p: any) => delete p.accepted.extra.operationToken],
  ])("refuses a changed %s before reading any chain", async (_n, change) => {
    const w = world();
    const p = await quoted(w);
    change(p);
    const before = w.calls.length;
    expect((await settleNearIntents(setup, p, requirements(), w.deps)).errorReason).toBe("invalid_exact_transaction_proof_credential");
    expect(w.calls).toHaveLength(before);
  });

  it("refuses other destination terms and an expired token", async () => {
    const w = world();
    const p = await quoted(w);
    const req = requirements();
    req.extra.destination.amount = "20000";
    expect((await settleNearIntents(setup, p, req, w.deps)).errorReason).toBe("invalid_exact_transaction_proof_credential");
    w.advance(27 * 3600_000);
    expect((await settleNearIntents(setup, p, requirements(), w.deps)).errorReason).toBe("invalid_exact_transaction_proof_credential");
  });

  it.each([
    [{ receipt: null }, "invalid_exact_transaction_proof_transaction_not_found"],
    [{ receipt: { status: "0x0", blockNumber: "0x64", logs: [] } }, "invalid_exact_transaction_proof_transaction_failed"],
    [{ receipt: { status: "0x1", blockNumber: "0x64", logs: [log(20062n, BUYER)] } }, "invalid_exact_transaction_proof_transfer_mismatch"],
    [{ receipt: { status: "0x1", blockNumber: "0x64", logs: [log(20061n)] } }, "invalid_exact_transaction_proof_insufficient_amount"],
    [{ quoteRequest: { recipient: "someone" } }, "invalid_exact_near_intents_quote_mismatch"],
    [{ head: 101 }, "settlement_pending"],
    [{ rpcDown: true }, "settlement_pending"],
  ] as [World, string][])("%j → %s", async (state, reason) => {
    const w = world(state);
    expect((await settleNearIntents(setup, await quoted(w), requirements(), w.deps)).errorReason).toBe(reason);
  });
});

describe("HTTP", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("works without the Solana key, and is off without a recipient", async () => {
    vi.stubEnv("SOLANA_FACILITATOR_KEY", "");
    vi.stubEnv("NEAR_INTENTS_TOKEN_KEY", "");
    vi.stubEnv("FACILITATOR_PAY_TO", "");
    const get = () => handleFacilitator(new Request("https://f.test/supported"), "supported");
    expect((await get()).status).toBe(503);
    vi.stubEnv("FACILITATOR_PAY_TO", SELLER);
    const s = (await (await get()).json()) as any;
    expect(s.kinds).toEqual([
      {
        x402Version: 2,
        scheme: "exact",
        network: ARBITRUM,
        extra: { "transaction-proof": { bindingModes: ["instrument"] }, "near-intents": { slippageTolerance: { min: 10, max: 300, default: 50 } } },
      },
    ]);
  });
});
