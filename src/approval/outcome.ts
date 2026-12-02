// What happened to an approved order, in words a pharmacist reads at a glance.
// The approval message ends with this line, so "✅ Approved" is never the last word on an order
// that was not paid.
import type { Payment } from "../ledger/ledger.ts";
import type { PurchaseOrder } from "../planner.ts";
import { money } from "./approver.ts";

/** Why a payment was blocked (the code the wallet or the agent's own limits gave). */
const BLOCK_REASONS: Record<string, string> = {
  session_revoked: "the agent is switched off (its key was revoked)",
  session_expired: "the agent's key has expired, so the owner must switch it on again",
  spend_limit_exceeded: "it is over today's spending limit",
  local_order_limit: "it is over the agent's limit for one order",
  local_run_limit: "it is over the agent's limit for this session",
  call_not_permitted: "the agent isn't allowed to make that payment",
  key_check_failed: "the agent couldn't reach Celo to check it may pay; try again later",
};

/**
 * One line for the end of the approval message. `blockCode` is the reason recorded when the
 * payment was blocked (the last event's detail).
 */
export function outcomeLine(order: PurchaseOrder, payment: Payment, blockCode?: string | null): string {
  const amount = money(order.total, order.supplier.currency);
  // Whether any money left the agent's wallet: the swap converted dollars, but only the transfer pays.
  const swapped = !!payment.swapTx;
  const nothingLeft = "Nothing left the wallet.";
  switch (payment.state) {
    case "PAID":
    case "RECONCILED":
      return `✅ Paid: ${amount} sent to ${order.supplier.name}.`;
    case "BLOCKED": {
      const why = BLOCK_REASONS[blockCode ?? ""] ?? "a limit stopped it";
      return swapped
        ? `⛔ Not paid yet: ${why}. The cedis are waiting in the agent's wallet; the supplier hasn't been paid.`
        : `⛔ Not paid: ${why}. ${nothingLeft}`;
    }
    case "FAILED":
      return swapped
        ? `⚠️ Not paid: ${payment.error ?? "the payment failed"}. The cedis are in the agent's wallet; the supplier hasn't been paid.`
        : `⚠️ Not paid: ${payment.error ?? "the payment failed"}. ${nothingLeft}`;
    default:
      return "⏳ Payment still in progress. The agent finishes it on its next start and never pays twice.";
  }
}
