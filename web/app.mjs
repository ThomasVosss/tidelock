// The web app: a static page that runs entirely in the user's browser (it can be served from IPFS).
// It talks to the board relays, to an EVM node, to an IceRoot relay and to the user's own wallets.
// The secret of a swap is made and kept in this browser and leaves it only inside a claim.
import { createPublicClient, createWalletClient, custom, getAddress, http } from "viem";
import { RelayPool } from "../src/board/nostr.mjs";
import { advance, createMarket, keySigner, manualSigner, requestQuotes, secretStillPrivate, takeQuote } from "../src/client/swap.mjs";
import { buildProvenance, buildReceipt, provenanceHtml, receiptPdf } from "../src/client/report.mjs";
import { IceRootApi, IndexerApi } from "../src/iceroot/api.mjs";
import { ESCROW_ABI, NATIVE, withLogWindow } from "../src/evm.mjs";
import { formatUnits, isIceAddress, isIceAddressChecked, parseUnits, quoteAmount } from "../src/protocol.mjs";
import { checkKeyBackup, checkSwapBackup, readBackup } from "../src/client/restore.mjs";
import { FREE_SOURCES, makeRiskChecker, parseRiskList, riskIndex } from "../src/risk.mjs";
import riskList from "../data/risk-list.json" with { type: "json" };

const $ = (id) => document.getElementById(id);
const STORE = "tidelock/v1";
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(`${STORE}/${k}`)) ?? d; } catch { return d; } };
const keep = (k, v) => { try { localStorage.setItem(`${STORE}/${k}`, JSON.stringify(v)); return true; } catch { return false; } };

let cfg, m, pool, ice, iceAll, indexer, readPub;
let side = "sell";
let token = null; // the selected token entry of cfg.evm.tokens
let iceMode = "wallet";
let account = null, evmWallet = null;
let testKey = null; // { core, chain, key, seed }
let current = null; // the swap record on screen
let timer = null;

// ------------------------------------------------------------------ helpers

const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return e;
};
const short = (a) => (a ? `${a.slice(0, 10)}…${a.slice(-6)}` : "");
const rootFmt = (u) => `${formatUnits(u, 18, 6)} ROOT`;
const tokFmt = (u, t = token) => `${formatUnits(u, t.decimals, t.decimals > 6 ? 8 : 4)} ${t.symbol}`;
const tokenOf = (addr) => cfg.evm.tokens.find((t) => t.address.toLowerCase() === String(addr).toLowerCase());
const hint = (text, where = "start-hint") => ($(where).textContent = text ?? "");
function copyBtn(text) {
  return el("button", { class: "copy", type: "button", onclick: async (ev) => { await navigator.clipboard.writeText(text); ev.target.textContent = "copied"; setTimeout(() => (ev.target.textContent = "copy"), 1200); } }, "copy");
}
/**
 * The page's own confirmation window (a modal <dialog> in the page's style). Text is only ever set
 * as text. Resolves true for the confirm button, false for cancel, Escape or a click outside.
 */
function confirmDialog({ kind = "", title, rows = [], note = "", ok = "Confirm", cancel = "Cancel" }) {
  return new Promise((resolve) => {
    const d = el("dialog", { class: "confirm" },
      el("div", { class: "c-body" },
        kind ? el("p", { class: "c-kind" }, kind) : el("span"),
        el("h3", {}, title),
        ...rows.map(([k, v]) => el("div", { class: "c-row" }, el("span", { class: "k" }, k), el("span", { class: "v" }, String(v)))),
        note ? el("p", { class: "c-note" }, note) : el("span")),
      el("div", { class: "c-actions" },
        el("button", { class: "ghost", type: "button", onclick: () => d.close("no") }, cancel),
        el("button", { class: "primary", type: "button", onclick: () => d.close("yes") }, ok)));
    d.addEventListener("click", (ev) => { if (ev.target === d) d.close("no"); });
    d.addEventListener("close", () => { resolve(d.returnValue === "yes"); d.remove(); });
    document.body.append(d);
    d.showModal();
  });
}

const kv = (rows) => el("div", { class: "kv" }, rows.map(([k, v, c = true]) => el("div", { class: "r" }, el("span", { class: "k" }, k), el("span", { class: "v" }, v), c ? copyBtn(String(v)) : el("span"))));
function download(name, text, type = "application/json") {
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
// Records are read defensively: another tab of an older version, or anything else that wrote to this
// origin, must not stop the page (a record that cannot be shown is skipped, never fatal).
const swaps = () => {
  const all = load("swaps", {});
  return all && typeof all === "object" && !Array.isArray(all) ? Object.fromEntries(Object.entries(all).filter(([, r]) => r && typeof r === "object" && r.request && typeof r.request === "object")) : {};
};
// Facts that only ever become true (or grow): a save never takes them back, whichever tab or copy
// of the record writes last.
function merge(prev, rec) {
  if (!prev) return rec;
  const out = { ...rec };
  for (const k of ["secretSentBefore", "claimed"]) out[k] = !!(prev[k] || rec[k]);
  out.claimAsks = Math.max(prev.claimAsks ?? 0, rec.claimAsks ?? 0) || undefined;
  out.claimHashes = [...new Set([...(prev.claimHashes ?? []), ...(rec.claimHashes ?? [])])];
  if (out.secretSentBefore || out.claimed) out.secretOut = true;
  out.attemptQuote ??= prev.attemptQuote;
  out.userLockTx ??= prev.userLockTx;
  return out;
}
/** Saves the record, or throws: the page never moves funds on a record it could not save. */
function save(rec) {
  const all = swaps();
  const merged = merge(all[rec.id], rec);
  Object.assign(rec, merged);
  all[rec.id] = merged;
  if (!keep("swaps", all)) {
    throw new Error("This browser could not save the swap (storage full or disabled). Nothing was sent. Free some space for this site, or download the backup, and try again.");
  }
  renderHistory();
}

// ------------------------------------------------------------------ setup

async function init() {
  // The page keeps swap secrets in this origin's storage, so it never runs where another site can
  // reach that storage or overlay its buttons: inside a frame, or on a path-style IPFS gateway
  // (every /ipfs/<cid>/ site there shares one origin). Open it from its own origin instead
  // (a name such as <name>.eth.limo, or a subdomain gateway <cid>.ipfs.<gateway>).
  if (window.top !== window.self) throw new Error("this page does not run inside a frame");
  // Only at the root of an origin of its own: a gateway routes on a decoded, normalized path, so a
  // list of shared-origin prefixes can always be bypassed (/%69pfs/, //ipfs/, other hosts).
  if (!/^\/(index\.html)?$/.test(location.pathname)) throw new Error("open this page from its own origin (a subdomain gateway or its name), at its root, not from a path on a shared gateway");
  // config.json decides where the money goes (the escrow, the tokens, the chains, every endpoint).
  // The build puts its SHA-256 into this script, so the page runs only with the config it was built
  // with: SHA256SUMS of app.js then covers both, and an edited or swapped config.json is refused.
  const bytes = await (await fetch("config.json", { cache: "no-store" })).arrayBuffer();
  const pinned = typeof __TIDELOCK_CONFIG_SHA256__ === "string" ? __TIDELOCK_CONFIG_SHA256__ : null;
  const got = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (!pinned || got !== pinned) throw new Error("config.json is not the one this page was built with: this copy of the page has been changed. Do not use it; open the page from its published address.");
  cfg = JSON.parse(new TextDecoder().decode(bytes));
  $("network").hidden = false;
  $("network").textContent = cfg.name;
  $("foot-net").textContent = `${cfg.ice.name} · ${cfg.evm.name}`;
  renderHistory(); // the owner's swaps are on screen at once, before any network answers
  const expect = { chainId: cfg.ice.chainId, genesisHash: cfg.ice.genesisHash, epoch: cfg.ice.network?.epoch, blockSeconds: cfg.timing?.blockSeconds ?? 8 };
  iceAll = [...new Set(cfg.ice.relays)].map((u) => new IceRootApi(u, { expect }));
  ice = iceAll[0];
  indexer = cfg.ice.indexer ? new IndexerApi(cfg.ice.indexer) : null;
  const chain = { id: cfg.evm.chainId, name: cfg.evm.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.evm.rpcUrl] } } };
  readPub = withLogWindow(createPublicClient({ chain, transport: http(cfg.evm.rpcUrl, { retryCount: 2 }), pollingInterval: 4000 }), { lookback: cfg.evm.logLookbackBlocks ?? 0, chunk: cfg.evm.logChunkBlocks ?? 0 });
  pool = new RelayPool(cfg.board.relays);
  // Every lock, event and confirmation is read from this endpoint: it must serve the chain the wallet
  // is held to (ensureChain), or the page would watch one chain while the wallet pays on another.
  await sameChain(readPub, cfg.evm.rpcUrl);
  // The escrow must be a contract on this chain: an address with no code would take an ETH lock as
  // a plain transfer and keep it for good.
  const code = await readPub.getCode({ address: cfg.evm.escrow }).catch(() => null);
  if (!code || code === "0x") throw new Error(`the escrow ${cfg.evm.escrow} is not a contract on ${cfg.evm.name}: check config.json`);
  // ...and that contract must answer as the escrow does (a token or any other contract does not).
  const native = await readPub.readContract({ address: cfg.evm.escrow, abi: ESCROW_ABI, functionName: "NATIVE" }).catch(() => null);
  if (!native || native.toLowerCase() !== NATIVE.toLowerCase()) throw new Error(`the contract at ${cfg.evm.escrow} on ${cfg.evm.name} is not a Tidelock escrow: check config.json`);
  m = createMarket(cfg, { pool, evmPub: readPub, ice, iceAll, risk: buildRisk() });
  m.onChange(() => { renderIndicative(); renderBoardStatus(); });
  setInterval(renderBoardStatus, 3000);

  if (!cfg.ice.allowTestKey) $("mode-key").hidden = true;
  $("ice-address").placeholder = `${cfg.ice.hrp}1…`;
  $("prov-address").placeholder = `${cfg.ice.hrp}1…`;
  token = cfg.evm.tokens[0];
  renderTokens();
  $("tab-sell").onclick = () => setSide("sell");
  $("tab-buy").onclick = () => setSide("buy");
  $("amount").oninput = () => { renderIndicative(); refreshStart(); };
  $("ice-address").oninput = refreshStart;
  $("connect").onclick = () => connect().catch((e) => hint(e.shortMessage ?? e.message));
  $("start").onclick = () => getQuotes().catch((e) => { hint(e.message); $("start").disabled = false; });
  $("quotes-close").onclick = () => { $("quotes").hidden = true; $("swap").hidden = false; };
  $("flow-close").onclick = closeFlow;
  $("prov-go").onclick = () => provenance().catch((e) => hint(e.message, "prov-hint"));
  $("restore-file").onchange = (ev) => restoreFromFile(ev.target.files?.[0]).catch((e) => hint(e.shortMessage ?? e.message, "restore-hint")).finally(() => (ev.target.value = ""));
  $("explorer-key").value = load("explorerKey", "");
  $("explorer-key").onchange = () => { keep("explorerKey", $("explorer-key").value.trim()); m.risk = buildRisk(); };
  $("chainalysis-key").value = load("chainalysisKey", "");
  $("chainalysis-key").onchange = () => { keep("chainalysisKey", $("chainalysis-key").value.trim()); m.risk = buildRisk(); };
  fetchLists();
  for (const b of $("ice-mode").querySelectorAll("button")) b.onclick = () => setIceMode(b.dataset.mode).catch(() => {}); // the reason is shown in the key's box
  if (cfg.ice.allowTestKey && load("iceMode", "wallet") === "key") await setIceMode("key").catch(() => {});
  setSide("sell");
  renderHistory();
  if (window.ethereum) {
    const accts = await window.ethereum.request({ method: "eth_accounts" }).catch(() => []);
    if (accts[0]) await connect().catch(() => {});
  }
}

/** Throws unless the endpoint `url` (read through `pub`) answers this config's chain id. */
async function sameChain(pub, url) {
  const served = await pub.getChainId().catch(() => null);
  if (served !== cfg.evm.chainId) {
    throw new Error(`the Ethereum endpoint ${new URL(url).host} ${served == null ? "does not say which chain it serves" : `serves chain ${served}`}, not ${cfg.evm.name} (${cfg.evm.chainId}): check config.json`);
  }
}

let downloadedLists = [];
/** The free checks: the escrow's oracle, the bundled list and the lists of the config (always); an
 *  Etherscan key adds direct exposure, a Chainalysis key its sanctions API (both optional, kept here). */
function buildRisk() {
  const key = load("explorerKey", "");
  const ca = load("chainalysisKey", "");
  return makeRiskChecker({
    pub: readPub, escrow: cfg.evm.escrow, listed: riskIndex(riskList.entries, cfg.risk?.extraList ?? [], ...downloadedLists), failClosed: false,
    explorer: key && cfg.risk?.explorerUrl ? { url: cfg.risk.explorerUrl, chainId: cfg.evm.chainId, apiKey: key } : null,
    api: ca ? { ...FREE_SOURCES.chainalysisApi, apiKey: ca } : null,
  });
}

async function fetchLists() {
  const got = [];
  for (const u of cfg.risk?.listUrls ?? []) {
    try {
      const res = await fetch(u);
      if (res.ok) got.push(parseRiskList(await res.text(), `listed by ${new URL(u).hostname}`));
    } catch { /* unreachable from this browser: the other checks still run */ }
  }
  downloadedLists = got;
  m.risk = buildRisk();
}

function renderBoardStatus() {
  const n = pool.connected().length;
  $("board-status").textContent = `${n} of ${pool.urls.length} board relays connected · ${m.resolvers().length} resolver${m.resolvers().length === 1 ? "" : "s"} in the registry. Relays: ${pool.urls.join(", ")}`;
}

// ------------------------------------------------------------------ EVM wallet

async function connect() {
  if (!window.ethereum) throw new Error("No browser wallet found. Install one (for example Rabby or MetaMask) to continue.");
  const [a] = await window.ethereum.request({ method: "eth_requestAccounts" });
  account = getAddress(a);
  const chain = { id: cfg.evm.chainId, name: cfg.evm.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.evm.rpcUrl] } } };
  evmWallet = createWalletClient({ chain, transport: custom(window.ethereum), account });
  await ensureChain();
  $("connect").textContent = short(account);
  $("evm-address").value = account;
  window.ethereum.on?.("accountsChanged", () => location.reload());
  window.ethereum.on?.("chainChanged", () => location.reload());
  refreshStart();
}

async function ensureChain() {
  const want = `0x${cfg.evm.chainId.toString(16)}`;
  if ((await window.ethereum.request({ method: "eth_chainId" })) === want) return;
  await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }).catch(() => {
    throw new Error(`Switch your wallet to ${cfg.evm.name} to continue.`);
  });
}

async function evmAct() {
  if (!evmWallet) await connect();
  await ensureChain();
  // checkPub is the INDEPENDENT second view used before the secret is revealed. It must not be the
  // configured RPC, and must not be the wallet's provider when that provider is pointed at the
  // configured RPC (then both "views" are one endpoint). When the network requires a second view,
  // build it from a pinned, separate endpoint (cfg.evm.secondViewRpcUrl) that differs from
  // cfg.evm.rpcUrl; refuse to act if none is configured.
  let checkPub;
  if (cfg.evm.requireSecondView) {
    const url = cfg.evm.secondViewRpcUrl;
    if (!url || url === cfg.evm.rpcUrl) throw new Error("This network needs an independent second Ethereum endpoint (cfg.evm.secondViewRpcUrl), different from cfg.evm.rpcUrl, before a secret is revealed.");
    checkPub = withLogWindow(createPublicClient({ chain: evmWallet.chain, transport: http(url, { retryCount: 2 }) }), { lookback: cfg.evm.logLookbackBlocks ?? 0, chunk: cfg.evm.logChunkBlocks ?? 0 });
    await sameChain(checkPub, url); // a second view of another chain is no view of this one
  } else {
    checkPub = createPublicClient({ chain: evmWallet.chain, transport: custom(window.ethereum) });
  }
  // walletPub: the wallet's own node, which sees the wallet's pending transactions: the claim's nonce.
  const walletPub = createPublicClient({ chain: evmWallet.chain, transport: custom(window.ethereum) });
  return { pub: readPub, wallet: evmWallet, account: evmWallet.account, checkPub, walletPub };
}

// ------------------------------------------------------------------ IceRoot account

async function setIceMode(mode) {
  iceMode = mode;
  keep("iceMode", mode);
  for (const b of $("ice-mode").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  $("ice-wallet-field").hidden = mode !== "wallet";
  $("ice-key-field").hidden = mode !== "key";
  if (mode === "key") await ensureTestKey();
  refreshStart();
}

/** Restores a swap or a test key from a backup file the user picked (see src/client/restore.mjs). */
async function restoreFromFile(file) {
  if (!file) return;
  if (file.size > 200_000) throw new Error("This file is too large to be a Tidelock backup.");
  hint("Checking the backup…", "restore-hint");
  const { kind, data } = readBackup(await file.text());
  if (kind === "key") {
    if (!cfg.ice.allowTestKey) throw new Error("This network has no test keys: a test key backup cannot be used here.");
    const { loadCoreWeb } = await import("../src/iceroot/core-web.mjs");
    const core = await loadCoreWeb("iceroot_sdk_ffi.wasm");
    const chain = core.loadChain({ network: JSON.stringify(cfg.ice.network), chainId: cfg.ice.chainId, genesisHash: cfg.ice.genesisHash, relays: cfg.ice.relays });
    const current = load("testSeed", null);
    const seed = checkKeyBackup(data, { network: cfg.name, hrp: cfg.ice.hrp, derive: (x) => core.keyFromSeed(chain, x).address, current });
    if (current) return hint("This test key is already in this browser.", "restore-hint");
    const okKey = await confirmDialog({
      kind: "Restore from a backup", title: "Restore this test key?", rows: [["Address", data.address]],
      note: "Only a file you downloaded yourself: whoever made or has this file can spend from this key. A restored key only finishes the swaps made with it and moves its ROOT out (Send); it is never used for a new swap.",
      ok: "Restore", cancel: "Cancel",
    });
    if (!okKey) return hint("Not restored.", "restore-hint");
    // Marked as restored: the page cannot know who else holds this seed (see refreshStart).
    if (!keep("testSeedRestored", true) || !keep("testSeed", seed)) throw new Error("This browser could not save the key (storage full or disabled).");
    testKey = null;
    await ensureTestKey();
    return hint(`Test key restored: ${short(data.address)}. You can now restore the swaps made with it.`, "restore-hint");
  }
  if (load("testSeed", null) && cfg.ice.allowTestKey) await ensureTestKey(); // never makes a new key here: only loads the one saved
  const { rec, summary } = await checkSwapBackup(data, { m, tokens: cfg.evm.tokens, network: cfg.name, existing: swaps(), testKeyAddress: testKey?.key.address ?? null });
  const t = summary.token;
  const what = summary.side === "sell" ? `Sell ${rootFmt(summary.rootAmount)} for ${tokFmt(summary.tokenAmount, t)}` : `Buy ${rootFmt(summary.rootAmount)} for ${tokFmt(summary.tokenAmount, t)}`;
  const ok = await confirmDialog({
    kind: "Restore from a backup", title: "Restore this swap?",
    rows: [["Swap", what], ["Your IceRoot", summary.userIce], ["Your Ethereum", summary.userEvm], ["Resolver", summary.resolverEvm]],
    note: "Your lock was found on chain with these terms. Check that these are your addresses.", ok: "Restore", cancel: "Cancel",
  });
  if (!ok) return hint("Not restored.", "restore-hint");
  // Checked again now: the chain reads and the dialog took time, and save() would merge over a copy
  // of this swap saved meanwhile (the same file in another tab), dropping what it has done since.
  if (swaps()[rec.id]) throw new Error("This swap was saved in this browser while the backup was being checked (another tab?): open it from the list of swaps instead.");
  save(rec);
  hint(`Swap restored: ${what}.`, "restore-hint");
  await openFlow(rec);
}

async function ensureTestKey() {
  if (testKey) return renderTestKey();
  $("test-key").replaceChildren(el("div", { class: "r" }, el("span", { class: "k" }, "Key"), el("span", { class: "v" }, "loading the IceRoot core…"), el("span")));
  const { loadCoreWeb } = await import("../src/iceroot/core-web.mjs");
  const core = await loadCoreWeb("iceroot_sdk_ffi.wasm");
  const chain = core.loadChain({ network: JSON.stringify(cfg.ice.network), chainId: cfg.ice.chainId, genesisHash: cfg.ice.genesisHash, relays: cfg.ice.relays });
  // A key is shown (and can be funded) only once this browser has saved it: a key it did not keep
  // would be gone at the next load, with whatever was sent to it. One tab at a time makes it, and
  // whatever is saved when it is done is the key, so two tabs never end up with two keys.
  let seed;
  try {
    seed = await (navigator.locks ? navigator.locks.request("tidelock-test-key", makeOrLoadSeed) : makeOrLoadSeed());
  } catch (e) {
    $("test-key").replaceChildren(el("div", { class: "r" }, el("span", { class: "k" }, "Key"), el("span", { class: "v" }, e.message), el("span")));
    throw e;
  }
  testKey = { core, chain, key: core.keyFromSeed(chain, seed), seed };
  renderTestKey();
}

function makeOrLoadSeed() {
  const saved = load("testSeed", null);
  if (saved) return saved;
  const seed = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (!keep("testSeedRestored", false) || !keep("testSeed", seed) || load("testSeed", null) !== seed) {
    throw new Error("This browser could not save a test key (storage full or disabled for this site), so none was made: a key it cannot keep would be lost at the next load. Free some space for this site, or allow it to store data, and try again.");
  }
  return seed;
}

async function renderTestKey() {
  const bal = await ice.balance(testKey.key.address).catch(() => null);
  // Another tab, or a cleared site storage, may have replaced or removed the saved key meanwhile.
  const lost = load("testSeed", null) !== testKey.seed;
  $("test-key").replaceChildren(
    ...(lost ? [el("div", { class: "r" }, el("span", { class: "k" }, "Warning"), el("span", { class: "v" }, "This browser no longer holds this key (its storage was cleared or replaced). Download its backup now and fund nothing more."), el("span"))] : []),
    el("div", { class: "r" }, el("span", { class: "k" }, "Address"), el("span", { class: "v" }, testKey.key.address), copyBtn(testKey.key.address)),
    el("div", { class: "r" }, el("span", { class: "k" }, "Balance"), el("span", { class: "v" }, bal == null ? "unknown" : rootFmt(bal)), el("button", { class: "copy", type: "button", onclick: renderTestKey }, "refresh")),
    ...(load("testSeedRestored", false) ? [el("div", { class: "r" }, el("span", { class: "k" }, "Origin"), el("span", { class: "v" }, "restored from a backup file: whoever has that file can spend from this key. Do not fund it; finish its swaps and send its ROOT to your own wallet."), el("span"))] : []),
    el("div", { class: "r" }, el("span", { class: "k" }, "Backup"), el("span", { class: "v" }, "the key's seed, for a refund from another device"), el("button", { class: "copy", type: "button", onclick: () => download("tidelock-test-key.json", JSON.stringify({ network: cfg.name, address: testKey.key.address, seed: testKey.seed }, null, 2)) }, "download")),
    el("div", { class: "r" }, el("span", { class: "k" }, "Send"), el("span", { class: "v" }, "move ROOT from this key to your own wallet"), el("button", { class: "copy", type: "button", onclick: () => ($("send-form").hidden = !$("send-form").hidden) }, "send")),
    el("div", { id: "send-form", hidden: true },
      el("label", { class: "field" }, el("span", {}, "To (your IceRoot address)"), el("input", { id: "send-to", class: "mono", autocomplete: "off", spellcheck: "false", placeholder: `${cfg.ice.hrp}1…` })),
      el("label", { class: "field" }, el("span", {}, "Amount (ROOT)"), el("input", { id: "send-amount", inputmode: "decimal", autocomplete: "off", placeholder: "0.0" })),
      el("div", { class: "actions" },
        el("button", { class: "ghost small", type: "button", onclick: () => sendMax().catch((e) => hint(e.shortMessage ?? e.message, "send-hint")) }, "max"),
        el("button", { class: "primary", type: "button", onclick: () => sendFromTestKey().catch((e) => hint(e.shortMessage ?? e.message, "send-hint")) }, "Send")),
      el("p", { class: "hint", id: "send-hint" })),
  );
  refreshStart();
}

/** The destination and amount of a transfer from the test key, checked; throws a readable error. */
function sendTerms(requireAmount = true) {
  const to = $("send-to").value.trim();
  if (!isIceAddress(to, cfg.ice.hrp)) throw new Error(`Enter an IceRoot address of this network (${cfg.ice.hrp}1…).`);
  if (!isIceAddressChecked(to, cfg.ice.hrp)) throw new Error("This IceRoot address has a typing error (its checksum does not match): copy it again from your wallet.");
  if (to === testKey.key.address) throw new Error("That is this key's own address.");
  if (!requireAmount) return { to };
  let amount;
  try { amount = parseUnits($("send-amount").value.trim() || "0", 18); } catch { throw new Error("Enter an amount of ROOT, for example 12.5"); }
  if (amount <= 0n) throw new Error("Enter an amount greater than zero.");
  return { to, amount };
}

/**
 * What the unfinished swaps of this key still need from it. A purchase whose secret is out must
 * claim its ROOT FROM this key, again until it lands: nothing is sent while one is open. Every other
 * unfinished swap keeps two fees here (its claim or its refund, and one resend).
 */
function keyDuties(fee) {
  const open = Object.values(swaps()).filter((r) => r.quote && r.iceMode === "key" && r.request?.userIce === testKey.key.address && !["completed", "refunded", "no_quote", "failed"].includes(r.state));
  const mustClaim = open.filter((r) => r.side === "buy" && !secretStillPrivate(r));
  if (mustClaim.length) throw new Error("A purchase made with this key still has to claim its ROOT, and the claim fee is paid from this key: finish that swap first.");
  return BigInt(open.length) * 2n * (fee ?? 0n);
}

/**
 * Brings the unfinished swaps of this key up to date from the chains (read only: nothing is signed),
 * so a swap that finished while the page was closed no longer holds back Send.
 */
async function refreshKeySwaps() {
  const open = Object.values(swaps()).filter((r) => r.quote && r.iceMode === "key" && r.request?.userIce === testKey.key.address && !["completed", "refunded", "no_quote", "failed"].includes(r.state) && r.id !== current?.id);
  for (const r of open) {
    try {
      await advance(m, r, { persist: (x) => save(x) });
      save(r);
    } catch { /* a read that fails leaves the record as it was: Send stays careful */ }
  }
  renderHistory();
}

/** Fills in the whole balance less the transfer fee and what the swaps of this key still need. */
async function sendMax() {
  const { to } = sendTerms(false);
  const bal = await ice.balance(testKey.key.address);
  const fee = (await keySigner({ ...testKey, ice, iceAll }).transferFee({ to, amount: bal })) ?? 0n;
  await refreshKeySwaps();
  const reserve = keyDuties(fee);
  if (bal <= fee + reserve) throw new Error(`Nothing to send: the balance does not cover the fee${reserve ? ` and the ${rootFmt(reserve)} kept for the fees of this key's unfinished swaps` : ""}.`);
  $("send-amount").value = formatUnits(bal - fee - reserve, 18, 18);
}

/** Sends ROOT from the test key to an address the user typed, after a check of balance and fee and a confirmation. */
let sending = false; // one transfer at a time: a second click while one is out is refused
async function sendFromTestKey() {
  if (sending) throw new Error("A transfer is being sent: wait for it.");
  sending = true;
  try {
    await sendOnce();
  } finally {
    sending = false;
  }
}
async function sendOnce() {
  const { to, amount } = sendTerms();
  const signer = keySigner({ ...testKey, ice, iceAll });
  const [bal, fee] = await Promise.all([ice.balance(testKey.key.address), signer.transferFee({ to, amount })]);
  await refreshKeySwaps();
  const reserve = keyDuties(fee);
  if (amount + (fee ?? 0n) + reserve > bal) throw new Error(`Not enough ROOT: the balance is ${rootFmt(bal)}${fee != null ? ` and the fee ${rootFmt(fee)}` : ""}${reserve ? `, and ${rootFmt(reserve)} stays for the fees of this key's unfinished swaps` : ""}. Use "max".`);
  const okSend = await confirmDialog({
    kind: "Send from the test key", title: `Send ${rootFmt(amount)}`,
    rows: [["To", to], ...(fee != null ? [["Network fee", rootFmt(fee)]] : []), ["From", testKey.key.address]],
    note: "Check that the address is yours. A transfer cannot be undone.", ok: "Send", cancel: "Cancel",
  });
  if (!okSend) return hint("Not sent.", "send-hint");
  hint("Sending…", "send-hint");
  const id = await signer.transfer({ to, amount });
  hint(`Sent ${rootFmt(amount)} to ${short(to)}. Transaction ${short(String(id))}. The balance updates within a minute.`, "send-hint");
  setTimeout(() => renderTestKey().catch(() => {}), 20_000);
}

const iceAddress = () => (iceMode === "key" ? testKey?.key.address : $("ice-address").value.trim());
const iceSigner = () => (iceMode === "key" && testKey ? keySigner({ ...testKey, ice, iceAll }) : manualSigner(iceAddress()));

// ------------------------------------------------------------------ the form

function setSide(next) {
  side = next;
  $("tab-sell").setAttribute("aria-selected", String(side === "sell"));
  $("tab-buy").setAttribute("aria-selected", String(side === "buy"));
  $("amount-label").textContent = side === "sell" ? "You sell" : "You buy";
  $("token-label").textContent = side === "sell" ? "You receive" : "You pay with";
  $("quote-label").textContent = side === "sell" ? "You receive about" : "You pay about";
  renderTokens();
  renderIndicative();
  refreshStart();
}

function renderTokens() {
  $("tokens").replaceChildren(...cfg.evm.tokens.map((t) => el("button", { type: "button", "aria-pressed": String(t === token), onclick: () => { token = t; setSide(side); } }, t.symbol)));
  $("evm-label").textContent = side === "sell" ? `${token.symbol} goes to` : `${token.symbol} comes from`;
}

function rootUnits() {
  try {
    const u = parseUnits($("amount").value || "0", 18);
    return u > 0n ? u : null;
  } catch {
    return null;
  }
}

function renderIndicative() {
  const units = rootUnits();
  const best = m.indicative(side, token.address, units);
  $("quote-resolvers").textContent = String(m.resolvers().length);
  if (!best) {
    $("quote-price").textContent = m.resolvers().length ? "no resolver covers this amount now" : "waiting for resolvers…";
    $("quote-amount").textContent = "—";
    return;
  }
  $("quote-price").textContent = `${tokFmt(best.price)} per ROOT`;
  $("quote-amount").textContent = units ? tokFmt(quoteAmount(units, best.price)) : "—";
}

function refreshStart() {
  const units = rootUnits();
  const iceOk = isIceAddress(iceAddress() ?? "", cfg.ice.hrp);
  let why = "";
  if (!account) why = "Connect your Ethereum wallet to continue.";
  else if (!iceOk) why = iceMode === "key" ? "Loading the test key…" : `Enter your IceRoot address (it starts with ${cfg.ice.hrp}1).`;
  // One wrong character still has the right shape: the checksum catches it before anything is locked.
  else if (!isIceAddressChecked(iceAddress(), cfg.ice.hrp)) why = "This IceRoot address has a typing error (its checksum does not match): copy it again from your IceRoot wallet.";
  else if (iceMode === "key" && load("testSeedRestored", false)) why = "This test key was restored from a file, so someone else may hold it: it only finishes its own swaps and sends its ROOT out. Use your desktop wallet for a new swap.";
  else if (!units) why = "Enter an amount.";
  $("start").disabled = Boolean(why);
  hint(why);
}

// ------------------------------------------------------------------ quotes

async function getQuotes() {
  if (iceMode === "key" && load("testSeedRestored", false)) throw new Error("A restored test key is never used for a new swap.");
  if (!isIceAddressChecked(iceAddress() ?? "", cfg.ice.hrp)) throw new Error("This IceRoot address has a typing error (its checksum does not match): copy it again from your IceRoot wallet.");
  $("start").disabled = true;
  hint("Asking the resolvers for firm quotes…");
  const rec = await requestQuotes(m, { side, token: token.address, rootAmount: rootUnits().toString(), userIce: iceAddress(), userEvm: account, waitMs: cfg.board.quoteWaitMs ?? 12_000 });
  rec.iceMode = iceMode;
  rec.tokenInfo = { symbol: token.symbol, decimals: token.decimals };
  $("start").disabled = false;
  if (!rec.quotes.length) {
    hint(`No firm quote came back.${rec.problems.length ? ` (${rec.problems.slice(0, 2).join("; ")})` : ""} Try another amount or try again in a minute.`);
    return;
  }
  hint("");
  showQuotes(rec);
}

function showQuotes(rec) {
  $("swap").hidden = true;
  $("quotes").hidden = false;
  const t = tokenOf(rec.request.token);
  $("quotes-title").textContent = rec.side === "sell" ? `Sell ${rootFmt(rec.request.rootAmount)} for ${t.symbol}` : `Buy ${rootFmt(rec.request.rootAmount)} with ${t.symbol}`;
  const until = Math.min(...rec.quotes.map((q) => q.validUntil));
  $("quotes-hint").textContent = `Quotes hold until ${new Date(until * 1000).toLocaleTimeString()}. Nothing is locked until you take one.`;
  $("quotes-list").replaceChildren(...rec.quotes.map((q, i) => {
    const a = m.announces.get(q.resolverEvm.toLowerCase());
    return el("li", {},
      el("div", { class: "q-main" },
        el("strong", {}, `${rec.side === "sell" ? "You receive" : "You pay"} ${tokFmt(q.tokenAmount, t)}`),
        el("span", { class: "dim" }, `${a?.name || "Resolver"} · ${short(q.resolverEvm)}${i === 0 ? " · best" : ""}`),
        el("span", { class: `status ${q.risk?.ok === false ? "bad" : q.risk?.incomplete ? "warn" : "ok"}` }, q.risk ? (q.risk.incomplete ? `risk check incomplete: ${q.risk.incomplete}` : `risk check passed (${q.risk.checked.join(", ")})`) : "risk check not run")),
      el("button", { class: "primary", type: "button", onclick: (ev) => take(rec, q, ev.target) }, "Take"));
  }));
}

async function take(rec, q, btn) {
  btn.disabled = true;
  try {
    if (rec.side === "buy") await evmAct();
    $("quotes-hint").textContent = rec.side === "buy" ? "Confirm in your wallet: first the approval (USDC only), then the lock." : iceMode === "key" ? "Locking your ROOT with the key in this tab…" : "";
    save(rec); // the secret is on this device before anything is locked
    await takeQuote(m, rec, q, rec.side === "sell" ? { iceSigner: iceSigner(), persist: save } : { evm: await evmAct(), persist: save });
    save(rec);
    $("quotes").hidden = true;
    openFlow(rec);
  } catch (e) {
    // Nothing was locked (refused in the wallet, not enough balance…): the quote can be taken again
    // while it is valid. If a lock may have gone out, keep the swap so the page can find it.
    if (!rec.userLock && !rec.userLockTx && (rec.side === "buy" || iceMode === "key")) {
      rec.quote = null;
      rec.state = "quoted";
      btn.disabled = false;
    }
    $("quotes-hint").textContent = e.shortMessage ?? e.message;
    try { save(rec); } catch { /* the message above already says what failed */ }
    if (rec.quote) openFlow(rec);
  }
}

// ------------------------------------------------------------------ the swap on screen

let held = null; // the Web Lock this tab holds on the swap on screen: one tab drives a swap at a time
// Tabs of this page talk on one channel: "Continue here" asks the tab that holds a swap to let it go.
const tabs = typeof BroadcastChannel === "function" ? new BroadcastChannel("tidelock-tabs") : null;
if (tabs) tabs.onmessage = (e) => {
  if (e.data?.release && current?.id === e.data.release) {
    closeFlow();
    hint("This swap was opened in another tab: it continues there.", "history-hint");
  }
};
window.addEventListener("storage", (e) => { if (e.key === null || String(e.key).includes("swaps")) renderHistory(); });
async function holdSwap(id) {
  if (!navigator.locks) return true;
  held?.release();
  return new Promise((ok) => {
    navigator.locks.request(`tidelock-swap-${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) return ok(false);
      return new Promise((release) => { held = { release }; ok(true); });
    });
  });
}

async function openFlow(rec) {
  if (!(await holdSwap(rec.id))) {
    // another tab of this page drives this swap: offer to move it here (that tab lets it go and stops)
    const box = $("history-hint");
    box.replaceChildren("This swap is open in another tab of this page. ");
    if (tabs) box.append(el("button", { class: "ghost small takeover", type: "button", onclick: async () => {
      box.textContent = "Moving it to this tab…";
      tabs.postMessage({ release: rec.id });
      await new Promise((r) => setTimeout(r, 600));
      if (await holdSwap(rec.id)) { held?.release(); held = null; box.textContent = ""; openFlow(rec); }
      else box.textContent = "The other tab did not let it go: close it, then open the swap here.";
    } }, "Continue here"));
    else box.append("Continue it there, or close that tab first.");
    $("history").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  rec = swaps()[rec.id] ? merge(swaps()[rec.id], rec) : rec; // the latest saved copy
  current = rec;
  $("swap").hidden = true;
  $("quotes").hidden = true;
  $("flow").hidden = false;
  hint("", "history-hint");
  renderFlow();
  $("flow").scrollIntoView({ behavior: "smooth", block: "start" });
  clearInterval(timer);
  timer = setInterval(tick, 10_000);
  tick();
}

function closeFlow() {
  clearInterval(timer);
  held?.release();
  held = null;
  current = null;
  $("flow").hidden = true;
  $("swap").hidden = false;
}

let ticking = false;
let finality = null; // { height, finalizedHeight } of IceRoot, for the waiting step
async function tick(act = {}) {
  if (!current || ticking) return;
  ticking = true;
  try {
    if ((current.side === "sell" && current.state === "user_locked") || (current.side === "buy" && current.state === "resolver_locked")) finality = await ice.status().catch(() => finality);
    await advance(m, current, { ...act, persist: (r) => save(r) });
    save(current);
  } catch (e) {
    current.next = act.evm || act.iceSigner ? `Not sent: ${e.shortMessage ?? e.message}` : `Could not read the chains just now (${e.shortMessage ?? e.message}). Retrying.`;
  } finally {
    ticking = false;
    renderFlow();
  }
}

const STEP_OF = { locking: 1, user_locked: 2, resolver_locked: 2, ready_to_claim: 3, claiming: 3, claimed: 4, completed: 5 };

function renderFlow() {
  const rec = current;
  if (!rec) return;
  const t = tokenOf(rec.request.token) ?? rec.tokenInfo;
  const q = rec.quote;
  const sell = rec.side === "sell";
  $("flow-kind").textContent = sell ? "Sell ROOT" : "Buy ROOT";
  $("flow-title").textContent = sell ? `${rootFmt(rec.request.rootAmount)} → ${tokFmt(q.tokenAmount, t)}` : `${tokFmt(q.tokenAmount, t)} → ${rootFmt(rec.request.rootAmount)}`;
  const refunding = ["refund_due", "refunding", "refunded"].includes(rec.state);
  const at = refunding ? -1 : STEP_OF[rec.state] ?? 1;
  const manual = rec.iceMode !== "key";
  const steps = sell ? [
    ["Quote taken", `${tokFmt(q.tokenAmount, t)} from resolver ${short(q.resolverEvm)}.`],
    ["Lock your ROOT on IceRoot", manual && !rec.userLock ? lockInstructions(rec) : rec.userLock ? kv([["Your lock", rec.userLock]]) : "Locking with the key in this tab…"],
    [`The resolver locks ${t.symbol} for you`, finalityWait(rec)],
    [`Claim your ${t.symbol}`, el("div", {}, el("p", {}, "Every check passed: the lock is for you, from the resolver, with your hash lock, the quoted amount and enough time left. Claiming reveals the secret, which lets the resolver take the ROOT."), el("div", { class: "actions" }, el("button", { class: "primary", type: "button", onclick: () => doClaim() }, `Claim ${tokFmt(q.tokenAmount, t)}`)))],
    ["The resolver takes the ROOT", "With the secret your claim revealed."],
  ] : [
    ["Quote taken", `${rootFmt(rec.request.rootAmount)} from resolver ${short(q.resolverEvm)}.`],
    [`Lock your ${t.symbol}`, rec.userLock ? kv([["Your lock", rec.userLock]]) : "Confirm in your wallet."],
    ["The resolver locks ROOT for you", buyWait(rec, t)],
    ["Claim your ROOT", manual ? claimInstructions(rec) : el("div", {}, el("p", {}, "Every check passed. Claiming reveals the secret, which lets the resolver take the tokens."), el("div", { class: "actions" }, el("button", { class: "primary", type: "button", onclick: () => doClaim() }, `Claim ${rootFmt(rec.request.rootAmount)}`)))],
    [`The resolver takes the ${t.symbol}`, "With the secret your claim revealed."],
  ];
  const lis = steps.map(([h, body], i) => {
    const cls = refunding ? (i <= 1 ? "done" : "") : i < at || rec.state === "completed" ? "done" : i === at ? "active" : "";
    return el("li", { class: `step ${cls}` }, el("span", { class: "dot" }), el("h3", {}, h), el("div", { class: "body" }, typeof body === "string" ? el("p", {}, body) : body));
  });
  if (refunding) lis.push(el("li", { class: "step failed" }, el("span", { class: "dot" }), el("h3", {}, sell ? "Take your ROOT back" : `Take your ${t.symbol} back`), el("div", { class: "body" }, refundBody(rec, t))));
  $("steps").replaceChildren(...lis);
  $("flow-next").textContent = rec.next ?? "";
  $("flow-next").className = `status ${rec.state === "completed" ? "ok" : refunding ? "warn" : ""}`;
  $("flow-tools").replaceChildren(...[
    secretStillPrivate(rec) ? el("button", { class: "ghost small", type: "button", onclick: () => backup(rec) }, "Download backup (keep it private)") : null,
    ["completed", "refunded", "claimed"].includes(rec.state) ? el("button", { class: "ghost small", type: "button", onclick: () => receipt(rec).catch((e) => ($("flow-next").textContent = e.message)) }, "Download receipt (PDF)") : null,
  ].filter(Boolean));
}

/** The waiting step of a sale, with the live reason and time: IceRoot finality, not a stuck swap. */
function finalityWait(rec) {
  const secs = cfg.ice.blockSeconds ?? 8;
  const why = "The resolver sends nothing until IceRoot marks your lock final, so a chain reorganization cannot undo it. This wait is set by the IceRoot network, not by the resolver, and usually takes about 10 minutes. Your ROOT stay in the lock, which only you can take back if the swap does not complete.";
  const lockHeight = rec.iceExpiryHeight != null ? rec.iceExpiryHeight - m.timing.iceLongBlocks : null;
  if (rec.state !== "user_locked" || !finality?.finalizedHeight || lockHeight == null) return why;
  const left = Math.max(0, lockHeight + 1 - finality.finalizedHeight);
  const live = left > 0
    ? `IceRoot has finalized up to block ${finality.finalizedHeight}; your lock is at about block ${lockHeight + 1}: about ${left} blocks, ${Math.max(1, Math.ceil((left * secs) / 60))} min, to go.`
    : "Your lock is final on IceRoot. The resolver is locking now: usually under a minute on Ethereum.";
  return el("div", {}, el("p", {}, why), el("p", { class: "dim" }, live));
}

/** The waiting steps of a purchase, with the live reason and time, so a normal wait never looks stuck. */
function buyWait(rec, t) {
  const secs = cfg.ice.blockSeconds ?? 8;
  // A lock too close to its expiry, or a swap that failed: the reason, never "nothing is wrong".
  if (rec.claimBlocked || rec.state === "failed") return el("p", {}, rec.next ?? "");
  if (rec.state === "user_locked" || !rec.resolverLockHeight) {
    return el("div", {},
      el("p", {}, `The resolver locks nothing until your ${t.symbol} lock has a few confirmations on Ethereum, so a chain reorganization cannot undo it. This usually takes a minute or two. Your ${t.symbol} stay in the lock, which only you can take back if the swap does not complete.`));
  }
  const why = "The resolver has locked your ROOT. Before claiming, this page waits until IceRoot marks that lock final, so a chain reorganization cannot undo it. This wait is set by the IceRoot network, not by the resolver, and usually takes about 10 minutes. Nothing is wrong: as soon as it is final, a Claim button appears here.";
  if (!finality?.finalizedHeight) return el("p", {}, why);
  const left = Math.max(0, rec.resolverLockHeight + 1 - finality.finalizedHeight);
  const live = left > 0
    ? `IceRoot has finalized up to block ${finality.finalizedHeight}; the resolver's lock is at block ${rec.resolverLockHeight}: about ${left} blocks, ${Math.max(1, Math.ceil((left * secs) / 60))} min, to go.`
    : "The resolver's lock is final on IceRoot: claim below.";
  return el("div", {}, el("p", {}, why), el("p", { class: "dim" }, live));
}

function lockInstructions(rec) {
  return el("div", {},
    el("p", {}, `In the IceRoot desktop wallet open More → Locks → Lock with a hash, choose “I have a hash”, and enter exactly these values before ${new Date((rec.quote.validUntil + 120) * 1000).toLocaleTimeString()}:`),
    kv([["Recipient", rec.quote.resolverIce], ["Amount", formatUnits(rec.request.rootAmount, 18)], ["Hash lock", rec.request.hashLock], ["Expiry height", String(rec.iceExpiryHeight)]]),
    el("p", { class: "dim" }, "Never enter the secret in the wallet at this step. This page finds your lock on IceRoot by itself."));
}

function claimInstructions(rec) {
  if (rec.state !== "ready_to_claim") return el("p", {}, "When the resolver's lock passes every check, the secret appears here.");
  // Shown is as good as sent: from now on the swap treats the secret as public (claims are urged,
  // never hidden again, and no "keep it private" backup is offered).
  if (!rec.secretOut) {
    rec.secretOut = true;
    save(rec);
  }
  return el("div", {},
    el("p", {}, "Every check passed. In the IceRoot desktop wallet open More → Locks → Claim, and enter:"),
    kv([["Lock", rec.resolverLock], ["Secret", rec.secret]]),
    el("p", { class: "dim" }, "The claim reveals the secret on IceRoot; the resolver then takes the tokens."));
}

function refundBody(rec, t) {
  if (rec.state === "refunded") return el("p", {}, "Done: it is back with you.");
  if (rec.side === "buy") return el("div", {}, el("p", {}, `The swap did not complete. Your ${t.symbol} are refundable now.`), el("div", { class: "actions" }, el("button", { class: "primary", type: "button", onclick: () => doRefund() }, "Refund")));
  if (rec.iceMode === "key") return el("div", {}, el("p", {}, "The swap did not complete. Your ROOT lock has expired."), el("div", { class: "actions" }, el("button", { class: "primary", type: "button", onclick: () => doRefund() }, "Take back")));
  return el("p", {}, `The swap did not complete. In the IceRoot desktop wallet open More → Locks, find lock ${short(rec.userLock)} and press “Take back”. Never reveal your secret now.`);
}

/** The IceRoot signer of a swap: the tab's test key it was made with, or the desktop wallet. */
async function signerFor(rec) {
  if (rec.iceMode !== "key") return manualSigner(rec.request.userIce);
  await ensureTestKey();
  if (testKey.key.address !== rec.request.userIce) throw new Error("This swap was made with another test key than the one in this browser.");
  return keySigner({ ...testKey, ice, iceAll });
}

async function doClaim() {
  const rec = current;
  try {
    if (rec.side === "sell") await tick({ evm: await evmAct() });
    else await tick({ iceSigner: await signerFor(rec) });
  } catch (e) {
    $("flow-next").textContent = e.shortMessage ?? e.message;
  }
}

async function doRefund() {
  const rec = current;
  try {
    if (rec.side === "buy") await tick({ evm: await evmAct() });
    else await tick({ iceSigner: await signerFor(rec) });
  } catch (e) {
    $("flow-next").textContent = e.shortMessage ?? e.message;
  }
}

function backup(rec) {
  download(`tidelock-swap-${rec.id.slice(0, 10)}.json`, JSON.stringify({ warning: "This file holds the secret of an unfinished swap. Keep it private; never send it to anyone.", network: cfg.name, swap: rec }, null, 2));
}

async function receipt(rec) {
  const t = tokenOf(rec.request.token) ?? rec.tokenInfo;
  const r = await buildReceipt(m, rec, { token: t, links: cfg.links ?? {}, network: { iceName: cfg.ice.name, evmName: cfg.evm.name } });
  download(`tidelock-receipt-${rec.id.slice(0, 10)}.pdf`, await receiptPdf(r), "application/pdf");
  download(`tidelock-receipt-${rec.id.slice(0, 10)}.json`, JSON.stringify(r, null, 2));
}

async function provenance() {
  const address = $("prov-address").value.trim() || iceAddress();
  if (!isIceAddressChecked(address ?? "", cfg.ice.hrp)) throw new Error("Enter an IceRoot address of this network (check it for typing errors).");
  if (!indexer) throw new Error("No IceRoot indexer is configured for this network.");
  hint("Reading the indexer…", "prov-hint");
  const from = $("prov-from").value ? Date.parse(`${$("prov-from").value}T00:00:00Z`) : null;
  const to = $("prov-to").value ? Date.parse(`${$("prov-to").value}T23:59:59Z`) : null;
  const p = await buildProvenance({ indexer, address, swaps: Object.values(swaps()), from, to, links: cfg.links ?? {} });
  download(`tidelock-provenance-${address.slice(0, 14)}.html`, provenanceHtml(p), "text/html");
  download(`tidelock-provenance-${address.slice(0, 14)}.json`, JSON.stringify(p, null, 2));
  hint(`Done: ${p.credits.length} credits.${p.incomplete?.length ? ` Incomplete: ${p.incomplete.join("; ")}.` : ""}`, "prov-hint");
}

// ------------------------------------------------------------------ history

// what a swap needs from its owner, in plain words, from its saved state (opening it refreshes it from the chains)
const DONE = new Set(["completed", "refunded", "failed", "no_quote"]);
function swapStatus(r) {
  const s = String(r.state);
  if (s === "ready_to_claim") return { text: "Claim ready", need: true };
  if (s === "refund_due") return { text: "Refund ready", need: true };
  if (s === "quoted" || s === "locking") return { text: r.userLock || r.userLockTx ? "Locking" : "Lock your side", need: !(r.userLock || r.userLockTx) };
  if (s === "user_locked") return { text: "Waiting for the resolver" };
  if (s === "resolver_locked") return { text: "Resolver locked · open to check" };
  if (s === "claiming" || s === "claimed") return { text: "Claimed · finishing" };
  if (s === "refunding") return { text: "Refunding" };
  if (s === "completed") return { text: "Completed", ok: true };
  if (s === "refunded") return { text: "Refunded", warn: true };
  return { text: s.replace(/_/g, " "), warn: s === "failed" };
}

function renderHistory() {
  const all = Object.values(swaps()).filter((r) => r.quote);
  const open = all.filter((r) => !DONE.has(r.state));
  // swaps still under way first, newest first, then the finished ones
  const list = [...open.sort((a, b) => b.createdAt - a.createdAt), ...all.filter((r) => DONE.has(r.state)).sort((a, b) => b.createdAt - a.createdAt)].slice(0, 30);
  $("history").hidden = list.length === 0;
  const needs = open.filter((r) => swapStatus(r).need).length;
  $("history-sum").textContent = open.length ? `${open.length} under way${needs ? ` · ${needs} need${needs === 1 ? "s" : ""} you` : ""}` : "";
  const nav = $("nav-swaps");
  nav.hidden = list.length === 0;
  nav.replaceChildren("My swaps", ...(open.length ? [el("span", { class: "count" }, String(open.length))] : []));
  nav.onclick = () => $("history").scrollIntoView({ behavior: "smooth", block: "start" });
  $("history-list").replaceChildren(...list.map((r) => {
    try {
      const t = tokenOf(r.request.token) ?? r.tokenInfo;
      const st = swapStatus(r);
      const when = r.createdAt ? new Date(r.createdAt * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "";
      return el("li", { class: DONE.has(r.state) ? "" : "active-swap", onclick: () => openFlow(r), title: "Open this swap" },
        el("span", {}, `${r.side === "sell" ? "Sell" : "Buy"} ${rootFmt(r.request.rootAmount)} · ${tokFmt(r.quote.tokenAmount, t)}`, el("span", { class: "sub" }, `${when} · ${String(r.id ?? "").slice(0, 8)}`)),
        el("span", { class: `status${st.need ? " need" : st.ok ? " ok" : st.warn ? " warn" : ""}` }, st.text));
    } catch {
      return el("li", {}, el("span", {}, `A swap record this page cannot read (${String(r.id ?? "").slice(0, 10)}…)`), el("span", { class: "status warn" }, "unreadable"));
    }
  }));
}

init().catch((e) => hint(`Could not start: ${e.message}`));
