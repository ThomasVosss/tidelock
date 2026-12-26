// HIGH (C2-1) — BUY: the resolver's ROOT lock expires at a height, the user's token lock at a time.
// The resolver accepts any user lock with at least iceShortBlocks * blockSeconds + safetySeconds
// (1350 * 8 s + 2 h = 5 h) left, and assumes 1350 blocks take 3 h. They take 3 h only if IceRoot
// fills every slot. A user who locks its tokens for exactly 5 h (plus the confirmation time) waits:
// if IceRoot averages more than 13.3 s per block over those 3 h (40 % missed slots), or stalls for
// more than 2 h at any point, the token lock expires while the ROOT lock is still open. The user
// refunds its tokens (refund is open to anyone at expiry) and then claims the ROOT. The secret is
// revealed only after the resolver can no longer use it. An honest resolver loses the full amount.
//
// src/protocol.mjs resolverChecksUserEvmLock (needed = iceShortBlocks * blockSeconds + safety),
// src/resolver/bot.mjs handleBuy (locks ROOT at baseHeight + iceShortBlocks, nothing watches the
// rate at which IceRoot produces blocks). Real-chain premise: poc-ice-stall-outlives-lock.
//
// Run: node --test audit2/chain/poc-buy-ice-slow-blocks.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, users, ROOT, sleep, hardhatKey } from "../../test/helpers/resolver-harness.mjs";
import { evmClients, evmLock, evmNow, evmRefund, readEvmLock } from "../../src/evm.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";

const T = DEFAULT_TIMING;
const NEEDED = T.iceShortBlocks * T.blockSeconds + T.safetySeconds; // 18 000 s

async function oneBuy(env, u, { label, blockSecondsDuring, stallSeconds }) {
  const { secret, hashLock } = newSecret();
  const buy = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce: u.ice, userEvm: u.evm, hashLock });
  const q = await env.waitQuote(buy.request.id, 8000);
  assert.ok(q, "quoted");
  const user = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(u.evmIndex) });
  // The user's lock: just long enough for the resolver's check (5 h + 10 min for confirmations).
  const expiry = (await evmNow(env.evm.pub)) + NEEDED + 600;
  const { lockId } = await evmLock(user, env.evm.escrow.address, { token: q.token, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock: `0x${hashLock}`, expiry });
  await env.evm.mine(1);
  await env.take(buy.boardSecret, buy.request, q, lockId.slice(2));
  for (let i = 0; i < 6; i++) { await env.resolver.tick(); await sleep(100); }
  const rootLock = env.ice.state.submitted.find((t) => t.kind === "htlc-lock" && t.operation.recipient === u.ice && t.operation.hashLock === hashLock);
  assert.ok(rootLock, "the resolver locked the ROOT (its checks passed)");
  const lk = env.ice.state.locks.get(rootLock.id);
  const userRootBefore = env.ice.balance(u.ice);

  // IceRoot runs slow / stalls; the EVM clock runs. The resolver ticks all along.
  const step = 600;
  let elapsed = 0, owed = 0;
  while ((await evmNow(env.evm.pub)) < expiry) {
    await env.advance(step);
    elapsed += step;
    if (elapsed > stallSeconds) {
      owed += step / blockSecondsDuring;
      const n = Math.floor(owed);
      owed -= n;
      env.ice.mine(n);
    }
    await env.resolver.tick();
  }
  await env.evm.mine(1);
  const left = lk.expiry_height - env.ice.state.height;
  console.log(`  ${label}: token lock expired; ROOT lock still open with ${left} blocks left (${lk.state})`);
  assert.ok(left > 0 && lk.state === "open", "the ROOT lock outlived the token lock");

  // The user takes its tokens back, then claims the ROOT: the secret is revealed too late to matter.
  await evmRefund(user, env.evm.escrow.address, lockId);
  env.ice.claimDirect(rootLock.id, secret);
  for (let i = 0; i < 4; i++) { await env.resolver.tick(); await sleep(100); }
  const tokenLock = await readEvmLock(env.evm.pub, env.evm.escrow.address, lockId);
  assert.equal(tokenLock.state, 3, "the user's token lock was refunded to the user");
  assert.equal(env.ice.balance(u.ice) - userRootBefore, 100n * ROOT, "and the user received the ROOT");
  console.log(`  ${label}: the user kept its ${q.tokenAmount} wei and received 100 ROOT; the resolver has neither`);
}

test("HIGH: a BUY resolver loses its ROOT when IceRoot is slow or stalls (height vs seconds)", { timeout: 300_000 }, async () => {
  const env = await setup();
  try {
    const [a, b] = await users(env, 2, 6);
    // (a) no stall, IceRoot at 14 s per block on average (43 % missed 8 s slots), over 5 h.
    await oneBuy(env, a, { label: "14 s blocks", blockSecondsDuring: 14, stallSeconds: 0 });
    // (b) IceRoot at its nominal 8 s per block, with one 2 h 30 min stall right after the lock (more than the 2 h safety plus the 10 min the user added).
    await oneBuy(env, b, { label: "2 h 30 min stall", blockSecondsDuring: 8, stallSeconds: 9000 });
  } finally {
    await env.close();
  }
});
