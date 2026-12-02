// The owner talks to the agent on Telegram: a typed message or a voice note becomes a priced order,
// and the order goes through the same Pay / Don't pay approval and payment flow as `run`.
//
// Safety rules (on top of the approval rules in approval/telegram.ts):
//  - Only messages from the owner's own Telegram id, in a private chat, are read. Others get a refusal.
//  - Messages that were waiting before the listener started are skipped, never acted on
//    (except invite links people tapped while it was off: those only connect a chat, they order nothing).
//  - People connect with one-time invite links (contacts.ts): the owner orders and approves, a
//    supplier only receives paid orders.
//  - A message only drafts an order. Paying needs the owner's Pay tap, then the onchain session caps
//    and the local per-order and per-run limits still apply.
//  - Without --yes the listener only previews orders; it never asks to pay.
import { orderSummary } from "../approval/approver.ts";
import type { TelegramClient, TelegramUpdate } from "../approval/telegram.ts";
import type { InventorySnapshot } from "../inventory/source.ts";
import type { PurchaseOrder } from "../planner.ts";
import { helpText, parseOrderText } from "./order-text.ts";
import type { Contacts } from "./contacts.ts";

export type ListenHooks = {
  snapshot(): Promise<InventorySnapshot>;
  plan(snap: InventorySnapshot): PurchaseOrder[];
  /** Asks the owner to approve, pays if they do, and returns what to tell them. Absent = preview only. */
  settle?(order: PurchaseOrder, snap: InventorySnapshot): Promise<string>;
  /** Speech to text for voice notes. Absent = voice notes are declined politely. */
  transcribe?(audio: Uint8Array): Promise<string>;
  today(): string;
  log(s: string): void;
  /** Invite links and who is connected. Absent: only the fixed owner id. */
  contacts?: Contacts;
};

const INVITE = /^\/start\s+([A-Za-z0-9_-]{6,64})$/;

export class OrderListener {
  private readonly tg: TelegramClient;
  private readonly ownerFn: () => number | null;
  private readonly hooks: ListenHooks;
  private readonly pollSec: number;

  /** ownerChatId: a fixed id, or a function (the owner changes when someone accepts the owner invite). */
  constructor(tg: TelegramClient, ownerChatId: string | number | (() => number | null), hooks: ListenHooks, opts: { pollSec?: number } = {}) {
    if (typeof ownerChatId !== "function") {
      const id = Number(ownerChatId);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error("TELEGRAM_OWNER_CHAT_ID must be the owner's numeric Telegram id");
      this.ownerFn = () => id;
    } else this.ownerFn = ownerChatId;
    this.tg = tg;
    this.hooks = hooks;
    this.pollSec = opts.pollSec ?? 25;
  }

  private get ownerId(): number | null {
    return this.ownerFn();
  }

  private sendTo(chatId: number, text: string): Promise<unknown> {
    return this.tg.call("sendMessage", { chat_id: chatId, text }).catch((e) => this.hooks.log(`could not reply: ${(e as Error).message}`));
  }

  private say(text: string): Promise<unknown> {
    if (this.ownerId === null) return Promise.resolve();
    return this.tg.call("sendMessage", { chat_id: this.ownerId, text }).catch((e) => this.hooks.log(`could not reply: ${(e as Error).message}`));
  }

  /** Handles one update. Never throws: a failure is logged and told to the owner. */
  async handle(u: TelegramUpdate): Promise<void> {
    try {
      await this.handleUnsafe(u);
    } catch (e) {
      this.hooks.log(`message ${u.update_id}: ${(e as Error).message}`);
      await this.say(`Something went wrong, nothing was paid: ${(e as Error).message}`);
    }
  }

  private async handleUnsafe(u: TelegramUpdate): Promise<void> {
    // A button press outside a live approval request (an old message's button).
    if (u.callback_query) {
      await this.tg.call("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "That request has expired." }).catch(() => {});
      return;
    }
    const m = u.message;
    if (!m) return;
    if (m.chat.type === "private" && this.hooks.contacts && INVITE.test((m.text ?? "").trim())) {
      await this.acceptInvite(m.chat.id, (m.text ?? "").trim().match(INVITE)![1]!, m.chat.first_name ?? m.chat.username ?? String(m.chat.id));
      return;
    }
    const fromOwner = m.chat.type === "private" && m.chat.id === this.ownerId && (m.from?.id ?? m.chat.id) === this.ownerId;
    if (!fromOwner) {
      const supplier = m.chat.type === "private" ? this.hooks.contacts?.supplierOf(m.chat.id) : null;
      if (supplier) {
        await this.sendTo(m.chat.id, `You're connected as ${supplier.name}. Paid orders arrive here, with what to deliver and where. Orders are placed by the pharmacy.`);
        return;
      }
      this.hooks.log(`ignored a message from chat ${m.chat.id} (not the owner)`);
      await this.sendTo(m.chat.id, "This agent only takes orders from the pharmacy owner. If that's you, ask your HaxenMed contact for your invite link.");
      return;
    }

    let text = m.text ?? "";
    if (m.voice) {
      if (!this.hooks.transcribe) {
        await this.say("Voice notes aren't switched on for this agent. Please type the order, e.g. \"order 8 ORS\".");
        return;
      }
      const audio = await this.tg.downloadFile(m.voice.file_id);
      text = (await this.hooks.transcribe(audio)).trim();
      this.hooks.log(`voice note (${m.voice.duration}s) heard as: ${JSON.stringify(text)}`);
      if (!text) {
        await this.say("I couldn't make out an order in that voice note. Please try again or type it.");
        return;
      }
      await this.say(`🎙 I heard: "${text}"`);
    }
    if (!text) return;

    const snap = await this.hooks.snapshot();
    const req = parseOrderText(text, snap, this.hooks.today());
    this.hooks.log(`owner: ${JSON.stringify(text)} -> ${req.kind}`);
    switch (req.kind) {
      case "help":
        await this.say(helpText(snap));
        return;
      case "not_understood":
        await this.say(req.message);
        return;
      case "restock": {
        const orders = this.hooks.plan(snap);
        if (!orders.length) {
          await this.say("Nothing needs restocking today.");
          return;
        }
        await this.place(orders, snap);
        return;
      }
      case "order":
        if (req.notes.length) await this.say(req.notes.join("\n"));
        await this.place(req.orders, snap);
        return;
    }
  }

  /** Someone tapped an invite link: connect them as owner or supplier (never changes a payout wallet). */
  private async acceptInvite(chatId: number, code: string, name: string): Promise<void> {
    const r = this.hooks.contacts!.redeem(code, { id: chatId, name });
    if (!r.ok) {
      this.hooks.log(`invite ${code.slice(0, 4)}… refused for chat ${chatId}: ${r.reason}`);
      await this.sendTo(chatId, r.reason);
      return;
    }
    const snap = await this.hooks.snapshot().catch(() => null);
    const pharmacy = snap?.pharmacy ?? "the pharmacy";
    if (r.invite.role === "owner") {
      this.hooks.log(`${name} (chat ${chatId}) is now the owner`);
      await this.sendTo(chatId, `✅ You're connected as the owner of ${pharmacy}.

Tell me what you need, typed or as a voice note, e.g. "8 ORS and 5 paracetamol". I'll reply with the price. Nothing is paid until you tap ✅ Pay.`);
    } else {
      this.hooks.log(`${name} (chat ${chatId}) is now connected as supplier ${r.invite.supplierName}`);
      await this.sendTo(chatId, `✅ You're connected as ${r.invite.supplierName}.

When ${pharmacy} pays for an order, you'll get it here: what to deliver, where, and proof of payment. There's nothing else you need to do.`);
    }
  }

  private async place(orders: PurchaseOrder[], snap: InventorySnapshot): Promise<void> {
    for (const o of orders) {
      if (!this.hooks.settle) {
        await this.say(`${orderSummary(o, snap.pharmacy)}\n\nPreview only: the agent is running without --yes, so it won't ask to pay.`);
        continue;
      }
      // settle() sends the order with Pay / Don't pay, waits for the owner, and pays only on Pay.
      await this.say(await this.hooks.settle(o, snap));
    }
  }

  /** Listens until stop() returns true. Messages sent before it started are skipped. */
  async run(stop: () => boolean = () => false): Promise<void> {
    // Messages from before the start are skipped, except invite links tapped while the agent was off.
    const waiting = await this.tg.getUpdates(undefined, 0);
    for (const u of waiting) {
      const m = u.message;
      if (m && m.chat.type === "private" && this.hooks.contacts && INVITE.test((m.text ?? "").trim())) await this.handle(u);
    }
    let offset = waiting.length ? waiting[waiting.length - 1]!.update_id + 1 : undefined;
    this.hooks.log(`Listening for the owner's messages on Telegram${this.hooks.settle ? "" : " (preview only)"}. Ctrl-C to stop.`);
    while (!stop()) {
      let updates: TelegramUpdate[];
      try {
        updates = await this.tg.getUpdates(offset, this.pollSec);
      } catch (e) {
        this.hooks.log(`${(e as Error).message}; trying again in 10 s`);
        await new Promise((r) => setTimeout(r, 10_000));
        continue;
      }
      for (const u of updates) {
        offset = u.update_id + 1;
        await this.handle(u);
      }
    }
  }
}
