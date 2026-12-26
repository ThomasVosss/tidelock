// PoC: on IceRoot a hash lock can be claimed while the FINALIZED height is below its expiry height
// (htlc.rs, HtlcClaimRule: `finalized >= expiry_height` refuses), not while the tip is. A purchase's
// timing budget (protocol.mjs resolverChecksUserEvmLock) assumes the ROOT lock stops being claimable
// once the tip reaches its expiry height, plus a bounded slowdown and stall. The resolver never
// looks at the finality lag before it locks ROOT: with finality stalled when it locks, the ROOT lock
// stays claimable for as long as the stall lasts, after the user's token lock has expired and been
// refunded.
//
// Part 1 (always runs): the resolver locks ROOT for a buyer although IceRoot finality is thousands
// of blocks behind the tip.
// Part 2 (runs when a devnet is reachable: ICE_URL and DEVNET, see the report): on the real chain a
// claim made after the tip passed the expiry height is accepted while finality lags.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, newSecret, iceAddress, ROOT, ETH, sleep, nowS } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

test("a purchase is funded with ROOT while IceRoot finality is stalled", async () => {
  const env = await setup();
  try {
    env.ice.state.finalityLag = 5000; // finality stopped ~11 h of blocks ago; blocks still come
    const userIce = await iceAddress("f1a1".repeat(16));
    const userEvm = env.evm.accounts[2];
    const { hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const r = await env.request({ side: "buy", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted");
    const evmNowS = await env.evm.now();
    const lockId = await env.evm.userLock(2, { token: NATIVE, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: evmNowS + 12 * 3600 });
    await env.take(r.boardSecret, r.request, q, lockId.slice(2));
    await sleep(300);
    for (let i = 0; i < 3; i++) {
      await env.resolver.tick();
      await sleep(200);
    }
    const ours = [...env.ice.state.locks.values()].filter((l) => l.sender === env.resolverIce && l.hash_lock === hashLock);
    console.log(`tip ${env.ice.state.height}, finalized ${env.ice.state.finalized()}, ROOT locks of the resolver for this swap: ${ours.length}, expiry height ${ours[0]?.expiry_height}`);
    assert.equal(ours.length, 1, "the resolver locked ROOT although nothing on IceRoot has been final for hours");
    // On the real chain this lock is claimable until the finalized height reaches its expiry
    // height: with finality stalled, that is after the user's token lock (12 h) has expired.
    assert.ok(env.ice.state.finalized() + 1350 < ours[0].expiry_height, "finality must climb more than the lock's whole length before the claim window closes");
  } finally {
    await env.close();
  }
});

test("on the real chain a claim after the expiry height is accepted while finality lags", { skip: !process.env.ICE_URL || !process.env.DEVNET }, async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { IceRootApi } = await import("../../src/iceroot/api.mjs");
  const { loadCore, Root } = await import("../../src/iceroot/core.mjs");
  const DEV = process.env.DEVNET, URL_ = process.env.ICE_URL;
  const wallets = JSON.parse(readFileSync(join(DEV, "genesis/wallets.json"), "utf8"));
  const netJson = readFileSync(join(DEV, "genesis/crypto/network.json"), "utf8");
  const manifest = JSON.parse(readFileSync(join(DEV, "devnet.json"), "utf8"));
  const ice = new IceRootApi(URL_);
  const core = await loadCore();
  try {
    const chain = core.loadChain({ network: netJson, chainId: JSON.parse(netJson).chainId, genesisHash: manifest.genesisHash });
    const bank = core.keyFromSeed(chain, wallets.accounts[0].seed);
    const other = core.keyFromSeed(chain, wallets.accounts.at(-1).seed);
    const st = await ice.status();
    if (!(st.height - st.finalizedHeight > 20)) return console.log("finality is not lagging on this devnet right now: nothing to show");
    const secret = core.newSecret();
    const expiry = st.height + 12;
    const acc = await ice.account(bank.address);
    const lk = core.htlcLock(chain, bank, acc.nextNonce, await ice.buildContext(), { recipient: other.address, amount: Root.parse("1"), hashLock: core.hashLock(secret), expiryHeight: expiry });
    await ice.submit(lk.bytes);
    for (;;) {
      const s = await ice.status();
      if (s.height >= expiry + 3) break;
      await sleep(3000);
    }
    const oa = await ice.account(other.address);
    const cl = core.htlcClaim(chain, other, oa.nextNonce, await ice.buildContext(), { lockId: lk.lockId, secret });
    await ice.submit(cl.bytes);
    let closed = null;
    for (let i = 0; i < 20 && !closed; i++) {
      await sleep(3000);
      const x = await new IceRootApi(URL_).lock(lk.lockId);
      if (x.state !== "open") closed = x;
    }
    console.log(`expiry height ${expiry}; claimed in block ${closed?.closedHeight}`);
    assert.equal(closed?.state, "claimed");
    assert.ok(closed.closedHeight > expiry, "claimed in a block above the expiry height");
  } finally {
    core.close();
  }
});
