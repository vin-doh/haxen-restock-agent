// Command line for the owner and the agent. Run with: npm run agent -- <command>
//
//   plan                       Show what the agent would order today. Sends nothing.
//   run [--yes]                Plan, then pay each order. Without --yes it stops before sending.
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
import { FileInventorySource, HaxenMedInventorySource, type InventorySource, type SupplierWallets } from "./inventory/source.ts";
import { existsSync, readFileSync } from "node:fs";

const SUPPLIER_WALLETS = "state/suppliers.json";
import { Ledger } from "./ledger/ledger.ts";
import { PaymentExecutor, resumeBlocked } from "./payments/executor.ts";
import { explainOwnerTx, reconcile, viemChainReader } from "./payments/reconcile.ts";
import { planRestock, type PurchaseOrder } from "./planner.ts";
import { AltanaAgentWallet, makeAltanaClient, makePublicClient } from "./wallet/altana.ts";
import { loadSession } from "./wallet/session-store.ts";
import { CliApprover, decide, storedDecision, type Approver } from "./approval/approver.ts";
import { TelegramApprover, TelegramClient, recentChats } from "./approval/telegram.ts";
import { grantAgentSession, ownerProofSigner, ownerWallet, revokeAgentSession } from "./wallet/owner.ts";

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

/** APPROVAL=telegram asks the owner on Telegram before each new order; otherwise --yes counts as the owner's approval. */
function makeApprover(): Approver {
  if ((process.env.APPROVAL ?? "cli") !== "telegram") return new CliApprover();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const owner = process.env.TELEGRAM_OWNER_CHAT_ID;
  if (!token || !owner) throw new Error("APPROVAL=telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID in .env (see README)");
  const minutes = Number(process.env.APPROVAL_WAIT_MINUTES ?? "15");
  return new TelegramApprover(new TelegramClient(token), owner, { waitMs: minutes * 60_000 });
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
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
      const ledger = new Ledger(settings.dbPath);
      try {
        const session = loadSession(settings.sessionPath, requireKey("SESSION_PRIVATE_KEY"));
        const wallet = new AltanaAgentWallet(session, makeAltanaClient(settings.attributionCode), makePublicClient(settings.rpcUrl), settings.dollar);
        const ownerKey = process.env.OWNER_PRIVATE_KEY;
        const fx = new TextileClient({ signProof: ownerKey ? ownerProofSigner(requireKey("OWNER_PRIVATE_KEY")) : undefined });
        // Cedis through Mento; naira through Textile.
        // Textile quotes against USD₮ only, so naira suppliers are available only when DOLLAR=USDT.
        const rails = { GHSm: new MentoRail(await createMentoQuoter(), wallet, { dollar: settings.dollar }), ...(settings.dollar === "USDT" ? { cNGN: new TextileRail(fx) } : {}) };
        const exec = new PaymentExecutor(ledger, wallet, rails, { maxUsdtPerOrder: settings.maxUsdtPerOrder, maxUsdtPerRun: settings.maxUsdtPerRun, log });
        // Finish anything an earlier run left half-done before starting new orders.
        for (const p of ledger.list(["QUOTED", "SWAP_SUBMITTING", "SWAPPED", "PAY_SUBMITTING"])) {
          const r = await exec.advance(p);
          log(`${p.purchaseOrderId}: ${r.payment.state} ${r.note}`);
        }
        const approver = makeApprover();
        for (const o of orders) {
          if (!ledger.getByOrder(o.id)) {
            // New order: the owner decides first (Telegram, or --yes at the command line).
            log(`${o.id}: asking the owner via ${approver.via}…`);
            const d = await decide(ledger, approver, o, snap.pharmacy);
            if (d.decision !== "approved") {
              log(`${o.id}: ${d.decision === "declined" ? "declined by the owner" : "no answer in time"}; not paid`);
              continue;
            }
            log(`${o.id}: approved by ${d.by ?? "owner"} via ${d.via} at ${d.at}`);
          }
          const d = storedDecision(ledger, o.id);
          const r = await exec.payOrder(o, d ? `approved by ${d.by ?? "owner"} via ${d.via} at ${d.at}` : undefined);
          log(`${o.id}: ${r.payment.state} ${r.note}`);
          if (approver instanceof TelegramApprover) {
            await approver.notify(r.payment.state === "PAID" ? `Paid ${o.id}: https://celoscan.io/tx/${r.payment.payTx}` : `${o.id}: ${r.payment.state}. ${r.note}`);
          }
        }
      } finally {
        ledger.close();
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
      log("Commands: plan, run [--yes], status, wallet, telegram:whoami, telegram:test, reconcile [--from-block N], owner:grant, owner:revoke, owner:identity, owner:resume <id>");
      if (command) process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`Error: ${(e as Error).message}`);
  process.exitCode = 1;
});
