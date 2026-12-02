// What a pharmacist sees when they first open the bot, before they type anything.
// Set once with `npm run agent -- telegram:setup`. Telegram shows the description on the empty
// chat screen ("What can this bot do?"), even while the agent isn't running.
import type { TelegramClient } from "../approval/telegram.ts";

/** Shown on the empty chat, above the Start button. Telegram's limit: 512 characters. */
export const BOT_DESCRIPTION = [
  "I order stock for your pharmacy and pay your supplier in cedis.",
  "",
  "Tap Start, then tell me what you need, typed or as a voice note:",
  "• \"order 8 ORS and 5 paracetamol\"",
  "• \"restock\" to see what's running low",
  "",
  "I reply with the priced order. Nothing is paid until you tap ✅ Pay.",
  "Only the pharmacy owner's Telegram account can order.",
].join("\n");

/** On the bot's profile and in shared links. Telegram's limit: 120 characters. */
export const BOT_SHORT_DESCRIPTION = "Order pharmacy stock by message or voice note. Tap Pay and your supplier gets paid in cedis.";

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
