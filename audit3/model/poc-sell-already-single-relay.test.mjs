// PoC (model R3, finding F2): SELL. When the resolver first sees the secret (the user claimed the
// tokens), handleSell reads the user's ROOT lock with readLockAny and, if the answer is not "open",
// records claimTx = "already <state>" and the tick marks the swap done for good. readLockAny takes
// whatever the relays that answered say: during one read in which the honest relay fails, the
// user's own relay answers "refunded", and the resolver never claims. The user refunds the ROOT
// after expiry and keeps the tokens too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ESCROW_ABI } from "../../src/evm.mjs";
import { T, sellSwap, ticks, twoRelaySetup } from "./poc-lib.mjs";

test("SELL: one 'refunded' answer while the honest relay is down ends the resolver's claim for good", async () => {
  const { env, liar, honest } = await twoRelaySetup();
  try {
    const s = await sellSwap(env);
    await ticks(env, 3);
    const [tok] = await env.evm.locks({ sender: env.resolverEvm });
    assert.ok(tok, "the resolver locked the tokens for the user");

    // The user claims the tokens (the secret is now on Ethereum) and, for the resolver's next read
    // of the ROOT lock, the honest relay is unavailable while the user's relay says "refunded".
    await env.evm.escrow.as(s.u.evmIndex).write("claim", [tok.lockId, `0x${s.sec.secret}`]);
    honest.rule = (route) => (route === "/lock" ? "down" : undefined);
    liar.rule = (route, body, json) => (route === "/lock" && json?.lock ? { ...json, lock: { ...json.lock, state: "refunded", closed: { height: json.lock.created.height + 1 } } } : undefined);
    await env.advance(5);
    await ticks(env, 1);
    honest.rule = liar.rule = null; // both relays honest and up from here on
    for (let i = 0; i < 10; i++) {
      await env.advance(600);
      await ticks(env, 1);
    }
    const e = Object.values(env.resolver.state).find((x) => x.request.hashLock === s.sec.hashLock);
    assert.equal(e.claimTx, "already refunded");
    assert.equal(e.done, true, "the swap is closed in the resolver's state");
    assert.equal(env.ice.state.submitted.filter((x) => x.kind === "htlc-claim").length, 0, "no ROOT claim was ever sent");
    assert.equal(env.ice.state.locks.get(s.lockId).state, "open", "though the ROOT lock was open all along");

    // The user's lock expires and is refunded: the user holds the tokens and the ROOT.
    env.ice.mine(T.iceLongBlocks + 10);
    env.ice.refundDirect(s.lockId);
    assert.equal(env.ice.state.locks.get(s.lockId).state, "refunded");
    assert.equal((await env.evm.escrow.read("getLock", [tok.lockId])).state, 2, "the tokens went to the user");
  } finally {
    await env.close();
  }
});
