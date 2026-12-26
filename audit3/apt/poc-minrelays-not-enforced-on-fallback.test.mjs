// FINDING D (Medium): createMarket's agreed reads (iceStatus/iceLock) enforce ice.minRelays via
// enough(); the "any relay" fallbacks (iceStatusAny/iceLockAny) do NOT. The client's advance() falls
// back to those whenever the agreed read throws -- which it ALWAYS does when fewer than minRelays
// relays are configured. So a network set up with fewer relays than minRelays runs permanently on
// the single-relay "any" paths (used for refund timing and completion), instead of refusing to act
// on IceRoot state as the README promises ("with fewer, the swap never ... acts on IceRoot state").
//
// This is not hypothetical: the shipped web/config/mainnet-ethereum.json sets "minRelays": 2 but
// lists exactly ONE relay. On that config every swap silently trusts that one relay alone -- which,
// if it is the attacker's, is the collusion precondition for findings A/B.
//
// Run: node --test audit3/apt/poc-minrelays-not-enforced-on-fallback.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createMarket } from "../../src/client/swap.mjs";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { fakeRelay, statusAnswer } from "../../audit/iceroot/_lib.mjs";

const closers = [];
after(() => Promise.all(closers.map((c) => c())));

test("a network with fewer relays than minRelays refuses the agreed read but silently acts via the fallback", async () => {
  const r = await fakeRelay((route) => {
    if (route === "/network/status") return statusAnswer({ tip: 1000, finalized: 990 });
  });
  closers.push(r.close);
  const api = new IceRootApi(r.url);

  // Exactly the shipped mainnet shape: minRelays 2, one relay.
  const cfg = { ice: { genesisHash: "c6".repeat(32), hrp: "ice", minRelays: 2 }, evm: { chainId: 1, escrow: "0x" + "ee".repeat(20) } };
  const m = createMarket(cfg, { pool: { subscribe: () => () => {} }, evmPub: null, ice: api, iceAll: [api] });

  await assert.rejects(() => m.iceStatus(), /at least 2 independent IceRoot relays/, "the agreed read correctly refuses");

  // But the fallback the client drops to on that very rejection ignores minRelays entirely:
  const anyTip = await m.iceStatusAny();
  assert.equal(anyTip.height, 1000, "statusAny acted on a single relay despite minRelays 2");
  console.log("  iceStatus() refused (good), but iceStatusAny() returned tip", anyTip.height, "from one relay -- minRelays bypassed");
});
