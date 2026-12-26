// Start-up recovery of swaps a restored state file does not know: locks that reach the chain only
// after the recovery pass (they waited in a mempool), and sales hidden from the listing of locks sent
// to the resolver (anyone can fill it with dust).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT, sleep } from "./helpers/resolver-harness.mjs";
import { keccak256 } from "viem";
import { readEvmLock } from "../src/evm.mjs";

const strip = (h) => String(h).replace(/^0x/, "");
const chainNow = async (env) => Number((await env.evm.pub.getBlock()).timestamp);
async function tickUntil(env, cond, n = 30, mine = true) {
  for (let k = 0; k < n; k++) {
    if (await cond()) return true;
    if (mine) await env.advance(4); // a block, and time for the relay read caches to expire
    await env.resolver.tick();
  }
  return cond();
}
async function restartFrom(env, text) {
  env.resolver.stop();
  await env.advance(200); // the restart comes later than the board's replay of recent requests and takes (two minutes)
  writeFileSync(env.config.stateFile, text);
  rmSync(`${env.config.stateFile}.bak`, { force: true });
  await env.restart();
}

test("sale: an escrow lock still in the mempool when the state is restored from a copy from before the swap is recovered once it lands, and the ROOT is claimed", async () => {
  const env = await setup({ config: { stepTimeoutMs: 1500 } });
  try {
    await env.resolver.tick();
    const pre = readFileSync(env.config.stateFile, "utf8");
    const userIce = await iceAddress("8811".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[3], hashLock });
    const q = await env.waitQuote(r.request.id);
    const h0 = env.ice.state.height;
    const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: h0 + 3600, createdHeight: h0 - 5 });
    await env.take(r.boardSecret, r.request, q, lockId);
    // our lock waits in a mempool: the RPC takes it and gives its hash, the chain does not have it yet
    const held = [];
    env.evm.rpc.hook = async (method, params, forward) => {
      if (method === "eth_sendRawTransaction") {
        held.push(params[0]);
        return keccak256(params[0]);
      }
      return forward(method, params);
    };
    assert.ok(await tickUntil(env, () => held.length > 0, 10), "the resolver sent its escrow lock");
    await restartFrom(env, pre);
    await env.resolver.tick(); // the start-up recovery ran: nothing of ours on chain yet
    env.evm.rpc.hook = null;
    for (const raw of held) await env.evm.provider.request({ method: "eth_sendRawTransaction", params: [raw] });
    await env.evm.mine(1); // the lock lands
    const mine = (await env.evm.locks({ sender: env.resolverEvm })).find((x) => strip(x.hashLock) === hashLock);
    assert.ok(mine, "the escrow lock landed");
    await env.evm.escrow.as(3).write("claim", [mine.lockId, `0x${secret}`]); // the user claims: the secret is public
    await tickUntil(env, () => env.ice.state.locks.get(lockId).state === "claimed");
    assert.equal(env.ice.state.locks.get(lockId).state, "claimed", "the user's ROOT lock is claimed");
  } finally {
    await env.close();
  }
});

test("purchase: a journaled ROOT lock that no relay shows at start-up (still in a mempool) is followed until it lands, and the tokens are claimed", async () => {
  const env = await setup();
  try {
    await env.resolver.tick();
    const pre = readFileSync(env.config.stateFile, "utf8");
    const userIce = await iceAddress("9911".repeat(16));
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[2], hashLock });
    const q = await env.waitQuote(r.request.id);
    const userLock = await env.evm.userLock(2, { recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: (await chainNow(env)) + 12 * 3600 });
    env.ice.state.beforeSubmit = (tx) => (tx.kind === "htlc-lock" ? { excess: "held in a mempool" } : undefined);
    await env.take(r.boardSecret, r.request, q, strip(userLock));
    assert.ok(await tickUntil(env, () => env.ice.state.submitted.some((t) => t.kind === "htlc-lock")), "the resolver sent its ROOT lock");
    const tx = env.ice.state.submitted.find((t) => t.kind === "htlc-lock");
    await restartFrom(env, pre);
    await env.resolver.tick(); // the start-up recovery ran: the ROOT lock is on no relay
    env.ice.state.beforeSubmit = null;
    env.ice.addLock({ id: tx.id, sender: env.resolverIce, recipient: tx.operation.recipient, amount: tx.operation.amount, hashLock: tx.operation.hashLock, expiryHeight: tx.operation.expiryHeight }); // it lands
    env.ice.claimDirect(tx.id, secret); // the user claims the ROOT: the secret is public
    await tickUntil(env, async () => (await readEvmLock(env.evm.pub, env.evm.escrow.address, userLock))?.state === 2);
    assert.equal((await readEvmLock(env.evm.pub, env.evm.escrow.address, userLock)).state, 2, "the user's token lock is claimed");
  } finally {
    await env.close();
  }
});

test("sale: the user's ROOT lock is recovered from the journal even when dust locks crowd it out of the listing", async () => {
  const env = await setup();
  try {
    await env.resolver.tick();
    const pre = readFileSync(env.config.stateFile, "utf8");
    const h0 = env.ice.state.height;
    const dust = await iceAddress("d011".repeat(16));
    for (let k = 0; k < 150; k++) env.ice.addLock({ sender: dust, recipient: env.resolverIce, amount: 1n, hashLock: randomBytes(32).toString("hex"), expiryHeight: h0 + 100_000, createdHeight: h0 - 5 });
    const userIce = await iceAddress("7711".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[3], hashLock });
    const q = await env.waitQuote(r.request.id);
    const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: h0 + 3600, createdHeight: h0 - 5 });
    await env.take(r.boardSecret, r.request, q, lockId);
    assert.ok(await tickUntil(env, () => env.resolver.state[r.request.id]?.myLock), "the resolver locks the tokens");
    const myLock = env.resolver.state[r.request.id].myLock;
    await restartFrom(env, pre);
    await env.evm.escrow.as(3).write("claim", [`0x${myLock}`, `0x${secret}`]); // the user claims: the secret is public
    await tickUntil(env, () => env.ice.state.locks.get(lockId).state === "claimed");
    assert.equal(env.ice.state.locks.get(lockId).state, "claimed", "the user's ROOT lock is claimed");
  } finally {
    await env.close();
  }
});
