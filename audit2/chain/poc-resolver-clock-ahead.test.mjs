// LOW (C2-6) — SELL: the resolver's token-lock expiry is evmNow() + 3 h, and evmNow() is the LATER
// of the pending block's time and the machine's clock (src/evm.mjs). A resolver whose clock runs
// ahead (a wrong NTP source, a spoofed NTP answer, a VM resumed with a stale offset), or whose RPC
// serves a pending block dated ahead, sets a later expiry. resolverChecksUserIceLock checks the ROOT
// lock against a fixed 3 h + 2 h, not against the expiry it actually returns, so every second of skew
// comes out of the 2 h safety window. With 2 h of skew the user can claim the tokens in the last
// second and the ROOT lock has expired by then. round 1 accepted this as "the safe direction"; it is
// the safe direction for the user only.
//
// Run: node --test audit2/chain/poc-resolver-clock-ahead.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { localEvm } from "../../test/helpers/evm.mjs";
import { evmNow } from "../../src/evm.mjs";
import { DEFAULT_TIMING, resolverChecksUserIceLock, ROOT_ASSET_ID } from "../../src/protocol.mjs";

test("LOW: a resolver clock 2 h ahead leaves no time to claim the ROOT", async () => {
  const evm = await localEvm();
  const chainNow = await evm.now();
  const realNow = Date.now.bind(Date);
  Date.now = () => realNow() + 2 * 3600 * 1000; // the resolver's machine is 2 h ahead
  let nowSeconds;
  try {
    nowSeconds = await evmNow(evm.pub);
  } finally {
    Date.now = realNow;
  }
  const T = DEFAULT_TIMING;
  const tip = { height: 10_000, lowHeight: 10_000, finalizedHeight: 9_990 };
  const order = { userIce: "u", resolverIce: "r", rootAmount: "1", hashLock: "aa".repeat(32) };
  // The user's ROOT lock: just enough for the check (5 h of blocks).
  const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, recipient: "r", sender: "u", amount: 1n, hashLock: "aa".repeat(32), createdHeight: 9_980, expiryHeight: 10_000 + (T.evmShortSeconds + T.safetySeconds) / T.blockSeconds };
  const check = resolverChecksUserIceLock({ order, lock, tip, timing: T, nowSeconds });
  assert.ok(check.ok);
  const lockSeconds = check.evmExpiry - chainNow;
  // The user claims one second before the token lock's expiry (chain time); IceRoot at full speed.
  const blocksByThen = Math.floor((lockSeconds - 1) / T.blockSeconds);
  const leftForResolver = lock.expiryHeight - (tip.height + blocksByThen);
  console.log(`  token lock runs ${(lockSeconds / 3600).toFixed(2)} h of chain time; when the secret appears, the ROOT lock has ${leftForResolver} blocks left (2 h would be 900)`);
  assert.ok(lockSeconds >= 5 * 3600 - 5, "the token lock got the skew added");
  assert.ok(leftForResolver <= 1, "at most one block (8 s) to get the ROOT claim in after the user's last-second claim");
});
