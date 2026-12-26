// LOW (test network only by configuration; MEDIUM with value). "Send" and "max" ignore the swaps
// made with the test key.
//
// A purchase made with the test key claims the ROOT FROM that key: the claim pays an IceRoot fee,
// and keySigner refuses to send a claim the key cannot pay for ("fund it first"). Once the secret
// is out (a claim was sent, the resolver can now take the user's tokens), the claim must be sent
// again until it lands. "max" fills in the whole balance less one transfer fee and Send sends it,
// while such a claim is still outstanding: the next claim is refused for the fee, and unless the
// user notices and refunds the key before the resolver's ROOT lock expires, the resolver takes it
// back and keeps the tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keySigner } from "../../src/client/swap.mjs";
import { formatUnits } from "../../src/protocol.mjs";
import { FEE, ICE, ID, RES_LOCK, ROOT, SECRET, fakeCore, fakeRelay, loadApp, swapFile, testCfg } from "./lib.mjs";

const KEY = ICE("k");
const DEST = ICE("z");

test("max + Send empty the key while a purchase made with it still has to claim (secret out)", async () => {
  const swap = { ...swapFile({ request: { userIce: KEY } }, "buy").swap, state: "ready_to_claim", resolverLock: RES_LOCK, secretOut: true, secretSentBefore: true, claimTx: null, next: "Your ROOT claim did not land yet: claim again now" };
  const relay = fakeRelay({ address: KEY, balance: 3n * ROOT });
  const { app, set, page } = await loadApp({ storage: { swaps: { [ID]: swap } } });
  set.cfg(testCfg());
  set.ice(relay);
  set.iceAll([relay]);
  const testKey = { core: fakeCore(), chain: {}, key: { address: KEY } };
  set.testKey(testKey);
  page.$("send-to").value = DEST;

  await app.sendMax();
  assert.equal(page.$("send-amount").value, formatUnits(3n * ROOT - FEE, 18, 18), "max = the whole balance less one transfer fee");
  await app.sendFromTestKey();
  assert.equal(relay.submitted.length, 1, "sent, with no word about the swap");
  relay.mine();
  assert.equal(relay.balances.get(KEY), 0n);

  // the swap's next claim, with the secret already public
  const signer = keySigner({ ...testKey, ice: relay, iceAll: [relay] });
  await assert.rejects(signer.claim({ lockId: RES_LOCK, secret: SECRET }), /fund it first/);
});
