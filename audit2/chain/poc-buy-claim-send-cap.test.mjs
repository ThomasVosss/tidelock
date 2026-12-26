// MEDIUM (C2-8, new in r3) — BUY: src/client/swap.mjs iceClaim counts every send in rec.claimSends
// and stops for good after 60 (the count is never reset, so "claim again" does nothing either). A
// refused send leaves rec.claimTx null, so the next advance sends again at once instead of waiting
// CLAIM_RESEND_SECONDS: the web page calls advance every 10 s, and 60 refusals take 10 minutes.
// The first refused send already handed the secret to the relays (e.secretSent). A full IceRoot pool
// for 10 minutes right after the reveal now ends the claim for good although hours of the lock are
// left; the lock expires, the resolver refunds, and anyone who saw the secret claims the user's
// token lock (it pays the resolver). The resolver's own resend (bot.mjs, maxClaimSends 60 at 60 s)
// has the same cap: one hour of refusals ends its SELL claim, with W1 >= 2 h.
//
// Run: node --test audit2/chain/poc-buy-claim-send-cap.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, ROOT, sleep, hardhatKey, ICE_GENESIS, HRP, iceCore } from "../../test/helpers/resolver-harness.mjs";
import { ESCROW_ABI, NATIVE, evmClients, readEvmLock } from "../../src/evm.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { createMarket, requestQuotes, takeQuote, advance } from "../../src/client/swap.mjs";
import { userSigner } from "./_lib.mjs";

test("MEDIUM: BUY — 10 minutes of a full pool after the reveal end the client's claims for good", { timeout: 300_000 }, async () => {
  const env = await setup();
  const ice = env.ice;
  try {
    const { core, chain } = await iceCore();
    const key = core.keyFromSeed(chain, randomBytes(32).toString("hex"));
    ice.setBalance(key.address, 10n * ROOT);
    const c = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(11) });
    const apis = [new IceRootApi(ice.url), new IceRootApi(ice.url)];
    const m = createMarket({ ice: { genesisHash: ICE_GENESIS, hrp: HRP, minRelays: 2 }, evm: { chainId: 31337, escrow: env.evm.escrow.address, fromBlock: 0, minConfirmations: 1 } },
      { pool: env.userPool, evmPub: c.pub, ice: apis[0], iceAll: apis });
    await sleep(800);
    const rec = await requestQuotes(m, { side: "buy", token: NATIVE, rootAmount: 100n * ROOT, userIce: key.address, userEvm: env.evm.accounts[11], waitMs: 2500 });
    const evm = { pub: c.pub, wallet: c.wallet, account: c.account };
    await takeQuote(m, rec, rec.quotes[0], { evm });
    await env.evm.mine(1);
    for (let i = 0; i < 4; i++) { await env.resolver.tick(); await sleep(100); }
    const act = { evm, iceSigner: userSigner({ core, chain, key, ice: apis[0], iceAll: apis }) };
    // The user claims at once, with about 1 350 blocks (3 h) left. The pool is full for 10 minutes.
    const lk = () => ice.state.locks.get(rec.resolverLock);
    ice.mine(3);
    const seen = [];
    let full = true;
    ice.state.beforeSubmit = (tx) => {
      if (tx.kind !== "htlc-claim") return undefined;
      seen.push(tx.operation.secret);
      return full ? { excess: "pool full" } : undefined;
    };
    for (let t = 0; t < 600; t += 10) {
      await advance(m, rec, act); // the page's 10 s timer
      await env.advance(10);
      if (t % 80 === 0) ice.mine(10);
    }
    full = false;
    const sendsWhileFull = seen.length;
    const leftAtClear = lk().expiry_height - ice.state.height;
    while (ice.state.finalized() < lk().expiry_height) {
      await advance(m, rec, act);
      await env.advance(120);
      ice.mine(15);
    }
    console.log(`  ${sendsWhileFull} submissions refused in 10 min; the pool cleared with ${leftAtClear} blocks left; sends after that: ${seen.length - sendsWhileFull}; the client says: ${rec.next}`);
    assert.equal(seen.length, sendsWhileFull, "no claim was sent once the pool had room again");
    assert.equal(rec.secretOut, true);
    for (let i = 0; i < 3; i++) { await env.resolver.tick(); await sleep(100); }
    assert.equal(lk().state, "refunded", "the resolver refunded its ROOT");
    const stranger = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(16) });
    await stranger.pub.waitForTransactionReceipt({ hash: await stranger.wallet.writeContract({ address: env.evm.escrow.address, abi: ESCROW_ABI, functionName: "claim", args: [`0x${rec.userLock}`, `0x${seen[0]}`] }) });
    assert.equal((await readEvmLock(c.pub, env.evm.escrow.address, `0x${rec.userLock}`)).state, 2, "the user's tokens went to the resolver");
    console.log(`  user lost ${rec.quote.tokenAmount} wei and received no ROOT`);
  } finally {
    await env.close();
  }
});
