// A local stack for driving the real page in headless Chrome: the in-process Hardhat network served
// over HTTP (JSON-RPC with CORS), a stand-in IceRoot relay that reports one open lock, a board
// relay (src/relay/server.mjs), a build of the page for that stack, and Chrome with a stand-in
// browser wallet that forwards to the local node (as scripts/browser-e2e.mjs does). Nothing leaves
// the machine. Ports: the caller's `base` .. base+3, and `cdp` for DevTools.
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import ws from "ws";
import { localEvm } from "../../test/helpers/evm.mjs";
import { NATIVE } from "../../src/evm.mjs";
import { startRelay } from "../../src/relay/server.mjs";

const root = new URL("../..", import.meta.url).pathname;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };
const ICE_USER = `tice1${"q".repeat(58)}`;
const ICE_RESOLVER = `tice1${"p".repeat(58)}`;
const GENESIS = "cd".repeat(32);
const cors = (res) => { res.setHeader("access-control-allow-origin", "*"); res.setHeader("access-control-allow-headers", "content-type"); };
const body = (req) => new Promise((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); });

export async function startStack({ base, cdp, configPatch = (c) => c }) {
  const evm = await localEvm();
  const [, resolver, user] = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", ["0x0000000000000000000000000000000000000000", [NATIVE], [5n * 10n ** 18n]]);
  const servers = [];
  const listen = (srv, port) => new Promise((r) => srv.listen(port, "127.0.0.1", r)).then(() => servers.push(srv));

  // EVM JSON-RPC over HTTP, recording what the page and the wallet send.
  const rpcLog = [];
  const rpc = createServer(async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") return res.end();
    const msg = JSON.parse(await body(req));
    const one = async (m) => {
      rpcLog.push(m);
      try { return { jsonrpc: "2.0", id: m.id, result: await evm.provider.request({ method: m.method, params: m.params ?? [] }) }; } catch (e) { return { jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32000, message: e.message } }; }
    };
    const out = Array.isArray(msg) ? await Promise.all(msg.map(one)) : await one(msg);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(out, (k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v)));
  });
  await listen(rpc, base + 1);
  const rpcUrl = `http://127.0.0.1:${base + 1}`;

  // The IceRoot relay: a fixed tip and the user's open ROOT locks (one per swap), finalized.
  const iceLocks = new Map();
  const ice = createServer(async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") return res.end();
    const b = JSON.parse((await body(req)) || "{}");
    const route = new URL(req.url, "http://x").pathname.replace(/^\/api/, "");
    res.setHeader("content-type", "application/json");
    const send = (code, j) => { res.statusCode = code; res.end(JSON.stringify(j)); };
    if (route === "/network/list") return send(200, { network_identifiers: [{ blockchain: "iceroot", network: "test" }] });
    if (route === "/network/status") return send(200, { current_block_identifier: { index: 10_000 }, current_block_timestamp: Date.now(), metadata: { finalized_height: 10_000, chain_id: 7 }, sync_status: { synced: true }, genesis_block_identifier: { hash: GENESIS } });
    if (route === "/lock") {
      const l = iceLocks.get(String(b.lock_id).replace(/^0x/, ""));
      return l ? send(200, { lock: l, block_identifier: { index: 10_000 } }) : send(404, { error: { message: "not_found" } });
    }
    if (route === "/account/locks") return send(200, { locks: [], next_offset: null });
    return send(404, { error: { message: "not_found" } });
  });
  await listen(ice, base + 2);
  const iceUrl = `http://127.0.0.1:${base + 2}/api`;

  const board = await startRelay({ port: base + 3 });

  const cfg = configPatch({
    name: "Local audit stack",
    ice: { name: "IceRoot (stand-in)", chainId: 7, hrp: "tice", genesisHash: GENESIS, network: { name: "local", chainId: 7, hrp: "tice", genesisHash: GENESIS, epoch: "2020-01-01T00:00:00Z" }, relays: [iceUrl], indexer: null, allowTestKey: true },
    evm: { name: "Local EVM", chainId: 31337, rpcUrl, escrow: escrow.address, fromBlock: 0, minConfirmations: 1, tokens: [{ symbol: "ETH", decimals: 18, address: NATIVE }] },
    board: { relays: [board.url], quoteWaitMs: 3000 },
    risk: { listUrls: [] }, links: {}, resolvers: { trusted: [], allowUnlisted: true },
  });
  const tmp = mkdtempSync(join(tmpdir(), "a3-client-"));
  writeFileSync(join(tmp, "config.json"), JSON.stringify(cfg));
  const dist = join(tmp, "dist");
  execFileSync(process.execPath, [`${root}scripts/build-web.mjs`, join(tmp, "config.json"), dist], { stdio: "ignore" });
  const site = createServer((req, res) => {
    const f = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/$/, "/index.html"));
    if (!f.startsWith(dist) || !existsSync(f)) return (res.statusCode = 404), res.end();
    res.setHeader("content-type", TYPES[extname(f)] ?? "application/octet-stream");
    res.end(readFileSync(f));
  });
  await listen(site, base);
  const siteUrl = `http://127.0.0.1:${base}/`;

  /** A sale at the claim step: the resolver's 1 ETH lock for the user is on chain, the user's ROOT lock open. */
  async function sellRecord({ lockSeconds = 3 * 3600 } = {}) {
    const secret = randomBytes(32).toString("hex");
    const hashLock = createHash("sha256").update(Buffer.from(secret, "hex")).digest("hex");
    const amount = 10n ** 18n;
    await escrow.as(1).write("lock", [NATIVE, user, amount, `0x${hashLock}`, BigInt((await evm.now()) + lockSeconds)], amount);
    await evm.provider.request({ method: "evm_mine", params: [] });
    const id = randomBytes(32).toString("hex");
    const userLock = randomBytes(32).toString("hex");
    iceLocks.set(userLock, { lock_id: userLock, kind: "htlc", amount: (10n ** 19n).toString(), sender: ICE_USER, recipient: ICE_RESOLVER, hash_lock: hashLock, state: "open", expiry_height: 13_600, expiry_final: false, created: { height: 9_000 }, currency: { symbol: "ROOT", metadata: { asset_id: "0".repeat(64) } } });
    return {
      v: 1, id, side: "sell", createdAt: Math.floor(Date.now() / 1000), state: "user_locked", secret, boardSecret: randomBytes(32).toString("hex"), iceMode: "wallet",
      request: { id, side: "sell", rootAmount: (10n ** 19n).toString(), userIce: ICE_USER, userEvm: user, token: NATIVE, escrow: escrow.address, evmChainId: 31337, iceGenesis: GENESIS, hashLock, expiresAt: 0, pubkey: "22".repeat(32) },
      quote: { requestId: id, resolverEvm: resolver, resolverIce: ICE_RESOLVER, tokenAmount: amount.toString(), validUntil: Math.floor(Date.now() / 1000) + 600, id: "33".repeat(32), pubkey: "44".repeat(32), risk: null },
      quotes: [], problems: [], userLock, resolverLock: null, claimTx: null, refundTx: null, notes: [], tokenInfo: { symbol: "ETH", decimals: 18 },
    };
  }

  // Chrome, with the stand-in wallet in every page.
  const profile = mkdtempSync(join(tmpdir(), "a3-chrome-"));
  const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${cdp}`, `--user-data-dir=${profile}`, "--window-size=1200,1600", "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { await (await fetch(`http://127.0.0.1:${cdp}/json/version`)).json(); break; } catch { await sleep(200); } }
  const wallet = `window.ethereum = { isStandIn: true, on() {}, async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [${JSON.stringify(user)}];
      if (method === "wallet_switchEthereumChain") return null;
      const r = await fetch(${JSON.stringify(rpcUrl)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
      return j.result;
    } };`;

  async function attach(target) {
    const sock = new ws(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((r) => sock.once("open", r));
    let id = 0;
    const pending = new Map();
    sock.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); sock.send(JSON.stringify({ id: i, method, params })); });
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: wallet });
    const js = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    return { id: target.id, send, js, goto: (url) => send("Page.navigate", { url }), close: () => sock.close() };
  }
  /** A new tab (a page target), attached. */
  async function tab(url = "about:blank") {
    const t = await (await fetch(`http://127.0.0.1:${cdp}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" })).json();
    const p = await attach(t);
    if (url !== "about:blank") await p.goto(url);
    return p;
  }
  async function closeTab(p) {
    p.close();
    await fetch(`http://127.0.0.1:${cdp}/json/close/${p.id}`).catch(() => {});
  }
  async function waitFor(fn, what, ms = 60_000) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
      await sleep(300);
    }
    throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ""}`);
  }

  function close() {
    chrome.kill();
    board.close();
    for (const s of servers) s.close();
    rmSync(profile, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
  return { evm, escrow, user, resolver, rpcUrl, rpcLog, iceUrl, siteUrl, dist, cfg, sellRecord, tab, closeTab, waitFor, close };
}
