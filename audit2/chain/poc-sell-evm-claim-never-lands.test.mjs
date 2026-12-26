// HIGH (C2-3) — SELL: once the EVM claim is broadcast, the secret is public, but nothing makes the
// claim land before the token lock's expiry. src/client/swap.mjs advanceSell sends the claim once
// with the wallet's default fees (viem: 1.2 x the latest base fee + tip), and "resends" it after
// 120 s with writeContract again: a NEW transaction, with the next free nonce, through the SAME
// wallet RPC. It never replaces the first one (same nonce, higher fee) and never broadcasts anywhere
// else (act.evm.checkPub, the wallet's second node, is only read).
//
// (a) Fee rise. The base fee goes above the first claim's maxFeePerGas and stays there. The resend
//     gets nonce n+1 and waits behind the stuck claim, whatever its own fee. A resolver that watches
//     the mempool reads the secret from the pending claim and claims the ROOT at once (IceRoot
//     finality makes that final in minutes); at the expiry it refunds its tokens. The user's claim,
//     mined when fees fall, reverts.
// (b) A wallet RPC that swallows transactions (a compromised or eclipsed provider, the "mempool view"
//     of the user). It answers with the hash and never forwards. Every resend goes to it again. The
//     secret reaches the RPC's operator only; the resolver (or that operator) claims the ROOT.
//
// In both, the user ends with neither the ROOT nor the tokens. Run:
//   node --test audit2/chain/poc-sell-evm-claim-never-lands.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, custom, decodeFunctionData, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { evmSetup, FakeRelay, fakePool, iceLock, market, swapRecord, NATIVE, RESOLVER, USER, RESOLVER_ICE, USER_ICE } from "../../audit/resolver-vs-user/helpers.mjs";
import { hardhatKey } from "../../test/helpers/resolver-harness.mjs";
import { advance } from "../../src/client/swap.mjs";
import { ESCROW_ABI, readEvmLock } from "../../src/evm.mjs";

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset * 1000;
const clock = () => Math.floor(Date.now() / 1000);
const GWEI = 10n ** 9n;

async function sellSwap({ transport }) {
  const s = await evmSetup();
  const { evm, A, escrow } = s;
  const rpc = (method, params = []) => evm.provider.request({ method, params });
  // Keep the EVM clock on the test clock.
  const mineAt = async (baseFee) => {
    if (baseFee != null) await rpc("hardhat_setNextBlockBaseFeePerGas", [`0x${baseFee.toString(16)}`]);
    const latest = Number((await evm.pub.getBlock()).timestamp);
    await rpc("evm_setNextBlockTimestamp", [`0x${Math.max(latest + 1, clock()).toString(16)}`]);
    await rpc("evm_mine", []);
  };
  const amount = 10n ** 16n;
  const { rec, quote } = swapRecord({ side: "sell", token: NATIVE, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER], tokenAmount: amount });
  const relay = new FakeRelay("r1", { tip: { height: 1000, finalizedHeight: 998, timestampMs: Date.now() } });
  const mine = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), expiryHeight: 1000 + 3600, createdHeight: 990 });
  relay.locks[mine.lockId] = mine;
  Object.assign(rec, { quote, userLock: mine.lockId, state: "user_locked" });
  const expiry = clock() + 3 * 3600;
  await escrow.as(RESOLVER).write("lock", [NATIVE, A[USER], amount, `0x${rec.request.hashLock}`, BigInt(expiry)], amount);
  await mineAt();
  await mineAt();
  // The client's view: an honest node; receipts are waited for 2 s per call (a page that polls).
  const pub = { ...evm.pub, waitForTransactionReceipt: (a) => evm.pub.waitForTransactionReceipt({ ...a, timeout: 2000 }) };
  const m = market({ pool: fakePool(), evmPub: pub, escrow: escrow.address, relays: [relay] });
  const account = privateKeyToAccount(hardhatKey(USER));
  const wallet0 = createWalletClient({ chain: evm.pub.chain, account, transport: transport(evm.provider) });
  const walletErrors = [];
  const wallet = { ...wallet0, writeContract: async (a) => { try { return await wallet0.writeContract(a); } catch (e) { walletErrors.push(e.message); throw e; } } };
  const act = { evm: { wallet, account } };
  const step = async () => { try { await advance(m, rec, act); } catch (e) { rec.lastError = e.message; } };
  return { ...s, walletErrors, rpc, mineAt, rec, relay, mine, m, act, step, expiry, amount };
}

test("HIGH (a): SELL — a fee rise keeps the claim out; the resend queues behind it; the resolver takes both sides", { timeout: 120_000 }, async () => {
  const x = await sellSwap({ transport: (p) => custom(p) });
  const { evm, A, escrow, rpc, mineAt, rec, relay, mine, step, expiry } = x;
  await rpc("evm_setAutomine", [false]);
  await step(); // checks pass, the claim is broadcast
  assert.equal(rec.secretOut, true);
  const tx1 = await evm.pub.getTransaction({ hash: rec.claimTx });
  console.log(`  claim 1: nonce ${tx1.nonce}, maxFeePerGas ${Number(tx1.maxFeePerGas) / 1e9} gwei`);

  // The resolver reads the secret in the mempool and claims the ROOT on IceRoot.
  const { args } = decodeFunctionData({ abi: ESCROW_ABI, data: tx1.input });
  relay.locks[mine.lockId] = { ...mine, state: "claimed", secret: args[1].slice(2), closedHeight: 1001 };

  // The base fee is 40 gwei from here until the expiry. The client "resends" every 130 s for 10 min.
  const errors = [];
  for (let i = 0; i < 5; i++) {
    offset += 130;
    await mineAt(40n * GWEI);
    const before = x.walletErrors.length;
    await step();
    if (x.walletErrors.length > before) errors.push(x.walletErrors.at(-1));
  }
  // Each resend is a fresh writeContract: the same nonce with the default tip (refused as an
  // underpriced replacement: the tip must rise by 10 %), or, on a node that counts pending
  // transactions, the next nonce (queued behind the stuck claim). Neither can land.
  const resent = rec.claimTx && rec.claimTx !== tx1.hash ? await evm.pub.getTransaction({ hash: rec.claimTx }) : null;
  console.log(`  resends: ${errors.length} refused (${errors[0]?.match(/Replacement transaction underpriced[^.]*\.[^.]*/)?.[0]})${resent ? `, one queued with nonce ${resent.nonce}` : ""}; the client now tracks ${rec.claimTx ?? "no claim"}`);
  assert.ok(errors.every((e) => /underpriced/i.test(e)) && errors.length === 5 || (resent && resent.nonce > tx1.nonce), "no resend can replace the stuck claim");
  assert.equal((await readEvmLock(evm.pub, escrow.address, `0x${rec.resolverLock}`)).state, 1, "no claim is in a block");
  assert.equal((await evm.pub.getTransaction({ hash: tx1.hash })).blockNumber, null, "the first claim is still pending");

  // At the expiry the resolver refunds its tokens with a fee that fits.
  offset = expiry - Math.floor(realNow() / 1000) + 5;
  await mineAt(40n * GWEI);
  const refund = await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "refund", args: [`0x${rec.resolverLock}`], maxFeePerGas: 100n * GWEI, maxPriorityFeePerGas: 2n * GWEI });
  await mineAt(40n * GWEI);
  assert.equal((await evm.pub.getTransactionReceipt({ hash: refund })).status, "success");
  // Fees fall; the user's claims are mined now, and revert.
  await mineAt(1n * GWEI);
  await mineAt(1n * GWEI);
  const r1 = await evm.pub.getTransactionReceipt({ hash: tx1.hash });
  assert.equal(r1.status, "reverted", "the first claim, mined after the expiry, reverted");
  assert.equal((await readEvmLock(evm.pub, escrow.address, `0x${rec.resolverLock}`)).state, 3, "the tokens went back to the resolver");
  assert.equal(relay.locks[mine.lockId].state, "claimed", "and the resolver has the user's ROOT");
  console.log("  user lost the ROOT and got no tokens");
});

test("HIGH (b): SELL — a wallet RPC that swallows the claim gets the secret; every resend goes to it", { timeout: 120_000 }, async () => {
  const swallowed = [];
  const transport = (p) => custom({
    async request({ method, params }) {
      if (method === "eth_sendRawTransaction") {
        swallowed.push(params[0]);
        return keccak256(params[0]); // the hash a real node would answer, and nothing else
      }
      return p.request({ method, params });
    },
  });
  const x = await sellSwap({ transport });
  const { evm, escrow, mineAt, rec, relay, mine, step, expiry } = x;
  await step();
  assert.equal(rec.secretOut, true);
  for (let i = 0; i < 6; i++) {
    offset += 130;
    await mineAt();
    await step();
  }
  console.log(`  ${swallowed.length} claims handed to the wallet RPC, all swallowed; the client says: ${rec.state}: ${(rec.lastError ?? rec.next).split("\n")[0].slice(0, 90)}`);
  assert.ok(swallowed.length >= 4, "the client resent, always through the same RPC");
  // The RPC's operator decodes the secret (it is the claim's calldata) and the resolver claims the ROOT.
  const { parseTransaction } = await import("viem");
  const { args } = decodeFunctionData({ abi: ESCROW_ABI, data: parseTransaction(swallowed[0]).data });
  relay.locks[mine.lockId] = { ...mine, state: "claimed", secret: args[1].slice(2), closedHeight: 1001 };
  offset = expiry - Math.floor(realNow() / 1000) + 5;
  await mineAt();
  await escrow.as(RESOLVER).write("refund", [`0x${rec.resolverLock}`]);
  assert.equal((await readEvmLock(evm.pub, escrow.address, `0x${rec.resolverLock}`)).state, 3, "the resolver refunded its tokens");
  await step();
  console.log(`  after the expiry the client says: ${rec.state}: ${rec.next}`);
  assert.equal(relay.locks[mine.lockId].state, "claimed", "and has the user's ROOT");
});
