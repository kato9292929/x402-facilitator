# x402-facilitator

An [x402](https://x402.org) facilitator for Solana `exact` payments (mainnet USDC), and for `exact` payments through [NEAR Intents](#near-intents) (USDC on Arbitrum in, USDC on Solana out).

## Solana

It is the official `@x402/svm` 2.31.0 facilitator with one exception. Phantom adds Lighthouse assertion instructions (first data byte 2–17) to the transactions it signs. One of them reads the fee payer's account, to check that the fee payer keeps its SOL. The official verifier refuses any Lighthouse instruction that references the fee payer (`fee_payer_transferring_funds`). Assertions only read accounts and cannot move funds, so this facilitator accepts an assertion that references the fee payer. Every other check is the official code, unchanged:

- signatures
- exactly one `TransferChecked` to `payTo`'s token account for the exact amount
- the fee payer pays nothing but the network fee
- compute limits
- memo
- simulation of the whole transaction
- settlement

`@x402/svm` is pinned to 2.31.0 because the exception wraps an internal step of its verifier. The tests fail if a new version changes that step.

## NEAR Intents

`exact` with `assetTransferMethod: "transaction-proof"`, `bindingMode: "instrument"` and `assetDeliveryMethod: "near-intents"` ([specification](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_near_intents.md)). The buyer sends USDC on Arbitrum to a single-use deposit address, and [1Click](https://docs.near-intents.org) delivers the exact amount of USDC on Solana to the seller. The facilitator sends no transaction and holds no funds.

- `/settle` with a `quote` payload gets a quote from 1Click and answers `requirements_unresolved` with the deposit address, the amount, the refund deadline and an `operationToken` (an HMAC over the quoted terms).
- `/settle` with a transfer payload checks the token, then the USDC transfer on Arbitrum, then 1Click's delivery. It waits up to 30 seconds and answers `settlement_pending` if the delivery is not finished. A deposit address settles once.
- `/verify` is not used.

Only destination recipients in `FACILITATOR_PAY_TO` are served, at most 30 quotes a minute and 1,000 a day each.

## Endpoints

| Method | Path | Body |
| - | - | - |
| GET | `/supported` | — |
| POST | `/verify` | `{ x402Version, paymentPayload, paymentRequirements }` |
| POST | `/settle` | `{ x402Version, paymentPayload, paymentRequirements }` |

## Settings (environment variables)

| Name | Meaning |
| - | - |
| `SOLANA_FACILITATOR_KEY` | The fee payer's secret key (base58, or a JSON array of 64 bytes). Keep a small SOL balance in this wallet. |
| `FACILITATOR_PAY_TO` | Comma-separated `payTo` addresses this facilitator serves. Requirements for other addresses are refused. For NEAR Intents it defaults to JIN's address, and an empty value turns NEAR Intents off; Redis is needed too. |
| `FACILITATOR_DAILY_MAX` | Settlements per day that may cost the fee payer SOL (default 200). Settles refused before sending are not counted. |
| `NEAR_INTENTS_TOKEN_KEY` | Optional. The NEAR Intents token key, `<key id>:<32 random bytes in base64url>`; several separated by commas, the first one signs new tokens. Keep an old key for 26 hours after replacing it. Without it, the server makes a key on first use and keeps it in Redis. |
| `ARBITRUM_RPC_URL` | Optional Arbitrum RPC endpoint, tried before the public ones. |
| `ONECLICK_API_KEY` | Optional 1Click API key (without one, 1Click adds a fee). |
| `SOLANA_RPC_URL` | Optional RPC endpoint (default: public mainnet RPC). |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Upstash Redis, for the daily count, the quote limits and the settled deposit addresses (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` also work). |

## Development

```bash
npm install
npm test
npm run build
```
