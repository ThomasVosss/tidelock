// LOW (test network only by configuration; the same code would be MEDIUM with value). A transfer
// from the test key can go out twice.
//
// keySigner.transfer signs once per call from the relays' nextNonce, and nextNonce counts the
// mempool (mempool_nonce + 1). So a second call while the first transfer is still pending gets the
// NEXT nonce, not the same one: both are valid and both land. The page does nothing to stop a second
// call: the Send button stays enabled while "Sending…" waits for the relay, the balance it checks is
// the confirmed one (the pending transfer is not subtracted), the confirmation dialog is the same as
// the first, and 20 s later the panel is redrawn, the form closed and the "Sent" line erased, while
// the balance may still show the old amount. A click on Send again ("it seems stuck") pays twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keySigner } from "../../src/client/swap.mjs";
import { FEE, ICE, ROOT, fakeCore, fakeRelay, loadApp, testCfg } from "./lib.mjs";

const KEY = ICE("k");
const DEST = ICE("z");

test("two clicks on Send while the first transfer is pending pay twice (two nonces)", async () => {
  const relay = fakeRelay({ address: KEY, balance: 100n * ROOT, submitDelayMs: 50 }); // the relay accepts, answers slowly
  const { app, set, page } = await loadApp();
  set.cfg(testCfg());
  set.ice(relay);
  set.iceAll([relay]);
  set.testKey({ core: fakeCore(), chain: {}, key: { address: KEY } });
  page.$("send-to").value = DEST;
  page.$("send-amount").value = "10";

  const first = app.sendFromTestKey();
  await new Promise((ok) => setTimeout(ok, 20)); // "Sending…" is on screen; the user clicks Send again
  const second = app.sendFromTestKey();
  await Promise.allSettled([first, second]);

  assert.equal(page.confirms.length, 2, "two identical confirmations");
  assert.deepEqual(relay.submitted.map((t) => t.nonce), ["1", "2"], "two transfers, two nonces");
  relay.mine();
  assert.equal(relay.balances.get(DEST), 20n * ROOT, "both landed: 20 ROOT sent for one 10 ROOT transfer");
  assert.equal(relay.balances.get(KEY), 80n * ROOT - 2n * FEE);
});

test("keySigner.transfer signs a second copy while the first is still in the mempool", async () => {
  const relay = fakeRelay({ address: KEY, balance: 100n * ROOT });
  const s = keySigner({ core: fakeCore(), chain: {}, key: { address: KEY }, ice: relay, iceAll: [relay] });
  await s.transfer({ to: DEST, amount: 10n * ROOT });
  await s.transfer({ to: DEST, amount: 10n * ROOT }); // a retry after an unclear answer, or a second click
  assert.equal(relay.mempool.length, 2, "two pending transfers from one key");
  relay.mine();
  assert.equal(relay.balances.get(DEST), 20n * ROOT);
});
