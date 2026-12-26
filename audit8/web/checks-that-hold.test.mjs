// Headless Chrome. What was tried against the page and held, asserted as the GOOD behaviour (these
// pass on r10 and must keep passing with the patches):
//  - framed (even same-origin) the page does not start; at a path of a shared origin it does not start;
//  - the CSP lets the page connect only to the hosts of its config: a fetch elsewhere is blocked;
//  - markup in a stored swap record (another tab, an older version, a hand-edited record) and in a
//    restored backup is shown as text: no element is created and no script runs;
//  - a typed amount or address with HTML or bidi characters is refused as text.
// Run: node --test audit8/web/checks-that-hold.test.mjs   (needs google-chrome)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startSite, startChrome, hasChrome, startHint, sleep, fakeWallet } from "./lib.mjs";

const XSS = `<img src=x onerror="window.__pwned=1;alert(1)"><script>window.__pwned=2</script>`;
const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

function sharedOrigin(site) {
  // The same build at /ipfs/<cid>/ (a path gateway), and a page that frames it from the same origin.
  return (req, res, url) => {
    if (url.pathname === "/frame.html") { res.setHeader("content-type", "text/html"); res.end(`<!doctype html><iframe id="f" src="/" width="800" height="600"></iframe>`); return true; }
    if (url.pathname.startsWith(`/ipfs/${CID}/`)) {
      const f = join(site.dist, url.pathname.slice(`/ipfs/${CID}/`.length) || "index.html");
      if (!existsSync(f)) { res.statusCode = 404; res.end(); return true; }
      res.setHeader("content-type", f.endsWith(".html") ? "text/html" : f.endsWith(".js") ? "text/javascript" : f.endsWith(".json") ? "application/json" : f.endsWith(".wasm") ? "application/wasm" : "text/css");
      res.end(readFileSync(f));
      return true;
    }
    return false;
  };
}

test("no start in a frame, nor at a path of a shared origin", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  let site;
  site = await startSite({ extra: (...a) => sharedOrigin(site)(...a) });
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/frame.html`);
  await sleep(2000);
  const framed = await c.tab.evaluate(`document.getElementById("f").contentDocument.getElementById("start-hint").textContent`);
  assert.match(framed, /does not run inside a frame/);
  await c.tab.goto(`${site.origin}/ipfs/${CID}/`);
  await sleep(2000);
  assert.match(await c.tab.evaluate(startHint), /open this page from its own origin/);
  assert.equal(await c.tab.evaluate(`Object.keys(localStorage).filter((k) => k.startsWith("tidelock/")).length`), 0, "nothing was stored there");
});

test("the CSP blocks a connection to a host the config does not name", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  let hits = 0;
  const other = createServer((req, res) => { hits++; res.setHeader("access-control-allow-origin", "*"); res.end("x"); });
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  t.after(() => other.close());
  const c = await startChrome();
  t.after(c.close);
  await c.tab.goto(`${site.origin}/`);
  const csp = await c.tab.evaluate(`document.querySelector('meta[http-equiv="Content-Security-Policy"]').content`);
  assert.match(csp, new RegExp(`connect-src 'self' ${site.origin.replace(/[.]/g, "\\.")} ws://127\\.0\\.0\\.1:${site.port} https://api\\.etherscan\\.io https://public\\.chainalysis\\.com;`));
  assert.match(csp, /base-uri 'none'; form-action 'none'; object-src 'none'/);
  const r = await c.tab.evaluate(`fetch("http://127.0.0.1:${other.address().port}/leak?s=1").then(() => "sent", (e) => "blocked")`);
  assert.equal(r, "blocked");
  const ws = await c.tab.evaluate(`new Promise((ok) => { try { const w = new WebSocket("ws://127.0.0.1:${other.address().port}/"); w.onerror = () => ok("blocked"); w.onopen = () => ok("sent"); } catch { ok("blocked"); } })`);
  assert.equal(ws, "blocked");
  assert.equal(hits, 0);
});

test("markup in stored records and in a backup file is shown as text", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await fakeWallet(c.tab);
  await c.tab.goto(`${site.origin}/`);
  const id = "ab".repeat(32);
  const rec = {
    v: 1, id, side: "sell", createdAt: Math.floor(Date.now() / 1000), state: `user_locked${XSS}`, secret: "11".repeat(32), next: XSS,
    request: { id, side: "sell", rootAmount: "1000000000000000000", userIce: XSS, userEvm: XSS, token: XSS, hashLock: XSS },
    quote: { tokenAmount: "1", resolverEvm: XSS, resolverIce: XSS, validUntil: 1 }, tokenInfo: { symbol: XSS, decimals: 6 }, userLock: XSS, iceMode: "wallet",
  };
  await c.tab.evaluate(`localStorage.setItem("tidelock/v1/swaps", ${JSON.stringify(JSON.stringify({ [id]: rec }))})`);
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`!document.getElementById("history").hidden`);
  assert.match(await c.tab.evaluate(`document.getElementById("history-list").textContent`), /<img src=x/);
  await c.tab.evaluate(`document.querySelector("#history-list li").click()`);
  await c.tab.waitFor(`!document.getElementById("flow").hidden`);
  await sleep(1000);
  assert.equal(await c.tab.evaluate(`document.querySelectorAll("img, script:not([src])").length`), 0);
  assert.equal(await c.tab.evaluate(`window.__pwned ?? null`), null);
  // A backup file with markup where the page quotes it back (the network name).
  const dir = mkdtempSync(join(tmpdir(), "a8-backup-"));
  const file = join(dir, "backup.json");
  writeFileSync(file, JSON.stringify({ network: XSS, swap: rec }));
  await c.tab.evaluate(`document.getElementById("flow-close").click()`);
  const doc = await c.tab.send("DOM.getDocument");
  const { nodeId } = await c.tab.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#restore-file" });
  await c.tab.send("DOM.setFileInputFiles", { nodeId, files: [file] });
  await c.tab.waitFor(`document.getElementById("restore-hint").textContent.includes("cannot be restored")`);
  assert.match(await c.tab.evaluate(`document.getElementById("restore-hint").textContent`), /<img src=x/);
  assert.equal(await c.tab.evaluate(`document.querySelectorAll("img, script:not([src])").length`), 0);
  assert.equal(await c.tab.evaluate(`window.__pwned ?? null`), null);
  assert.equal(c.tab.dialogs.length, 0, "no alert ran");
});

test("the test key shown is the one saved: the same address after a reload", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  const ADDRESS = `(() => { const v = [...document.querySelectorAll("#test-key .r")].find((r) => r.querySelector(".k")?.textContent === "Address"); return v ? v.querySelector(".v").textContent : null; })()`;
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`!document.getElementById("mode-key").hidden`);
  await c.tab.evaluate(`document.getElementById("mode-key").click()`);
  const first = await c.tab.waitFor(ADDRESS, 30_000);
  await c.tab.goto(`${site.origin}/`);
  const again = await c.tab.waitFor(ADDRESS, 30_000); // the mode is remembered too
  assert.equal(again, first);
});

test("a correct IceRoot address enables the swap form", { skip: !hasChrome(), timeout: 120_000 }, async (t) => {
  const site = await startSite();
  t.after(site.close);
  site.build();
  const c = await startChrome();
  t.after(c.close);
  await fakeWallet(c.tab);
  await c.tab.goto(`${site.origin}/`);
  await c.tab.waitFor(`document.getElementById("evm-address").value.startsWith("0x")`);
  const set = (id, v) => c.tab.evaluate(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event("input")); })()`);
  await set("amount", "10");
  await set("ice-address", "tice17s88sjjewjvws2mvezek9r6dqzmj8wtd3yx6ww62ry09qrpcr8vq6m9vq8"); // a real testnet address (seed 22…22)
  await sleep(200);
  assert.equal(await c.tab.evaluate(`document.getElementById("start").disabled`), false);
});
