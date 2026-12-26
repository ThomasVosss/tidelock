// PoC (finding A1, r6): SELL. r6 reads the resolver's account from every relay that answers and
// signs each claim with the LOWEST nextNonce, so that one relay cannot inflate it. One relay can
// still lower it: IceRoot takes only nonce = current + 1, so a claim with a used nonce is refused
// as surely as one with a gap, and the next claim is built the same way. A user who runs any one of
// the resolver's relays (here the LAST one) reports the resolver's nonce one lower once the
// resolver has funded: every ROOT claim is refused, and the user refunds the ROOT after expiry while
// keeping the tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { T, entry, relaySetup, sellSwap, ticks } from "./poc-lib.mjs";

async function run({ lie }) {
  const { env, liar } = await relaySetup({ liarFirst: false });
  try {
    env.ice.state.nonces.set(env.resolverIce, 5n); // the resolver has sent IceRoot transactions before
    const s = await sellSwap(env);
    await ticks(env, 3);
    const [tok] = await env.evm.locks({ sender: env.resolverEvm });
    assert.ok(tok, "the resolver locked the tokens for the user");
    if (lie) {
      liar.rule = (route, body, json) => (route === "/account/details" && body.account_identifier?.address === env.resolverIce ? { ...json, nonce: String(BigInt(json.nonce) - 1n), mempool_nonce: String(BigInt(json.mempool_nonce) - 1n) } : undefined);
    }
    // The user claims the tokens: the secret is on Ethereum.
    await env.evm.escrow.as(s.u.evmIndex).write("claim", [tok.lockId, `0x${s.sec.secret}`]);
    for (let i = 0; i < 12; i++) await ticks(env, 1, 60); // 12 minutes of ticks, past the 30 s resend
    const claims = env.ice.state.submitted.filter((x) => x.kind === "htlc-claim");
    return { env, s, tok, claims, e: entry(env, s.sec.hashLock) };
  } catch (err) {
    await env.close();
    throw err;
  }
}

test("control: with both relays honest the resolver's ROOT claim lands", async () => {
  const { env, s, claims } = await run({ lie: false });
  try {
    assert.ok(claims.some((x) => x.outcome === "accepted"));
    assert.equal(env.ice.state.locks.get(s.lockId).state, "claimed");
  } finally {
    await env.close();
  }
});

test("SELL: a relay listed LAST that reports a lower nonce makes every resolver claim invalid; the user keeps tokens and ROOT", async () => {
  const { env, s, tok, claims, e } = await run({ lie: true });
  try {
    assert.ok(claims.length >= 2, `the claim was built and sent again (${claims.length} times)`);
    assert.ok(claims.every((x) => x.outcome === "bad_nonce"), "every one refused for its nonce");
    assert.ok(e.claimTx && !e.claimConfirmed, "the resolver believes a claim is out");
    assert.equal(env.ice.state.locks.get(s.lockId).state, "open", "the ROOT lock is still open");
    env.ice.mine(T.iceLongBlocks + 10);
    env.ice.refundDirect(s.lockId); // the user takes its ROOT back
    assert.equal(env.ice.state.locks.get(s.lockId).state, "refunded");
    assert.equal((await env.evm.escrow.read("getLock", [tok.lockId])).state, 2, "and keeps the tokens");
  } finally {
    await env.close();
  }
});
