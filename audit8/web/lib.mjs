// Shared helpers for the round-8 web PoCs: build the page from a config into a temporary folder,
// serve it at the root of a local origin next to a stub Ethereum JSON-RPC (and closed IceRoot and
// board endpoints), and drive a headless Chrome over the DevTools protocol.
//
// Nothing leaves the machine: every endpoint of the config points at the local server, and the
// server and Chrome both listen on ports the OS picks (no fixed or shared port).
//
// TIDELOCK_ROOT selects the tree whose scripts/build-web.mjs and sources are built (default: this
// repository). Point it at a patched scratch copy to run the PoCs against the patches.
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import ws from "ws";

export const ROOT = process.env.TIDELOCK_ROOT ? `${process.env.TIDELOCK_ROOT.replace(/\/$/, "")}/` : new URL("../..", import.meta.url).pathname;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
export const hasChrome = () => { try { execFileSync("google-chrome", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };

/**
 * Starts the local origin. `rpc(method, params)` may answer a JSON-RPC call (return undefined for
 * the default stub). `extra(req, res, url)` may answer any other path (return true when it did).
 * `delay` = { "/file": ms } serves that file late (a slow network).
 * Returns { port, origin, dist, build(mutate), close, rpcLog }.
 */
export async function startSite({ rpc = null, extra = null, chainId = 11155111, delay = {} } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "a8-web-"));
  const dist = join(tmp, "dist");
  const rpcLog = [];
  const stub = (method, params) => {
    switch (method) {
      case "eth_chainId": return `0x${chainId.toString(16)}`;
      case "net_version": return String(chainId);
      case "eth_blockNumber": return "0x100";
      case "eth_getCode": return "0x6080604052348015600f57600080fd5b50";
      // A view of the escrow: NATIVE() and anything else answers the native-coin marker, padded.
      case "eth_call": return `0x${"0".repeat(24)}${NATIVE.slice(2).toLowerCase()}`;
      default: return undefined;
    }
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (extra && extra(req, res, url)) return;
    if (url.pathname === "/rpc" || url.pathname === "/rpc2") {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", async () => {
        const body = JSON.parse(b || "{}");
        const one = async (q) => {
          rpcLog.push({ path: url.pathname, method: q.method, params: q.params });
          let r;
          try { r = rpc ? await rpc(q.method, q.params, url.pathname) : undefined; } catch (e) { return { jsonrpc: "2.0", id: q.id, error: { code: 3, message: e.message } }; }
          if (r === undefined) r = stub(q.method, q.params);
          return r === undefined ? { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "not in this stub" } } : { jsonrpc: "2.0", id: q.id, result: r };
        };
        const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
        res.setHeader("content-type", "application/json");
        res.setHeader("access-control-allow-origin", "*");
        res.end(JSON.stringify(out));
      });
      return;
    }
    if (url.pathname.startsWith("/api") || url.pathname.startsWith("/indexer")) { res.statusCode = 503; return res.end(); }
    const f = join(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (!f.startsWith(dist) || !existsSync(f)) { res.statusCode = 404; return res.end(); }
    res.setHeader("content-type", TYPES[extname(f)] ?? "application/octet-stream");
    // `delay`: { "/path": ms }, a slow network for one file.
    setTimeout(() => res.end(readFileSync(f)), delay[url.pathname] ?? 0);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  /** Builds the page for the testnet config with every endpoint on this origin; `mutate(cfg)` may change it. */
  function build(mutate = null) {
    const cfg = JSON.parse(readFileSync(`${ROOT}web/config/testnet-sepolia.json`, "utf8"));
    cfg.board.relays = [`ws://127.0.0.1:${port}/board`];
    cfg.ice.relays = [`${origin}/api`];
    cfg.ice.indexer = `${origin}/indexer`;
    cfg.evm.rpcUrl = `${origin}/rpc`;
    cfg.evm.escrow = ESCROW;
    cfg.risk.listUrls = [];
    cfg.board.quoteWaitMs = 500;
    if (mutate) mutate(cfg);
    const file = join(tmp, "config.json");
    writeFileSync(file, JSON.stringify(cfg));
    execFileSync(process.execPath, [`${ROOT}scripts/build-web.mjs`, file, dist], { stdio: "ignore" });
    return cfg;
  }
  return { port, origin, dist, tmp, build, rpcLog, close: () => { server.close(); rmSync(tmp, { recursive: true, force: true }); } };
}

/** Starts headless Chrome on a port of its choosing and connects to its first page. */
export async function startChrome() {
  const dir = mkdtempSync(join(tmpdir(), "a8-chrome-"));
  const proc = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-component-update", "--disable-background-networking", "--disable-sync", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    try { port = Number(readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch { /* not yet */ }
  }
  if (!port) throw new Error("Chrome did not start");
  const list = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === "page");
  let pages = [];
  for (let i = 0; i < 50 && !pages.length; i++) { await sleep(100); pages = await list().catch(() => []); }
  const tab = await attach(pages[0].webSocketDebuggerUrl);
  async function newTab(url = "about:blank") {
    const t = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
    return attach(t.webSocketDebuggerUrl);
  }
  return { tab, newTab, close: () => { tab.close(); proc.kill("SIGKILL"); setTimeout(() => rmSync(dir, { recursive: true, force: true }), 500); } };
}

async function attach(wsUrl) {
  const sock = new ws(wsUrl, { maxPayload: 64 * 1024 * 1024 });
  await new Promise((r, j) => { sock.once("open", r); sock.once("error", j); });
  let id = 0;
  const pending = new Map();
  const events = [];
  const dialogs = [];
  let dialogAnswer = true;
  sock.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); return; }
    if (msg.method) events.push(msg);
    if (msg.method === "Page.javascriptDialogOpening") {
      dialogs.push(msg.params.message);
      send("Page.handleJavaScriptDialog", { accept: dialogAnswer }).catch(() => {});
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); sock.send(JSON.stringify({ id: i, method, params })); });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`in page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  return {
    send, evaluate, events, dialogs,
    setDialogAnswer: (v) => (dialogAnswer = v),
    async goto(url) {
      await send("Page.navigate", { url });
      for (let i = 0; i < 100; i++) { await sleep(100); if ((await evaluate("document.readyState").catch(() => "")) === "complete") break; }
    },
    async waitFor(expression, ms = 15_000) {
      const end = Date.now() + ms;
      for (;;) {
        const v = await evaluate(expression).catch(() => null);
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out waiting for ${expression}`);
        await sleep(150);
      }
    },
    close: () => sock.close(),
  };
}

/** The text the page shows under the main button (start errors land there). */
export const startHint = `document.getElementById("start-hint").textContent`;

/** A minimal injected wallet (EIP-1193) for `address` on `chainId`, installed before the page's scripts run. */
export async function fakeWallet(tab, { address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", chainId = 11155111 } = {}) {
  await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.ethereum = { isMetaMask: true, _calls: [], on() {}, removeListener() {},
      async request({ method, params }) { this._calls.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [${JSON.stringify(address)}];
        if (method === "eth_chainId") return "0x${chainId.toString(16)}";
        if (method === "wallet_switchEthereumChain") return null;
        throw Object.assign(new Error("not in this wallet stub: " + method), { code: 4200 }); } };` });
}

/** Types `value` into the input `id` as a user would (input event included). */
export const typeInto = (tab, id, value) => tab.evaluate(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("input")); return true; })()`);
