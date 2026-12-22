import { FacilitatorConfigError, getFacilitator, settle, verify } from "./facilitator";
import { isNearIntents, nearIntentsKind, nearIntentsSetup, settleNearIntents } from "./near-intents";
import { getStore, StoreConfigError } from "./store";

/**
 * x402 facilitator HTTP API, as @x402/core's HTTPFacilitatorClient calls it:
 *   GET  /supported
 *   POST /verify   { x402Version, paymentPayload, paymentRequirements }
 *   POST /settle   { x402Version, paymentPayload, paymentRequirements }
 *
 * Solana `exact` and NEAR Intents are set up apart: either works without the other's settings.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export async function handleFacilitator(req: Request, action: string): Promise<Response> {
  if (action === "supported" && req.method === "GET") return supported();
  if ((action !== "verify" && action !== "settle") || req.method !== "POST") return json({ error: "not found" }, 404);
  let body: { paymentPayload?: any; paymentRequirements?: any };
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
  if (!body?.paymentPayload || !body?.paymentRequirements) return json({ error: "paymentPayload and paymentRequirements are required" }, 400);
  try {
    if (isNearIntents(body.paymentRequirements)) {
      // The deposit is the buyer's own transfer, checked by /settle; /verify is not used (spec: Resource Server Behavior).
      if (action === "verify") return json({ isValid: false, invalidReason: "verify_not_used_for_near_intents", payer: "" });
      const store = await getStore();
      const near = await nearIntentsSetup(store);
      if (!near) return json({ error: "NEAR Intents is not set up (FACILITATOR_PAY_TO is missing)." }, 503);
      return json(await settleNearIntents(near, body.paymentPayload, body.paymentRequirements, { store }));
    }
    const setup = await getFacilitator();
    if (action === "verify") return json(await verify(setup, body.paymentPayload, body.paymentRequirements));
    return json(await settle(setup, body.paymentPayload, body.paymentRequirements, await getStore()));
  } catch (err) {
    if (err instanceof FacilitatorConfigError || err instanceof StoreConfigError) return json({ error: err.message }, 503);
    console.error("[agentpay402] facilitator", action, err);
    return json({ error: (err as Error).message ?? "error" }, 500);
  }
}

async function supported(): Promise<Response> {
  let near: (typeof nearIntentsKind)[] = [];
  try {
    if (await nearIntentsSetup(await getStore())) near = [nearIntentsKind];
  } catch (err) {
    console.error("[near-intents] not offered:", (err as Error).message);
  }
  try {
    const s = (await getFacilitator()).facilitator.getSupported();
    return json({ ...s, kinds: [...s.kinds, ...near] });
  } catch (err) {
    if (!(err instanceof FacilitatorConfigError)) throw err;
    if (!near.length) return json({ error: err.message }, 503);
    return json({ kinds: near, extensions: [], signers: {} });
  }
}
