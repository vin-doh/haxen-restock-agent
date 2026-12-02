import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { AltanaAgentWallet, WalletBlockedError } from "../src/wallet/altana.ts";

const session = { walletAddress: "0xa97a7C6c3ec143986E739805b5875a1FB0a97909", expiry: Math.floor(Date.now() / 1000) + 3600 } as any;
const calls = [{ to: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" as const, data: "0x" as Hex }];

function wallet(hasKey: () => Promise<boolean>) {
  const sent: unknown[] = [];
  const client = { execute: async (x: unknown) => (sent.push(x), { status: "CONFIRMED", transactionHash: `0x${"cd".repeat(32)}` }) } as any;
  return { sent, w: new AltanaAgentWallet(session, client, {} as any, "USDC", hasKey) };
}

test("a revoked session key stops the agent before anything is sent, as a block (never retried on its own)", async () => {
  const { sent, w } = wallet(async () => false);
  await assert.rejects(w.execute(calls, "swap"), (e: WalletBlockedError) => e instanceof WalletBlockedError && e.code === "session_revoked" && /nothing was sent/.test(e.message));
  assert.equal(sent.length, 0);
});

test("if the key can't be checked, nothing is sent either", async () => {
  const { sent, w } = wallet(async () => { throw new Error("RPC timeout"); });
  await assert.rejects(w.execute(calls, "swap"), (e: WalletBlockedError) => e instanceof WalletBlockedError && e.code === "key_check_failed");
  assert.equal(sent.length, 0);
});

test("with the key in place, the call goes through", async () => {
  const { sent, w } = wallet(async () => true);
  assert.equal((await w.execute(calls, "swap")).txHash, `0x${"cd".repeat(32)}`);
  assert.equal(sent.length, 1);
});
