// MEDIUM (r6: two fixes that do not fit together). swap.mjs now takes the claim's nonce from
// act.evm.checkPub alone, documented as "the wallet's own node, which will include the
// transaction". web/app.mjs, on a network with requireSecondView (mainnet), now builds checkPub from
// a pinned public endpoint (cfg.evm.secondViewRpcUrl, https://eth.llamarpc.com), not from the
// wallet. Neither that endpoint nor the configured RPC sees a transaction the wallet has pending
// through its own (often private) RPC, so the claim gets that transaction's nonce: U-7 of round 3
// is back on mainnet (the claim is refused as an underpriced replacement, then the 25 % bumps replace
// the user's other transaction, which is dropped).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { advance } from "../../src/client/swap.mjs";
import { sellRecord, fabricatedEvmLock, stubPub, capturingWallet, DEFAULT } from "../../audit3/apt/_lib.mjs";

const root = new URL("../..", import.meta.url).pathname;

test("mainnet page: checkPub is a pinned public RPC, and the claim's nonce comes from it alone", async () => {
  const app = readFileSync(`${root}web/app.mjs`, "utf8");
  const cfg = JSON.parse(readFileSync(`${root}web/config/mainnet-ethereum.json`, "utf8"));
  assert.equal(cfg.evm.requireSecondView, true);
  assert.ok(cfg.evm.secondViewRpcUrl && cfg.evm.secondViewRpcUrl !== cfg.evm.rpcUrl);
  assert.match(app, /if \(cfg\.evm\.requireSecondView\) \{[\s\S]*?checkPub = createPublicClient\(\{ chain: evmWallet\.chain, transport: http\(url/, "mainnet: checkPub is built from secondViewRpcUrl, not from the wallet");

  // The user has a payment pending at nonce 5 through the wallet's own RPC; the two public RPCs
  // have not seen it (their pending count is 5), the wallet's node would say 6.
  const rec = sellRecord({ secret: "d4".repeat(32) });
  const lock = fabricatedEvmLock(rec);
  const configured = stubPub(lock);
  configured.getTransactionCount = async () => 5;
  const pinned = stubPub(lock);
  pinned.getTransactionCount = async () => 5;
  const wallet = capturingWallet();
  const m = {
    market: { escrow: "0x" + "ee".repeat(20) }, timing: DEFAULT, minConfirmations: 1, fromBlock: 0, evmPub: configured, iceAll: [], requireSecondView: true,
    iceLock: async () => ({ state: "open", expiryHeight: 999999, expiryFinal: false }), iceStatus: async () => ({ height: 1000, finalizedHeight: 500 }),
    iceLockAny: async () => null, iceStatusAny: async () => null,
  };
  // What app.mjs hands to advance: checkPub always; walletPub (the wallet's own provider) only if it builds one.
  const walletNode = stubPub(lock);
  walletNode.getTransactionCount = async ({ blockTag }) => (blockTag === "pending" ? 6 : 5);
  const evm = { pub: configured, wallet, account: wallet.account, checkPub: pinned, ...(/walletPub/.test(app) ? { walletPub: walletNode } : {}) };
  await advance(m, rec, { evm, persist: () => {} });
  const [claim] = wallet.calls.filter((c) => c.functionName === "claim");
  assert.ok(claim, "the claim was sent");
  assert.equal(claim.nonce, 5, "the claim takes the nonce of the user's pending payment");
});
