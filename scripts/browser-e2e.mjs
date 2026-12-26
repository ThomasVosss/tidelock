// One swap through the real web page, in headless Chrome, on local networks: the same devnet, EVM
// node and board relay as scripts/e2e.mjs. The browser wallet is a stand-in that forwards requests
// to the local EVM node (whose test accounts are unlocked), so no extension is needed. It sells ROOT
// for ETH with the page's test key, claims the ETH from the page, and downloads the receipt.
//
// Usage: node scripts/browser-e2e.mjs <devnet dir> [IceRoot relay url] [EVM rpc] [screenshot dir]
import { createServer, request as httpRequest } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import ws from "ws";
import { createPublicClient, createWalletClient, http } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { NATIVE } from "../src/evm.mjs";
import { IceRootApi } from "../src/iceroot/api.mjs";
import { loadCore, Root } from "../src/iceroot/core.mjs";
import { startRelay } from "../src/relay/server.mjs";
import { startResolver } from "../src/resolver/bot.mjs";

const DEVNET = process.argv[2] ?? "/tmp/devnet";
const RELAY = process.argv[3] ?? "http://127.49.0.11:27669/api";
const RPC = process.argv[4] ?? "http://127.0.0.1:8545";
const SHOTS = process.argv[5] ?? join(tmpdir(), "tidelock-shots");
const root = new URL("..", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (c, what) => {
  if (!c) throw new Error(`FAILED: ${what}`);
  console.log(`  ok: ${what}`);
};
const HH = [0, 1, 6].map((i) => `0x${Buffer.from(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey).toString("hex")}`);
const [DEPLOYER, RESOLVER_EVM, USER] = HH;
const addr = (k) => privateKeyToAccount(k).address;
const timing = { blockSeconds: 8, iceLongBlocks: 900, iceShortBlocks: 300, evmLongSeconds: 4 * 3600, evmShortSeconds: 2400, safetySeconds: 1800, revealMarginSeconds: 600, finalityMarginBlocks: 5, orderLockWindowSeconds: 600 };

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  const wallets = JSON.parse(readFileSync(join(DEVNET, "genesis/wallets.json"), "utf8"));
  const networkFile = join(DEVNET, "genesis/crypto/network.json");
  const manifest = JSON.parse(readFileSync(join(DEVNET, "devnet.json"), "utf8"));
  const netJson = JSON.parse(readFileSync(networkFile, "utf8"));
  const ice = new IceRootApi(RELAY);
  const core = await loadCore();
  const chain = core.loadChain({ network: JSON.stringify(netJson), chainId: netJson.chainId, genesisHash: manifest.genesisHash });
  const bank = core.keyFromSeed(chain, wallets.accounts[1]?.seed ?? wallets.accounts[0].seed);
  const phrase = core.call("phraseGenerate");
  const resolverIce = core.keyFromPhrase(chain, phrase, { index: 0 });
  const fund = async (to, amount) => {
    const acc = await ice.account(bank.address);
    const t = core.transfer(chain, bank, acc.nextNonce, await ice.buildContext(), [{ address: to, amount }]);
    await ice.submit(t.bytes);
    await waitFor(async () => (await ice.balance(to)) >= amount, `funded ${to.slice(0, 14)}…`, 300);
  };

  console.log("\n=== local stack: escrow, board relay, IceRoot proxy with CORS, the page");
  const chainEvm = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
  const pub = createPublicClient({ chain: chainEvm, transport: http(RPC) });
  const art = JSON.parse(readFileSync(`${root}build/contracts/SwapEscrow.json`, "utf8"));
  const h = await createWalletClient({ chain: chainEvm, transport: http(RPC), account: privateKeyToAccount(DEPLOYER) }).deployContract({ abi: art.abi, bytecode: art.bytecode, args: ["0x0000000000000000000000000000000000000000", [NATIVE], [5n * 10n ** 18n]] });
  const rcpt = await pub.waitForTransactionReceipt({ hash: h });
  const escrow = rcpt.contractAddress;
  const fromBlock = Number(rcpt.blockNumber);
  const board = await startRelay({ port: 0 });
  // The devnet relay sends no CORS headers; a page needs them. A public relay behind a gateway does.
  const proxy = createServer((req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type");
    if (req.method === "OPTIONS") return res.end();
    const target = new URL(RELAY);
    const up = httpRequest({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { "content-type": "application/json" } }, (r) => {
      res.writeHead(r.statusCode, { "content-type": r.headers["content-type"] ?? "application/json", "access-control-allow-origin": "*" });
      r.pipe(res);
    });
    up.on("error", (e) => { res.statusCode = 502; res.end(String(e)); });
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}${new URL(RELAY).pathname}`;
  const out = mkdtempSync(join(tmpdir(), "tidelock-web-"));
  const webConfig = {
    name: "Local devnet",
    ice: { name: "IceRoot devnet", chainId: netJson.chainId, hrp: netJson.hrp, genesisHash: manifest.genesisHash, network: netJson, relays: [proxyUrl], indexer: null, allowTestKey: true },
    evm: { name: "Local EVM", chainId: 31337, rpcUrl: RPC, escrow, fromBlock, minConfirmations: 1, tokens: [{ symbol: "ETH", decimals: 18, address: NATIVE }] },
    board: { relays: [board.url], quoteWaitMs: 8000 },
    timing, links: {}, resolvers: { trusted: [], allowUnlisted: true },
  };
  const cfgFile = join(out, "config.src.json");
  writeFileSync(cfgFile, JSON.stringify(webConfig));
  execFileSync("node", [`${root}scripts/build-web.mjs`, cfgFile, join(out, "site")], { stdio: "inherit" });
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };
  const site = createServer((req, res) => {
    const f = join(out, "site", decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/$/, "/index.html"));
    if (!f.startsWith(join(out, "site")) || !existsSync(f)) return (res.statusCode = 404), res.end();
    res.setHeader("content-type", types[extname(f)] ?? "application/octet-stream");
    res.end(readFileSync(f));
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;
  console.log(`  page ${siteUrl}, escrow ${escrow}, board ${board.url}`);

  await fund(resolverIce.address, Root.parse("5000"));
  const resolver = await startResolver({
    name: "browser-e2e resolver", stateFile: join(out, "resolver.json"), pollMs: 3000, quoteTtlSeconds: 300, announceEverySeconds: 60,
    board: { relays: [board.url] },
    ice: { relays: [RELAY], network: networkFile, chainId: netJson.chainId, genesisHash: manifest.genesisHash },
    evm: { chainId: 31337, rpcUrl: RPC, escrow, fromBlock, minConfirmations: 1 },
    markets: [{ token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: (10n ** 14n).toString(), buyPricePerRoot: (104n * 10n ** 12n).toString() }, limits: { minRoot: Root.parse("1").toString(), maxRoot: Root.parse("1000").toString() } }],
    rootReserve: Root.parse("10").toString(), risk: { failClosed: true }, timing,
  }, { RESOLVER_EVM_KEY: RESOLVER_EVM, RESOLVER_ICE_PHRASE: phrase });

  console.log("\n=== headless Chrome");
  const profile = mkdtempSync(join(tmpdir(), "tidelock-chrome-"));
  const downloads = join(out, "downloads");
  mkdirSync(downloads);
  const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=9334", `--user-data-dir=${profile}`, "--window-size=1200,1800", "about:blank"], { stdio: "ignore" });
  const cdp = await connectCdp(9334);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.consoleAPICalled", (p) => console.log("    [page]", p.args.map((a) => a.value ?? a.description).join(" ")));
  cdp.on("Runtime.exceptionThrown", (p) => console.log("    [page error]", p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text));
  // The stand-in browser wallet: every request goes to the local EVM node, as the user's account.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.ethereum = { isStandIn: true, on() {}, async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [${JSON.stringify(addr(USER))}];
      if (method === "wallet_switchEthereumChain") return null;
      const r = await fetch(${JSON.stringify(RPC)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
      return j.result;
    } };` });
  await cdp.send("Page.navigate", { url: siteUrl });
  const js = async (expr) => {
    const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const shot = async (name) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
  };
  const click = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error(${JSON.stringify(`no element ${sel}`)}); e.click(); return true; })()`);
  const text = (sel) => js(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`);

  await waitFor(async () => (await text("#quote-resolvers")) === "1", "the page sees one resolver in the registry", 60);
  await waitFor(async () => (await text("#connect")).includes("…"), "the stand-in wallet is connected", 30);
  await click('#ice-mode button[data-mode="key"]');
  const testAddr = await waitFor(async () => js(`[...document.querySelectorAll("#test-key .v")][0]?.textContent?.startsWith("tice1") ? document.querySelectorAll("#test-key .v")[0].textContent : null`), "the page made a test key in the browser (IceRoot core in WebAssembly)", 60);
  await fund(testAddr, Root.parse("200"));
  await js(`(() => { [...document.querySelectorAll("#test-key button")].find((b) => b.textContent === "refresh").click(); return true; })()`);
  await waitFor(async () => (await js(`document.querySelectorAll("#test-key .v")[1].textContent`)).startsWith("200"), "the page shows the test key's 200 ROOT", 60);
  await js(`(() => { const i = document.getElementById("amount"); i.value = "25"; i.dispatchEvent(new Event("input")); return true; })()`);
  await waitFor(async () => (await text("#quote-amount")).includes("0.0025"), "the indicative amount is 0.0025 ETH for 25 ROOT", 20);
  await shot("1-form");
  await click("#start");
  await waitFor(async () => js(`!document.getElementById("quotes").hidden && document.querySelectorAll("#quotes-list li").length === 1`), "a firm quote is listed", 60);
  const qtext = await text("#quotes-list");
  check(/0\.0025 ETH/.test(qtext) && /risk check/.test(qtext), "the quote shows 0.0025 ETH and its risk check");
  await shot("2-quote");
  const before = await pub.getBalance({ address: addr(USER) });
  await click("#quotes-list button.primary");
  await waitFor(async () => js(`!document.getElementById("flow").hidden`), "the swap is on screen after taking the quote", 120);
  await sleep(3000);
  await shot("3-locked");
  await waitFor(async () => js(`[...document.querySelectorAll("#steps .step.active button")].some((b) => b.textContent.startsWith("Claim"))`), "the resolver locked the ETH and every check passed: Claim is offered", 2400);
  await shot("4-claim");
  await js(`(() => { [...document.querySelectorAll("#steps .step.active button")].find((b) => b.textContent.startsWith("Claim")).click(); return true; })()`);
  await waitFor(async () => /claimed|completed/.test(await js(`JSON.parse(localStorage.getItem("tidelock/v1/swaps")) && Object.values(JSON.parse(localStorage.getItem("tidelock/v1/swaps")))[0].state`)), "the page claimed the ETH", 300);
  const got = (await pub.getBalance({ address: addr(USER) })) - before;
  check(got > 0n && 25n * 10n ** 14n - got < 10n ** 15n, `the wallet received 0.0025 ETH less the claim's gas (${got} wei)`);
  await waitFor(async () => (await text("#flow-next")).startsWith("Done"), "the page says Done: the resolver took the ROOT", 2400);
  await shot("5-done");
  await js(`(() => { [...document.querySelectorAll("#flow-tools button")].find((b) => b.textContent.startsWith("Download receipt")).click(); return true; })()`);
  await waitFor(() => readdirSync(downloads).some((f) => f.endsWith(".html") && !f.endsWith(".crdownload")) && readdirSync(downloads).some((f) => f.endsWith(".json") && !f.endsWith(".crdownload")), "the receipt was downloaded (HTML and JSON)", 60);
  const receipt = JSON.parse(readFileSync(join(downloads, readdirSync(downloads).find((f) => f.endsWith(".json"))), "utf8"));
  check(receipt.outcome === "completed" && receipt.iceLeg.hashLock === receipt.evmLeg.hashLock && receipt.secret, "the receipt shows both legs with the same hash lock, and the secret");
  writeFileSync(join(SHOTS, "receipt.html"), readFileSync(join(downloads, readdirSync(downloads).find((f) => f.endsWith(".html")))));
  await cdp.send("Page.navigate", { url: `file://${join(SHOTS, "receipt.html")}` });
  await sleep(1500);
  await shot("6-receipt");

  console.log(`\nBROWSER END-TO-END PASSED. Screenshots in ${SHOTS}`);
  cdp.close();
  chrome.kill();
  resolver.stop();
  board.close();
  site.close();
  proxy.close();
  core.close();
  rmSync(profile, { recursive: true, force: true });
  process.exit(0);
}

async function connectCdp(port) {
  let info;
  for (let i = 0; i < 50 && !info; i++) {
    try {
      info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    } catch {
      await sleep(200);
    }
  }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  const sock = new ws(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
  await new Promise((r) => sock.once("open", r));
  let id = 0;
  const pending = new Map();
  const handlers = new Map();
  sock.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) handlers.get(msg.method)?.(msg.params);
  });
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve, reject });
      sock.send(JSON.stringify({ id: i, method, params }));
    }),
    on: (method, f) => handlers.set(method, f),
    close: () => sock.close(),
  };
}

async function waitFor(fn, what, seconds) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) {
        console.log(`  ok: ${what}`);
        return v;
      }
    } catch (e) {
      last = e;
    }
    await sleep(2000);
  }
  throw new Error(`timed out waiting for: ${what}${last ? ` (${last.message})` : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
