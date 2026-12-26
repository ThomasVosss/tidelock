// HIGH. The fee ceiling (core.maxFee, ice.maxFee) refuses to sign any IceRoot transaction whose
// fee is above it. On a sale the resolver signs nothing on IceRoot before it locks its tokens: it
// quotes and locks ETH/USDC, and meets the ceiling only at the claim. If the network's fee rises
// legitimately above the ceiling (or ice.maxFee is set too low, or "0"), every claim is refused
// with FeeTooHigh while the bot goes on quoting and locking sales. Each such sale is a loss: the
// user claims the tokens, the resolver cannot claim the ROOT, the user refunds it after expiry.
// The error is logged once per tick per swap and nothing stops new quotes.
//
// Here ice.maxFee "1" (one base unit) stands for any schedule above the ceiling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, ROOT, logs } from "../../test/helpers/resolver-harness.mjs";
import { sellToResolverLock, ticks, say } from "./_lib.mjs";
import { NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";


test("SELL: claim fee above ice.maxFee -> the resolver still locks tokens, then can never claim", { timeout: 300_000 }, async () => {
  const { startFakeIce } = await import("../../test/helpers/resolver-harness.mjs");
  const ice = await startFakeIce();
  const env = await setup({ ice, config: { ice: { relays: [ice.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS, maxFee: "1" } } });
  try {
    const s = await sellToResolverLock(env);
    assert.ok(s.tokLock, "quoted and locked tokens although no claim can be signed under this ceiling");
    await env.evm.escrow.as(s.userIdx).write("claim", [s.tokLock.lockId, `0x${s.secret}`]);
    for (let h = 0; h < 3; h++) {
      env.ice.mine(450);
      await env.advance(3600);
      await ticks(env, 1);
    }
    assert.equal(env.ice.state.submitted.filter((t) => t.kind === "htlc-claim").length, 0, "no claim signed");
    const line = logs.filter((l) => /FeeTooHigh/.test(l)).at(-1);
    assert.ok(line, "only a log line per tick says why");
    say(`fee ceiling: ${line}`);
    void ROOT;
  } finally {
    await env.close();
  }
});
