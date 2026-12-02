// Owner approval over Telegram: the agent sends the order with "Pay" / "Don't pay" buttons and waits.
//
// Safety rules:
//  - Only a button press from the owner's own Telegram user id counts. Anyone else is ignored.
//  - Each request carries a fresh random code; a press must match this order AND this code,
//    so an old or forwarded button can never approve a new order.
//  - Updates already waiting when the request is sent are skipped.
//  - No answer before the deadline means no payment.
//  - The bot token never appears in logs or error messages.
import { randomBytes } from "node:crypto";
import type { PurchaseOrder } from "../planner.ts";
import type { Approver, Decision } from "./approver.ts";

type Update = {
  update_id: number;
  callback_query?: { id: string; from: { id: number; first_name?: string; username?: string }; data?: string; message?: { message_id: number; chat: { id: number } } };
  message?: {
    message_id?: number;
    from?: { id: number; username?: string };
    chat: { id: number; first_name?: string; username?: string; type: string };
    text?: string;
    voice?: { file_id: string; duration: number; file_size?: number };
  };
};

/** The largest voice note the agent will download (Telegram voice notes are ~16 KB per 10 s). */
export const MAX_VOICE_BYTES = 2_000_000;

export class TelegramError extends Error {}

export class TelegramClient {
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly retryPauseMs: number;
  /** 1 in real use; tests shrink Telegram's "retry after" seconds to milliseconds. */
  private readonly retryAfterScale: number;
  constructor(token: string, fetchFn: typeof fetch = fetch, opts: { retryPauseMs?: number; retryAfterScale?: number } = {}) {
    this.retryPauseMs = opts.retryPauseMs ?? 2_000;
    this.retryAfterScale = opts.retryAfterScale ?? 1;
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new TelegramError("TELEGRAM_BOT_TOKEN doesn't look like a bot token from @BotFather");
    this.token = token;
    this.fetchFn = fetchFn;
  }

  /**
   * Calls the Bot API. A network failure (no answer at all) is retried twice with a short pause;
   * an answer from Telegram, even an error, is never retried.
   */
  async call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000, rateRetries = 0): Promise<T> {
    let res: Response | undefined;
    let lastNetworkError = "";
    for (let attempt = 0; attempt < 3 && !res; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryPauseMs * attempt));
      try {
        res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        // Never let the URL (which contains the token) reach an error message: keep only the error kind and code.
        const cause = (e as { cause?: { code?: string } }).cause?.code;
        lastNetworkError = `${(e as Error).name}${cause ? ` ${cause}` : ""}`;
      }
    }
    if (!res) throw new TelegramError(`Telegram ${method} failed after 3 tries: ${lastNetworkError}`);
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
    // "Too Many Requests: retry after N": Telegram says exactly when to try again. Wait and retry
    // (twice at most, and only for short waits), instead of dropping the owner's message.
    const wait = json.parameters?.retry_after;
    if (!json.ok && res.status === 429 && wait !== undefined && wait <= 30 && rateRetries < 2) {
      await new Promise((r) => setTimeout(r, wait * 1000 * this.retryAfterScale));
      return this.call<T>(method, params, timeoutMs, rateRetries + 1);
    }
    if (!json.ok && res.status === 409) {
      throw new TelegramError("Another copy of the agent is connected to this bot. Stop the other copy (Ctrl-C in its window) so only one runs.");
    }
    if (!json.ok) throw new TelegramError(`Telegram ${method}: ${json.description ?? `HTTP ${res.status}`}`);
    return json.result as T;
  }

  getUpdates(offset: number | undefined, timeoutSec: number): Promise<Update[]> {
    return this.call<Update[]>("getUpdates", { offset, timeout: timeoutSec, allowed_updates: ["callback_query", "message"] }, (timeoutSec + 10) * 1000);
  }

  /** Downloads a file the owner sent (a voice note). Size-capped; the token stays out of errors. */
  async downloadFile(fileId: string, maxBytes = MAX_VOICE_BYTES): Promise<Uint8Array> {
    const f = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!f.file_path) throw new TelegramError("Telegram getFile: no file path (file too big for bots?)");
    if ((f.file_size ?? 0) > maxBytes) throw new TelegramError(`Telegram file is ${f.file_size} bytes; the limit is ${maxBytes}`);
    let res: Response;
    try {
      res = await this.fetchFn(`https://api.telegram.org/file/bot${this.token}/${f.file_path}`, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new TelegramError(`Telegram file download failed: ${(e as Error).name}`);
    }
    if (!res.ok) throw new TelegramError(`Telegram file download: HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new TelegramError(`Telegram file is ${buf.byteLength} bytes; the limit is ${maxBytes}`);
    return buf;
  }
}

export class TelegramApprover implements Approver {
  readonly via = "Telegram";
  private readonly tg: TelegramClient;
  private readonly ownerFn: () => number;
  private readonly waitMs: number;
  private readonly pollSec: number;
  private readonly now: () => number;

  /** ownerChatId: a fixed id, or a function (the owner can change when someone accepts the owner invite). */
  constructor(tg: TelegramClient, ownerChatId: string | number | (() => number | null), opts: { waitMs?: number; pollSec?: number; now?: () => number } = {}) {
    const check = (v: unknown): number => {
      const id = Number(v);
      if (!Number.isSafeInteger(id) || id <= 0) throw new TelegramError("No pharmacy owner is connected on Telegram yet (send them an owner invite: telegram:invite owner)");
      return id;
    };
    if (typeof ownerChatId !== "function") check(ownerChatId);
    this.ownerFn = typeof ownerChatId === "function" ? () => check(ownerChatId()) : () => check(ownerChatId);
    this.tg = tg;
    this.waitMs = opts.waitMs ?? 15 * 60_000;
    this.pollSec = opts.pollSec ?? 25;
    this.now = opts.now ?? Date.now;
  }

  private get ownerId(): number {
    return this.ownerFn();
  }

  async request(order: PurchaseOrder, summary: string): Promise<Decision> {
    // Start after anything already waiting, so stale presses can't count.
    const pending = await this.tg.getUpdates(-1, 0);
    let offset = pending.length ? pending[pending.length - 1]!.update_id + 1 : undefined;

    const code = randomBytes(6).toString("hex");
    const sent = await this.tg.call<{ message_id: number }>("sendMessage", {
      chat_id: this.ownerId,
      text: `${summary}\n\nPay this order? (No answer in ${Math.round(this.waitMs / 60_000)} min = not paid.)`,
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Pay", callback_data: `ok:${code}` },
          { text: "❌ Don't pay", callback_data: `no:${code}` },
        ]],
      },
    });

    const deadline = this.now() + this.waitMs;
    while (this.now() < deadline) {
      const wait = Math.max(1, Math.min(this.pollSec, Math.ceil((deadline - this.now()) / 1000)));
      const updates = await this.tg.getUpdates(offset, wait);
      for (const u of updates) {
        offset = u.update_id + 1;
        const cq = u.callback_query;
        if (!cq?.data) {
          // The owner wrote while an order is waiting: one thing at a time.
          if (u.message?.chat.id === this.ownerId && (u.message.text || u.message.voice)) {
            await this.tg.call("sendMessage", { chat_id: this.ownerId, text: "Please answer the order above first (✅ Pay or ❌ Don't pay), then send your next message." }).catch(() => {});
          }
          continue;
        }
        const [answer, got] = cq.data.split(":");
        const fromOwner = cq.from.id === this.ownerId;
        const thisRequest = got === code && cq.message?.message_id === sent.message_id && (answer === "ok" || answer === "no");
        if (!fromOwner || !thisRequest) {
          await this.tg.call("answerCallbackQuery", { callback_query_id: cq.id, text: fromOwner ? "That request has expired." : "Only the pharmacy owner can approve." }).catch(() => {});
          continue;
        }
        const decision: Decision = {
          decision: answer === "ok" ? "approved" : "declined",
          by: cq.from.username ? `@${cq.from.username}` : String(cq.from.id),
          at: new Date(this.now()).toISOString(),
          via: this.via,
        };
        await this.tg.call("answerCallbackQuery", { callback_query_id: cq.id, text: decision.decision === "approved" ? "Approved. Paying now." : "Not paid." }).catch(() => {});
        // "Approved" is not "paid": the message says paying now, and finish() writes the outcome into it.
        const at = `${decision.at.slice(11, 16)} GMT`;
        const status = decision.decision === "approved" ? `👍 Approved at ${at}. Paying now…` : `❌ Declined at ${at}: not paid.`;
        await this.tg.call("editMessageText", { chat_id: this.ownerId, message_id: sent.message_id, text: `${summary}\n\n${status}` }).catch(() => {});
        if (decision.decision === "approved") this.awaiting.set(order.id, { messageId: sent.message_id, summary, at });
        return decision;
      }
    }
    await this.tg.call("editMessageText", { chat_id: this.ownerId, message_id: sent.message_id, text: `${summary}\n\n⏱ No answer in time: not paid.` }).catch(() => {});
    return { decision: "timeout", at: new Date(this.now()).toISOString(), via: this.via };
  }

  /** Approved orders whose message still says "Paying now…", by order id. */
  private readonly awaiting = new Map<string, { messageId: number; summary: string; at: string }>();

  /** Writes the outcome into the approval message, replacing "Paying now…" (best effort). */
  async finish(orderId: string, outcome: string): Promise<void> {
    const m = this.awaiting.get(orderId);
    if (!m) return;
    this.awaiting.delete(orderId);
    await this.tg.call("editMessageText", { chat_id: this.ownerId, message_id: m.messageId, text: `${m.summary}\n\n👍 Approved at ${m.at}\n${outcome}` }).catch(() => {});
  }

  /** Tells the owner what happened after an approved order (best effort). */
  async notify(text: string): Promise<void> {
    await this.tg.call("sendMessage", { chat_id: this.ownerId, text }).catch(() => {});
  }
}

/** Setup helper: who has messaged the bot recently (send it /start first). */
export async function recentChats(tg: TelegramClient): Promise<Array<{ id: number; name: string }>> {
  const updates = await tg.getUpdates(undefined, 0);
  const seen = new Map<number, string>();
  for (const u of updates) {
    const c = u.message?.chat;
    if (c && c.type === "private") seen.set(c.id, c.username ? `@${c.username}` : c.first_name ?? "?");
  }
  return [...seen].map(([id, name]) => ({ id, name }));
}

export type { Update as TelegramUpdate };
