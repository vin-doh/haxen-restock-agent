// Who is who on Telegram: the pharmacy owner (orders and approves) and each supplier (receives paid
// orders). People connect themselves with a one-time invite link the operator sends them:
//   https://t.me/<bot>?start=<code>   -> they tap it, then Start. Nothing to type, no ids to look up.
//
// Safety:
//  - A link works once, and only for the role it was made for (owner, or one named supplier).
//  - Connecting a supplier never changes where they are paid. Payout wallets are set by the operator
//    in the supplier list after confirming them with the supplier, never over chat: anyone who got
//    hold of a link could otherwise redirect payments.
//  - A supplier can receive orders, nothing else. Only the owner can order and tap Pay.
// Kept in state/contacts.json (not in Git): Telegram ids are personal data.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Invite = { role: "owner" } | { role: "supplier"; supplierId: string; supplierName: string };
/** name: the person's Telegram name; business: the supplier they were invited as. */
type Person = { chatId: number; name: string; business?: string; at: string };
type Data = {
  owner?: Person;
  suppliers: Record<string, Person>;
  invites: Record<string, Invite & { createdAt: string; usedBy?: number }>;
};

/** Invites expire after a week, so an old link found later is useless. */
export const INVITE_DAYS = 7;

export class Contacts {
  private readonly path: string;
  private readonly now: () => Date;
  constructor(path = "state/contacts.json", now: () => Date = () => new Date()) {
    this.path = path;
    this.now = now;
  }

  private read(): Data {
    if (!existsSync(this.path)) return { suppliers: {}, invites: {} };
    const d = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Data>;
    return { owner: d.owner, suppliers: d.suppliers ?? {}, invites: d.invites ?? {} };
  }

  private write(d: Data): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path); // whole file or nothing
  }

  /** The owner's chat id: whoever accepted the owner invite, else the .env fallback. */
  ownerId(fallback?: string | number): number | null {
    const id = this.read().owner?.chatId ?? Number(fallback);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  supplierChat(supplierId: string): number | null {
    return this.read().suppliers[supplierId]?.chatId ?? null;
  }

  /** Which supplier a chat belongs to, if any. */
  supplierOf(chatId: number): { supplierId: string; name: string } | null {
    for (const [supplierId, p] of Object.entries(this.read().suppliers)) if (p.chatId === chatId) return { supplierId, name: p.business ?? p.name };
    return null;
  }

  /** A new one-time code for an invite link. */
  createInvite(invite: Invite): string {
    const d = this.read();
    const code = randomBytes(9).toString("base64url"); // 12 characters, fine for Telegram's start parameter
    d.invites[code] = { ...invite, createdAt: this.now().toISOString() };
    this.write(d);
    return code;
  }

  /**
   * Uses an invite for this chat. Returns what it connected, or why not. A used, expired or unknown
   * code connects nothing.
   */
  redeem(code: string, chat: { id: number; name: string }): { ok: true; invite: Invite } | { ok: false; reason: string } {
    const d = this.read();
    const inv = d.invites[code];
    if (!inv) return { ok: false, reason: "That link isn't valid. Ask for a new one." };
    if (inv.usedBy !== undefined) {
      return inv.usedBy === chat.id ? { ok: true, invite: inv } : { ok: false, reason: "That link has already been used. Ask for a new one." };
    }
    if (this.now().getTime() - Date.parse(inv.createdAt) > INVITE_DAYS * 86_400_000) return { ok: false, reason: "That link has expired. Ask for a new one." };
    inv.usedBy = chat.id;
    const person = { chatId: chat.id, name: chat.name, at: this.now().toISOString() };
    if (inv.role === "owner") d.owner = person;
    else d.suppliers[inv.supplierId] = { ...person, business: inv.supplierName };
    this.write(d);
    return { ok: true, invite: inv };
  }

  summary(): { owner: string | null; suppliers: Array<{ supplierId: string; name: string }> } {
    const d = this.read();
    return { owner: d.owner?.name ?? null, suppliers: Object.entries(d.suppliers).map(([supplierId, p]) => ({ supplierId, name: p.business ? `${p.business} (${p.name})` : p.name })) };
  }
}
