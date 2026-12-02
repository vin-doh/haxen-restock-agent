// Turns an owner's short message ("order 10 ORS and 5 paracetamol from Kofi") into purchase orders.
//
// Deliberately simple and predictable: plain word matching against the pharmacy's own catalogue
// (the items and suppliers in its inventory), no AI model. A message only ever *drafts* an order.
// Paying it still needs the owner's Pay tap, and the session caps and local limits still apply.
import { TOKENS, wholeToAtomic } from "../config.ts";
import type { InventorySnapshot, StockItem } from "../inventory/source.ts";
import { orderId, type OrderLine, type PurchaseOrder } from "../planner.ts";
import { money } from "../approval/approver.ts";

export type ChatRequest =
  | { kind: "help" }
  | { kind: "restock" }
  | { kind: "order"; orders: PurchaseOrder[]; notes: string[] }
  | { kind: "not_understood"; message: string };

/** The most units one message may ask for, per item. A typo like "1000000 ORS" is refused, not priced. */
export const MAX_QTY = 10_000;

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100, dozen: 12,
};
// Words that say "count whole cartons", not units.
const PACK_WORDS = new Set(["carton", "box", "pack", "case"]);
// Words that carry no meaning for matching an item.
const FILLER = new Set([
  "order", "buy", "get", "send", "please", "pls", "i", "we", "want", "need", "would", "like", "to", "me", "us",
  "of", "x", "unit", "piece", "pc", "more", "some", "the", "for", "today", "now", "can", "you", "restock", "add",
]);

const RESTOCK = /^(?:\/?restock|\/?plan|what'?s low|what is low|what needs restocking|reorder)$/;
const HELP = /^(?:\/start|\/help|help|hi|hello|menu)$/;

/** Plural to singular, good enough for a catalogue ("sachets" -> "sachet", "boxes" -> "box"). */
function stem(w: string): string {
  if (w.length > 4 && w.endsWith("es") && /(?:x|ch|sh|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function words(s: string): string[] {
  const raw = s
    .toLowerCase()
    .replace(/\b(\d+)\s*x\b/g, "$1 ") // "5x ORS", "5 x ORS"
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  // Spelled-out letters, as speech-to-text writes "O-R-S" or "O R S": join them into one word.
  const joined: string[] = [];
  for (let i = 0; i < raw.length; ) {
    let j = i;
    while (j < raw.length && /^[a-z]$/.test(raw[j]!)) j++;
    if (j - i >= 2) {
      joined.push(raw.slice(i, j).join(""));
      i = j;
    } else joined.push(raw[i++]!);
  }
  return joined.map(stem);
}

/** Levenshtein distance, for words a transcription spelled differently ("parasetimal"). */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** Close enough to be the same word: about 3 letters wrong in 10. Only for words of 5+ letters. */
function sounds(w: string, target: string): boolean {
  return w.length >= 5 && target.length >= 5 && editDistance(w, target) <= Math.floor(Math.max(w.length, target.length) * 0.3);
}

function itemWords(item: StockItem): Set<string> {
  return new Set([...words(item.name), ...words(item.sku)]);
}

/** How well a phrase names an item: whole-word hits, plus prefixes of 4+ letters ("para" for paracetamol). */
function score(phrase: string[], item: StockItem): number {
  const iw = itemWords(item);
  let s = 0;
  for (const w of phrase) {
    if (iw.has(w)) s += 2;
    else if (w.length >= 4 && [...iw].some((x) => x.startsWith(w) || sounds(w, x))) s += 1;
  }
  return s;
}

function readQuantity(ws: string[]): { qty: number; rest: string[] } | null {
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    let n: number | undefined;
    if (/^\d+$/.test(w)) n = Number(w);
    else if (w === "a" || w === "an") {
      // "a dozen", "a box of": one. A plain "a" is just an article.
      if (ws[i + 1] === "dozen" || PACK_WORDS.has(ws[i + 1] ?? "")) n = 1;
    } else if (w in NUMBER_WORDS) n = NUMBER_WORDS[w];
    if (n === undefined) continue;
    // "two hundred", "a dozen", "3 dozen"
    let j = i + 1;
    while (j < ws.length && (ws[j] === "hundred" || ws[j] === "dozen")) n *= NUMBER_WORDS[ws[j++]!]!;
    // "twenty five"
    if (n >= 20 && n % 10 === 0 && n < 100 && j < ws.length && (NUMBER_WORDS[ws[j]!] ?? 10) < 10) n += NUMBER_WORDS[ws[j++]!]!;
    return { qty: n, rest: [...ws.slice(0, i), ...ws.slice(j)] };
  }
  return null;
}

/** Splits a run of words before each number that starts a new quantity ("8 ors 5 paracetamol" -> two items). */
function splitAtNumbers(ws: string[]): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let hasQty = false;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    const prev = ws[i - 1];
    // A number word continuing another ("twenty five", "two hundred", "a dozen") is not a new quantity.
    const startsQty = /^\d+$/.test(w) || (w in NUMBER_WORDS && !["a", "an", "hundred", "dozen"].includes(w) && !(prev && prev in NUMBER_WORDS));
    if (startsQty && hasQty) {
      out.push(cur);
      cur = [];
      hasQty = false;
    }
    if (startsQty) hasQty = true;
    cur.push(w);
  }
  if (cur.length) out.push(cur);
  return out;
}

export function parseOrderText(text: string, snap: InventorySnapshot, day: string): ChatRequest {
  const clean = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!clean || HELP.test(clean)) return { kind: "help" };
  if (RESTOCK.test(clean.replace(/[.!?]+$/, ""))) return { kind: "restock" };

  // "... from Kofi" names the supplier.
  let body = clean;
  let supplierHint: string[] = [];
  const from = clean.match(/^(.*)\bfrom\b(.+)$/);
  if (from) {
    body = from[1]!;
    supplierHint = words(from[2]!).filter((w) => !FILLER.has(w));
  }
  const suppliers = new Map(snap.suppliers.map((s) => [s.id, s]));
  const notes: string[] = [];
  let candidates = snap.items;
  if (supplierHint.length) {
    const named = snap.suppliers.filter((s) => supplierHint.some((h) => words(s.name).some((n) => n === h || sounds(h, n))));
    if (named.length) {
      const ids = new Set(named.map((s) => s.id));
      candidates = snap.items.filter((i) => ids.has(i.supplierId));
    } else {
      // A misheard or unknown name doesn't block the order: each item goes to the supplier it comes
      // from, the owner is told, and the order shows the supplier before anything can be paid.
      notes.push(`I don't know a supplier called "${supplierHint.join(" ")}", so each item goes to the supplier it comes from. Your suppliers: ${snap.suppliers.map((s) => s.name).join(", ")}.`);
    }
  }

  const lines = new Map<string, { item: StockItem; qty: number; asked: string[] }>();
  let unplaced: string | undefined;
  // Items are split at "and", commas and the like, and also at each new number: speech-to-text
  // drops or mishears the "and" ("8 ORS in 5 paracetamol"), and every quantity starts an item.
  const chunks = body
    .split(/,|;|&|\+|\band\b|\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => splitAtNumbers(words(p)));
  for (const ws of chunks) {
    const part = ws.join(" ");
    const q = readQuantity(ws);
    const phrase = (q?.rest ?? ws).filter((w) => !FILLER.has(w) && !PACK_WORDS.has(w));
    if (!phrase.length) continue; // e.g. a stray "please"
    const ranked = candidates.map((item) => ({ item, s: score(phrase, item) })).filter((r) => r.s > 0).sort((a, b) => b.s - a.s);
    // No number and no item: small talk around the order ("that's all", "thank you"). Skip it,
    // unless nothing else in the message is an order either (then say what wasn't found).
    if (!ranked.length && !q) {
      unplaced ??= phrase.join(" ");
      continue;
    }
    if (!ranked.length) {
      return { kind: "not_understood", message: `I couldn't find "${phrase.join(" ")}" in your catalogue${supplierHint.length ? " for that supplier" : ""}. I can order: ${candidates.map((i) => i.name).join(", ")}.` };
    }
    if (ranked.length > 1 && ranked[1]!.s === ranked[0]!.s) {
      const tied = ranked.filter((r) => r.s === ranked[0]!.s).map((r) => r.item.name);
      return { kind: "not_understood", message: `"${phrase.join(" ")}" could be ${tied.join(" or ")}. Which one?` };
    }
    const item = ranked[0]!.item;
    if (!q) return { kind: "not_understood", message: `How many ${item.name}? For example: "order 8 ${item.name}".` };
    if (q.qty <= 0) return { kind: "not_understood", message: `The quantity for ${item.name} must be at least 1.` };
    const inPacks = ws.some((w) => PACK_WORDS.has(w));
    const units = inPacks ? q.qty * item.packSize : q.qty;
    const prev = lines.get(item.sku);
    lines.set(item.sku, { item, qty: (prev?.qty ?? 0) + units, asked: [...(prev?.asked ?? []), part] });
  }
  if (!lines.size) {
    if (unplaced) return { kind: "not_understood", message: `I couldn't find "${unplaced}" in your catalogue. I can order: ${candidates.map((i) => i.name).join(", ")}.` };
    return { kind: "help" };
  }

  // Whole cartons only, as the supplier ships them.
  const bySupplier = new Map<string, OrderLine[]>();
  for (const { item, qty, asked } of lines.values()) {
    const rounded = Math.ceil(qty / item.packSize) * item.packSize;
    if (rounded > MAX_QTY) return { kind: "not_understood", message: `${rounded} × ${item.name} is more than one message can order (${MAX_QTY}). Check the number.` };
    if (rounded !== qty) notes.push(`${item.name}: rounded ${qty} up to ${rounded} (packs of ${item.packSize}).`);
    const supplier = suppliers.get(item.supplierId)!;
    const lineTotal = wholeToAtomic(item.unitPrice, TOKENS[supplier.currency].decimals) * BigInt(rounded);
    const line: OrderLine = { sku: item.sku, name: item.name, qty: rounded, unitPrice: item.unitPrice, lineTotal, reason: `asked for in a message: "${asked.join(", ")}"` };
    bySupplier.set(supplier.id, [...(bySupplier.get(supplier.id) ?? []), line]);
  }
  const orders: PurchaseOrder[] = [...bySupplier].map(([sid, ls]) => {
    ls.sort((a, b) => a.sku.localeCompare(b.sku));
    return { id: orderId(snap.pharmacy, sid, day, ls), supplier: suppliers.get(sid)!, lines: ls, total: ls.reduce((s, l) => s + l.lineTotal, 0n) };
  });
  return { kind: "order", orders, notes };
}

/** What the bot says to /start or anything it can't place: what it can do, and the catalogue. */
export function helpText(snap: InventorySnapshot): string {
  const items = snap.items.map((i) => {
    const s = snap.suppliers.find((x) => x.id === i.supplierId);
    const price = s ? money(wholeToAtomic(i.unitPrice, TOKENS[s.currency].decimals), s.currency) : i.unitPrice;
    return `• ${i.name}: ${price} each, packs of ${i.packSize}`;
  });
  const first = snap.items[0];
  const example = first ? `order ${first.packSize * 2} ${first.name}` : "order 8 ORS";
  return [
    `👋 Hello, ${snap.pharmacy}. I'm your restock agent.`,
    ``,
    `Tell me what you need, typed or as a voice note. For example:`,
    `• "${example}"`,
    ``,
    `I'll reply with the priced order. Nothing is paid until you tap ✅ Pay.`,
    ``,
    `I can order:`,
    ...items,
  ].join("\n");
}
