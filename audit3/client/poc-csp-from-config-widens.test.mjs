// The build turns every URL of the configuration into a connect-src source with new URL(u).origin
// and checks nothing about it. The URL parser keeps "*" as a host, so one entry such as
// "https://*/sanctioned.txt" in risk.listUrls (fetched in a try/catch: its failure is silent and
// the page works as before) makes connect-src allow every HTTPS origin; "wss://*" every websocket.
// Userinfo hides the real host from a reader of the config ("https://api-testnet.iceroot.com@relay
// .example.net/api" is relay.example.net), and http:/ws: endpoints are accepted on a page that
// holds secrets.
//
// Part 1 inspects the built CSP. Part 2 (headless Chrome) shows the page's own context reaching a
// host that no configured endpoint names, through an "http://*" entry, while a host that matches no
// source is blocked (the control). Local ports 18920-18923, 80, 18929 and 9363 (DevTools).
//
// Run: node --test audit3/client/poc-csp-from-config-widens.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStack } from "./_chrome.mjs";

const root = new URL("../..", import.meta.url).pathname;
const csp = (dir) => readFileSync(join(dir, "index.html"), "utf8").match(/Content-Security-Policy" content="([^"]+)"/)[1];

test("the build accepts wildcard, userinfo and cleartext URLs as connect-src sources", () => {
  const tmp = mkdtempSync(join(tmpdir(), "a3-csp-"));
  const cfg = JSON.parse(readFileSync(`${root}web/config/mainnet-ethereum.json`, "utf8"));
  cfg.risk.listUrls.push("https://*/sanctioned_addresses_ETH.txt");
  cfg.board.relays.push("wss://*");
  cfg.ice.relays.push("https://api.iceroot.com@relay.example.net/api");
  cfg.ice.indexer = "http://indexer.example.net/api";
  writeFileSync(join(tmp, "config.json"), JSON.stringify(cfg));
  execFileSync(process.execPath, [`${root}scripts/build-web.mjs`, join(tmp, "config.json"), join(tmp, "dist")], { stdio: "ignore" });
  const policy = csp(join(tmp, "dist"));
  const connect = policy.split(";").map((x) => x.trim()).find((x) => x.startsWith("connect-src"));
  console.log(connect);
  assert.ok(connect.includes(" https://* ") || connect.endsWith(" https://*"), "connect-src allows every HTTPS origin");
  assert.ok(/ wss:\/\/\*( |$)/.test(connect), "and every websocket origin");
  assert.ok(connect.includes("https://relay.example.net") && !connect.includes("https://api.iceroot.com@"), "a userinfo URL silently names another host");
  assert.ok(connect.includes("http://indexer.example.net"), "cleartext endpoints are accepted");
});

test("in Chrome, an 'http://*' list URL lets the page connect to a host no endpoint names", { timeout: 180_000 }, async () => {
  let hits = 0;
  const other = createServer((req, res) => { hits++; res.setHeader("access-control-allow-origin", "*"); res.end("ok"); });
  await new Promise((r) => other.listen(80, "127.0.0.1", r));
  const control = createServer((req, res) => { hits += 100; res.setHeader("access-control-allow-origin", "*"); res.end("ok"); });
  await new Promise((r) => control.listen(18929, "127.0.0.1", r));
  const s = await startStack({ base: 18920, cdp: 9363, configPatch: (c) => ({ ...c, risk: { listUrls: ["http://*/sanctioned.txt"] } }) });
  try {
    const p = await s.tab(s.siteUrl);
    await s.waitFor(() => p.js(`!document.getElementById("network").hidden`), "the page started");
    const viaWildcard = await p.js(`fetch("http://localhost/collect?s=x").then((r) => r.status, (e) => "blocked: " + e.message)`);
    const notListed = await p.js(`fetch("http://127.0.0.1:18929/collect?s=x").then((r) => r.status, (e) => "blocked: " + e.message)`);
    console.log(`fetch to http://localhost/ -> ${viaWildcard}; fetch to http://127.0.0.1:18929/ (control) -> ${notListed}`);
    assert.equal(viaWildcard, 200, "the page reached a host that no endpoint names");
    assert.match(String(notListed), /blocked/, "control: a host outside every source is blocked");
    assert.equal(hits, 1);
  } finally {
    s.close();
    other.close();
    control.close();
  }
});
