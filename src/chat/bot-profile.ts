// What a pharmacist sees when they first open the bot, before they type anything.
// Set once with `npm run agent -- telegram:setup`. Telegram shows the description on the empty
// chat screen ("What can this bot do?"), even while the agent isn't running.
import type { TelegramClient } from "../approval/telegram.ts";

/** Shown on the empty chat, above the Start button. Telegram's limit: 512 characters. */
export const BOT_DESCRIPTION = [
  "Your pharmacy's restock assistant.",
  "",
  "When stock runs low, I send you the order and the price. Tap ✅ Pay and your supplier is paid in cedis. That's all.",
  "",
  "Need something else? Just type it or say it, e.g. \"8 ORS and 5 paracetamol\".",
].join("\n");

/** On the bot's profile and in shared links. Telegram's limit: 120 characters. */
export const BOT_SHORT_DESCRIPTION = "Restock your pharmacy with one tap. Your supplier is paid in cedis.";

/** The "/" menu next to the message box. */
export const BOT_COMMANDS = [
  { command: "restock", description: "What's running low today" },
  { command: "help", description: "How to order, and what I can order" },
];

export async function setBotProfile(tg: TelegramClient): Promise<void> {
  if (BOT_DESCRIPTION.length > 512 || BOT_SHORT_DESCRIPTION.length > 120) throw new Error("Bot texts are over Telegram's length limits");
  await tg.call("setMyDescription", { description: BOT_DESCRIPTION });
  await tg.call("setMyShortDescription", { short_description: BOT_SHORT_DESCRIPTION });
  await tg.call("setMyCommands", { commands: BOT_COMMANDS });
}
