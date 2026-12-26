// MEDIUM (merge conflict between apt patch C and client patch 01, resolved the wrong way). Patch C
// said: take the claim's nonce from the independent node and reset a stored nonce that is above the
// account's pending nonce (a gap can never be mined). Client patch 01 (U-7) said: read both views
// and take the HIGHER pending nonce. The merged code takes the higher one, and re-reads it only when
// the stored nonce is BELOW the mined count. So the configured RPC alone still chooses a gapped
// nonce even when the wallet's own node is there and reports the real one: every claim and every
// resend is signed at that nonce and can never be mined, while rec.secretOut is already true (the
// secret is in each signed claim). When the wallet sends through the same RPC (the Node client's
// default) the RPC holds the secret and the claim never lands.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { sellRecord, fabricatedEvmLock, stubPub, capturingWallet, DEFAULT } from "../../audit3/apt/_lib.mjs";

const GAP = 999;
const REAL = 2;

function market(pub) {
  const userRoot = { kind: "htlc", state: "open", assetId: "0".repeat(64), expiryFinal: false, expiryHeight: 999999, createdHeight: 1 };
  const tip = { height: 1000, lowHeight: 1000, finalizedHeight: 500 };
  return {
    market: { escrow: "0x" + "ee".repeat(20) }, timing: DEFAULT, minConfirmations: 1, fromBlock: 0, evmPub: pub, iceAll: [],
    iceLock: async () => userRoot, iceStatus: async () => tip, iceLockAny: async () => userRoot, iceStatusAny: async () => tip,
  };
}

test("the wallet's node reports the real nonce, the RPC a gapped one: every claim is signed at the gap", async () => {
  const rec = sellRecord({ secret: "d4".repeat(32) });
  const lock = fabricatedEvmLock(rec); // the same lock on both views: the cross-check passes
  const rpc = stubPub(lock, { receiptStatus: "reverted" });
  rpc.getTransactionCount = async ({ blockTag }) => (blockTag === "pending" ? GAP : REAL); // a gap in "pending" only
  const walletNode = stubPub(lock, { receiptStatus: "reverted" });
  walletNode.getTransactionCount = async () => REAL; // the truth
  const wallet = capturingWallet();
  const act = { evm: { pub: rpc, wallet, account: wallet.account, checkPub: walletNode }, persist: () => {} };
  const m = market(rpc);

  for (let i = 0; i < 4; i++) await advance(m, rec, act);
  const claims = wallet.calls.filter((c) => c.functionName === "claim");
  assert.ok(claims.length >= 3, `claims sent: ${claims.length}`);
  assert.equal(rec.secretOut, true);
  assert.ok(claims.every((c) => c.nonce === GAP), `nonces signed: ${claims.map((c) => c.nonce).join(", ")} (the wallet's node said ${REAL})`);
});
