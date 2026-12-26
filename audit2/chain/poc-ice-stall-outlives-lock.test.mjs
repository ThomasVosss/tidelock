// PoC on the real IceRoot devnet: an IceRoot hash lock expires at a HEIGHT, the Ethereum lock it is
// paired with expires at a TIME. While IceRoot produces no blocks (the forger is stopped here; on a
// live network: a liveness stall, missed slots, a halted validator set), the height does not move,
// so the ROOT lock stays claimable long after its nominal wall-clock expiry, while the EVM clock
// keeps running. The relay status is still accepted by src/iceroot/api.mjs during the stall (its
// tip is not older than maxStaleSeconds = 600 s), and the user's pre-claim check still passes.
//
// This is the chain behaviour behind poc-buy-ice-slow-blocks (resolver loses the ROOT on a BUY).
//
// Needs the devnet of this folder running (see findings.md, "How to run"); skipped otherwise.
// Run: node --test audit2/chain/poc-ice-stall-outlives-lock.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { DEFAULT_TIMING, userChecksResolverIceLock, ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { DEVNET_API, devnet, devnetUp, forger, sleep, waitFor } from "./_lib.mjs";

const up = await devnetUp();
const ROOT = 10n ** 18n;

test("a ROOT lock outlives its nominal expiry while IceRoot stalls; checks keep passing", { skip: !up && "devnet not running", timeout: 2_400_000 }, async () => {
  const { core, chain, wallets, manifest } = await devnet();
  const ice = new IceRootApi(DEVNET_API, { expect: { genesisHash: manifest.genesisHash, maxStaleSeconds: 600, epoch: manifest.epoch, blockSeconds: 8 } });
  const resolver = core.keyFromSeed(chain, wallets.accounts[0].seed);
  const user = core.keyFromSeed(chain, wallets.accounts[1].seed);
  const blocks = 110; // long enough to be final first (devnet finality moves by rounds of ~53 blocks)
  const secret = core.newSecret();
  const hashLock = core.hashLock(secret);
  const tip0 = await ice.status();
  const acc = await ice.account(resolver.address);
  const lock = core.htlcLock(chain, resolver, acc.nextNonce, await ice.buildContext(), { recipient: user.address, amount: 10n * ROOT, hashLock, expiryHeight: tip0.height + blocks });
  await ice.submit(lock.bytes);
  const l0 = await waitFor(async () => {
    const [l, s] = await Promise.all([ice.lock(lock.lockId), ice.status()]);
    return l && s.finalizedHeight >= l.createdHeight ? { l, s } : null;
  }, "the lock final", 1500);
  const tFinal = Date.now();
  const left = l0.l.expiryHeight - l0.s.height;
  const nominalDeadline = tFinal + left * 8_000;
  console.log(`  lock ${lock.lockId.slice(0, 10)} final at height ${l0.s.height}, expiry ${l0.l.expiryHeight}: ${left} blocks, nominal ${left * 8} s`);

  // IceRoot nearly stalls: one block about every 4 minutes (the forger is stopped, and started for a
  // single block, so the relay's tip never looks older than its 600 s staleness bound).
  let cycles = 0;
  try {
    while (Date.now() < nominalDeadline + 60_000) {
      forger("stop");
      await sleep(240_000);
      const s = await ice.status(); // accepted: not older than 600 s
      assert.ok(s.height < l0.l.expiryHeight, "the height did not reach the expiry");
      forger("start");
      await waitFor(async () => (await ice.status()).height > s.height, "one more block", 120);
      cycles++;
    }
    forger("stop");
    const during = await ice.status();
    const l1 = await ice.lock(lock.lockId);
    console.log(`  ${Math.round((Date.now() - tFinal) / 1000)} s of wall time later (${cycles} slow blocks): tip ${during.height}, lock ${l1.state}, ${l1.expiryHeight - during.height} blocks still left`);
    assert.ok(Date.now() > nominalDeadline + 30_000, "the nominal wall-clock expiry has passed");
    assert.equal(l1.state, "open");
    const order = { userIce: user.address, resolverIce: resolver.address, rootAmount: String(10n * ROOT), hashLock };
    const check = userChecksResolverIceLock({ order, lock: { ...l1, assetId: l1.assetId ?? ROOT_ASSET_ID }, tip: during, timing: { ...DEFAULT_TIMING, finalityMarginBlocks: 2 } });
    assert.ok(check.ok, `the pre-claim check still passes: ${check.reason}`);
  } finally {
    forger("start");
  }

  const uacc = await ice.account(user.address);
  const claim = core.htlcClaim(chain, user, uacc.nextNonce, await ice.buildContext(), { lockId: lock.lockId, secret });
  await waitFor(async () => (await ice.submit(claim.bytes)) && true, "claim admitted", 120);
  const l2 = await waitFor(async () => {
    const l = await ice.lock(lock.lockId);
    return l?.state === "claimed" ? l : null;
  }, "the claim in a block", 600);
  const lateBy = Math.round((Date.now() - nominalDeadline) / 1000);
  console.log(`  claimed at height ${l2.closedHeight} (expiry ${l2.expiryHeight}), ${lateBy} s after the nominal wall-clock expiry`);
  assert.ok(lateBy >= 40, "the claim landed well after the lock's nominal wall-clock expiry");
  core.close();
});
