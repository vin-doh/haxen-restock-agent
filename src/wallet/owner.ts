// Owner-side actions. These need OWNER_PRIVATE_KEY and are meant to run on the owner's
// machine, not where the agent runs.
import { NATIVE_TOKEN, isAltanaError, signerFromPrivateKey, type Session } from "@altananetwork/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { TOKENS, type Dollar } from "../config.ts";
import type { ProofSigner } from "../fx/textile.ts";
import { makeAltanaClient, restockPermissions } from "./altana.ts";
import { saveSession } from "./session-store.ts";

export function ownerWallet(ownerKey: Hex) {
  const signer = signerFromPrivateKey(ownerKey);
  // Under EIP-7702 the smart-account address is the owner's EOA address.
  return { signer, wallet: { address: privateKeyToAccount(ownerKey).address } };
}

/** Grants the agent a session key: allowlisted calls only, daily caps, expiry. Writes the key to .env and the session to disk. */
export async function grantAgentSession(p: {
  ownerKey: Hex;
  attributionCode: string;
  usdtPerDay: bigint;
  ghsPerDay: bigint;
  /** Only for naira suppliers via Textile. Leave out to keep Textile off the allowlist. */
  cngnPerDay?: bigint;
  /** The dollar token the agent spends and pays fees in. */
  dollar?: Dollar;
  days: number;
  sessionPath: string;
  envPath?: string;
  log?: (s: string) => void;
}): Promise<Session> {
  const log = p.log ?? (() => {});
  const client = makeAltanaClient(p.attributionCode);
  const { signer, wallet } = ownerWallet(p.ownerKey);
  const sessionKey = generatePrivateKey();
  // Write the key before granting: if the process dies mid-grant, the key isn't lost.
  setEnvVar(p.envPath ?? ".env", "SESSION_PRIVATE_KEY", sessionKey);
  const grant = () =>
    client.grantSession({
      wallet,
      signer,
      permissions: restockPermissions({ usdtPerDay: p.usdtPerDay, ghsPerDay: p.ghsPerDay, cngnPerDay: p.cngnPerDay, dollar: p.dollar }),
      expiry: Math.floor(Date.now() / 1000) + p.days * 24 * 3600,
      sessionSigner: signerFromPrivateKey(sessionKey),
      // The session may pay relay fees only in the dollar token, out of its daily dollar cap.
      feeToken: TOKENS[p.dollar ?? "USDT"].address,
      onStatus: (s) => log(`grant: ${s}`),
    });
  let result: Awaited<ReturnType<typeof grant>>;
  try {
    result = await grant();
  } catch (e) {
    if (!(isAltanaError(e) && e.code === "wallet_unknown_to_relay")) throw e;
    // First use: the relay has no record of this wallet yet. Register it (Altana's createWallet:
    // the owner key signs the wallet's setup off-chain; nothing is sent onchain), then grant once more.
    log("wallet: not yet known to Altana's relay; registering it (off-chain, no fee)");
    const created = await client.createWallet({ signer });
    if (created.address.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new Error(`Altana registered ${created.address}, expected the owner's address ${wallet.address}; stopping`);
    }
    log(`wallet: registered ${created.address}`);
    result = await grant();
  }
  if (result.status !== "granted") throw new Error(`Session grant did not confirm (status ${result.status})`);
  saveSession(p.sessionPath, result);
  log(`Session granted in ${result.transactionHash ?? "(bundled)"}; key saved to .env, session to ${p.sessionPath}`);
  return result;
}

export async function revokeAgentSession(p: { ownerKey: Hex; attributionCode: string; session: Session; dollar?: Dollar }) {
  const client = makeAltanaClient(p.attributionCode);
  const { signer, wallet } = ownerWallet(p.ownerKey);
  // The owner pays the revoke: in the dollar token if held, otherwise in CELO.
  return client.revokeSession({ wallet, signer, session: p.session, feeToken: [TOKENS[p.dollar ?? "USDT"].address, NATIVE_TOKEN] });
}

/**
 * Signs Textile's "Taker Control" proof with the owner key. The proof lets Textile quote for the
 * wallet for ~12h. It cannot move funds: only the session-capped wallet can send the swap.
 */
export function ownerProofSigner(ownerKey: Hex): ProofSigner {
  const account = privateKeyToAccount(ownerKey);
  return (typed) => account.signTypedData(typed);
}

/** Sets KEY=value in an env file without printing it. */
export function setEnvVar(path: string, key: string, value: string): void {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : [];
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (i >= 0) lines[i] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  writeFileSync(path, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
}
