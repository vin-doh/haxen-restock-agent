// After a payment, the supplier gets the order on Telegram: what to deliver, where, and proof it's paid.
import type { Hex } from "viem";
import { money } from "../approval/approver.ts";
import type { TelegramClient } from "../approval/telegram.ts";
import type { InventorySnapshot } from "../inventory/source.ts";
import type { PurchaseOrder } from "../planner.ts";
import type { Contacts } from "./contacts.ts";

export function supplierMessage(order: PurchaseOrder, snap: InventorySnapshot, payTx: string): string {
  const cur = order.supplier.currency;
  const a = order.supplier.payoutAddress;
  const d = snap.deliverTo ?? {};
  const where = [snap.pharmacy, d.address].filter(Boolean).join(", ");
  return [
    `📦 New paid order from ${snap.pharmacy}`,
    ...order.lines.map((l) => `• ${l.qty} × ${l.name}`),
    ``,
    `✅ Paid: ${money(order.total, cur)} to your wallet ${a.slice(0, 6)}…${a.slice(-4)}`,
    `Proof: https://celoscan.io/tx/${payTx}`,
    ``,
    `Deliver to: ${where}`,
    ...(d.gps ? [`GhanaPost GPS: ${d.gps}`] : []),
    ...(d.phone ? [`Call: ${d.phone}`] : []),
    `Ref: ${order.id}`,
  ].join("\n");
}

/** Sends the paid order to the supplier if they're connected. Returns a line for the owner. */
export async function notifySupplier(tg: TelegramClient, contacts: Contacts, order: PurchaseOrder, snap: InventorySnapshot, payTx: Hex): Promise<string> {
  const chat = contacts.supplierChat(order.supplier.id);
  if (!chat) return `ℹ️ ${order.supplier.name} isn't connected on Telegram yet, so please tell them about this order.`;
  try {
    await tg.call("sendMessage", { chat_id: chat, text: supplierMessage(order, snap, payTx) });
    return `📦 ${order.supplier.name} has been sent the order and the proof of payment.`;
  } catch (e) {
    return `⚠️ Couldn't message ${order.supplier.name} (${(e as Error).message}). Please tell them about this order.`;
  }
}
