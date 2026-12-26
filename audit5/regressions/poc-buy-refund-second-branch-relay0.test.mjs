// LOW (merge leftover: duplicated refund branch keeps the O-1 single point of failure). handleBuy
// has two refund branches. The first, from ops patch 01, builds the refund from the first relay that
// answers (claimContext). The second, from model patch 01 ("some relay shows the refund due even if
// the first open answer does not"), still builds it from apis[0] alone (ice.account /
// ice.buildContext). When relay 0 is the one that says "open, not final" and does not answer
// /account/details, the refund of the resolver's own expired ROOT lock is never sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startFakeIce, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
import { lyingRelay } from "../../audit3/model/poc-lib.mjs";
import { buyToResolverLock, ticks } from "../../audit3/ops/_lib.mjs";

test("purchase: relay 0 says 'not final' and fails /account/details: the resolver's expired ROOT lock is never refunded", { timeout: 120_000 }, async () => {
  const ice = await startFakeIce();
  const relay0 = await lyingRelay(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [relay0.url, ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
  try {
    const b = await buyToResolverLock(env);
    const [lock] = b.rootLocks();
    assert.ok(lock, "the resolver locked ROOT for the user");
    // The user never claims. The ROOT lock expires and its expiry becomes final.
    ice.mine(lock.expiry_height - ice.state.height + 10);
    relay0.rule = (route, body, json) => {
      if (route === "/account/details") return "down";
      if (route === "/lock" && json.lock) return { ...json, lock: { ...json.lock, expiry_final: false } };
      return undefined;
    };
    await env.advance(10);
    await ticks(env, 3);
    const refunds = ice.state.submitted.filter((t) => t.kind === "htlc-refund");
    assert.equal(refunds.length, 0, "no refund was sent");
    assert.equal(ice.state.locks.get(lock.lock_id).state, "open", "the resolver's ROOT stays locked");

    // Control: the same relay 0 answering /account/details lets the second branch refund.
    relay0.rule = (route, body, json) => (route === "/lock" && json.lock ? { ...json, lock: { ...json.lock, expiry_final: false } } : undefined);
    await ticks(env, 1);
    assert.equal(ice.state.locks.get(lock.lock_id).state, "refunded", "control: refunded once relay 0 answers");
  } finally {
    await env.close();
    relay0.close();
  }
});
