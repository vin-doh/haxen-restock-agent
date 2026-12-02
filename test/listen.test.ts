import { test } from "node:test";
import assert from "node:assert/strict";
import { TelegramClient } from "../src/approval/telegram.ts";
import { OrderListener, type ListenHooks } from "../src/chat/listen.ts";
import type { InventorySnapshot } from "../src/inventory/source.ts";
import { planRestock, type PurchaseOrder } from "../src/planner.ts";

const TOKEN = "123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456789";
const OWNER = 5550001;
const STRANGER = 5559999;

const snap: InventorySnapshot = {
  pharmacy: "Pilot Pharmacy, Kumasi",
  takenAt: "2026-12-02T08:00:00Z",
  suppliers: [{ id: "kofi", name: "Kofi Medical Supplies", country: "GH", currency: "GHSm", payoutAddress: "0x1111111111111111111111111111111111111111", leadTimeDays: 2 }],
  items: [
    { sku: "ORS-SACHET", name: "ORS sachet", stock: 2, reorderLevel: 4, dailySales: 0.2, supplierId: "kofi", unitPrice: "2.50", packSize: 4 },
    { sku: "PCM-500-STRIP", name: "Paracetamol 500mg strip", stock: 1, reorderLevel: 3, dailySales: 0.1, supplierId: "kofi", unitPrice: "3.00", packSize: 5 },
  ],
};

function fakeTelegram(updates: object[][] = []) {
  const sent: Array<{ chat_id: number; text: string }> = [];
  const calls: string[] = [];
  let poll = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (url.includes("/file/bot")) {
      calls.push("download");
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    const method = url.split("/").pop()!;
    calls.push(method);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "sendMessage") sent.push({ chat_id: body.chat_id, text: body.text });
    if (method === "getFile") return reply({ file_path: "voice/file_1.oga", file_size: 3 });
    // The listener reads what was waiting at start with offset undefined and timeout 0.
    if (method === "getUpdates") return reply(body.offset === -1 || (body.offset === undefined && body.timeout === 0) ? [{ update_id: 9 }] : updates[poll++] ?? []);
    return reply({ message_id: 1 });
  }) as unknown as typeof fetch;
  return { sent, calls, tg: new TelegramClient(TOKEN, fetchFn, { retryPauseMs: 1 }) };
}

const text = (id: number, from: number, t: string) => ({ update_id: id, message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, text: t } });
const voice = (id: number, from: number) => ({ update_id: id, message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, voice: { file_id: "f1", duration: 3 } } });

function hooks(extra: Partial<ListenHooks> = {}): ListenHooks & { logs: string[] } {
  const logs: string[] = [];
  return { snapshot: async () => snap, plan: (s) => planRestock(s, { coverDays: 14, day: "2026-12-02" }), today: () => "2026-12-02", log: (s) => logs.push(s), logs, ...extra };
}

test("without --yes, an owner's message is priced and previewed, never sent for payment", async () => {
  const { sent, tg } = fakeTelegram();
  await new OrderListener(tg, OWNER, hooks()).handle(text(10, OWNER, "order 8 ORS and 5 paracetamol"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.chat_id, OWNER);
  assert.match(sent[0]!.text, /8 × ORS sachet: GH₵20\.00[\s\S]*5 × Paracetamol 500mg strip: GH₵15\.00[\s\S]*Total: GH₵35\.00/);
  assert.doesNotMatch(sent[0]!.text.split("\n\n")[0]!, /GHSm|0x/, "no crypto words above the line the pharmacist reads");
  assert.match(sent[0]!.text, /Preview only/);
});

test("with --yes, the order goes to settle() (the Pay / Don't pay flow) and the result is told", async () => {
  const { sent, tg } = fakeTelegram();
  const settled: PurchaseOrder[] = [];
  const h = hooks({ settle: async (o) => (settled.push(o), `Paid ${o.id}: https://celoscan.io/tx/0xabc`) });
  await new OrderListener(tg, OWNER, h).handle(text(10, OWNER, "10 ORS"));
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.lines[0]!.qty, 12);
  assert.deepEqual(sent.map((s) => s.text), ["ORS sachet: rounded 10 up to 12 (packs of 4).", `Paid ${settled[0]!.id}: https://celoscan.io/tx/0xabc`]);
});

test("a message from anyone but the owner is refused and never reaches settle()", async () => {
  const { sent, tg } = fakeTelegram();
  let settled = 0;
  await new OrderListener(tg, OWNER, hooks({ settle: async () => (settled++, "paid") })).handle(text(10, STRANGER, "order 8 ORS"));
  assert.equal(settled, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.chat_id, STRANGER);
  assert.match(sent[0]!.text, /only takes orders from the pharmacy owner/);
  const group = { update_id: 11, message: { from: { id: OWNER }, chat: { id: -100, type: "group" }, text: "order 8 ORS" } };
  await new OrderListener(tg, OWNER, hooks({ settle: async () => (settled++, "paid") })).handle(group);
  assert.equal(settled, 0, "the owner writing in a group doesn't count either");
});

test("'restock' uses the planner; an unclear message is asked back", async () => {
  const { sent, tg } = fakeTelegram();
  const l = new OrderListener(tg, OWNER, hooks());
  await l.handle(text(10, OWNER, "restock"));
  assert.match(sent[0]!.text, /Total: GH₵35.00/);
  await l.handle(text(11, OWNER, "order some insulin"));
  assert.match(sent[1]!.text, /couldn't find "insulin"/);
});

test("voice notes: off without a model; with one, the note is downloaded, transcribed, echoed, then ordered", async () => {
  const off = fakeTelegram();
  await new OrderListener(off.tg, OWNER, hooks()).handle(voice(10, OWNER));
  assert.match(off.sent[0]!.text, /Voice notes aren't switched on/);
  assert.ok(!off.calls.includes("download"));

  const on = fakeTelegram();
  let got: Uint8Array | undefined;
  await new OrderListener(on.tg, OWNER, hooks({ transcribe: async (a) => ((got = a), " Order eight ORS sachets. ") })).handle(voice(10, OWNER));
  assert.deepEqual([...got!], [1, 2, 3]);
  assert.equal(on.sent[0]!.text, '🎙 I heard: "Order eight ORS sachets."');
  assert.match(on.sent[1]!.text, /8 × ORS sachet: GH₵20.00/);
});

test("a failure is told to the owner as 'nothing was paid', and the listener keeps going", async () => {
  const { sent, tg } = fakeTelegram();
  await new OrderListener(tg, OWNER, hooks({ settle: async () => { throw new Error("Mento quote failed"); } })).handle(text(10, OWNER, "8 ORS"));
  assert.match(sent.at(-1)!.text, /Something went wrong, nothing was paid: Mento quote failed/);
});

test("run(): messages waiting from before the listener started are skipped", async () => {
  const { sent, tg } = fakeTelegram([[text(10, OWNER, "8 ORS")]]);
  let polls = 0;
  await new OrderListener(tg, OWNER, hooks(), { pollSec: 0 }).run(() => polls++ >= 1);
  assert.equal(sent.length, 1, "only the message after start (update 10) was handled, not update 9");
});
