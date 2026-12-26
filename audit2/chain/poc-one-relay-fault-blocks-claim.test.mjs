// HIGH (C2-2) — after the secret is public, one IceRoot relay that falls behind, is partitioned or
// is down stops the claim that would save the funds. Round 1 (H-3) made every IceRoot read go
// through all relays, which must agree. That is right before a lock or a reveal, and wrong after
// the secret is out: a secret proves itself (sha256), and a claim only needs one relay that admits
// it. Here, any one relay out of agreement turns into a loss.
//
// (A) SELL, the resolver loses. src/resolver/bot.mjs handleSell reads the secret from the escrow,
//     then calls iceStatus() (statusAgreed over every relay) only to log a "late claim" line, before
//     it signs the claim. One relay whose tip is stale (older than maxStaleSeconds) makes that call
//     throw: the claim is never sent, tick after tick, until the user's ROOT lock expires and the
//     user refunds it. The user has the tokens and the ROOT back.
// (B) BUY, the user loses. src/client/swap.mjs advanceBuy resends a claim whose secret is out only
//     inside `if (l?.state === "open" && tip)`, and l and tip come from readLockAgreed/statusAgreed
//     over every relay. The first claim was not admitted by one relay (pool full) and was lost by
//     the other, which then goes down. The client never sends the claim again, although the first
//     relay is healthy again. The ROOT lock expires, the resolver refunds it, and whoever saw the
//     claim's secret claims the user's token lock (claim is open to anyone, pays the resolver).
//
// Run: node --test audit2/chain/poc-one-relay-fault-blocks-claim.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, startFakeIce, newSecret, users, ROOT, sleep, hardhatKey, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS, HRP, iceCore, logged } from "../../test/helpers/resolver-harness.mjs";
import { ESCROW_ABI, NATIVE, evmClients, readEvmLock } from "../../src/evm.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { createMarket, requestQuotes, takeQuote, advance } from "../../src/client/swap.mjs";
import { faultyRelay, userSigner } from "./_lib.mjs";

const send = async (c, address, fn, args) => c.pub.waitForTransactionReceipt({ hash: await c.wallet.writeContract({ address, abi: ESCROW_ABI, functionName: fn, args }) });

test("HIGH (A): SELL — one stale relay stops the resolver's ROOT claim after the user took the tokens", { timeout: 300_000 }, async () => {
  const ice = await startFakeIce();
  const proxy = await faultyRelay(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [ice.url, proxy.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
  try {
    const [u] = await users(env, 1, 7);
    const { secret, hashLock } = newSecret();
    // The user's ROOT lock, long enough for the resolver's check (5 h of blocks + a margin).
    const userLock = ice.addLock({ sender: u.ice, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: ice.state.height + 2250 + 20 });
    ice.mine(3);
    ice.setBalance(u.ice, 200n * ROOT); // proof of funds (r3): the user holds what it sells
    const sell = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: u.ice, userEvm: u.evm, hashLock });
    const q = await env.waitQuote(sell.request.id);
    await env.take(sell.boardSecret, sell.request, q, userLock);
    for (let i = 0; i < 4; i++) { await env.resolver.tick(); await sleep(100); }
    const [tl] = await env.evm.locks({ sender: env.resolverEvm, recipient: u.evm });
    assert.ok(tl, "the resolver locked the tokens");

    // The user claims late but inside its margin (50 min left), and takes the tokens.
    const lead = 3 * 3600 - 50 * 60;
    await env.advance(lead);
    ice.mine(Math.floor(lead / 8));
    const user = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(u.evmIndex) });
    await send(user, env.evm.escrow.address, "claim", [tl.lockId, `0x${secret}`]);
    // From here on one of the resolver's two relays reports a stale tip (it stopped following).
    proxy.fault.mode = "stale";
    const revealHeight = ice.state.height;
    const lk = ice.state.locks.get(userLock);
    while (ice.state.finalized() < lk.expiry_height) {
      await env.resolver.tick();
      await env.advance(600);
      ice.mine(75);
    }
    await env.resolver.tick();
    const st = Object.values(env.resolver.state).find((e) => e.request.hashLock === hashLock);
    assert.equal(st.secret, secret, "the resolver knew the secret");
    assert.equal(ice.state.submitted.filter((t) => t.kind === "htlc-claim").length, 0, "but never sent its ROOT claim");
    assert.ok(logged(/unusable status \(its tip is stale\)/), "every tick stopped at the status read");
    ice.refundDirect(userLock);
    assert.equal((await readEvmLock(env.evm.pub, env.evm.escrow.address, tl.lockId)).state, 2, "the user has the tokens");
    assert.equal(lk.state, "refunded", "and its ROOT back: the resolver lost the tokens");
    console.log(`  resolver lost ${q.tokenAmount} wei: one relay stale for the ${lk.expiry_height - revealHeight} blocks (${(((lk.expiry_height - revealHeight) * 8) / 3600).toFixed(1)} h) between the reveal and the ROOT expiry`);
  } finally {
    await env.close();
    await proxy.close();
  }
});

test("HIGH (B): BUY — the user's claim is never resent while one relay is down; the user loses the tokens", { timeout: 300_000 }, async () => {
  const env = await setup();
  const ice = env.ice;
  const proxy = await faultyRelay(ice.url);
  try {
    const { core, chain } = await iceCore();
    const key = core.keyFromSeed(chain, randomBytes(32).toString("hex"));
    ice.setBalance(key.address, 10n * ROOT); // for the claim fee
    const userIdx = 8;
    const userEvm = env.evm.accounts[userIdx];
    const c = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(userIdx) });
    const apis = [new IceRootApi(ice.url), new IceRootApi(proxy.url)];
    const m = createMarket({ ice: { genesisHash: ICE_GENESIS, hrp: HRP, minRelays: 2 }, evm: { chainId: 31337, escrow: env.evm.escrow.address, fromBlock: 0, minConfirmations: 1 } },
      { pool: env.userPool, evmPub: c.pub, ice: apis[0], iceAll: apis });
    await sleep(800);
    const rec = await requestQuotes(m, { side: "buy", token: NATIVE, rootAmount: 100n * ROOT, userIce: key.address, userEvm, waitMs: 2500 });
    assert.ok(rec.quotes.length, "quoted");
    const evm = { pub: c.pub, wallet: c.wallet, account: c.account };
    await takeQuote(m, rec, rec.quotes[0], { evm });
    await env.evm.mine(1);
    for (let i = 0; i < 4; i++) { await env.resolver.tick(); await sleep(100); }
    ice.mine(3);
    const act = { evm, iceSigner: userSigner({ core, chain, key, ice: apis[0], iceAll: apis }) };

    // The claim goes out: relay 1's pool is full, relay 2 accepts it and loses it, then goes down.
    let full = true;
    ice.state.beforeSubmit = (tx) => (full && tx.kind === "htlc-claim" ? { excess: "pool full" } : undefined);
    proxy.fault.mode = "swallow";
    await advance(m, rec, act);
    assert.equal(rec.state, "claiming");
    assert.equal(rec.secretOut, true);
    proxy.fault.mode = "down";
    full = false; // relay 1 admits claims again from now on

    const lockId = rec.resolverLock;
    const lk = ice.state.locks.get(lockId);
    const states = new Set();
    while (ice.state.finalized() < lk.expiry_height) {
      await env.advance(130);
      ice.mine(16);
      await advance(m, rec, act);
      states.add(rec.next.slice(0, 60));
    }
    console.log(`  the client said: ${[...states].join(" | ")}`);
    const claims = ice.state.submitted.filter((t) => t.kind === "htlc-claim");
    assert.equal(claims.length, 1, "the claim reached the healthy relay once (refused for a full pool), never again");

    // The resolver (honest) takes its ROOT back after the expiry; whoever saw the secret claims the
    // user's token lock, which pays the resolver.
    for (let i = 0; i < 3; i++) { await env.resolver.tick(); await sleep(100); }
    assert.equal(lk.state, "refunded", "the resolver refunded its ROOT");
    const secret = core.decode(chain, proxy.fault.swallowed[0]).operation.secret;
    const stranger = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(15) });
    await send(stranger, env.evm.escrow.address, "claim", [`0x${rec.userLock}`, `0x${secret}`]);
    assert.equal((await readEvmLock(c.pub, env.evm.escrow.address, `0x${rec.userLock}`)).state, 2, "the user's tokens went to the resolver");
    assert.equal(ice.balance(key.address), 10n * ROOT, "and the user received no ROOT");
    console.log(`  user lost ${rec.quote.tokenAmount} wei; it received no ROOT`);
  } finally {
    await env.close();
    await proxy.close();
  }
});
