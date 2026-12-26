// LOW on the configured networks (the test key exists only where cfg.ice.allowTestKey is true, the
// test network), MEDIUM wherever a test key ever holds value.
//
// A restore never REPLACES a test key, but in a browser that has none (exactly the browser a restore
// is made in) it installs any self-consistent key a file carries: checkKeyBackup can only check that
// the seed derives the file's address, not that the user ever had that key. The file's author keeps
// the seed. After the restore:
//  - the dialog says only "Restore the test key of <address> into this browser?";
//  - the key is stored as the browser's own (testSeed), with nothing that tells it from a key made here;
//  - "Use a test key" then starts NEW swaps with it: the user funds the attacker's address (to sell
//    ROOT, or to receive bought ROOT), and the author of the file sweeps it, or refunds the user's
//    lock to it and sweeps that.
// Also, a key backup is accepted where the page does not offer test keys at all (allowTestKey false,
// mainnet), and swaps made with such a key are then restored and driven with it there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ICE, loadApp, testCfg } from "./lib.mjs";

const ATTACKER_SEED = "ab".repeat(32);
const ATTACKER_KEY = ICE("k");
const coreWeb = { loadChain: () => ({}), keyFromSeed: (chain, seed) => ({ address: seed === ATTACKER_SEED ? ATTACKER_KEY : ICE("z") }) };
const file = (obj) => { const t = JSON.stringify(obj); return { size: t.length, text: async () => t }; };

test("a key someone sent is installed as this browser's own test key and used for new swaps", async () => {
  const { app, set, page } = await loadApp({ coreWeb });
  const cfg = testCfg();
  set.cfg(cfg);
  set.ice({ balance: async () => 0n });
  set.iceAll([]);
  await app.restoreFromFile(file({ network: cfg.name, address: ATTACKER_KEY, seed: ATTACKER_SEED }));
  assert.equal(page.stored("testSeed"), ATTACKER_SEED, "the file's seed is now this browser's test key");
  assert.equal(page.confirms.length, 1);
  assert.doesNotMatch(page.confirms[0], /anyone|whoever|sent you|can spend/i, "the dialog does not say the file's author can spend from it");

  // later: the user picks "Use a test key" and starts a new swap with it
  set.account("0x" + "a1".repeat(20));
  page.$("amount").value = "5";
  await app.setIceMode("key");
  assert.equal(page.$("start").disabled, false, "new swaps can be started with the restored key");
});

test("a key backup is accepted where the page offers no test key (allowTestKey false)", async () => {
  const { app, set, page } = await loadApp({ coreWeb });
  const cfg = { ...testCfg(), name: "Mainnet · Ethereum" };
  cfg.ice.allowTestKey = false;
  set.cfg(cfg);
  set.ice({ balance: async () => 0n });
  set.iceAll([]);
  await app.restoreFromFile(file({ network: cfg.name, address: ATTACKER_KEY, seed: ATTACKER_SEED }));
  assert.equal(page.stored("testSeed"), ATTACKER_SEED);
});
