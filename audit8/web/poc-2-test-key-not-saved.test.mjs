// Headless Chrome. The test key ("Key in this tab (test)") is made and shown, with its address to
// fund, even when this browser did not save its seed: ensureTestKey ignores what keep() returns.
// The tab goes on showing (and using) a key that the next load forgets: ROOT sent to it is
// reachable only through a backup file the page never asked for.
//
// 1. Storage full (other data of this origin, or a browser that refuses writes): the key is shown,
//    nothing is saved, nothing is said, and the next load shows another address.
// 2. (Theoretical) one malformed entry in the swaps store stops the page; see the test's comment.
//
// Two tabs that make the key at the same moment race the same way (check, then write, with the
// IceRoot core's load in between); Chrome's HTTP cache serializes the two loads of the core, so
// the window is narrow and this PoC does not rely on it. Patch 02 closes it with a Web Lock.
//
// Run: node --test audit8/web/poc-2-test-key-not-saved.test.mjs   (needs google-chrome)
// This PoC asserts the bad behaviour; it fails once patch 02 is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startSite, startChrome, hasChrome } from "./lib.mjs";

const ADDRESS = `(() => { const v = [...document.querySelectorAll("#test-key .r")].find((r) => r.querySelector(".k")?.textContent === "Address"); return v ? v.querySelector(".v").textContent : null; })()`;
const STORED = `localStorage.getItem("tidelock/v1/testSeed")`;

test("storage full: the test key is shown and fundable, but never saved", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/`);
  // Fill this origin's storage (another app on it, a large cache, or a browser that refuses writes).
  const filled = await c.tab.evaluate(`(() => { let i = 0; for (let n = 500000; n >= 1; n = Math.floor(n / 4)) { try { for (;; i++) localStorage.setItem("other-app/" + i, "x".repeat(n)); } catch { /* next size */ } } return i; })()`);
  assert.ok(filled > 0);
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`document.getElementById("mode-key") && !document.getElementById("mode-key").hidden`);
  await c.tab.evaluate(`document.getElementById("mode-key").click()`);
  const first = await c.tab.waitFor(ADDRESS, 30_000);
  assert.match(first, /^tice1/, "a key is shown, with its address to fund");
  assert.equal(await c.tab.evaluate(STORED), null, "its seed is not in storage");
  const hint = await c.tab.evaluate(`document.getElementById("ice-key-field").textContent`);
  assert.ok(!/could not save|not saved/i.test(hint), "and the page says nothing about it");
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`!document.getElementById("mode-key").hidden`);
  await c.tab.evaluate(`document.getElementById("mode-key").click()`);
  const second = await c.tab.waitFor(ADDRESS, 30_000);
  assert.notEqual(second, first, "after a reload the page shows another key: the first one is gone");
});

// Theoretical (needs a writer other than this page: another tab of an older version, another app on
// the origin, a hand edit): one malformed entry in the swaps store stops the page at start, and
// makes save() throw after it has written, so no swap of this browser can be claimed or refunded.
test("a malformed entry in the swaps store stops the page", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/`);
  await c.tab.evaluate(`localStorage.setItem("tidelock/v1/swaps", JSON.stringify({ x: null }))`);
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`document.getElementById("start-hint").textContent.length > 0`);
  assert.match(await c.tab.evaluate(`document.getElementById("start-hint").textContent`), /^Could not start: Cannot read properties of null/);
});
