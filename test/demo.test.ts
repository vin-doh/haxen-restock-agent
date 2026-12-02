import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS, runDemo, type Scenario } from "../src/sim/demo.ts";

const CODE = "celo_3175e01fb588";

for (const scenario of Object.keys(SCENARIOS) as Scenario[]) {
  test(`demo scenario "${scenario}" ends with the supplier paid exactly once (or not at all if revoked) and books matching the chain`, async () => {
    const r = await runDemo({ scenario, attributionCode: CODE, ghsPerUsd: 11.73 });
    assert.ok(r.orders.length >= 1);
    const total = r.orders[0]!.total;
    if (scenario === "owner_declined") {
      assert.equal(r.supplierReceived, "0 GHSm");
      assert.equal(r.payments.length, 0, "a declined order never becomes a payment");
      assert.equal(r.transactionsSent, 0);
      assert.equal(r.approvals[0]!.decision, "declined");
    } else if (scenario === "revoked") {
      assert.equal(r.supplierReceived, "0 GHSm");
      assert.equal(r.payments[0]!.state, "BLOCKED");
      assert.equal(r.transactionsSent, 0);
    } else {
      assert.equal(r.supplierReceived, total, `supplier should receive exactly ${total}`);
      assert.equal(r.payments[0]!.state, "RECONCILED");
    }
    for (const b of r.reconcile.balances) assert.equal(b.ledger, b.chain, `${b.currency} ledger vs chain`);
    assert.ok(r.reconcile.findings.every((f) => f.level !== "error"), JSON.stringify(r.reconcile.findings));
  });
}

test("demo: nothing low on stock means nothing ordered and nothing sent", async () => {
  const r = await runDemo({ scenario: "normal", attributionCode: CODE, stock: { "PCM-500-100": 500, "ORS-SACHET-20": 500 } });
  assert.equal(r.orders.length, 0);
  assert.equal(r.transactionsSent, 0);
});

test("demo: a per-order limit below the order total blocks before any transaction", async () => {
  const r = await runDemo({ scenario: "normal", attributionCode: CODE, maxUsdtPerOrder: 5 });
  assert.equal(r.payments[0]!.state, "BLOCKED");
  assert.equal(r.transactionsSent, 0);
});

test("demo: an owner's message is parsed by the real bot's parser, then paid through the same flow", async () => {
  const r = await runDemo({ scenario: "normal", attributionCode: CODE, ghsPerUsd: 11.73, message: "order 10 ORS and 8 paracetamol" });
  assert.equal(r.chat?.message, "order 10 ORS and 8 paracetamol");
  assert.deepEqual(r.orders[0]!.lines.map((l) => [l.name, l.qty]).sort(), [["ORS sachets (20)", 10], ["Paracetamol 500mg (100)", 8]]);
  assert.equal(r.orders[0]!.total, "132 GHSm");
  assert.equal(r.supplierReceived, "132 GHSm");
  assert.ok(r.reconcile.findings.every((f) => f.level !== "error"));
});

test("demo: a message the agent can't place is asked back and nothing is sent", async () => {
  for (const message of ["order 1000000 insulin", "order some ORS", "hello"]) {
    const r = await runDemo({ scenario: "normal", attributionCode: CODE, ghsPerUsd: 11.73, message });
    assert.equal(r.orders.length, 0, message);
    assert.equal(r.transactionsSent, 0, message);
    assert.equal(r.chat!.replies.length, 1, message);
  }
  const big = await runDemo({ scenario: "normal", attributionCode: CODE, ghsPerUsd: 11.73, message: "order 2000 ORS" });
  assert.equal(big.payments[0]!.state, "BLOCKED", "a huge but valid order is stopped by the agent's own limit");
  assert.equal(big.transactionsSent, 0);
});
