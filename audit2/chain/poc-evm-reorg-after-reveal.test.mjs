// MEDIUM (C2-4) — both parties move money on an Ethereum lock after N confirmations, not after the
// lock's block is FINAL. A reorganisation that reaches the lock's block removes the lock but not
// what the other party already did on IceRoot (an IceRoot claim or lock, final in minutes). The
// party that made the orphaned lock replaces its transaction in the new branch (same nonce, higher
// fee) so the lock is never re-included.
//
// (a) SELL, the user loses. The client reveals after minConfirmations (default 3; the Sepolia web
//     config 3, mainnet 12). The resolver reads secretOf at "latest" and claims the ROOT. A reorg of
//     minConfirmations + 1 blocks (lock block .. claim block) removes the lock and the claim; the
//     resolver mines a self-transfer at its lock's nonce. The user has no tokens and no ROOT.
// (b) BUY, the resolver loses. The bot locks ROOT after 12 confirmations of the user's token lock.
//     The user waits for a reorg that reaches its lock block (12 deep or more), replaces its lock
//     transaction, and claims the ROOT. The bot had already marked the swap done.
//
// Ethereum finalizes after 2 epochs (64 to 95 blocks, about 13 to 19 minutes); a reorg below the
// finalized checkpoint needs a third of the stake slashed. 3 or 12 blocks are not that bound.
//
// Run: node --test audit2/chain/poc-evm-reorg-after-reveal.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, custom } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { evmSetup, FakeRelay, fakePool, iceLock, market, swapRecord, NATIVE, RESOLVER, USER, RESOLVER_ICE, USER_ICE } from "../../audit/resolver-vs-user/helpers.mjs";
import { setup, startEvm, newSecret, users, ROOT, sleep, hardhatKey } from "../../test/helpers/resolver-harness.mjs";
import { advance } from "../../src/client/swap.mjs";
import { evmClients, evmLock, evmNow, readEvmLock, revealedSecret } from "../../src/evm.mjs";

test("MEDIUM (a): SELL — a reorg of minConfirmations + 1 blocks takes the tokens back after the secret is used", { timeout: 120_000 }, async () => {
  const { evm, A, escrow } = await evmSetup();
  const rpc = (method, params = []) => evm.provider.request({ method, params });
  const amount = 10n ** 16n;
  const { rec, quote } = swapRecord({ side: "sell", token: NATIVE, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER], tokenAmount: amount });
  const relay = new FakeRelay("r1", { tip: { height: 1000, finalizedHeight: 998, timestampMs: Date.now() } });
  const mine = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), expiryHeight: 4600, createdHeight: 990 });
  relay.locks[mine.lockId] = mine;
  Object.assign(rec, { quote, userLock: mine.lockId, state: "user_locked" });
  const m = market({ pool: fakePool(), evmPub: evm.pub, escrow: escrow.address, relays: [relay], minConfirmations: 3 });
  const account = privateKeyToAccount(hardhatKey(USER));
  const act = { evm: { wallet: createWalletClient({ chain: evm.pub.chain, account, transport: custom(evm.provider) }), account } };

  const fork = await rpc("evm_snapshot");
  const resolverNonce = await evm.pub.getTransactionCount({ address: A[RESOLVER] });
  const expiry = Math.floor(Date.now() / 1000) + 3 * 3600;
  const lockRcpt = await escrow.as(RESOLVER).write("lock", [NATIVE, A[USER], amount, `0x${rec.request.hashLock}`, BigInt(expiry)], amount);
  await rpc("hardhat_mine", ["0x2"]); // 3 confirmations
  await advance(m, rec, act);
  assert.equal(rec.state, "claimed", "the user claimed after 3 confirmations");
  const claimBlock = (await evm.pub.getTransactionReceipt({ hash: rec.claimTx })).blockNumber;
  // The resolver's bot reads the secret at the head and claims the ROOT on IceRoot.
  const secret = await revealedSecret(evm.pub, escrow.address, `0x${rec.resolverLock}`);
  relay.locks[mine.lockId] = { ...mine, state: "claimed", secret: secret.slice(2), closedHeight: 1001 };
  console.log(`  lock in block ${lockRcpt.blockNumber}, claim in block ${claimBlock}: a reorg of ${claimBlock - lockRcpt.blockNumber + 1n} blocks removes both`);

  // The reorg: the branch from before the lock wins. The resolver's lock nonce is used by a
  // self-transfer in the new branch, so its old lock transaction can never be included again.
  await rpc("evm_revert", [fork]);
  await evm.wallet(RESOLVER).sendTransaction({ to: A[RESOLVER], value: 0n, nonce: resolverNonce });
  await rpc("hardhat_mine", ["0x20"]);
  assert.equal(await readEvmLock(evm.pub, escrow.address, `0x${rec.resolverLock}`), null, "the resolver's token lock no longer exists");
  await advance(m, rec, act);
  assert.equal(relay.locks[mine.lockId].state, "claimed", "the user's ROOT went to the resolver");
  console.log(`  the client now says: ${rec.state}: ${rec.next}`);
});

test("MEDIUM (b): BUY — a reorg of 12 blocks takes the user's token lock away after the resolver locked ROOT", { timeout: 120_000 }, async () => {
  const evmNode = await startEvm();
  const E = await setup({ evm: evmNode, config: { evm: { chainId: 31337, rpcUrl: evmNode.url, escrow: evmNode.escrow.address, fromBlock: 0, minConfirmations: 12 } } });
  try {
    const [u] = await users(E, 1, 9);
    const { secret, hashLock } = newSecret();
    const buy = await E.request({ side: "buy", rootAmount: 100n * ROOT, userIce: u.ice, userEvm: u.evm, hashLock });
    const q = await E.waitQuote(buy.request.id);
    const user = evmClients({ chainId: 31337, rpcUrl: E.evm.url, privateKey: hardhatKey(u.evmIndex) });
    const fork = await E.evm.snapshot();
    const userNonce = await E.evm.pub.getTransactionCount({ address: u.evm });
    const { lockId } = await evmLock(user, E.evm.escrow.address, { token: q.token, recipient: E.resolverEvm, amount: BigInt(q.tokenAmount), hashLock: `0x${hashLock}`, expiry: (await evmNow(E.evm.pub)) + 8 * 3600 });
    await E.take(buy.boardSecret, buy.request, q, lockId.slice(2));
    await E.evm.mine(10);
    await sleep(1200); // the bot's client caches the block number for its polling interval (1 s)
    for (let i = 0; i < 3; i++) { await E.resolver.tick(); await sleep(100); }
    assert.equal(E.ice.state.submitted.filter((t) => t.kind === "htlc-lock").length, 0, "11 confirmations: the resolver waits");
    await E.evm.mine(1);
    await sleep(1200);
    for (let i = 0; i < 3; i++) { await E.resolver.tick(); await sleep(100); }
    const rootLock = E.ice.state.submitted.find((t) => t.kind === "htlc-lock" && t.operation.hashLock === hashLock);
    assert.ok(rootLock, "12 confirmations: the resolver locked the ROOT");

    // The reorg reaches the user's lock block; the user replaces its lock transaction.
    await E.evm.revert(fork);
    await user.wallet.sendTransaction({ to: u.evm, value: 0n, nonce: userNonce });
    await E.evm.mine(40);
    await sleep(1200);
    E.ice.mine(3);
    E.ice.claimDirect(rootLock.id, secret);
    for (let i = 0; i < 4; i++) { await E.resolver.tick(); await sleep(100); }
    assert.equal(await readEvmLock(E.evm.pub, E.evm.escrow.address, lockId), null, "the user's token lock is gone");
    assert.equal(E.ice.state.locks.get(rootLock.id).state, "claimed", "and the user has the ROOT");
    const st = Object.values(E.resolver.state).find((x) => x.request.hashLock === hashLock);
    console.log(`  resolver state: done=${st.done}, claimTx=${st.claimTx}; it lost 100 ROOT`);
    assert.equal(st.done, true, "the bot considers the swap finished and never looks again");
  } finally {
    await E.close();
  }
});
