# First live run on Celo mainnet (minimum budget)

Budget: about 35 CELO (Altana key registrations) and 6 USDC (one small order plus fees). The dollar token is set by `DOLLAR=USDC` in `.env`. Every step below that moves money or writes onchain is run by the owner in their own terminal (Claude prepares the command and checks the result).

| # | Step | Command | Onchain? | Costs (approx.) |
|---|---|---|---|---|
| 0 | Owner funds the wallet (CELO and USDC on the **Celo** network) | (owner, from an exchange or wallet) | yes | 35 CELO, 6 USDC |
| 1 | Check what arrived | `npm run agent -- wallet` | read-only | free |
| 2 | Grant the agent its session key: USDC 6/day, GHSm 60/day, 14 days, allowlist of approve / Mento Router / transfers. Also registers the ERC-8004 identity | `npm run agent -- owner:grant --usd-per-day 6 --ghs-per-day 60 --days 14` | yes | ~20 CELO registration (10% margin refunded) |
| 3 | Add the wallet address in the Loops House playground ("Add wallet") | (browser) | no | free |
| 4 | Preview the real order | `npm run agent -- run --inventory state/pilot-order.json` | no (dry run) | free |
| 5 | Pay it (after the owner taps Pay on Telegram): Mento swap USDC → GHSm, then GHSm to the supplier | `npm run agent -- run --yes --inventory state/pilot-order.json` | yes | order (~₵35–50, about 3–4.3 USDC) plus relay fees in USDC |
| 5b | Or order by Telegram message / voice note: start the listener, then send the bot "order 8 ORS and 5 paracetamol" and tap Pay | `npm run agent -- listen --yes --inventory state/pilot-order.json` | yes, after Pay | as step 5 |
| 6 | Reconcile the ledger against the chain | `npm run agent -- reconcile --from-block 83896085` | read-only | free |
| 7 | Show the cap: an order above the session's daily USDC cap is refused | raise `MAX_USDT_PER_ORDER` above 6 in `.env`, run `run --yes` with a bigger order | refused before sending | free |
| 8 | Revoke the session key: the Altana track needs a revoke transaction | `npm run agent -- owner:revoke` | yes | small fee |
| 9 | Show the agent stopped: `run --yes` is refused onchain | `npm run agent -- run --yes --inventory …` | refused | free |
| 10 | Re-grant, so the agent can keep working | `npm run agent -- owner:grant …` (as in step 2) | yes | ~10 CELO registration |

Set these on Vercel so the Live page shows the real wallet: `AGENT_WALLET`, `ERC8004_AGENT_ID`, `START_BLOCK` (83896085), and `OWNER_TXS` (comma-separated hashes of the owner's grant, identity and revoke transactions, so the page labels them as owner setup rather than agent transactions). Add each new grant or revoke hash to `OWNER_TXS` after steps 8 and 10.

The real order file lives in `state/pilot-order.json`, which Git ignores. `data/pilot-order.example.json` shows its shape. The supplier's `payoutAddress` must be the supplier's own Celo wallet. The agent refuses zero and burn addresses.
