// Headless Chrome, the real page. app.mjs `keep` swallows every localStorage error ("private mode:
// backups are the only copy"), and `save` therefore always "succeeds". The page relies on two
// saves for safety: the secret before the first lock ("the secret is on this device before
// anything is locked") and `secretOut` before the claim ("saved as out before the wallet is
// asked"). When the origin's storage is full (the page never prunes its swaps, and on a shared
// origin any other site can fill it), both saves fail silently and the page goes ahead: here it
// sends the claim while the stored record still says the secret is private, with no word to the
// user. After a reload the margins and the "keep it private" backup come back (see
// poc-secret-out-lost-on-reload).
//
// Run: node --test audit3/client/poc-save-failure-ignored.test.mjs   (needs google-chrome)
// Local ports 18930-18933 and 9364 (DevTools).
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack } from "./_chrome.mjs";

const stored = (p, id) => p.js(`(JSON.parse(localStorage.getItem("tidelock/v1/swaps")) ?? {})[${JSON.stringify(id)}] ?? null`);

test("a full storage does not stop the claim, and nothing tells the user", { timeout: 240_000 }, async () => {
  const s = await startStack({ base: 18930, cdp: 9364 });
  try {
    const rec = await s.sellRecord();
    const p = await s.tab(s.siteUrl);
    await s.waitFor(() => p.js(`!document.getElementById("network").hidden`), "the page started");
    await p.js(`localStorage.setItem("tidelock/v1/swaps", ${JSON.stringify(JSON.stringify({ [rec.id]: rec }))}); true`);
    await p.goto(s.siteUrl);
    await s.waitFor(() => p.js(`document.querySelectorAll("#history-list li").length === 1`), "the swap in the history");
    await p.js(`document.querySelector("#history-list li").click(); true`);
    await s.waitFor(async () => /every check passed/.test(await p.js(`document.getElementById("flow-next").textContent`)), "ready to claim", 60_000);
    // The origin's storage fills up (other data of the origin; here one filler key).
    const left = await p.js(`(() => { let lo = 0, hi = 12e6; while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); try { localStorage.setItem("filler", "x".repeat(mid)); lo = mid; } catch { hi = mid - 1; } } localStorage.setItem("filler", "x".repeat(lo)); try { localStorage.setItem("probe", "x".repeat(64)); localStorage.removeItem("probe"); return "room left"; } catch { return "full"; } })()`);
    assert.equal(left, "full");

    await s.evm.provider.request({ method: "evm_setAutomine", params: [false] });
    await p.js(`[...document.querySelectorAll("#steps button.primary")].find((b) => b.textContent.startsWith("Claim")).click(); true`);
    await s.waitFor(() => s.rpcLog.some((m) => m.method === "eth_sendTransaction"), "the claim sent by the wallet");
    const pending = await s.waitFor(async () => (await s.evm.provider.request({ method: "eth_getBlockByNumber", params: ["pending", true] })).transactions.find((t) => t.input.includes(rec.secret)), "the claim in the mempool");
    const saved = await stored(p, rec.id);
    assert.ok(!saved.secretOut, "the stored record still says the secret never left");
    const shown = await p.js(`document.getElementById("flow-next").textContent + " | " + document.getElementById("quotes-hint").textContent + " | " + document.getElementById("start-hint").textContent`);
    assert.ok(!/storage|save|backup/i.test(shown), `no warning on the page: "${shown}"`);
    console.log(`claim ${pending.hash.slice(0, 18)}… with the secret is in the mempool; stored secretOut: ${saved.secretOut}; page says: "${shown.split(" | ")[0]}"`);
    await s.evm.provider.request({ method: "evm_setAutomine", params: [true] });
  } finally {
    s.close();
  }
});
