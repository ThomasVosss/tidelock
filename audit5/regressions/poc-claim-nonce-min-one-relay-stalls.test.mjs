// HIGH (new in r6: claimContext takes the LOWEST nextNonce of every relay). The comment says a
// too-low nonce "is simply rejected by the chain and retried, never a loss". It is retried with
// the same too-low nonce for as long as one relay keeps reporting it, so any single relay of the
// set (one that lags, or one run by the user) now stops every claim and refund of the resolver.
// Before r6 only relay 0 could do that (firstOk); now any relay can.
//
// Sale: the user claims the resolver's tokens (the secret is public). One of two relays answers
// /account/details for the resolver with nonce 0. The resolver signs its ROOT claim with nonce 1,
// the chain refuses it, and every resend uses nonce 1 again. The user's ROOT lock runs to its
// expiry and the user takes it back: the resolver paid the tokens for nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startFakeIce, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { lyingRelay } from "../../audit3/model/poc-lib.mjs";
import { sellToResolverLock, ticks } from "../../audit3/ops/_lib.mjs";

test("sale: one relay reporting a low account nonce keeps the resolver's ROOT claim out for good", { timeout: 180_000 }, async () => {
  const ice = await startFakeIce();
  const liar = await lyingRelay(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [ice.url, liar.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
  try {
    // The resolver has sent IceRoot transactions before (its nonce is 5); the chain checks nonces.
    ice.state.nonces.set(env.resolverIce, 5n);
    ice.state.beforeSubmit = (tx) => (BigInt(tx.nonce) !== (ice.state.nonces.get(tx.sender) ?? 0n) + 1n ? { refuse: "bad_nonce" } : undefined);

    const s = await sellToResolverLock(env);
    assert.ok(s.tokLock, "the resolver locked the tokens");
    liar.rule = (route, body, json) => (route === "/account/details" && body.account_identifier?.address === env.resolverIce ? { ...json, nonce: "0", mempool_nonce: "0" } : undefined);

    await env.evm.escrow.as(s.userIdx).write("claim", [s.tokLock.lockId, `0x${s.secret}`]); // the user is paid; the secret is public
    for (let i = 0; i < 6; i++) {
      await ticks(env, 1);
      await env.advance(40); // past the 30 s resend interval each time
    }
    const claims = ice.state.submitted.filter((t) => t.kind === "htlc-claim");
    assert.ok(claims.length >= 3, `claims sent: ${claims.length}`);
    assert.ok(claims.every((t) => t.outcome === "bad_nonce" && t.nonce === "1"), `outcomes: ${claims.map((t) => `${t.nonce}:${t.outcome}`).join(", ")}`);
    assert.equal(ice.state.locks.get(s.userLock).state, "open", "the user's ROOT lock is still open: the user refunds it after expiry");

    // Control: the same relay telling the truth lets the claim through.
    liar.rule = null;
    await env.advance(40);
    await ticks(env, 1);
    assert.equal(ice.state.locks.get(s.userLock).state, "claimed", "control: claimed once no relay lies");
  } finally {
    await env.close();
    liar.close();
  }
});
