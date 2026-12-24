import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "./store";

/**
 * x402 `exact` for NEAR Intents (specs/schemes/exact/scheme_exact_near_intents.md, transaction-proof / instrument).
 *
 * The buyer sends USDC on Arbitrum to a single-use 1Click deposit address, and 1Click delivers an exact amount of
 * USDC on Solana to the seller. This facilitator sends no transaction and holds no funds: it asks 1Click for the
 * quote, signs the quote's terms (operationToken), and at settlement reads the deposit on Arbitrum and the delivery
 * from 1Click. Only recipients listed in FACILITATOR_PAY_TO (default: JIN) are served.
 */

export const ARBITRUM = "eip155:42161";
export const ARBITRUM_USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** 1Click's asset ids (GET /v0/tokens) for the assets served. */
const ORIGIN_ASSET_ID = "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near";
const DESTINATION_ASSET_ID = "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near";

const ONECLICK = "https://1click.chaindefuser.com";
const RPCS = ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.drpc.org"];
const DOMAIN = "x402:exact:near-intents:operation-token:1";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const SLIPPAGE = { min: 10, max: 300, default: 50 };
/** The token outlives the refund deadline by a day (spec minimum: 24 hours) and an hour more. */
const TOKEN_GRACE_S = 25 * 3600;
const SKEW_S = 60;
const CLAIM_MARGIN_S = 3600;
/** Arbitrum blocks (about 0.25 s each) on top of the deposit's before it counts as final. 1Click delivers after that. */
const CONFIRMATIONS = 20;
const QUOTES_PER_MINUTE = 30;
const QUOTES_PER_DAY = 1000;

const PENDING = new Set(["KNOWN_DEPOSIT_TX", "PENDING_DEPOSIT", "PROCESSING", "INCOMPLETE_DEPOSIT"]);
const FAILED = new Set(["REFUNDED", "FAILED", "KYT_BLOCKED"]);

type Obj = Record<string, any>;

export interface NearIntentsSetup {
  /** Token keys by id; the first one issues new tokens. */
  keys: { id: string; key: Buffer }[];
  recipients: Set<string>;
  rpcs: string[];
  apiKey?: string;
}

export interface NearIntentsDeps {
  store: Store;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long one /settle call waits for the delivery before answering settlement_pending. */
  windowMs?: number;
}

const KEY_NAME = "ni:key";
const KEY_TTL_S = 10 * 365 * 24 * 3600;

function parseKeys(value: string): NearIntentsSetup["keys"] {
  const keys = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(":");
      return { id: s.slice(0, i), key: Buffer.from(s.slice(i + 1), "base64url") };
    });
  if (keys.some((k) => !/^[A-Za-z0-9_-]+$/.test(k.id) || k.key.length < 32)) {
    throw new Error("NEAR_INTENTS_TOKEN_KEY must be <key id>:<at least 32 bytes in base64url>, comma-separated.");
  }
  return keys;
}

/** The key made on first use and kept in the store, shared by every instance. */
async function storedKey(store: Store): Promise<string> {
  const have = await store.get<string>(KEY_NAME);
  if (have) return have;
  await store.setIfAbsent(KEY_NAME, `s${randomBytes(4).toString("hex")}:${randomBytes(32).toString("base64url")}`, KEY_TTL_S);
  const key = await store.get<string>(KEY_NAME);
  if (!key) throw new Error("The NEAR Intents token key could not be stored.");
  return key;
}

/** Served when FACILITATOR_PAY_TO is not set: JIN's public payTo (the same address its Solana payments go to). */
const DEFAULT_PAY_TO = "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf";

/**
 * null when FACILITATOR_PAY_TO is set but empty (then NEAR Intents is neither advertised nor served). The token key is
 * NEAR_INTENTS_TOKEN_KEY, or without it one this server makes and keeps in its store.
 */
export async function nearIntentsSetup(store: Store, env: NodeJS.ProcessEnv = process.env): Promise<NearIntentsSetup | null> {
  const recipients = new Set((env.FACILITATOR_PAY_TO ?? DEFAULT_PAY_TO).split(",").map((s) => s.trim()).filter(Boolean));
  if (!recipients.size) return null;
  const keys = parseKeys(env.NEAR_INTENTS_TOKEN_KEY?.trim() || (await storedKey(store)));
  return { keys, recipients, rpcs: env.ARBITRUM_RPC_URL ? [env.ARBITRUM_RPC_URL, ...RPCS] : RPCS, apiKey: env.ONECLICK_API_KEY || undefined };
}

export const nearIntentsKind = {
  x402Version: 2,
  scheme: "exact",
  network: ARBITRUM,
  extra: { "transaction-proof": { bindingModes: ["instrument"] }, "near-intents": { slippageTolerance: SLIPPAGE } },
};

export const isNearIntents = (requirements: Obj | undefined) => requirements?.extra?.assetDeliveryMethod === "near-intents";

// ------------------------------------------------------------------ operation token

/** RFC 8785 for the values used here: strings and objects of strings. */
export function jcs(v: unknown): string {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Obj;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`).join(",")}}`;
  }
  if (typeof v !== "string") throw new Error("unsupported value in the token binding");
  return JSON.stringify(v);
}

interface Bound {
  payTo: string;
  amount: string;
  resource: string;
  requirements: Obj;
}

function macOf(key: Buffer, b: Bound, expiry: number): Buffer {
  const binding = {
    domain: DOMAIN,
    network: b.requirements.network,
    payTo: b.payTo.toLowerCase(),
    depositMemo: "",
    asset: b.requirements.asset.toLowerCase(),
    amount: b.amount,
    requestHash: "",
    resource: b.resource,
    destination: b.requirements.extra.destination,
    expiry: String(expiry),
  };
  return createHmac("sha256", key).update(jcs(binding), "utf8").digest();
}

export function issueToken(setup: NearIntentsSetup, b: Bound, expiry: number): string {
  const { id, key } = setup.keys[0];
  return `${id}.${expiry}.${macOf(key, b, expiry).toString("base64url")}`;
}

/** The token's expiry when it is valid for these terms, else null. */
export function checkToken(setup: NearIntentsSetup, token: unknown, b: Bound, nowS: number): number | null {
  const m = typeof token === "string" ? /^([A-Za-z0-9_-]+)\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
  const key = m && setup.keys.find((k) => k.id === m[1])?.key;
  if (!m || !key) return null;
  const expiry = Number(m[2]);
  const mac = Buffer.from(m[3], "base64url");
  const want = macOf(key, b, expiry);
  if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
  return nowS <= expiry ? expiry : null;
}

// ------------------------------------------------------------------ checks

const isEvm = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v);
const isAmount = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,30}$/.test(v);

/** The terms this facilitator serves: USDC on Arbitrum in, USDC on Solana to a listed recipient out. */
function requirementsProblem(setup: NearIntentsSetup, req: Obj): string | null {
  if (req.scheme !== "exact") return "unsupported_scheme";
  if (req.network !== ARBITRUM) return "unsupported_network";
  if (String(req.asset).toLowerCase() !== ARBITRUM_USDC) return "unsupported_asset";
  const d = req.extra?.destination;
  if (!d || typeof d !== "object" || Object.keys(d).sort().join() !== "amount,asset,network,recipient") return "invalid_payment_requirements";
  if (d.network !== SOLANA || d.asset !== SOLANA_USDC || !isAmount(d.amount)) return "invalid_payment_requirements";
  if (!setup.recipients.has(d.recipient)) return "pay_to_not_allowed";
  // Request binding is not offered here.
  if (["requestHash", "requestBindingProfile", "requestBindingParams"].some((k) => req.extra[k] !== undefined)) return "invalid_payment_requirements";
  return null;
}

/** Scheme, methods, network and asset are the same on both sides. Returns the transaction-proof error code. */
function pairProblem(req: Obj, accepted: Obj): string | null {
  const both = (f: (o: Obj) => boolean) => f(req) && f(accepted);
  if (!both((o) => o.scheme === "exact" && o.extra?.assetTransferMethod === "transaction-proof" && o.extra?.assetDeliveryMethod === "near-intents"))
    return "invalid_exact_transaction_proof_payload";
  if (!both((o) => o.extra.paymentFlow === "upfront")) return "invalid_exact_transaction_proof_payment_flow";
  if (!both((o) => o.extra.bindingMode === "instrument")) return "invalid_exact_transaction_proof_binding_mode";
  if (accepted.network !== req.network || String(accepted.asset).toLowerCase() !== String(req.asset).toLowerCase())
    return "invalid_exact_transaction_proof_requirements_mismatch";
  if (["requestHash", "requestBindingProfile", "requestBindingParams"].some((k) => accepted.extra[k] !== undefined))
    return "invalid_exact_transaction_proof_request_mismatch";
  return null;
}

const no = (network: string, errorReason: string, extra?: Obj, transaction = "") => ({
  success: false,
  errorReason,
  network,
  transaction,
  ...(extra ? { extra } : {}),
});

// ------------------------------------------------------------------ /settle

export async function settleNearIntents(setup: NearIntentsSetup, payload: Obj, req: Obj, deps: NearIntentsDeps): Promise<Obj> {
  const network = String(req.network ?? "");
  const problem = requirementsProblem(setup, req);
  if (problem) return no(network, problem);
  const isQuote = payload.payload?.type === "quote";
  const badShape = isQuote ? "invalid_exact_near_intents_quote_request" : "invalid_exact_transaction_proof_payload";
  const accepted = payload.accepted;
  const resource = payload.resource?.url;
  if (!accepted || typeof accepted !== "object" || typeof resource !== "string" || !resource) return no(network, badShape);
  const pair = pairProblem(req, accepted);
  if (pair) return no(network, isQuote ? badShape : pair);
  return isQuote ? quote(setup, payload.payload, resource, req, deps) : redeem(setup, payload.payload, accepted, resource, req, deps);
}

const minute = (t: number) => new Date(t).toISOString().slice(0, 16);

async function quote(setup: NearIntentsSetup, p: Obj, resource: string, req: Obj, deps: NearIntentsDeps): Promise<Obj> {
  const bad = no(req.network, "invalid_exact_near_intents_quote_request");
  if (!isEvm(p.refundTo)) return bad;
  if (p.slippageTolerance !== undefined && !Number.isFinite(p.slippageTolerance)) return bad;
  const timeout = req.maxTimeoutSeconds;
  if (!Number.isInteger(timeout) || timeout < 60 || timeout > 3600) return bad;
  const now = (deps.now ?? Date.now)();
  const { recipient, amount } = req.extra.destination;
  const [perMinute, perDay] = await Promise.all([
    deps.store.incr(`ni:q:${recipient}:${minute(now)}`, 1, 120),
    deps.store.incr(`ni:q:${recipient}:${minute(now).slice(0, 10)}`, 1, 2 * 24 * 3600),
  ]);
  if (perMinute > QUOTES_PER_MINUTE || perDay > QUOTES_PER_DAY) return no(req.network, "rate_limited");

  const deadlineS = Math.floor(now / 1000) + timeout;
  const refundDeadline = new Date(deadlineS * 1000).toISOString().replace(".000Z", "Z");
  const slippageTolerance = p.slippageTolerance === undefined ? SLIPPAGE.default : Math.round(Math.min(SLIPPAGE.max, Math.max(SLIPPAGE.min, p.slippageTolerance)));
  const unavailable = no(req.network, "invalid_exact_near_intents_quote_unavailable");
  let q: Obj;
  try {
    const res = await oneClick(setup, deps, "/v0/quote", {
      dry: false,
      swapType: "EXACT_OUTPUT",
      depositType: "ORIGIN_CHAIN",
      depositMode: "SIMPLE",
      slippageTolerance,
      originAsset: ORIGIN_ASSET_ID,
      destinationAsset: DESTINATION_ASSET_ID,
      amount,
      recipient,
      recipientType: "DESTINATION_CHAIN",
      refundTo: p.refundTo,
      refundType: "ORIGIN_CHAIN",
      deadline: refundDeadline,
    });
    if (!res.ok) {
      console.warn("[near-intents] no quote", res.status, JSON.stringify(res.body?.message ?? null));
      return unavailable;
    }
    q = res.body?.quote ?? {};
  } catch (err) {
    console.warn("[near-intents] quote failed", (err as Error).message);
    return unavailable;
  }
  // A memo would have to be part of the token; EVM origins have none.
  if (!isEvm(q.depositAddress) || !isAmount(q.amountIn) || q.depositMemo) return unavailable;
  const operationToken = issueToken(setup, { payTo: q.depositAddress, amount: q.amountIn, resource, requirements: req }, deadlineS + TOKEN_GRACE_S);
  return no(req.network, "requirements_unresolved", { depositAddress: q.depositAddress, amountIn: q.amountIn, refundDeadline, operationToken });
}

async function redeem(setup: NearIntentsSetup, p: Obj, accepted: Obj, resource: string, req: Obj, deps: NearIntentsDeps): Promise<Obj> {
  const clock = deps.now ?? Date.now;
  const nowS = () => Math.floor(clock() / 1000);
  const fail = (reason: string, extra?: Obj) => no(req.network, reason, extra);
  // 1. structure
  if (typeof p?.transactionId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(p.transactionId) || !isEvm(accepted.payTo) || !isAmount(accepted.amount))
    return fail("invalid_exact_transaction_proof_payload");
  const tx = p.transactionId.toLowerCase();
  const pending = (status: string) => no(req.network, "settlement_pending", { status }, p.transactionId);
  // 2. credential
  const bound: Bound = { payTo: accepted.payTo, amount: accepted.amount, resource, requirements: req };
  const credentialOk = () => (accepted.extra.depositMemo ? null : checkToken(setup, accepted.extra.operationToken, bound, nowS()));
  if (credentialOk() === null) return fail("invalid_exact_transaction_proof_credential");

  const until = clock() + (deps.windowMs ?? 30_000);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  // 3–4. the deposit on Arbitrum, then its confirmations. Waits within this call's window.
  let deposit: Deposit;
  for (;;) {
    deposit = await readDeposit(setup, deps, tx, accepted.payTo, BigInt(accepted.amount));
    if (deposit.state === "failed") return fail(deposit.reason);
    if (deposit.state === "final" || clock() >= until) break;
    await sleep(2000);
  }
  if (deposit.state === "not_found") return fail("invalid_exact_transaction_proof_transaction_not_found");
  if (deposit.state !== "final") return pending(deposit.state === "unavailable" ? "ORIGIN_UNAVAILABLE" : "CONFIRMING");

  // Delivery. Telling 1Click about the deposit only makes it faster.
  await oneClick(setup, deps, "/v0/deposit/submit", { txHash: tx, depositAddress: accepted.payTo }).catch(() => null);
  const d = req.extra.destination;
  let delivered: Obj;
  for (;;) {
    let s: Obj | null = null;
    try {
      const res = await oneClick(setup, deps, `/v0/status?depositAddress=${encodeURIComponent(accepted.payTo)}`);
      if (res.ok) s = res.body;
      else console.warn("[near-intents] status", res.status);
    } catch (err) {
      console.warn("[near-intents] status failed", (err as Error).message);
    }
    if (s) {
      const r = s.quoteResponse?.quoteRequest ?? {};
      if (r.recipient !== d.recipient || r.destinationAsset !== DESTINATION_ASSET_ID || String(r.amount) !== d.amount || r.swapType !== "EXACT_OUTPUT")
        return fail("invalid_exact_near_intents_quote_mismatch");
      if (FAILED.has(s.status)) return fail("invalid_exact_near_intents_payment_failed", { status: s.status, refundTo: r.refundTo });
      if (s.status === "SUCCESS") {
        delivered = s;
        break;
      }
      if (!PENDING.has(s.status)) console.warn("[near-intents] unknown status", s.status);
    }
    if (clock() >= until) return pending(typeof s?.status === "string" ? s.status : "DELIVERY_UNAVAILABLE");
    await sleep(3000);
  }

  // 5. claim: once per deposit address.
  const expiry = credentialOk();
  if (expiry === null) return fail("invalid_exact_transaction_proof_credential");
  const claimed = await deps.store.setIfAbsent(`ni:c:${req.network}:${accepted.payTo.toLowerCase()}`, tx, expiry - nowS() + SKEW_S + CLAIM_MARGIN_S);
  if (!claimed) return fail("duplicate_settlement");
  const destinationTxHash = delivered.swapDetails?.destinationChainTxHashes?.[0]?.hash;
  return {
    success: true,
    network: req.network,
    transaction: p.transactionId,
    payer: deposit.payer,
    amount: accepted.amount,
    extra: { destinationNetwork: d.network, ...(destinationTxHash ? { destinationTxHash } : {}), destinationAmount: d.amount },
  };
}

// ------------------------------------------------------------------ 1Click and Arbitrum

async function oneClick(setup: NearIntentsSetup, deps: NearIntentsDeps, path: string, body?: Obj): Promise<{ ok: boolean; status: number; body: Obj }> {
  const res = await (deps.fetch ?? fetch)(ONECLICK + path, {
    method: body ? "POST" : "GET",
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(setup.apiKey ? { authorization: `Bearer ${setup.apiKey}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
}

type Deposit =
  | { state: "final"; payer: string }
  | { state: "failed"; reason: string }
  | { state: "confirming" | "not_found" | "unavailable" };

/** The first RPC that answers decides, except that "not found" is asked of the others too. */
async function readDeposit(setup: NearIntentsSetup, deps: NearIntentsDeps, tx: string, payTo: string, amount: bigint): Promise<Deposit> {
  let answered = false;
  for (const url of setup.rpcs) {
    const call = async (method: string, params: unknown[]) => {
      const res = await (deps.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5000),
      });
      const j = (await res.json()) as Obj;
      if (!res.ok || j.error || !("result" in j)) throw new Error("rpc error");
      return j.result;
    };
    try {
      const receipt = await call("eth_getTransactionReceipt", [tx]);
      if (!receipt) {
        answered = true;
        continue;
      }
      if (receipt.status !== "0x1") return { state: "failed", reason: "invalid_exact_transaction_proof_transaction_failed" };
      const transfers = (receipt.logs as Obj[]).filter(
        (l) =>
          l.address?.toLowerCase() === ARBITRUM_USDC &&
          l.topics?.length === 3 &&
          l.topics[0] === TRANSFER_TOPIC &&
          `0x${l.topics[2].slice(26)}`.toLowerCase() === payTo.toLowerCase(),
      );
      if (!transfers.length) return { state: "failed", reason: "invalid_exact_transaction_proof_transfer_mismatch" };
      const paid = transfers.find((l) => BigInt(l.data) >= amount);
      if (!paid) return { state: "failed", reason: "invalid_exact_transaction_proof_insufficient_amount" };
      const head = BigInt(await call("eth_blockNumber", []));
      if (head < BigInt(receipt.blockNumber) + BigInt(CONFIRMATIONS)) return { state: "confirming" };
      return { state: "final", payer: `0x${paid.topics[1].slice(26)}`.toLowerCase() };
    } catch {
      // next RPC
    }
  }
  return { state: answered ? "not_found" : "unavailable" };
}
