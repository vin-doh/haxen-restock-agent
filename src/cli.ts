// Command line for the owner and the agent. Run with: npm run agent -- <command>
//
//   plan                       Show what the agent would order today. Sends nothing.
//   run [--yes]                Plan, then pay each order. Without --yes it stops before sending.
//   listen [--yes] [--wholesale]  Take orders from the owner on Telegram, typed or as voice notes. Each order
//                              still needs the owner's Pay tap. Without --yes it only previews them.
//   status                     Payments, their history, and the ledger's balances.
//   reconcile [--from-block N] Match the ledger against the chain and report differences.
//   owner:grant --usd-per-day N --ghs-per-day N [--cngn-per-day N] [--days N]   Grant the agent its session key
//                              (daily caps; the dollar token is DOLLAR in .env: USDC or USDT).
//   owner:revoke               Revoke the agent's session key in one transaction.
//   owner:identity             Register (or re-register) the agent's ERC-8004 identity.
//   owner:resume <paymentId>   Put a BLOCKED payment back in line.
//   owner:note-tx <txHash> [purpose]   Mark a transaction as the owner's own (its fees stop being "unexplained").
//   telegram:whoami            Setup: list who has messaged your bot (to find your owner chat id).
//   telegram:test              Send a test message to the owner.
//   telegram:invite owner | supplier <id>   A one-time link that connects someone's Telegram (one tap).
//   telegram:contacts          Who is connected: the owner and each supplier.
//   telegram:setup             Set the bot's welcome text and "/" menu, so a new user knows what to do.
//   wallet                     Read-only: the wallet address, its CELO, USD₮ and GHSm, and whether it has acted onchain.
import { parseArgs } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import { erc20Abi } from "viem";
import { TOKENS, atomicToWhole, readSettings, requireKey, wholeToAtomic } from "./config.ts";
import { loadDotEnv } from "./env.ts";
import { TextileClient } from "./fx/textile.ts";
import { TextileRail } from "./fx/textile-rail.ts";
import { MentoRail } from "./fx/mento.ts";
import { createMentoQuoter } from "./fx/mento-sdk.ts";
import { FileInventorySource, HaxenMedInventorySource, type InventorySnapshot, type InventorySource, type SupplierWallets } from "./inventory/source.ts";
import { existsSync, readFileSync } from "node:fs";

const SUPPLIER_WALLETS = "state/suppliers.json";
import { Ledger } from "./ledger/ledger.ts";
import { PaymentExecutor, resumeBlocked } from "./payments/executor.ts";
import { explainOwnerTx, reconcile, viemChainReader } from "./payments/reconcile.ts";
import { planRestock, type PurchaseOrder } from "./planner.ts";
import { AltanaAgentWallet, makeAltanaClient, makePublicClient } from "./wallet/altana.ts";
import { loadSession } from "./wallet/session-store.ts";
import { CliApprover, decide, storedDecision, type Approver } from "./approval/approver.ts";
import { outcomeLine } from "./approval/outcome.ts";
import { TelegramApprover, TelegramClient, recentChats } from "./approval/telegram.ts";
import { grantAgentSession, ownerProofSigner, ownerWallet, revokeAgentSession } from "./wallet/owner.ts";
import { OrderListener } from "./chat/listen.ts";
import { whisperTranscriber } from "./chat/voice.ts";
import { setBotProfile } from "./chat/bot-profile.ts";
import { Contacts, INVITE_DAYS, type Invite } from "./chat/contacts.ts";
import { notifySupplier } from "./chat/supplier.ts";
import { HaxenMedWholesale, sendPaidOrder, sendPendingOrders } from "./inventory/haxenmed-wholesale.ts";
import type { Hex } from "viem";

loadDotEnv();
const settings = readSettings();
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    yes: { type: "boolean", default: false },
    "from-block": { type: "string" },
    "usd-per-day": { type: "string" },
    "usdt-per-day": { type: "string" },
    "ghs-per-day": { type: "string" },
    "cngn-per-day": { type: "string" },
    days: { type: "string", default: "14" },
    "cover-days": { type: "string", default: "14" },
    inventory: { type: "string" },
    wholesale: { type: "boolean", default: false },
  },
});
const [command, arg] = positionals;
const log = (s: string) => console.log(s);

function inventory(): InventorySource {
  if (values.inventory) return new FileInventorySource(values.inventory);
  if (settings.inventorySource === "haxenmed") {
    if (!settings.haxenmedUrl || !settings.haxenmedApiKey) throw new Error("INVENTORY_SOURCE=haxenmed needs HAXENMED_URL and HAXENMED_API_KEY");
    if (!existsSync(SUPPLIER_WALLETS)) throw new Error(`INVENTORY_SOURCE=haxenmed needs ${SUPPLIER_WALLETS}: which wallet each HaxenMed supplier is paid at (see data/suppliers.example.json)`);
    return new HaxenMedInventorySource(settings.haxenmedUrl, settings.haxenmedApiKey, JSON.parse(readFileSync(SUPPLIER_WALLETS, "utf8")) as SupplierWallets);
  }
  return new FileInventorySource("data/sample-inventory.json");
}

/** HaxenMed Wholesale for --wholesale: the same HAXENMED_URL and agent key as the restock source. */
function haxenmedWholesale(): HaxenMedWholesale {
  if (!settings.haxenmedUrl || !settings.haxenmedApiKey) throw new Error("--wholesale needs HAXENMED_URL and HAXENMED_API_KEY in .env");
  return new HaxenMedWholesale(settings.haxenmedUrl, settings.haxenmedApiKey);
}

/** APPROVAL=telegram asks the owner on Telegram before each new order; otherwise --yes counts as the owner's approval. */
/** Who is connected on Telegram (state/contacts.json): the owner and each supplier. */
const contacts = new Contacts();
/** The owner: whoever accepted the owner invite, else TELEGRAM_OWNER_CHAT_ID from .env. */
const ownerChat = () => contacts.ownerId(process.env.TELEGRAM_OWNER_CHAT_ID);

function makeApprover(): Approver {
  if ((process.env.APPROVAL ?? "cli") !== "telegram") return new CliApprover();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("APPROVAL=telegram needs TELEGRAM_BOT_TOKEN in .env (see README)");
  if (!ownerChat()) throw new Error("No pharmacy owner is connected on Telegram yet. Make an owner invite: npm run agent -- telegram:invite owner");
  const minutes = Number(process.env.APPROVAL_WAIT_MINUTES ?? "15");
  return new TelegramApprover(new TelegramClient(token), ownerChat, { waitMs: minutes * 60_000 });
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Opens the wallet, the FX rails and the ledger, finishes anything an earlier run left half-done,
 * and returns settle(): ask the owner about a new order, then pay it only if approved.
 * Used by `run --yes` and `listen --yes`, so both follow exactly the same rules.
 */
async function openPayer(approver: Approver, haxenmed?: HaxenMedWholesale) {
  const ledger = new Ledger(settings.dbPath);
  let exec: PaymentExecutor;
  try {
    const session = loadSession(settings.sessionPath, requireKey("SESSION_PRIVATE_KEY"));
    const wallet = new AltanaAgentWallet(session, makeAltanaClient(settings.attributionCode), makePublicClient(settings.rpcUrl), settings.dollar);
    const ownerKey = process.env.OWNER_PRIVATE_KEY;
    const fx = new TextileClient({ signProof: ownerKey ? ownerProofSigner(requireKey("OWNER_PRIVATE_KEY")) : undefined });
    // Cedis through Mento; naira through Textile.
    // Textile quotes against USD₮ only, so naira suppliers are available only when DOLLAR=USDT.
    const rails = { GHSm: new MentoRail(await createMentoQuoter(), wallet, { dollar: settings.dollar }), ...(settings.dollar === "USDT" ? { cNGN: new TextileRail(fx) } : {}) };
    exec = new PaymentExecutor(ledger, wallet, rails, { maxUsdtPerOrder: settings.maxUsdtPerOrder, maxUsdtPerRun: settings.maxUsdtPerRun, log });
    // Finish anything an earlier run left half-done before starting new orders.
    for (const p of ledger.list(["QUOTED", "SWAP_SUBMITTING", "SWAPPED", "PAY_SUBMITTING"])) {
      const r = await exec.advance(p);
      log(`${p.purchaseOrderId}: ${r.payment.state} ${r.note}`);
    }
    // Paid orders HaxenMed hasn't received yet (it was unreachable last time): send them now.
    if (haxenmed) for (const line of await sendPendingOrders(ledger, haxenmed)) log(line);
  } catch (e) {
    ledger.close();
    throw e;
  }
  return {
    approver,
    /** Returns a one-line result for the owner. */
    async settle(o: PurchaseOrder, snap: InventorySnapshot): Promise<string> {
      const pharmacy = snap.pharmacy;
      if (!ledger.getByOrder(o.id)) {
        const earlier = storedDecision(ledger, o.id);
        if (earlier?.decision === "declined") {
          return `You declined this exact order earlier today (${o.id}), so it stays unpaid. Change a quantity to make a new order.`;
        }
        // New order: the owner decides first (Telegram, or --yes at the command line).
        log(`${o.id}: asking the owner via ${approver.via}…`);
        const d = await decide(ledger, approver, o, pharmacy);
        if (d.decision !== "approved") {
          const said = `${o.id}: ${d.decision === "declined" ? "declined by the owner" : "no answer in time"}; not paid.`;
          log(said);
          return said;
        }
        log(`${o.id}: approved by ${d.by ?? "owner"} via ${d.via} at ${d.at}`);
      }
      const d = storedDecision(ledger, o.id);
      const r = await exec.payOrder(o, d ? `approved by ${d.by ?? "owner"} via ${d.via} at ${d.at}` : undefined);
      log(`${o.id}: ${r.payment.state} ${r.note}`);
      // The outcome goes into the approval message itself, so "Approved" never reads as "paid".
      const outcome = outcomeLine(o, r.payment, ledger.events(r.payment.id).at(-1)?.detail);
      if (approver instanceof TelegramApprover) await approver.finish(o.id, outcome);
      if (!((r.payment.state === "PAID" || r.payment.state === "RECONCILED") && r.payment.payTx)) return outcome;
      {
        const lines = [`${outcome}\nProof: https://celoscan.io/tx/${r.payment.payTx}`];
        // The supplier gets the order on Telegram: what to deliver, where, and the proof of payment.
        const token = process.env.TELEGRAM_BOT_TOKEN;
        if (token && !haxenmed) lines.push(await notifySupplier(new TelegramClient(token), contacts, o, snap, r.payment.payTx as Hex));
        const paid = lines.join("\n");
        log(paid);
        if (!haxenmed) return paid;
        // The wholesaler gets the order in their HaxenMed dashboard, already marked paid.
        const sent = await sendPaidOrder(ledger, haxenmed, o, r.payment.payTx as Hex);
        log(sent);
        return `${paid}\n${sent}`;
      }
    },
    close: () => ledger.close(),
  };
}

function printOrders(orders: PurchaseOrder[]): void {
  if (!orders.length) return log("Nothing needs restocking today.");
  for (const o of orders) {
    const cur = o.supplier.currency;
    log(`\n${o.id}  ${o.supplier.name} (${o.supplier.country}), paid in ${cur} to ${o.supplier.payoutAddress}`);
    for (const l of o.lines) log(`  ${String(l.qty).padStart(5)} x ${l.name.padEnd(28)} @ ${l.unitPrice}  = ${atomicToWhole(l.lineTotal, TOKENS[cur].decimals)} ${cur}\n          ${l.reason}`);
    log(`  TOTAL ${atomicToWhole(o.total, TOKENS[cur].decimals)} ${cur}`);
  }
}

async function main(): Promise<void> {
  switch (command) {
    case "plan": {
      const snap = await inventory().snapshot();
      log(`Stock picture for ${snap.pharmacy} at ${snap.takenAt}`);
      printOrders(planRestock(snap, { coverDays: Number(values["cover-days"]), day: today() }));
      return;
    }

    case "run": {
      const snap = await inventory().snapshot();
      const orders = planRestock(snap, { coverDays: Number(values["cover-days"]), day: today() });
      printOrders(orders);
      if (!orders.length) return;
      if (!values.yes) return log("\nDry run. Add --yes to pay these orders on Celo mainnet.");
      if (settings.inventorySource === "sample" && !values.inventory) {
        throw new Error("Refusing to pay from the bundled demo data. Use INVENTORY_SOURCE=haxenmed or --inventory <file with real suppliers>.");
      }
      const payer = await openPayer(makeApprover());
      try {
        for (const o of orders) {
          const said = await payer.settle(o, snap);
          if (payer.approver instanceof TelegramApprover) await payer.approver.notify(said);
        }
      } finally {
        payer.close();
      }
      return;
    }

    case "listen": {
      // The owner orders by Telegram message or voice note. Without --yes: previews only.
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("listen needs TELEGRAM_BOT_TOKEN in .env");
      // With no owner yet, it still runs, so the owner can connect with their invite link.
      if (!ownerChat()) log("No owner connected yet: send them an owner invite (telegram:invite owner).");
      if (values.yes && (process.env.APPROVAL ?? "cli") !== "telegram") throw new Error("listen --yes needs APPROVAL=telegram, so every order is approved with the Pay button");
      if (values.yes && settings.inventorySource === "sample" && !values.inventory) {
        throw new Error("Refusing to pay from the bundled demo data. Use INVENTORY_SOURCE=haxenmed or --inventory <file with real suppliers>.");
      }
      // --wholesale: order from wholesalers on HaxenMed Wholesale (catalogue, prices and wallets come
      // from HaxenMed; each paid order is sent to the wholesaler's HaxenMed dashboard).
      const haxenmed = values.wholesale ? haxenmedWholesale() : undefined;
      if (haxenmed) {
        const snap = await haxenmed.snapshot();
        log(`HaxenMed Wholesale: ${snap.items.length} product(s) from ${snap.suppliers.map((x) => x.name).join(", ") || "no wholesaler yet"}`);
        for (const why of haxenmed.skipped) log(`  not orderable yet: ${why}`);
      }
      const source = haxenmed ?? inventory();
      const payer = values.yes ? await openPayer(makeApprover(), haxenmed) : null;
      const voice = process.env.WHISPER_MODEL ? whisperTranscriber(process.env.WHISPER_MODEL, process.env.WHISPER_LANGUAGE ?? "en") : undefined;
      if (!voice) log("Voice notes: off (set WHISPER_MODEL in .env to a whisper.cpp model file to switch them on).");
      let stopping = false;
      process.once("SIGINT", () => {
        stopping = true;
        log("Stopping after the current poll…");
      });
      try {
        await new OrderListener(new TelegramClient(token), ownerChat, {
          snapshot: () => source.snapshot(),
          plan: (snap) => planRestock(snap, { coverDays: Number(values["cover-days"]), day: today() }),
          settle: payer ? (o, snap) => payer.settle(o, snap) : undefined,
          contacts,
          transcribe: voice,
          today,
          log,
        }).run(() => stopping);
      } finally {
        payer?.close();
      }
      return;
    }

    case "telegram:whoami": {
      // Setup: send /start to your bot from your own Telegram, then run this to see your numeric id.
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("Put TELEGRAM_BOT_TOKEN in .env first (from @BotFather)");
      const chats = await recentChats(new TelegramClient(token));
      if (!chats.length) return log("No messages yet. Open your bot in Telegram, send /start, then run this again.");
      for (const c of chats) log(`${c.id}  ${c.name}`);
      log("Put your own id in .env as TELEGRAM_OWNER_CHAT_ID.");
      return;
    }

    case "telegram:setup": {
      // The bot's public profile: welcome text on the empty chat, short description, "/" menu.
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("Put TELEGRAM_BOT_TOKEN in .env first (from @BotFather)");
      await setBotProfile(new TelegramClient(token));
      log("Bot profile set: welcome text, short description and the /help menu.");
      return;
    }

    case "telegram:invite": {
      // A one-time link that connects a person's Telegram: "owner" (orders and approves), or
      // "supplier <supplierId>" (receives paid orders). It never sets or changes a payout wallet.
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("Put TELEGRAM_BOT_TOKEN in .env first");
      const role = arg;
      let invite: Invite;
      if (role === "owner") invite = { role: "owner" };
      else if (role === "supplier") {
        const id = positionals[2];
        const snap = await inventory().snapshot();
        const sup = snap.suppliers.find((x) => x.id === id);
        if (!sup) throw new Error(`Usage: telegram:invite supplier <supplierId>. Suppliers: ${snap.suppliers.map((x) => `${x.id} (${x.name})`).join(", ")}`);
        invite = { role: "supplier", supplierId: sup.id, supplierName: sup.name };
      } else throw new Error("Usage: telegram:invite owner | telegram:invite supplier <supplierId>");
      const me = await new TelegramClient(token).call<{ username: string }>("getMe");
      const code = contacts.createInvite(invite);
      log(`Invite for ${invite.role === "owner" ? "the pharmacy owner" : invite.supplierName} (works once, for ${INVITE_DAYS} days):`);
      log(`  https://t.me/${me.username}?start=${code}`);
      log("Send it to them. They tap it, then Start. The agent must be running (listen) to welcome them; a tap while it's off is picked up when it starts.");
      return;
    }

    case "telegram:contacts": {
      const c = contacts.summary();
      log(`Owner: ${c.owner ?? `(none from an invite; .env TELEGRAM_OWNER_CHAT_ID ${process.env.TELEGRAM_OWNER_CHAT_ID ? "is set" : "is not set"})`}`);
      for (const x of c.suppliers) log(`Supplier ${x.supplierId}: ${x.name}`);
      if (!c.suppliers.length) log("No suppliers connected yet.");
      return;
    }

    case "telegram:test": {
      const a = makeApprover();
      if (!(a instanceof TelegramApprover)) throw new Error("Set APPROVAL=telegram (and the two TELEGRAM_ values) in .env first");
      await a.notify("HaxenMed Restock Agent is connected. You'll get a Pay / Don't pay message before each order.");
      return log("Test message sent.");
    }

    case "wallet": {
      // Read-only. Uses the owner key only to derive the public address.
      const address = privateKeyToAccount(requireKey("OWNER_PRIVATE_KEY")).address;
      const chain = makePublicClient(settings.rpcUrl);
      const [celoWei, nonce, code] = await Promise.all([chain.getBalance({ address }), chain.getTransactionCount({ address }), chain.getCode({ address })]);
      log(`Wallet ${address}`);
      log(`  CELO  ${atomicToWhole(celoWei, 18)}`);
      for (const t of ["USDC", "USDT", "GHSm", "cNGN"] as const) {
        const bal = (await chain.readContract({ address: TOKENS[t].address, abi: erc20Abi, functionName: "balanceOf", args: [address] })) as bigint;
        log(`  ${t.padEnd(5)} ${atomicToWhole(bal, TOKENS[t].decimals)}`);
      }
      log(`  transactions sent: ${nonce}; smart account active: ${code && code !== "0x" ? "yes" : "not yet"}`);
      log(`  https://celoscan.io/address/${address}`);
      return;
    }

    case "status": {
      const ledger = new Ledger(settings.dbPath);
      try {
        const payments = ledger.list();
        if (!payments.length) log("No payments yet.");
        for (const p of payments) {
          log(`\n${p.id}  ${p.state}  ${atomicToWhole(p.amount, TOKENS[p.currency].decimals)} ${p.currency} -> ${p.supplierAddress}`);
          if (p.usdtSpent !== null) log(`  USD₮ spent: ${atomicToWhole(p.usdtSpent, 6)}`);
          if (p.swapTx) log(`  swap:    https://celoscan.io/tx/${p.swapTx}`);
          if (p.payTx) log(`  payment: https://celoscan.io/tx/${p.payTx}`);
          if (p.error) log(`  error:   ${p.error}`);
          for (const e of ledger.events(p.id)) log(`  ${e.at}  ${e.from ?? "-"} -> ${e.to}${e.detail ? `  (${e.detail})` : ""}`);
        }
        log("\nLedger balances:");
        for (const b of ledger.trialBalance()) log(`  ${b.account.padEnd(32)} ${atomicToWhole(b.balance, TOKENS[b.currency].decimals).padStart(18)} ${b.currency}`);
      } finally {
        ledger.close();
      }
      return;
    }

    case "reconcile": {
      const ledger = new Ledger(settings.dbPath);
      try {
        const session = loadSession(settings.sessionPath, requireKey("SESSION_PRIVATE_KEY"));
        const report = await reconcile(ledger, viemChainReader(makePublicClient(settings.rpcUrl)), session.walletAddress, settings.attributionCode, {
          dollar: settings.dollar,
          fromBlock: values["from-block"] ? BigInt(values["from-block"]) : undefined,
        });
        log(`Reconciled blocks ${report.fromBlock}..${report.toBlock}`);
        for (const f of report.findings) log(`  [${f.level.toUpperCase()}] ${f.message}`);
        if (report.findings.some((f) => f.level === "error")) process.exitCode = 2;
      } finally {
        ledger.close();
      }
      return;
    }

    case "owner:grant": {
      const usdPerDay = values["usd-per-day"] ?? values["usdt-per-day"];
      if (!usdPerDay || !values["ghs-per-day"]) throw new Error(`Give the daily caps: --usd-per-day 6 --ghs-per-day 60 (in ${settings.dollar} and GHSm; add --cngn-per-day N only for naira suppliers)`);
      log(`Dollar token: ${settings.dollar}`);
      const ownerKey = requireKey("OWNER_PRIVATE_KEY");
      log(`Owner wallet: ${privateKeyToAccount(ownerKey).address}`);
      const granted = await grantAgentSession({
        ownerKey,
        attributionCode: settings.attributionCode,
        usdtPerDay: wholeToAtomic(usdPerDay, 6),
        dollar: settings.dollar,
        ghsPerDay: wholeToAtomic(values["ghs-per-day"], 18),
        cngnPerDay: values["cngn-per-day"] ? wholeToAtomic(values["cngn-per-day"], 6) : undefined,
        days: Number(values.days),
        sessionPath: settings.sessionPath,
        log,
      });
      // Record the owner's own transactions so the reconciler books their fees, not "unexplained".
      const g = granted as { transactionHash?: string; agentIdentity?: { transactionHash?: string; agentId?: string } };
      const ownerTxs = [g.transactionHash, g.agentIdentity?.transactionHash].filter(Boolean) as string[];
      const gl = new Ledger(settings.dbPath);
      try {
        for (const h of ownerTxs) gl.recordWalletTx(h, "owner_grant");
      } finally {
        gl.close();
      }
      const agentId = (granted as { agentIdentity?: { agentId?: string } }).agentIdentity?.agentId;
      if (agentId) log(`ERC-8004 agent id: ${agentId}  https://8004scan.io/agents/celo/${agentId}`);
      for (const h of ownerTxs) log(`  https://celoscan.io/tx/${h}`);
      return;
    }

    case "owner:revoke": {
      const ownerKey = requireKey("OWNER_PRIVATE_KEY");
      const session = loadSession(settings.sessionPath, requireKey("SESSION_PRIVATE_KEY"));
      const r = await revokeAgentSession({ ownerKey, attributionCode: settings.attributionCode, session, dollar: settings.dollar });
      log(`Revoke ${r.status}: ${r.transactionHash ? `https://celoscan.io/tx/${r.transactionHash}` : "(no tx hash)"}`);
      if (r.transactionHash) {
        const rl = new Ledger(settings.dbPath);
        try {
          rl.recordWalletTx(r.transactionHash, "owner_revoke");
        } finally {
          rl.close();
        }
      }
      return;
    }

    case "owner:note-tx": {
      // Mark a transaction as the owner's own (e.g. a grant made before this was recorded automatically).
      if (!arg || !/^0x[0-9a-fA-F]{64}$/.test(arg)) throw new Error("Usage: owner:note-tx <txHash> [purpose]");
      const purpose = positionals[2] ?? "owner_action";
      const nl = new Ledger(settings.dbPath);
      try {
        for (const n of explainOwnerTx(nl, arg, purpose)) log(n);
      } finally {
        nl.close();
      }
      return;
    }

    case "owner:identity": {
      const ownerKey = requireKey("OWNER_PRIVATE_KEY");
      const { signer, wallet } = ownerWallet(ownerKey);
      const out = await makeAltanaClient(settings.attributionCode).registerAgentIdentity({ wallet, signer, feeToken: TOKENS.USDT.address });
      log(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
      return;
    }

    case "owner:resume": {
      if (!arg) throw new Error("Usage: owner:resume <paymentId>");
      const ledger = new Ledger(settings.dbPath);
      try {
        const p = resumeBlocked(ledger, arg);
        log(`${p.id} is ${p.state} again; the next run continues it.`);
      } finally {
        ledger.close();
      }
      return;
    }

    default:
      log("Commands: plan, run [--yes], listen [--yes], status, wallet, telegram:whoami, telegram:test, telegram:setup, reconcile [--from-block N], owner:grant, owner:revoke, owner:identity, owner:resume <id>");
      if (command) process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`Error: ${(e as Error).message}`);
  process.exitCode = 1;
});
