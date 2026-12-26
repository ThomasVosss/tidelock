// MEDIUM (real, no attacker needed: two purchases ready in the same pass; liveness of the buyer).
//
// Ethereum writes go out one at a time (G-7), IceRoot writes do not. tickConcurrency (4) steps run at
// once, and each reads the account's next nonce and signs on its own: a ROOT lock of one purchase and
// a ROOT lock (or a claim, or a refund) of another swap read the same nonce. IceRoot takes one of
// them. Claims and refunds are re-signed later with a fresh nonce, a ROOT lock is not: its bytes (and
// its id, already in the journal) are re-sent every pass and refused every time, the journal check
// ("a journaled ROOT lock ... is not visible yet: not locking again") forbids a new one, and the buyer
// waits for its 12 h refund. Nothing tells either side the swap is dead.
//
// The harness's IceRoot node is made to check nonces as IceRoot does (only current + 1 is taken).
// Asserts that one buyer never gets a ROOT lock on r11; patch 03 serializes IceRoot writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

test("two purchases funded in one pass: one ROOT lock takes the other's nonce and never lands", async () => {
  const env = await setup();
  try {
    const s = env.ice.state;
    s.beforeSubmit = (tx) => {
      const want = (s.nonces.get(tx.sender) ?? 0n) + 1n;
      return BigInt(tx.nonce) === want ? undefined : { refuse: `bad_nonce (${tx.nonce}, next is ${want})` };
    };
    s.latencyMs = 25; // a relay's round trip
    const buyers = [];
    for (const [i, seed] of [[2, "b1b1"], [3, "b2b2"]]) {
      const userIce = await iceAddress(seed.repeat(16));
      const { secret, hashLock } = newSecret();
      const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[i], hashLock });
      const q = await env.waitQuote(r.request.id);
      assert.ok(q);
      buyers.push({ i, r, q, secret, hashLock, userIce });
    }
    for (const b of buyers) {
      const expiry = (await env.evm.now()) + 12 * 3600;
      b.userLock = await env.evm.userLock(b.i, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(b.q.tokenAmount), hashLock: b.hashLock, expiry });
      await env.take(b.r.boardSecret, b.r.request, b.q, b.userLock.slice(2));
    }
    await sleep(300);
    await env.evm.mine(3);
    await sleep(4500); // past viem's block-number cache: both locks have their confirmations in the same pass
    for (let i = 0; i < 12; i++) {
      await env.resolver.tick();
      await sleep(300);
    }
    const landed = buyers.map((b) => {
      const id = env.resolver.state[b.r.request.id].myLock;
      return { id, onChain: !!(id && s.locks.get(id)) };
    });
    const refused = s.submitted.filter((t) => t.kind === "htlc-lock" && /bad_nonce/.test(t.outcome)).length;
    console.log(`ROOT locks: ${landed.map((x) => `${String(x.id).slice(0, 8)} ${x.onChain ? "on chain" : "never on chain"}`).join(", ")}; refused lock copies: ${refused}`);
    // PATCHED: both ROOT locks land (IceRoot writes go out one at a time).
    assert.equal(landed.filter((x) => x.onChain).length, 1, "exactly one buyer gets a ROOT lock");
    assert.ok(landed.every((x) => x.id), "the resolver believes it locked for both (the lost one is in the journal)");
    assert.ok(refused >= 3, "the lost lock is re-sent every pass and refused every time");
  } finally {
    await env.close();
  }
});
