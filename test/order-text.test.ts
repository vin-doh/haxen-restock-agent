import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_QTY, parseOrderText } from "../src/chat/order-text.ts";
import type { InventorySnapshot } from "../src/inventory/source.ts";
import { orderId } from "../src/planner.ts";

const KOFI = "0x1111111111111111111111111111111111111111" as const;
const AMA = "0x2222222222222222222222222222222222222222" as const;
const snap: InventorySnapshot = {
  pharmacy: "Pilot Pharmacy, Kumasi",
  takenAt: "2026-12-02T08:00:00Z",
  suppliers: [
    { id: "kofi", name: "Kofi Medical Supplies, Kumasi", country: "GH", currency: "GHSm", payoutAddress: KOFI, leadTimeDays: 2 },
    { id: "ama", name: "Ama Pharma, Accra", country: "GH", currency: "GHSm", payoutAddress: AMA, leadTimeDays: 3 },
  ],
  items: [
    { sku: "ORS-SACHET", name: "ORS sachet", stock: 2, reorderLevel: 4, dailySales: 0.2, supplierId: "kofi", unitPrice: "2.50", packSize: 4 },
    { sku: "PCM-500-STRIP", name: "Paracetamol 500mg strip", stock: 1, reorderLevel: 3, dailySales: 0.1, supplierId: "kofi", unitPrice: "3.00", packSize: 5 },
    { sku: "AMOX-250-CAP", name: "Amoxicillin 250mg capsules", stock: 0, reorderLevel: 2, dailySales: 0.1, supplierId: "ama", unitPrice: "1.20", packSize: 10 },
  ],
};
const DAY = "2026-12-02";
const GHS = (n: string) => BigInt(Math.round(Number(n) * 100)) * 10n ** 16n;

function order(text: string) {
  const r = parseOrderText(text, snap, DAY);
  assert.equal(r.kind, "order", JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  return r as Extract<typeof r, { kind: "order" }>;
}

test("a plain message becomes one priced order for the right supplier", () => {
  const r = order("order 8 ORS and 5 paracetamol");
  assert.equal(r.orders.length, 1);
  const o = r.orders[0]!;
  assert.equal(o.supplier.payoutAddress, KOFI);
  assert.deepEqual(o.lines.map((l) => [l.sku, l.qty]), [["ORS-SACHET", 8], ["PCM-500-STRIP", 5]]);
  assert.equal(o.total, GHS("35"));
  assert.deepEqual(r.notes, []);
});

test("the same order asked for twice on the same day has the same id, so it can't be paid twice", () => {
  const a = order("order 8 ORS and 5 paracetamol").orders[0]!;
  const b = order("5 paracetamol, 8 ors sachets please").orders[0]!;
  assert.equal(a.id, b.id);
  assert.equal(a.id, orderId(snap.pharmacy, "kofi", DAY, a.lines));
});

test("units are rounded up to whole packs, and the owner is told", () => {
  const r = order("10 ORS");
  assert.equal(r.orders[0]!.lines[0]!.qty, 12);
  assert.match(r.notes[0]!, /rounded 10 up to 12 \(packs of 4\)/);
});

test("cartons, boxes and number words", () => {
  assert.equal(order("2 cartons of ORS").orders[0]!.lines[0]!.qty, 8);
  assert.equal(order("a box of amoxicillin").orders[0]!.lines[0]!.qty, 10);
  assert.equal(order("twenty five paracetamol").orders[0]!.lines[0]!.qty, 25);
  assert.equal(order("a dozen ORS").orders[0]!.lines[0]!.qty, 12);
  assert.equal(order("5x ORS").orders[0]!.lines[0]!.qty, 8);
});

test("items from two suppliers make two orders, each paid to its own supplier", () => {
  const r = order("8 ORS and 20 amoxicillin");
  assert.deepEqual(r.orders.map((o) => o.supplier.id).sort(), ["ama", "kofi"]);
});

test('"from <supplier>" limits the items to that supplier', () => {
  const r = parseOrderText("10 amoxicillin from Kofi", snap, DAY);
  assert.equal(r.kind, "not_understood");
  assert.match((r as { message: string }).message, /couldn't find "amoxicillin".*for that supplier/);
  assert.equal(order("10 amoxicillin from Ama").orders[0]!.supplier.payoutAddress, AMA);
  const unknown = order("8 ORS from Yaw");
  assert.equal(unknown.orders[0]!.supplier.payoutAddress, KOFI, "the item's own supplier, shown before Pay");
  assert.match(unknown.notes[0]!, /don't know a supplier called "yaw", so each item goes to the supplier it comes from/);
});

test("speech-to-text spellings: spelled-out letters, misheard words and names", () => {
  // What ffmpeg's whisper filter actually heard from a spoken "Order eight O R S and five paracetamol from Kofi".
  const r = order("Order 8-O-R-S and 5-Parasetimal from COVID. Please.");
  assert.deepEqual(r.orders[0]!.lines.map((l) => [l.sku, l.qty]), [["ORS-SACHET", 8], ["PCM-500-STRIP", 5]]);
  assert.match(r.notes[0]!, /don't know a supplier called "covid"/);
  assert.equal(order("8 ORS from Koffi").orders[0]!.supplier.payoutAddress, KOFI, "a near spelling of a supplier name counts");
  assert.equal(order("10 amoxicilin").orders[0]!.lines[0]!.sku, "AMOX-250-CAP");
  assert.equal(parseOrderText("5 aspirin", snap, DAY).kind, "not_understood", "a different word is not stretched to fit");
  // Small talk around an order is skipped; an unknown item with a number is still asked back.
  assert.equal(order("Order 8 ORS and 5 paracetamol. That's all, thank you.").orders[0]!.total, GHS("35"));
  assert.equal(parseOrderText("all that 8 guaras and 5 paras. it come all.", snap, DAY).kind, "not_understood");
  // Real voice note before the first payment: "and" heard as "in", paracetamol as "parasycom".
  // The second item must be asked back, never silently dropped (which would order only the ORS).
  const misheard = parseOrderText("For that 8 ORS in 5 parasycom world.", snap, DAY);
  assert.equal(misheard.kind, "not_understood");
  assert.match((misheard as { message: string }).message, /couldn't find "parasycom world"/);
  assert.deepEqual(order("8 ORS 5 paracetamol").orders[0]!.lines.map((l) => [l.sku, l.qty]), [["ORS-SACHET", 8], ["PCM-500-STRIP", 5]]);
  assert.equal(order("twenty five paracetamol").orders[0]!.lines[0]!.qty, 25, "a two-word number stays one quantity");
  // A real Telegram voice note, transcribed by the small.en model on the owner's PC.
  assert.equal(order("other 8 ORS such as and 5 paracetamol").orders[0]!.total, GHS("35"));
});

test("anything unclear is asked back, never guessed", () => {
  const missingQty = parseOrderText("order ORS", snap, DAY);
  assert.match((missingQty as { message: string }).message, /How many ORS sachet/);
  const notInCatalogue = parseOrderText("order 5 insulin", snap, DAY);
  assert.match((notInCatalogue as { message: string }).message, /couldn't find "insulin".*I can order: ORS sachet/);
  const tooMany = parseOrderText(`order ${MAX_QTY + 1} ORS`, snap, DAY);
  assert.match((tooMany as { message: string }).message, /more than one message can order/);
  assert.equal(parseOrderText("order 0 ORS", snap, DAY).kind, "not_understood");
});

test("short prefixes match, and plain greetings or 'restock' are understood", () => {
  assert.equal(order("6 para").orders[0]!.lines[0]!.sku, "PCM-500-STRIP");
  assert.equal(parseOrderText("/start", snap, DAY).kind, "help");
  assert.equal(parseOrderText("Restock", snap, DAY).kind, "restock");
  assert.equal(parseOrderText("what's low?", snap, DAY).kind, "restock");
  assert.equal(parseOrderText("how are you", snap, DAY).kind, "not_understood", "anything else gets the catalogue back, not a guess");
});
