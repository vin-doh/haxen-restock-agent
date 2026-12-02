import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomeLine } from "../src/approval/outcome.ts";
import { TelegramApprover, TelegramClient } from "../src/approval/telegram.ts";
import type { Payment } from "../src/ledger/ledger.ts";
import type { PurchaseOrder } from "../src/planner.ts";

const order: PurchaseOrder = {
  id: "po_x",
  supplier: { id: "s", name: "Wholesale pharmacy, Sunyani", country: "GH", currency: "GHSm", payoutAddress: "0x1a5D1C28D3E287BC7346dcc3C34B2A486D6878a0", leadTimeDays: 2 },
  lines: [{ sku: "p", name: "Paracetamol 500mg strip", qty: 5, unitPrice: "3.00", lineTotal: 15n * 10n ** 18n, reason: "" }],
  total: 15n * 10n ** 18n,
};
const pay = (state: Payment["state"], extra: Partial<Payment> = {}) => ({ state, swapTx: null, payTx: null, error: null, ...extra }) as Payment;

test("outcomes in plain words: paid, switched off, over a limit, and whether any money left", () => {
  assert.equal(outcomeLine(order, pay("PAID", { payTx: "0x1" })), "✅ Paid: GH₵15.00 sent to Wholesale pharmacy, Sunyani.");
  assert.equal(outcomeLine(order, pay("BLOCKED"), "session_revoked"), "⛔ Not paid: the agent is switched off (its key was revoked). Nothing left the wallet.");
  assert.match(outcomeLine(order, pay("BLOCKED"), "local_order_limit"), /⛔ Not paid: it is over the agent's limit for one order\. Nothing left the wallet\./);
  assert.match(outcomeLine(order, pay("BLOCKED", { swapTx: "0x2" }), "spend_limit_exceeded"), /Not paid yet: it is over today's spending limit\. The cedis are waiting in the agent's wallet; the supplier hasn't been paid\./);
  assert.match(outcomeLine(order, pay("SWAP_SUBMITTING")), /still in progress.*never pays twice/);
  for (const s of ["BLOCKED", "FAILED"] as const) assert.doesNotMatch(outcomeLine(order, pay(s), "session_revoked"), /BLOCKED|session_|blocked:/, "no codes in what the pharmacist reads");
});

test("the approval message says 'Paying now…' after the tap, then ends with the real outcome", async () => {
  const edits: string[] = [];
  let code = "";
  let poll = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (method === "sendMessage") {
      const data = body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data as string | undefined;
      if (data) code = data.split(":")[1]!;
      return reply({ message_id: 77 });
    }
    if (method === "editMessageText") edits.push(body.text);
    if (method === "getUpdates") {
      if (body.offset === -1) return reply([]);
      return reply(poll++ === 0 ? [{ update_id: 5, callback_query: { id: "c", from: { id: 42, username: "owner" }, data: `ok:${code}`, message: { message_id: 77, chat: { id: 42 } } } }] : []);
    }
    return reply(true);
  }) as unknown as typeof fetch;
  let t = Date.parse("2026-12-02T10:28:20Z");
  const a = new TelegramApprover(new TelegramClient("123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456789", fetchFn), 42, { pollSec: 1, now: () => (t += 1000) });
  const d = await a.request(order, "Restock for Community pharmacy, Sunyani\nTotal: GH₵15.00");
  assert.equal(d.decision, "approved");
  assert.match(edits[0]!, /👍 Approved at 10:28 GMT\. Paying now…$/);
  assert.doesNotMatch(edits[0]!, /✅/, "no green tick until it's actually paid");
  await a.finish(order.id, outcomeLine(order, pay("BLOCKED"), "session_revoked"));
  assert.match(edits[1]!, /👍 Approved at 10:28 GMT\n⛔ Not paid: the agent is switched off/);
});
