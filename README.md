# HaxenMed Restock Agent

Built for pharmacies in Ghana. The pharmacist tells the agent what to order on Telegram, typed or as a voice note, or the agent spots low stock itself. It prices the order in cedis, asks the owner, and only after they tap Pay converts dollars to the cedi stablecoin (GHSm) on Mento and pays the supplier on Celo. No wallet screens, no exchange: the agent works from a wallet the owner controls, inside limits the chain enforces.

Built for **Agents Open for Business** (Celo × Loops House, Nov–Dec 2026), track: **Altana Smart Agentic Wallets**. Try it: **https://haxen-restock-agent.vercel.app**

**Demo video (1:47):** https://youtu.be/AujLKE1Npp8. The real pilot: a voice order on Telegram, one tap on Pay, and the wholesaler paid in cedis on Celo.

## The job it does

When a pharmacy runs low on paracetamol or ORS and the reorder waits on a supplier payment, patients are turned away. This agent closes that gap.

**Pilot:** a community pharmacy in Sunyani needs stock from a wholesale pharmacy in Sunyani. HaxenTech operates the agent and funds its wallet for the pilot, and approves each order on Telegram; the agent pays the wholesaler in cedis, straight to their own wallet, and the wholesaler gets the order on Telegram with the proof of payment and the delivery address. **First order paid on 2 Dec 2026:** GH₵35.00 for 8 ORS sachets and 5 paracetamol strips ([payment](https://celoscan.io/tx/0xa5ad0033afb07ea97723f30495b63606865ae35ea60fc4d82c1412bbe276d616), tagged).

The agent:

1. **Takes the order**: the pharmacist says or types what they need on Telegram, e.g. *"order 8 ORS and 5 paracetamol"*. It is matched word by word against the pharmacy's own catalogue; anything unclear is asked back, never guessed.
2. **Or spots low stock itself**: with stock levels from HaxenMed, the pharmacy system we run for pharmacies in Ghana (a read-only, key-protected restock endpoint), anything at or below its reorder point gets enough whole cartons to cover lead time plus two weeks.
3. **Asks before paying**: the priced order in cedis, with ✅ Pay / ❌ Don't pay. No answer means no payment.
4. **Converts dollars (USDC) to Ghana cedis (GHSm)** on Mento, Celo's stablecoin exchange. It swaps just enough that even the worst price it allows still covers the invoice.
5. **Pays the supplier in GHSm** on Celo, from an Altana wallet, inside the limits the owner set.
6. **Reconciles**: it checks its own books against the chain and reports anything that doesn't match.

GHSm is the Mento Ghanaian Cedi (formerly cGHS), at `0xfAeA5F3404bbA20D3cc2f8C4B0A888F55a3c7313`. Mento routes USDC (or USD₮) → USDm → GHSm through its Router (`0x4861840C2EfB2b98312B0aE34d86fD73E8f9B6f6`).

## Who controls the money

The pharmacy owner does, at all times, and the chain enforces it.

- The wallet is a **non-custodial Altana smart agentic wallet**. The owner's key controls it; Altana never holds keys.
- The agent only holds a **session key** the owner granted. The key can only:
  - approve the dollar stablecoin (USDC) and call Mento's Router
  - transfer GHSm or USDC
  - spend up to a **daily cap** per token, which also covers network fees
  - act until an **expiry**
- **Revoking** the key is one transaction (`owner:revoke`). After that, the chain refuses every call the agent makes.
- On top of the onchain cap, the agent applies its own **per-order and per-run limits** and stops before it quotes anything larger.
- **The owner approves each order on Telegram** (with `APPROVAL=telegram`). Before a new order is paid, the agent sends the owner the items, supplier and total, with ✅ Pay / ❌ Don't pay buttons, and waits:
  - only a press from the owner's own Telegram account counts
  - each request carries a one-time code, so an old or forwarded button can't approve a new order
  - no answer before the deadline means no payment
  - the decision is stored per order and written into the payment's audit trail, so a re-run never asks twice

  Set-up: create a bot with @BotFather and put `TELEGRAM_BOT_TOKEN` in `.env`. Send `/start` to the bot, run `npm run agent -- telegram:whoami`, and put your id in `TELEGRAM_OWNER_CHAT_ID`. Then check it with `npm run agent -- telegram:test`.

- **The owner can also order by message or voice note** (`npm run agent -- listen --yes`). They write *"order 8 ORS and 5 paracetamol"*, or say it in a Telegram voice note, and the agent replies with the priced order and the same ✅ Pay / ❌ Don't pay buttons. *"restock"* asks for today's plan.
  - The message is matched word by word against the pharmacy's own catalogue (no AI model guesses an item or a number). Units are rounded up to whole cartons, and the owner is told. Anything unclear (an unknown item, no quantity, two possible items) is asked back, never guessed.
  - Only the owner's own private chat is read; anyone else is refused. Messages sent before the agent started are skipped.
  - A message only drafts an order. Paying it still needs the Pay tap, and the onchain caps and the local limits still apply. The same order asked for twice on the same day has the same id, so it can't be paid twice.
  - Voice notes are transcribed on the owner's machine by ffmpeg's built-in whisper filter (ffmpeg 8+, plus a whisper.cpp model file in `WHISPER_MODEL`). No audio leaves the machine. The agent replies with what it heard before showing the order.
  - Without `--yes`, `listen` only previews orders.

- **The order reaches the wholesaler in HaxenMed** (`listen --yes --wholesale`). With HaxenMed Wholesale, the system the wholesaler already uses, the catalogue, pack prices and the wholesaler's wallet come from HaxenMed. After the owner taps Pay and the agent pays on Celo, it sends the order to HaxenMed with the transaction hash. **HaxenMed reads the payment from Celo itself** (succeeded, cedis to that wholesaler's wallet, at least the total, never used before) and only then places the order, recorded as paid. The wholesaler sees it in their HaxenMed dashboard with its pick list, and the payment settles the invoice when they dispatch. If HaxenMed is unreachable after a payment, the order is kept and sent on the next start, never twice. The HaxenMed side is in the HaxenMed repository (`/api/agent/wholesale-catalog`, `/api/agent/wholesale-order`).

## How it handles money safely

The payment code is built the way a payments backend should be, not like a script:

- **Double-entry ledger.** Every movement is a journal entry whose postings sum to zero per currency. Amounts are integers in token units, never floats. Postings can't be edited or deleted (database triggers); mistakes are fixed with a correcting entry.
- **Idempotent payments.** The purchase order id is the idempotency key. Running the agent twice, or retrying after a crash, can never pay the same order twice. The same order id with different details is refused.
- **An explicit state machine.** Each payment moves `CREATED → QUOTED → SWAP_SUBMITTING → SWAPPED → PAY_SUBMITTING → PAID → RECONCILED`, or to `BLOCKED` / `FAILED`. Every move is a compare-and-set on state and version, written together with its ledger entry and an append-only audit event.
- **Crash recovery that checks, not guesses.** Before each onchain step, the intent is saved. If the agent dies mid-step, the next run searches the chain for the swap and the supplier transfer. A cedi deposit is only accepted as the swap if the same transaction also spent the swap's exact dollars, so an owner's top-up can't be mistaken for it. It waits for confirmations before deciding anything never happened, so a slow transaction can't cause a double payment.
- **Reconciliation.** `reconcile` reads every USDC, USD₮ and GHSm transfer in and out of the wallet. It books owner deposits and relay fees, matches swaps and payments, and checks every payment carries our attribution tag. Then it compares the ledger's balance with the chain's. Money that left the wallet in a transaction the agent didn't send is booked to a suspense account and flagged as an error.

The tests in `test/` cover each of these against a simulated Mento, wallet and chain. They include a crash right after the swap, a crash right after the supplier payment, a swap and a payment that never land, an owner's top-up arriving after a lost swap, the owner's cap stopping a payment mid-way, a revoked session, and an unexplained outflow being caught.

## Onchain details

| What | Where |
|---|---|
| Chain | Celo mainnet (42220) |
| Dollar token | USDC on Celo (configurable: `DOLLAR=USDC` or `USDT`). The wallet also holds CELO for Altana's key registrations |
| Conversion | Mento Router, USDC → USDm → GHSm, exact-input swap sized so the minimum output covers the invoice |
| Wallet | Altana smart agentic wallet (EIP-7702), session key with spend caps, allowlist, expiry |
| Identity | ERC-8004 agent [#10181](https://8004scan.io/agents/celo/10181), registered by the Altana SDK after the wallet's first owner action ([tx](https://celoscan.io/tx/0x540f14d7da1adf3a1969225481201a059649813d808bf6102cf359d79f4a70f4)) |
| Attribution | ERC-8021 tag on every transaction the agent sends (swap and payment), our code set via the Altana SDK's `appCode`. The owner's own grant and revoke are sent by Altana without it |

The code also includes a Textile FX rail for suppliers paid in naira (cNGN). It is off unless the owner grants a cNGN cap, and our pilot doesn't use it.

### Addresses: ours vs. the contracts we call

| | Address | Whose |
|---|---|---|
| Agent wallet (Altana, EIP-7702) | `0xa97a7C6c3ec143986E739805b5875a1FB0a97909` | **Ours.** Funded with CELO and USDC; session key granted onchain. Its history: [Celoscan](https://celoscan.io/address/0xa97a7C6c3ec143986E739805b5875a1FB0a97909) |
| Mento Router | `0x4861840C2EfB2b98312B0aE34d86fD73E8f9B6f6` | Mento's, shared. Its transaction history is not ours |
| GHSm (Mento Ghanaian Cedi) | `0xfAeA5F3404bbA20D3cc2f8C4B0A888F55a3c7313` | Mento's token |
| USDC | `0xcebA9300f2b948710d2653dD7B07f33A8B32118C` | Circle's token (the agent's dollar) |
| USD₮ | `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e` | Tether's token (optional dollar) |
| ERC-8004 Identity Registry | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` | Shared registry |

## Live demo, for people and for agents

The web app is at **https://haxen-restock-agent.vercel.app**. Its "Try a restock" page runs this repo's real planner, ledger, payment code and reconciler against a simulated Mento, wallet and chain, priced at Mento's live cedi rate. You can start it the way the owner does, by typing an order in plain words, which goes through the same parser as the Telegram bot. No real money moves.

Agents and automated reviewers can call it directly. No key is needed; plain HTTP clients work:

```sh
# What the service is, what's live, and the endpoints
curl https://haxen-restock-agent.vercel.app/api/health

# The live Mento cedi rate and the failure scenarios you can run
curl https://haxen-restock-agent.vercel.app/api/demo

# Run a simulated restock; scenario is one of: normal, crash_after_swap,
# crash_after_transfer, transfer_lost, cap_hit, revoked
curl -X POST https://haxen-restock-agent.vercel.app/api/demo \
  -H 'content-type: application/json' -d '{"scenario":"crash_after_swap"}'

# Start it the way the owner does on Telegram: a plain-words order, parsed by the real bot's code
curl -X POST https://haxen-restock-agent.vercel.app/api/demo \
  -H 'content-type: application/json' -d '{"scenario":"normal","message":"order 10 ORS and 8 paracetamol"}'
```

The site is on Vercel. If an automated request ever gets HTTP 403, that is most likely Vercel's own screening of unfamiliar automated traffic, not this app: the app has no login, key or user-agent check. The same demo runs locally with `npm install && npm run dev`, then `http://localhost:3000/demo`.

## Running it

Needs Node 22.18+ (24 recommended). TypeScript runs directly on Node, with no build step.

```sh
npm install
node scripts/install-hooks.ts            # blocks commits that contain keys
npm test                                 # ledger, payment flow, Mento rail, reconciliation, demo
npm run agent -- plan                    # what would be ordered today (sends nothing)
npm run dev                              # the web app: overview, simulated demo, live page
```

Going live on mainnet uses real money. Use small amounts.

```sh
cp .env.example .env                     # then add OWNER_PRIVATE_KEY (never commit .env)
npm run agent -- owner:grant --usd-per-day 6 --ghs-per-day 60 --days 14
npm run agent -- run                     # dry run: shows orders, stops before paying
npm run agent -- listen --yes            # take orders from the owner on Telegram (each one still needs Pay)
npm run agent -- run --yes --inventory path/to/real-suppliers.json
npm run agent -- status
npm run agent -- reconcile --from-block <block the wallet was funded>
npm run agent -- owner:revoke            # stop the agent in one transaction
```

The bundled `data/sample-inventory.json` is demo data with a burn address as the supplier. The agent refuses to pay it.

## Layout

```
src/ledger/ledger.ts        double-entry ledger, payment state machine, audit trail
src/payments/executor.ts    the payment flow with crash recovery and limits
src/payments/reconcile.ts   ledger vs chain
src/fx/rail.ts              what any FX rail must guarantee
src/fx/mento.ts             Mento rail: USDC or USD₮ -> GHSm (cedis)
src/fx/textile-rail.ts      Textile rail: USD₮ -> cNGN (naira), off by default
src/wallet/altana.ts        session-key wallet, permissions, chain reads
src/wallet/owner.ts         owner actions: grant, revoke
src/planner.ts              reorder planning
src/chat/                   orders by Telegram message or voice note: parser, listener, local transcription
src/sim/                    simulated Mento, Textile, wallet and chain, and the web demo
app/                        Next.js web app
```

## Status

Built and tested against simulated services (83 tests), and live on Celo mainnet with a real pilot. The Mento sizing was checked read-only against mainnet: paying GH₵368 needs about 31.5 dollars, with a guaranteed minimum of exactly GH₵368.00.

On Celo mainnet so far:

| Step | Transaction | What it did |
|---|---|---|
| Fund (CELO) | [tx](https://celoscan.io/tx/0x35ae0df4aad51846eac82a3515a146124ef0f1744fce368f6d159a201a2cfee9) | 40.185 CELO for Altana's key registrations (block 83896085) |
| Fund (USDC) | [tx](https://celoscan.io/tx/0x56878ed109a812a40116c0e3bbf9eb6a948aac1b7dd22a2ce4218059435c6588) | 5.943224 USDC for one small order plus fees |
| Grant the session key | [tx](https://celoscan.io/tx/0x687c6f416d2d016551666412f952b9306bbdd3923ecdf827c540308c94b6765b) | Caps of 6 USDC and GH₵60 a day, allowlist of approve / Mento Router / transfers, expires 13 Dec 2026. Cost about 17.06 CELO net (registration, margin refunded) plus 0.041 USDC relay fee |
| ERC-8004 identity | [tx](https://celoscan.io/tx/0x540f14d7da1adf3a1969225481201a059649813d808bf6102cf359d79f4a70f4) | Agent [#10181](https://8004scan.io/agents/celo/10181); 0.021 USDC relay fee |
| **First pilot order: swap** | [tx](https://celoscan.io/tx/0x04a3153a0ec13391bb94f4cb90ce31f9f087da25ebb79c36d936ef3651d2df6c) | 2 Dec 2026. After Pay was tapped on Telegram (by HaxenTech, which operates the agent for the pharmacy in this pilot): 2.988982 USDC → GH₵35.18 (GHSm) on Mento, minimum out GH₵35.00. **Tagged** |
| **First pilot order: payment** | [tx](https://celoscan.io/tx/0xa5ad0033afb07ea97723f30495b63606865ae35ea60fc4d82c1412bbe276d616) | GH₵35.00 to the wholesale pharmacy in Sunyani's own wallet, for 8 ORS sachets and 5 paracetamol strips ordered for a community pharmacy in Sunyani. The wholesaler got the order on Telegram with the proof and delivery address. **Tagged** |
| **Owner switches the agent off** | [tx](https://celoscan.io/tx/0xd85a87b5a94ee50b391fb796a1d6fb99b94e03407f51a9238beec73828bed896) | The owner revoked the session key in one transaction (block 84306159). The wallet no longer holds the key (`accountHasKey` reads false) |
| **A payment refused** | (none: nothing was sent) | Minutes later an order for 5 paracetamol strips was approved on Telegram. The agent checked the chain, found its key revoked, and stopped before sending anything (logged as "BLOCKED (session_revoked) … nothing was sent"). Since then, Telegram says it in plain words: *"⛔ Not paid: the agent is switched off (its key was revoked). Nothing left the wallet."* |
| **Switched back on** | [tx](https://celoscan.io/tx/0x82b31c1c7e9a570429053f4c95ef6057d33bf5f9bbc5a59bfbe364d9e9d3cdf4) | A new session key with the same caps, expiring 16 Dec 2026. About 8.61 CELO (key registration) plus 0.0296 USDC |

`npm run agent -- reconcile --from-block 83896085` matches the ledger to the chain to the last unit for every token, finds the pilot payment onchain with our tag, and books both relay fees (0.0196 USDC in total). The owner's two admin transactions are recorded as owner actions, so their fees are booked as network fees, not as unexplained outflows.

After the revoke and re-grant, the reconciler books both owner fees and still finds the ledger equal to the chain for every token, with no warnings.

## License

All rights reserved. The source is public for judging; it is not open source.
