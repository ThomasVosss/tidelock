// HIGH: the SELL lock recovery ("we stopped between deciding to lock and learning the hash: never
// lock again blindly") decides from mined logs only. A lock transaction that was broadcast but is
// not mined yet is invisible there, so the next tick sets lockTx = null and the tick after that
// locks the tokens a second time. Both locks carry the user's hash lock and pay the user, so one
// secret opens both; the resolver can claim the single ROOT lock once. Net loss: one tokenAmount.
//
// Triggers: any error from writeContract after the node accepted the transaction (an RPC that times
// out or a load balancer that drops the answer, both common), or a crash/restart within a block or
// two of sending (the state file then says lockTx: "pending"). Ethereum blocks take 12 s, the
// resolver ticks every 4 s: the window is the normal case, not a corner case.
//
// src/resolver/bot.mjs handleSell(): `e.lockTx = "pending"; save(); await writeContract(...)` and
// the recovery branch `if (e.lockTx === "pending" && !e.myLock) { ...getContractEvents... else e.lockTx = null }`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, sleep, logged } from "../../test/helpers/resolver-harness.mjs";

test("a lock whose send returned an error is made again while the first is still pending", async () => {
  const env = await setup();
  try {
    const tick = async () => { await env.resolver.tick(); await sleep(50); };
    const userIce = await iceAddress("77".repeat(32));
    const userIdx = 7;
    const userEvm = env.evm.accounts[userIdx];
    const { secret, hashLock } = newSecret();
    const rootAmount = 10_000n * ROOT;
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    const h = env.ice.state.height;
    const userLock = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    await env.take(r.boardSecret, r.request, q, userLock);
    await sleep(300);

    // Ethereum is slow to mine (a real chain), and the RPC loses the answer to the first send.
    await env.evm.automine(false);
    let lost = 0;
    env.evm.rpc.hook = async (method, params, forward) => {
      if (method === "eth_sendRawTransaction" && lost === 0) {
        lost++;
        await forward(method, params); // the node has it
        throw Object.assign(new Error("upstream request timed out"), { code: -32000 });
      }
      return forward(method, params);
    };
    await tick(); // sends lock #1, sees an error: lockTx stays "pending"
    assert.equal(env.resolver.state[r.request.id].lockTx, "pending");
    await tick(); // recovery: no Locked log yet (lock #1 is in the mempool) -> lockTx = null
    assert.equal(env.resolver.state[r.request.id].lockTx, null, "the recovery concluded that nothing went out");
    await env.evm.mine(1); // lock #1 is mined
    await env.evm.automine(true);
    await tick(); // locks again
    await tick();

    const locks = await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm });
    assert.equal(locks.length, 2, "two token locks for one swap");
    for (const l of locks) assert.equal(l.hashLock, `0x${hashLock}`);

    // One secret opens both.
    const before = await env.evm.balance(userEvm);
    for (const l of locks) await env.evm.escrow.as(userIdx).write("claim", [l.lockId, `0x${secret}`]);
    const gained = (await env.evm.balance(userEvm)) - before;
    assert.ok(gained > BigInt(q.tokenAmount) * 19n / 10n, `the user received ~2x the quote (${gained} vs ${q.tokenAmount})`);
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(env.ice.state.locks.get(userLock).state, "claimed", "the resolver gets the ROOT once");
    console.log(`paid ${gained} wei (quote ${q.tokenAmount}) for one ROOT lock of ${rootAmount / ROOT} ROOT`);
  } finally {
    env.evm.rpc.hook = null;
    await env.close();
  }
});
