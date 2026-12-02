// Ordering through HaxenMed Wholesale (wholesale.haxenmed.com), the system the wholesaler already uses.
//
//   catalogue: GET  {HAXENMED_URL}/api/agent/wholesale-catalog   what this pharmacy may order, from
//              which wholesaler, at the wholesaler's own pack prices, and the wallet to pay
//   order:     POST {HAXENMED_URL}/api/agent/wholesale-order     after the agent has paid on Celo
//
// The agent pays first (the owner taps Pay), then sends the order with the transaction hash. HaxenMed
// reads the payment from Celo itself before it accepts the order, and records it on the wholesaler's
// books, so the order arrives in the wholesaler's HaxenMed dashboard already marked paid.
// Quantities are whole packs: an item here is one pack at the wholesaler's pack price.
import type { Hex } from "viem";
import type { Ledger } from "../ledger/ledger.ts";
import type { PurchaseOrder } from "../planner.ts";
import { validateSnapshot, type InventorySnapshot, type InventorySource } from "./source.ts";

type CatalogProduct = { productId: string; name: string; packLabel: string; unitsPerPack: number; price: string; available: boolean; drugId: string | null };
type Catalog = {
  pharmacy: { id: string; name: string; address: string | null };
  wholesalers: Array<{ id: string; name: string; address: string | null; wallet: string; products: CatalogProduct[] }>;
};

export type SubmitResult = { orderNo: string; receiptNo: string | null; already: boolean };

export class HaxenMedError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class HaxenMedWholesale implements InventorySource {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  /** sku (the HaxenMed product id) -> the pharmacy drug it goes into. */
  private readonly drugFor = new Map<string, string>();
  /** Products the agent can't order yet, with why (shown to the operator). */
  skipped: string[] = [];

  constructor(baseUrl: string, apiKey: string, fetchFn: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.fetchFn = fetchFn;
  }

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) },
        signal: AbortSignal.timeout(45_000),
      });
    } catch (e) {
      throw new HaxenMedError(`HaxenMed could not be reached (${(e as Error).name})`, 0);
    }
    const body = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: string; code?: string };
    if (!res.ok || !body.success) throw new HaxenMedError(`HaxenMed: ${body.error ?? `HTTP ${res.status}`}`, res.status, body.code);
    return body.data as T;
  }

  /** The catalogue as a stock picture: one item per orderable pack, one supplier per wholesaler. */
  async snapshot(): Promise<InventorySnapshot> {
    const c = await this.call<Catalog>("/api/agent/wholesale-catalog");
    this.drugFor.clear();
    this.skipped = [];
    const items = [];
    for (const w of c.wholesalers) {
      for (const p of w.products) {
        if (!p.drugId) {
          this.skipped.push(`${p.name} (${w.name}): order it once on HaxenMed first, so it's linked to one of your drugs`);
          continue;
        }
        this.drugFor.set(p.productId, p.drugId);
        const pack = p.packLabel && p.packLabel !== "Pack" ? ` (${p.packLabel.toLowerCase()})` : "";
        items.push({ sku: p.productId, name: `${p.name}${pack}`, stock: 0, reorderLevel: 0, dailySales: 0, supplierId: w.id, unitPrice: p.price, packSize: 1 });
      }
    }
    return validateSnapshot({
      pharmacy: c.pharmacy.name,
      takenAt: new Date().toISOString(),
      suppliers: c.wholesalers.map((w) => ({ id: w.id, name: w.name, country: "GH", currency: "GHSm", payoutAddress: w.wallet, leadTimeDays: 1 })),
      items,
    });
  }

  /** The order body HaxenMed expects. Needs snapshot() first, for the drug links. */
  orderBody(order: PurchaseOrder, payTx: Hex) {
    return {
      wholesalerId: order.supplier.id,
      requestId: order.id,
      lines: order.lines.map((l) => {
        const drugId = this.drugFor.get(l.sku);
        if (!drugId) throw new HaxenMedError(`${l.name} is not linked to one of the pharmacy's drugs on HaxenMed`, 400);
        return { productId: l.sku, qty: l.qty, drugId };
      }),
      payment: { txHash: payTx },
    };
  }

  /** Sends a paid order. Safe to repeat: the same order id never makes a second HaxenMed order. */
  submit(body: ReturnType<HaxenMedWholesale["orderBody"]>): Promise<SubmitResult> {
    return this.call<SubmitResult>("/api/agent/wholesale-order", { method: "POST", body: JSON.stringify(body) });
  }
}

const FINAL_CODES = ["TX_FAILED", "TX_WRONG_RECIPIENT", "TX_UNDERPAID", "TX_ALREADY_USED", "NEEDS_PHARMACIST"];
const PENDING = "haxenmed-pending:";
const SENT = "haxenmed-sent:";

/**
 * After a payment: sends the order to HaxenMed, keeping it in the ledger until HaxenMed has it,
 * so an order paid while HaxenMed was unreachable is sent on the next start instead of being lost.
 */
export async function sendPaidOrder(ledger: Ledger, hm: HaxenMedWholesale, order: PurchaseOrder, payTx: Hex): Promise<string> {
  const body = hm.orderBody(order, payTx);
  ledger.setMeta(PENDING + order.id, JSON.stringify(body));
  return trySend(ledger, hm, order.id, body, order.supplier.name);
}

/** Sends any paid orders HaxenMed doesn't have yet. Returns one line per order. */
export async function sendPendingOrders(ledger: Ledger, hm: HaxenMedWholesale): Promise<string[]> {
  const out: string[] = [];
  for (const { key, value } of ledger.metaWithPrefix(PENDING)) {
    const id = key.slice(PENDING.length);
    if (ledger.getMeta(SENT + id)) continue;
    out.push(await trySend(ledger, hm, id, JSON.parse(value), "the wholesaler"));
  }
  return out;
}

async function trySend(ledger: Ledger, hm: HaxenMedWholesale, orderId: string, body: ReturnType<HaxenMedWholesale["orderBody"]>, to: string): Promise<string> {
  try {
    const r = await hm.submit(body);
    ledger.setMeta(SENT + orderId, JSON.stringify(r));
    return `📦 Sent to ${to} on HaxenMed: order ${r.orderNo}, marked paid (receipt ${r.receiptNo ?? "-"}).`;
  } catch (e) {
    const err = e as HaxenMedError;
    // Refusals that can never succeed stop the retries; anything else (HaxenMed down, a key to fix,
    // the transaction not yet visible) is sent again on the next start.
    const final = FINAL_CODES.includes(err.code ?? "") || err.status === 400;
    if (final) ledger.setMeta(SENT + orderId, JSON.stringify({ refused: err.message }));
    return final
      ? `⚠️ Paid, but HaxenMed refused order ${orderId}: ${err.message}. Tell ${to} directly.`
      : `⏳ Paid; HaxenMed hasn't taken order ${orderId} yet (${err.message}). The agent will send it again on its next start.`;
  }
}
