// MEDIUM (C2-5) — BUY: the user reveals the secret on IceRoot with only finalityMarginBlocks = 150
// blocks (20 min) before the resolver's ROOT lock expires, while the resolver keeps 2 h after the
// reveal. The claim carries a fee fixed when it is signed and nothing raises it. If IceRoot does not
// include it for 150 blocks (a full pool under dynamic fees, a forger set that leaves it out, relays
// that refuse it for admission), the lock expires with the secret already handed to the relays.
// The resolver refunds its ROOT, and anyone who saw the secret claims the user's token lock (open
// to anyone, pays the resolver). Here every relay answers and the client resends every 120 s, as
// designed: it is the margin itself that is too short.
//
// Run: node --test audit2/chain/poc-buy-claim-margin.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, ROOT, sleep, hardhatKey, ICE_GENESIS, HRP, iceCore } from "../../test/helpers/resolver-harness.mjs";
import { ESCROW_ABI, NATIVE, evmClients, readEvmLock } from "../../src/evm.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { createMarket, requestQuotes, takeQuote, advance } from "../../src/client/swap.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { userSigner } from "./_lib.mjs";

test("MEDIUM: BUY — 150 blocks without inclusion after the reveal cost the user its tokens", { timeout: 300_000 }, async () => {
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
    // The ROOT lock is final; the user comes online with just over 150 blocks left (an honest user
    // whose page was closed for a while: the client allows it).
    const lk = () => ice.state.locks.get(rec.resolverLock);
    await advance(m, rec, act); // finds the lock
    const l0 = [...ice.state.locks.values()].find((l) => l.recipient === key.address);
    ice.mine(l0.expiry_height - ice.state.height - (DEFAULT_TIMING.finalityMarginBlocks + 1));
    const seen = [];
    ice.state.beforeSubmit = (tx) => {
      if (tx.kind !== "htlc-claim") return undefined;
      seen.push(tx.operation.secret);
      return { excess: "pool full" };
    };
    let rounds = 0;
    while (ice.state.finalized() < l0.expiry_height) {
      await advance(m, rec, act);
      await env.advance(130);
      ice.mine(16);
      rounds++;
    }
    console.log(`  ${rounds} rounds, ${seen.length} claim submissions refused for admission; secret out: ${rec.secretOut}`);
    assert.ok(seen.length >= 4, "the client kept resending");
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
