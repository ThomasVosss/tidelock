// Sale, Ethereum claim. The claim's nonce is the configured RPC's pending transaction count for the
// user's address (m.evmPub, cfg.evm.rpcUrl), not the wallet's. A transaction the user already has
// pending through the wallet's own node (a private or MEV-protected RPC, or one not yet propagated)
// is invisible there, so the claim is given the same nonce. The first try is refused as an
// underpriced replacement; the page then raises the fee 25 % and the claim *replaces* the user's
// other transaction, which is silently dropped (here a 0.5 ETH payment to someone else; it could be
// the lock of another swap).
//
// Run: node --test audit3/client/poc-claim-replaces-pending-tx.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { readEvmLock } from "../../src/evm.mjs";
import { pageStore, sellAtClaim, sends, sleep } from "./_lib.mjs";

async function step(evm, m, rec, act) {
  // Lets one tick of the page run; mines once the wallet accepted a claim.
  const before = rec.claimTx;
  let settled = false;
  const p = advance(m, rec, act).finally(() => (settled = true));
  for (let i = 0; i < 500 && !settled && rec.claimTx === before; i++) await sleep(10);
  if (!settled) await evm.provider.request({ method: "evm_mine", params: [] });
  return p;
}

test("the claim takes the nonce of the user's other pending transaction and replaces it", { timeout: 120_000 }, async () => {
  const s = await sellAtClaim();
  const { evm, rec, escrow, user, other } = s;
  // The configured RPC has not seen the wallet's pending transaction.
  const rpcHook = async (args, provider) => {
    if (args.method === "eth_getTransactionCount" && args.params[1] === "pending") return provider.request({ method: "eth_getTransactionCount", params: [args.params[0], "latest"] });
    return undefined;
  };
  const c = s.mkClients({ rpcHook });
  const m = s.market(c.evmPub);
  const store = pageStore();

  await evm.provider.request({ method: "evm_setAutomine", params: [false] });
  const balanceBefore = BigInt(await evm.provider.request({ method: "eth_getBalance", params: [other, "latest"] }));
  const payment = await evm.provider.request({ method: "eth_sendTransaction", params: [{ from: user, to: other, value: `0x${(5n * 10n ** 17n).toString(16)}` }] });
  const paymentNonce = Number((await evm.provider.request({ method: "eth_getTransactionByHash", params: [payment] })).nonce);

  const act = { ...c.act, persist: store.persist };
  await step(evm, m, rec, act);
  const first = rec.next;
  if (rec.state !== "claimed") await step(evm, m, rec, act);
  const claims = sends(c.walletLog);
  assert.ok(claims.every((t) => Number(t.nonce) === paymentNonce), "every claim was given the nonce of the pending payment");
  assert.equal((await readEvmLock(c.evmPub, escrow.address, `0x${rec.resolverLock}`)).state, 2, "the claim was mined");
  for (let i = 0; i < 3; i++) await evm.provider.request({ method: "evm_mine", params: [] });
  const tx = await evm.provider.request({ method: "eth_getTransactionByHash", params: [payment] });
  assert.equal(tx, null, "the user's pending payment was replaced and dropped");
  const balanceAfter = BigInt(await evm.provider.request({ method: "eth_getBalance", params: [other, "latest"] }));
  assert.equal(balanceAfter, balanceBefore, "the payee never received the 0.5 ETH");
  console.log(`claims sent: ${claims.length} (nonce ${paymentNonce}); first try: ${first.slice(0, 90)}`);
});
