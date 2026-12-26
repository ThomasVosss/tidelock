// HIGH. The first IceRoot relay in `ice.relays` is a single point of failure for the resolver's
// claims and refunds. R-2 / F-1 made the claim path read locks and the tip from "any relay that
// answers", but the transaction itself is still built only from apis[0]: `ice.account()` (the nonce)
// and `ice.buildContext()` (configuration and fees) in handleSell / handleBuy (src/resolver/bot.mjs,
// the claim, resend and refund branches). When relay 0 is down or hangs, no claim is ever signed,
// although relay 1 is healthy and the secret is known. The review of round two took the SECOND relay
// down (audit2/bypass/poc-one-relay-blocks-resolver-claim.test.mjs), which is why this was missed.
//
// Steps: two relays (relay 0 a proxy in front of the honest node, relay 1 the honest node). A sale
// runs up to the resolver's token lock; the user claims the tokens (the secret is public); relay 0
// goes down (503) or hangs. Hours of ticks: the resolver knows the secret and never claims. The user
// refunds its ROOT after expiry and keeps both sides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startFakeIce, ROOT, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS, logs } from "../../test/helpers/resolver-harness.mjs";
import { iceProxy, sellToResolverLock, ticks, say } from "./_lib.mjs";

for (const mode of ["down", "hang"]) {
  test(`SELL: relay 0 ${mode} after the user's claim -> the resolver never claims the ROOT although relay 1 is healthy`, { timeout: 600_000 }, async () => {
    const ice = await startFakeIce();
    const relay0 = await iceProxy(ice.url);
    const env = await setup({ ice, config: { ice: { relays: [relay0.url, ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
    try {
      const s = await sellToResolverLock(env);
      assert.ok(s.tokLock, "the resolver locked tokens while both relays were up");
      await env.evm.escrow.as(s.userIdx).write("claim", [s.tokLock.lockId, `0x${s.secret}`]);

      relay0.mode = mode;
      const rootBefore = ice.balance(env.resolverIce);
      const t0 = Date.now();
      const hours = mode === "hang" ? 3 : 6;
      for (let hour = 0; hour < hours; hour++) {
        ice.mine(450);
        await env.advance(3600);
        await ticks(env, 1);
      }
      const tickWall = Date.now() - t0 - hours * 3600 * 1000;
      const e = env.resolver.state[s.r.request.id];
      assert.equal(e.secret, s.secret, "the resolver read the secret");
      assert.ok(!e.claimTx, "but no claim was signed");
      assert.equal(ice.state.submitted.filter((t) => t.kind === "htlc-claim").length, 0, "relay 1 never received a claim");
      const why = logs.filter((l) => l.includes(s.r.request.id.slice(0, 8))).at(-1);
      say(`relay 0 ${mode}: last log line for the swap: ${why}`);
      say(`relay 0 ${mode}: ${hours} ticks took ${Math.round(tickWall / 1000)} s of real time`);

      // Hours later the ROOT lock expires: the user refunds it with its own wallet.
      ice.mine(Math.max(0, ice.state.locks.get(s.userLock).expiry_height - ice.state.height + 5));
      ice.refundDirect(s.userLock);
      assert.equal(ice.balance(env.resolverIce), rootBefore, "the resolver received no ROOT: it paid the tokens for nothing");
    } finally {
      relay0.close();
      await env.close();
    }
  });
}

test("BUY: relay 0 down -> the resolver cannot refund its own expired ROOT lock (stuck until relay 0 is back)", { timeout: 300_000 }, async () => {
  const { buyToResolverLock } = await import("./_lib.mjs");
  const ice = await startFakeIce();
  const relay0 = await iceProxy(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [relay0.url, ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
  try {
    const b = await buyToResolverLock(env);
    assert.equal(b.rootLocks().length, 1, "the resolver locked ROOT");
    await ticks(env, 2);
    relay0.mode = "down";
    ice.mine(1400); // past the ROOT lock's expiry, final
    await env.advance(1400 * 8);
    await ticks(env, 3);
    assert.equal(ice.state.submitted.filter((t) => t.kind === "htlc-refund").length, 0, "no refund sent through relay 1");
    assert.equal(b.rootLocks()[0].state, "open");
    void ROOT;
  } finally {
    relay0.close();
    await env.close();
  }
});
