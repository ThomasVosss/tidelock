// The page checks an IceRoot address with a pattern only (isIceAddress: hrp, "1", 58 characters of
// the bech32 alphabet) and never with its checksum, though IceRoot addresses are bech32m and the
// IceRoot core refuses one whose checksum does not verify. One mistyped character passes the form.
//
// On a purchase the user locks the tokens first; the resolver then cannot lock ROOT to the
// mistyped address (its core refuses: InvalidAddress), and the tokens stay in the escrow until the
// lock expires (12 h by default) and the user refunds. On a sale the page looks for a lock from
// the mistyped address and never finds the real one: the user must find "Take back" in the
// desktop wallet after 8 h. Nothing is lost, the money is held up and the page says nothing useful.
//
// 1. Node: isIceAddress accepts a one-character typo of a real address; the core refuses it.
// 2. Headless Chrome, with a stub injected wallet: the page enables "Get firm quotes" with it.
//
// Run: node --test audit8/web/poc-5-ice-address-typo.test.mjs   (Chrome for step 2)
// This PoC asserts the bad behaviour; it fails once patch 05 is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT, startSite, startChrome, hasChrome, fakeWallet, typeInto, sleep } from "./lib.mjs";

const protocol = await import(`${ROOT}src/protocol.mjs`);
// The check the page applies to an address a person typed (patch 05 adds the checksum one).
const pageCheck = protocol.isIceAddressChecked ?? protocol.isIceAddress;
const { loadCore } = await import(`${ROOT}src/iceroot/core.mjs`);
const network = readFileSync(`${ROOT}config/iceroot-testnet.network.json`, "utf8");
const net = JSON.parse(network);
const core = await loadCore();
const chain = core.loadChain({ network, chainId: net.chainId, genesisHash: net.genesisHash });
const me = core.keyFromSeed(chain, "11".repeat(32));
const real = core.keyFromSeed(chain, "22".repeat(32)).address;
const typo = real.slice(0, 20) + (real[20] === "q" ? "p" : "q") + real.slice(21); // one character off

test("a mistyped IceRoot address passes the page's check and fails the chain's", () => {
  assert.notEqual(typo, real);
  assert.equal(pageCheck(real, "tice"), true);
  assert.equal(pageCheck(typo, "tice"), true, "the page accepts the typo");
  assert.throws(() => core.htlcLock(chain, me, 1n, {}, { recipient: typo, amount: 10n ** 18n, hashLock: "ab".repeat(32), expiryHeight: 5000 }), /checksum/, "the resolver's core cannot lock to it");
  assert.doesNotThrow(() => core.htlcLock(chain, me, 1n, {}, { recipient: real, amount: 10n ** 18n, hashLock: "ab".repeat(32), expiryHeight: 5000 }));
});

test("the page offers to start a swap with it", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await fakeWallet(c.tab);
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`document.getElementById("evm-address").value.startsWith("0x")`);
  await c.tab.evaluate(`document.getElementById("tab-buy").click()`);
  await typeInto(c.tab, "amount", "10");
  await typeInto(c.tab, "ice-address", typo);
  await sleep(200);
  assert.equal(await c.tab.evaluate(`document.getElementById("start").disabled`), false, "Get firm quotes is enabled");
});
