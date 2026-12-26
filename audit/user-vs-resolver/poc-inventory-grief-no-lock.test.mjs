// HIGH — an attacker with no on-chain funds and no locks can make the resolver stop quoting honest
// users, by farming firm quotes that reserve inventory.
//
// src/resolver/bot.mjs: a quote reserves inventory (committed()) and keeps reserving it, even though
// nobody locked, until `quote.validUntil + 120`. available() subtracts that, and onRequest refuses
// a new request when `tokenAmount > av.token`. The only throttle is a per-board-key rate limit
// (5 requests / minute). Board keys are free Nostr keys, so the limit is bypassed with fresh keys
// (Sybil). Even a single key suffices here because each max-size quote reserves a large slice of the
// inventory and no capital is ever at risk.
//
// Cost to attacker: a few signed board events. Effect: the resolver advertises/serves nothing to
// real users for ~quoteTtl+120s, repeatable indefinitely — a cheap, sustained denial of service
// against the market maker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, users, until } from "./harness.mjs";

test("HIGH: free board keys farm firm quotes that reserve all inventory; honest users get no quote", async () => {
  // 10 ETH inventory, max 5 ROOT per order -> each max quote reserves ~4.9 ETH*? no: price 98e12/ROOT.
  const env = await setup({ resolverEth: 10n * (10n ** 18n), config: undefined });
  try {
    // Attacker: distinct board keys (Sybil) each send ONE max-size request. No IceRoot/EVM funds, no
    // locks. 10 ETH inventory / (4.9 ETH reserved per 50000-ROOT quote) -> two quotes drain it.
    // Serialised here so each reservation is saved before the next (production: just send them).
    const attackers = await users(env, 2, 2);
    const reserved = [];
    for (const u of attackers) {
      const { hashLock } = newSecret();
      const r = await env.request({ boardSecret: u.boardSecret, side: "sell", rootAmount: 50_000n * ROOT, userIce: u.ice, userEvm: u.evm, hashLock });
      assert.ok(await until(() => env.quotes.get(r.request.id)?.length, 6000), "attacker request was quoted");
      reserved.push(r);
    }
    const anyLock = (await env.evm.locks()).length;
    assert.equal(anyLock, 0, "no on-chain lock was ever made by anyone");

    // Now an honest user asks for a normal-size swap.
    const honestIce = await iceAddress("fe".repeat(32));
    const honest = await env.request({ side: "sell", rootAmount: 5000n * ROOT, userIce: honestIce, userEvm: env.evm.accounts[9], hashLock: newSecret().hashLock });
    // Give the resolver time; it should refuse for lack of inventory.
    const got = await until(() => env.quotes.get(honest.request.id)?.length, 4000);
    assert.equal(got, false, "the honest user got NO quote: inventory was tied up by capital-free quotes");
    assert.ok(env.resolver.state, "resolver still running (DoS is on quoting, not a crash)");
    console.log("honest user starved; reserved by", reserved.length, "capital-free quotes");
  } finally {
    await env.close();
  }
});
