// Headless Chrome, the real page. Two tabs of the page on the same swap. Each tab keeps its own copy
// of the record in memory and, every 10 s, `save(current)` writes that copy over the stored one
// (app.mjs: load all swaps, replace this id, write all). Tab A claims: it saves `secretOut: true`
// before the wallet is asked. Tab B's next tick writes its older copy back: `secretOut` is gone
// from storage and from B. If A's claim then does not land (stuck fee, dropped, replaced) and A is
// closed, B holds the only copy, treats the secret as private, offers the "keep it private" backup,
// and with less than an hour left says "too little time ... wait for the refund" instead of
// claiming. The secret was in A's claim, in the mempool.
//
// Run: node --test audit3/client/poc-two-tabs-forget-reveal.test.mjs   (needs google-chrome)
// Local ports 18900-18903 and 9361 (DevTools).
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startStack, sleep } from "./_chrome.mjs";

const stored = (p, id) => p.js(`(JSON.parse(localStorage.getItem("tidelock/v1/swaps")) ?? {})[${JSON.stringify(id)}] ?? null`);
const next = (p) => p.js(`document.getElementById("flow-next").textContent`);

test("a second tab overwrites the saved reveal, then refuses to claim a secret that is public", { timeout: 300_000 }, async () => {
  const s = await startStack({ base: 18900, cdp: 9361 });
  try {
    const rec = await s.sellRecord();
    const A = await s.tab(s.siteUrl);
    await s.waitFor(() => A.js(`!document.getElementById("network").hidden`), "page A started");
    await A.js(`localStorage.setItem("tidelock/v1/swaps", ${JSON.stringify(JSON.stringify({ [rec.id]: rec }))}); true`);
    await A.goto(s.siteUrl);
    await s.waitFor(() => A.js(`document.querySelectorAll("#history-list li").length === 1`), "the swap in A's history");

    // Tab B was opened on the same swap (a second window, a bookmark, a restored session).
    const B = await s.tab(s.siteUrl);
    await s.waitFor(() => B.js(`document.querySelectorAll("#history-list li").length === 1`), "the swap in B's history");
    await B.js(`document.querySelector("#history-list li").click(); true`);
    await s.waitFor(async () => /every check passed/.test(await next(B)), "B: ready to claim", 60_000);

    await A.js(`document.querySelector("#history-list li").click(); true`);
    await s.waitFor(async () => /every check passed/.test(await next(A)), "A: ready to claim", 60_000);

    // A claims; the chain is busy, the claim waits in the mempool.
    await s.evm.provider.request({ method: "evm_setAutomine", params: [false] });
    await A.js(`[...document.querySelectorAll("#steps button.primary")].find((b) => b.textContent.startsWith("Claim")).click(); true`);
    await s.waitFor(() => s.rpcLog.some((m) => m.method === "eth_sendTransaction"), "A's claim sent by the wallet");
    const pending = await s.waitFor(async () => (await s.evm.provider.request({ method: "eth_getBlockByNumber", params: ["pending", true] })).transactions.find((t) => t.input.includes(rec.secret)), "the claim in the mempool");
    const afterA = await stored(A, rec.id);
    assert.equal(afterA.secretOut, true, "A saved secretOut before the wallet was asked");

    // Within one tick (10 s), B writes its own copy back.
    const afterB = await s.waitFor(async () => { const r = await stored(A, rec.id); return r.secretOut ? null : r; }, "B's tick to overwrite the record", 25_000);
    assert.ok(!afterB.secretOut, "the stored record no longer says the secret is out");
    assert.equal(afterB.claimNonce, undefined, "nor which nonce the claim used");

    // A is closed; its claim never lands.
    await s.closeTab(A);
    await s.evm.provider.request({ method: "hardhat_dropTransaction", params: [pending.hash] });
    await s.evm.provider.request({ method: "evm_setAutomine", params: [true] });
    assert.ok(await B.js(`[...document.querySelectorAll("#flow-tools button")].some((b) => /keep it private/.test(b.textContent))`), "B offers the 'keep it private' backup");

    // Less than an hour before the token lock expires, B refuses to claim.
    await s.evm.warp(3 * 3600 - 3600 + 120);
    const msg = await s.waitFor(async () => { const t = await next(B); return /too little time/.test(t) ? t : null; }, "B's next tick", 30_000);
    assert.match(msg, /Not claiming: too little time left to claim safely: wait for the refund/);
    const final = await stored(B, rec.id);
    assert.ok(!final.secretOut && !final.claimed, "the only stored copy says the secret never left");
    console.log(`tab B: "${msg.slice(0, 110)}"; the dropped claim ${pending.hash.slice(0, 18)}… carried the secret`);
  } finally {
    s.close();
  }
});
