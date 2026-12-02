import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { HaxenMedWholesale, sendPaidOrder, sendPendingOrders } from "../src/inventory/haxenmed-wholesale.ts";
import { Ledger } from "../src/ledger/ledger.ts";
import { parseOrderText } from "../src/chat/order-text.ts";

const KEY = "k".repeat(40);
const WALLET = "0x1a5D1C28D3E287BC7346dcc3C34B2A486D6878a0";
const TX = `0x${"ab".repeat(32)}` as Hex;

const catalog = {
  pharmacy: { id: "ph1", name: "Test Pharmacy, Sunyani", address: "Ridge" },
  payment: { chainId: 42220, token: "0xfaea", currency: "GHSm" },
  wholesalers: [{
    id: "wh1", name: "HaxenMed Demo Wholesale (TEST)", address: "Sunyani", wallet: WALLET,
    products: [
      { productId: "prod_ors", name: "ORS sachets", packLabel: "Box", unitsPerPack: 20, price: "18.50", available: true, drugId: "drug_ors" },
      { productId: "prod_pcm", name: "Paracetamol 500mg", packLabel: "Pack", unitsPerPack: 100, price: "12.00", available: true, drugId: "drug_pcm" },
      { productId: "prod_new", name: "Zinc tablets", packLabel: "Box", unitsPerPack: 10, price: "9.00", available: true, drugId: null },
    ],
  }],
};

/** A fake HaxenMed: `answer` decides each POST's reply. */
function fakeHaxenMed(answer: (n: number, body: any) => { status: number; json: unknown }) {
  const posts: any[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    assert.equal((init?.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
    if (url.endsWith("/api/agent/wholesale-catalog")) return new Response(JSON.stringify({ success: true, data: catalog }), { status: 200 });
    const body = JSON.parse(String(init!.body));
    posts.push(body);
    const a = answer(posts.length, body);
    return new Response(JSON.stringify(a.json), { status: a.status });
  }) as unknown as typeof fetch;
  return { posts, hm: new HaxenMedWholesale("https://app.haxenmed.test/", KEY, fetchFn) };
}
const okReply = { status: 201, json: { success: true, data: { orderNo: "WO-20261202-ABC123", receiptNo: "RCT-1", already: false } } };

test("the catalogue becomes a stock picture: one item per pack at the wholesaler's price, paid to the wholesaler's wallet", async () => {
  const { hm } = fakeHaxenMed(() => okReply);
  const snap = await hm.snapshot();
  assert.equal(snap.pharmacy, "Test Pharmacy, Sunyani");
  assert.deepEqual(snap.items.map((i) => [i.sku, i.name, i.unitPrice, i.packSize]), [
    ["prod_ors", "ORS sachets (box)", "18.50", 1],
    ["prod_pcm", "Paracetamol 500mg", "12.00", 1],
  ]);
  assert.equal(snap.suppliers[0]!.payoutAddress, WALLET);
  assert.equal(snap.suppliers[0]!.currency, "GHSm");
  assert.match(hm.skipped[0]!, /Zinc tablets.*order it once on HaxenMed first/);
});

test("a typed order is priced from HaxenMed, and after payment sent with the tx hash and the drug links", async () => {
  const { hm, posts } = fakeHaxenMed(() => okReply);
  const snap = await hm.snapshot();
  const r = parseOrderText("2 boxes of ORS and 1 paracetamol", snap, "2026-12-02") as any;
  const order = r.orders[0];
  assert.equal(order.total, 49n * 10n ** 18n, "2 x 18.50 + 12.00 = GH₵49");
  const ledger = new Ledger(":memory:");
  const said = await sendPaidOrder(ledger, hm, order, TX);
  assert.match(said, /Sent to HaxenMed Demo Wholesale \(TEST\) on HaxenMed: order WO-20261202-ABC123, marked paid/);
  assert.deepEqual(posts[0], {
    wholesalerId: "wh1", requestId: order.id, payment: { txHash: TX },
    lines: [{ productId: "prod_ors", qty: 2, drugId: "drug_ors" }, { productId: "prod_pcm", qty: 1, drugId: "drug_pcm" }],
  });
  assert.deepEqual(await sendPendingOrders(ledger, hm), [], "nothing left to send");
});

test("HaxenMed unreachable after payment: the order is kept and sent on the next start, once", async () => {
  const { hm, posts } = fakeHaxenMed((n) => (n === 1 ? { status: 503, json: { success: false, error: "Service unavailable" } } : okReply));
  const snap = await hm.snapshot();
  const order = (parseOrderText("1 paracetamol", snap, "2026-12-02") as any).orders[0];
  const ledger = new Ledger(":memory:");
  assert.match(await sendPaidOrder(ledger, hm, order, TX), /hasn't taken order .* yet .*send it again on its next start/);
  const retried = await sendPendingOrders(ledger, hm);
  assert.equal(retried.length, 1);
  assert.match(retried[0]!, /order WO-20261202-ABC123/);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].requestId, order.id, "the same request id, so HaxenMed can't make a second order");
  assert.deepEqual(await sendPendingOrders(ledger, hm), []);
});

test("a refusal that can't succeed (e.g. underpaid) is reported once and not retried", async () => {
  const { hm, posts } = fakeHaxenMed(() => ({ status: 409, json: { success: false, error: "The payment is less than the order total", code: "TX_UNDERPAID" } }));
  const snap = await hm.snapshot();
  const order = (parseOrderText("1 paracetamol", snap, "2026-12-02") as any).orders[0];
  const ledger = new Ledger(":memory:");
  assert.match(await sendPaidOrder(ledger, hm, order, TX), /HaxenMed refused order .*less than the order total.*Tell HaxenMed Demo Wholesale/);
  assert.deepEqual(await sendPendingOrders(ledger, hm), []);
  assert.equal(posts.length, 1);
});
