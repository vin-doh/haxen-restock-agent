import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramClient } from "../src/approval/telegram.ts";
import { Contacts, INVITE_DAYS } from "../src/chat/contacts.ts";
import { OrderListener, type ListenHooks } from "../src/chat/listen.ts";
import { notifySupplier, supplierMessage } from "../src/chat/supplier.ts";
import type { InventorySnapshot } from "../src/inventory/source.ts";
import { parseOrderText } from "../src/chat/order-text.ts";

const TOKEN = "123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456789";
const OPERATOR = 1160728748, PHARMACIST = 5550001, SUPPLIER = 5550002, STRANGER = 5559999;
const TX = `0x${"ab".repeat(32)}` as const;

const snap: InventorySnapshot = {
  pharmacy: "Community pharmacy, Sunyani",
  takenAt: "2026-12-02T08:00:00Z",
  suppliers: [{ id: "sup_pilot", name: "Wholesale pharmacy, Sunyani", country: "GH", currency: "GHSm", payoutAddress: "0x1a5D1C28D3E287BC7346dcc3C34B2A486D6878a0", leadTimeDays: 2 }],
  items: [
    { sku: "ORS-SACHET", name: "ORS sachet", stock: 2, reorderLevel: 4, dailySales: 0.2, supplierId: "sup_pilot", unitPrice: "2.50", packSize: 4 },
    { sku: "PCM-500-STRIP", name: "Paracetamol 500mg strip", stock: 1, reorderLevel: 3, dailySales: 0.1, supplierId: "sup_pilot", unitPrice: "3.00", packSize: 5 },
  ],
  deliverTo: { address: "Opposite the Total station, Ridge", gps: "BS-0001-2345", phone: "024 000 0000" },
};

const contactsFile = () => join(mkdtempSync(join(tmpdir(), "contacts-")), "contacts.json");

function fakeTelegram(waiting: object[] = [], polls: object[][] = []) {
  const sent: Array<{ chat_id: number; text: string }> = [];
  let poll = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (method === "sendMessage") sent.push({ chat_id: body.chat_id, text: body.text });
    if (method === "getUpdates") return reply(body.offset === undefined && body.timeout === 0 ? waiting : polls[poll++] ?? []);
    return reply({ message_id: 1 });
  }) as unknown as typeof fetch;
  return { sent, tg: new TelegramClient(TOKEN, fetchFn, { retryPauseMs: 1 }) };
}
const msg = (id: number, from: number, text: string, first_name = "Ama") => ({ update_id: id, message: { message_id: id, from: { id: from }, chat: { id: from, type: "private", first_name }, text } });
const hooks = (contacts: Contacts, extra: Partial<ListenHooks> = {}): ListenHooks => ({
  snapshot: async () => snap, plan: () => [], today: () => "2026-12-02", log: () => {}, contacts, ...extra,
});

test("an owner invite makes the pharmacist the owner, once; the operator is no longer the owner", async () => {
  const contacts = new Contacts(contactsFile());
  assert.equal(contacts.ownerId(OPERATOR), OPERATOR, "before: the .env owner");
  const code = contacts.createInvite({ role: "owner" });
  const { sent, tg } = fakeTelegram();
  const l = new OrderListener(tg, () => contacts.ownerId(OPERATOR), hooks(contacts));
  await l.handle(msg(1, PHARMACIST, `/start ${code}`));
  assert.equal(contacts.ownerId(OPERATOR), PHARMACIST);
  assert.match(sent[0]!.text, /connected as the owner of Community pharmacy, Sunyani/);
  await l.handle(msg(2, PHARMACIST, "order 8 ORS"));
  assert.match(sent[1]!.text, /8 × ORS sachet: GH₵20\.00/, "the new owner can order");
  await l.handle(msg(3, OPERATOR, "order 8 ORS"));
  assert.match(sent[2]!.text, /only takes orders from the pharmacy owner/);
  await l.handle(msg(4, STRANGER, `/start ${code}`));
  assert.match(sent[3]!.text, /already been used/, "a link works once");
  assert.equal(contacts.ownerId(OPERATOR), PHARMACIST);
});

test("a supplier invite connects the supplier, who can't order but is told what to expect", async () => {
  const contacts = new Contacts(contactsFile());
  const code = contacts.createInvite({ role: "supplier", supplierId: "sup_pilot", supplierName: "Wholesale pharmacy, Sunyani" });
  const { sent, tg } = fakeTelegram();
  const settled: unknown[] = [];
  const l = new OrderListener(tg, () => contacts.ownerId(OPERATOR), hooks(contacts, { settle: async (o) => (settled.push(o), "paid") }));
  await l.handle(msg(1, SUPPLIER, `/start ${code}`, "Kwame"));
  assert.equal(contacts.supplierChat("sup_pilot"), SUPPLIER);
  assert.match(sent[0]!.text, /connected as Wholesale pharmacy, Sunyani[\s\S]*nothing else you need to do/);
  await l.handle(msg(2, SUPPLIER, "order 8 ORS"));
  assert.equal(settled.length, 0, "a supplier can't place or pay an order");
  assert.match(sent[1]!.text, /You're connected as Wholesale pharmacy, Sunyani\. Paid orders arrive here/);
});

test("bad and expired links connect nothing", () => {
  let now = new Date("2026-12-02T00:00:00Z");
  const contacts = new Contacts(contactsFile(), () => now);
  assert.deepEqual(contacts.redeem("nope123456", { id: STRANGER, name: "x" }), { ok: false, reason: "That link isn't valid. Ask for a new one." });
  const code = contacts.createInvite({ role: "owner" });
  now = new Date(now.getTime() + (INVITE_DAYS + 1) * 86_400_000);
  assert.equal(contacts.redeem(code, { id: STRANGER, name: "x" }).ok, false);
  assert.equal(contacts.ownerId(), null);
});

test("an invite tapped while the agent was off is picked up at start; other old messages are still skipped", async () => {
  const contacts = new Contacts(contactsFile());
  const code = contacts.createInvite({ role: "supplier", supplierId: "sup_pilot", supplierName: "Wholesale pharmacy, Sunyani" });
  const { sent, tg } = fakeTelegram([msg(7, SUPPLIER, `/start ${code}`, "Kwame"), msg(8, OPERATOR, "order 8 ORS")]);
  let polls = 0;
  await new OrderListener(tg, () => contacts.ownerId(OPERATOR), hooks(contacts), { pollSec: 0 }).run(() => polls++ >= 1);
  assert.equal(contacts.supplierChat("sup_pilot"), SUPPLIER);
  assert.equal(sent.length, 1, "only the supplier's welcome; the old order message was not acted on");
});

test("after payment the supplier gets what to deliver, where, and the proof; the owner is told", async () => {
  const contacts = new Contacts(contactsFile());
  const order = (parseOrderText("8 ORS and 5 paracetamol", snap, "2026-12-02") as any).orders[0];
  const text = supplierMessage(order, snap, TX);
  assert.match(text, /New paid order from Community pharmacy, Sunyani\n• 8 × ORS sachet\n• 5 × Paracetamol 500mg strip/);
  assert.match(text, /Paid: GH₵35\.00 to your wallet 0x1a5D…78a0\nProof: https:\/\/celoscan\.io\/tx\/0xabab/);
  assert.match(text, /Deliver to: Community pharmacy, Sunyani, Opposite the Total station, Ridge\nGhanaPost GPS: BS-0001-2345\nCall: 024 000 0000/);

  const { sent, tg } = fakeTelegram();
  assert.match(await notifySupplier(tg, contacts, order, snap, TX), /isn't connected on Telegram yet, so please tell them/);
  assert.equal(sent.length, 0);
  contacts.redeem(contacts.createInvite({ role: "supplier", supplierId: "sup_pilot", supplierName: "Wholesale pharmacy, Sunyani" }), { id: SUPPLIER, name: "Kwame" });
  assert.match(await notifySupplier(tg, contacts, order, snap, TX), /has been sent the order and the proof of payment/);
  assert.equal(sent[0]!.chat_id, SUPPLIER);
});
