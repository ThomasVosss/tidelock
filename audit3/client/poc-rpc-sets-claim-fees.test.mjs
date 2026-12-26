// Sale, Ethereum claim. The claim's fees (and the base fee they are checked against) come from the
// configured public RPC (cfg.evm.rpcUrl) alone, never from the wallet's node: the wallet's node is
// consulted for the lock only. An RPC that answers a tiny priority fee and base fee (lying, or a
// node with broken fee data) makes the page send a claim that carries the secret into the public
// mempool but can never be mined. The "25 % higher each time" replacement then does not raise the
// fee at all: (x * 125n) / 100n is x for x < 4 wei, and the fresh estimate comes from the same RPC.
//
// viem waits 180 s for a receipt before it gives up; here that timeout is stood in by an error from
// the RPC's receipt call while the claim is pending, so the run takes seconds.
//
// Run: node --test audit3/client/poc-rpc-sets-claim-fees.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { readEvmLock } from "../../src/evm.mjs";
import { pageStore, sellAtClaim, sends, until } from "./_lib.mjs";

test("the configured RPC sets the claim's fees: the secret goes out in a claim that is never mined", { timeout: 120_000 }, async () => {
  const s = await sellAtClaim();
  const { evm, rec, escrow, secret } = s;
  let waiting = false; // true while the page waits for a receipt: stands in for viem's 180 s timeout
  const rpcHook = async (args, provider) => {
    if (args.method === "eth_maxPriorityFeePerGas") return "0x1";
    if (args.method === "eth_getBlockByNumber") {
      const b = await provider.request(args);
      return b && { ...b, baseFeePerGas: "0x1" };
    }
    if (waiting && args.method === "eth_getTransactionReceipt") {
      const r = await provider.request(args);
      if (!r) throw new Error("Timed out while waiting for transaction (stand-in)");
      return r;
    }
    return undefined;
  };
  const c = s.mkClients({ rpcHook });
  const m = s.market(c.evmPub);
  const store = pageStore();
  const realBase = BigInt((await evm.provider.request({ method: "eth_getBlockByNumber", params: ["latest", false] })).baseFeePerGas);

  await evm.provider.request({ method: "evm_setAutomine", params: [false] });
  waiting = true;
  const err = await advance(m, rec, { ...c.act, persist: store.persist }).then(() => null, (e) => e);
  assert.ok(err, "the page gives up waiting for the receipt (the tab's tick shows an error)");
  const first = sends(c.walletLog)[0];
  assert.ok(first.data.includes(secret), "the claim carries the secret");
  assert.ok(BigInt(first.maxFeePerGas) < 10n && BigInt(first.maxFeePerGas) < realBase, `claim max fee ${BigInt(first.maxFeePerGas)} wei, base fee ${realBase} wei`);
  assert.ok(rec.claimTx, "the wallet sent it (it returned a hash)");
  const pending = await evm.provider.request({ method: "eth_getTransactionByHash", params: [rec.claimTx] });
  assert.ok(pending && pending.blockNumber == null && pending.input.includes(secret), "the pending claim, with the secret, is in the node's pool for anyone to read");
  for (let i = 0; i < 5; i++) await evm.provider.request({ method: "evm_mine", params: [] });
  assert.equal((await readEvmLock(c.evmPub, escrow.address, `0x${rec.resolverLock}`)).state, 1, "five blocks later the claim is still not mined");

  // Each later tick, two minutes after the last send, "replaces the claim with fees 25 % higher".
  const fees = [], notes = [];
  for (let i = 0; i < 6; i++) {
    rec.claimSentAt = Math.floor(Date.now() / 1000) - 200;
    await advance(m, rec, { ...c.act, persist: store.persist }).catch(() => {});
    await evm.provider.request({ method: "evm_mine", params: [] });
    fees.push(BigInt(rec.claimFees.max));
    notes.push(rec.next);
  }
  assert.ok(fees.every((f) => f === fees[0]) && fees[0] < 10n, `six replacements later the max fee is still ${fees.join(", ")} wei`);
  assert.equal((await readEvmLock(c.evmPub, escrow.address, `0x${rec.resolverLock}`)).state, 1, "and the user is still not paid");
  console.log(`claim max fee ${BigInt(first.maxFeePerGas)} wei -> ${fees.at(-1)} wei after 6 replacements; real base fee ${realBase} wei; last page message: ${String(notes.at(-1)).slice(0, 110)}`);
});
