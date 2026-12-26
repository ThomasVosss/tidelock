// Shared helpers for the IceRoot-side PoCs: crafted relays (in-process HTTP servers that speak the
// node API's POST JSON shape), a rewriting proxy in front of a real devnet node, and devnet setup.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEVNET_DIR = process.env.AUDIT_DEVNET ?? "/tmp/audit-ice/dn";
export const DEVNET_API = process.env.AUDIT_DEVNET_API ?? "http://127.49.0.11:27669/api";
export const NETWORK_ID = { blockchain: "iceroot", network: "devnet" };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A relay whose answers are made by `handler(route, body)`; return an object (JSON 200), or
 * { status, json } for another status. /network/list is answered by default.
 */
export async function fakeRelay(handler) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const route = req.url.replace(/^\/api/, "");
    let out = route === "/network/list" ? { network_identifiers: [NETWORK_ID] } : undefined;
    const h = await handler(route, body);
    if (h !== undefined) out = h;
    const status = out?.status && out?.json ? out.status : out === undefined ? 404 : 200;
    const json = out?.status && out?.json ? out.json : out ?? { message: "lock_not_found" };
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/api`, close: () => new Promise((r) => server.close(r)) };
}

/** A proxy in front of `target`: forwards every call, and `rewrite(route, json, body)` may change the answer. */
export async function proxyRelay(target, rewrite = () => {}, { onRequest = () => {} } = {}) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const route = req.url.replace(/^\/api/, "");
    const body = raw ? JSON.parse(raw) : {};
    onRequest(route, body);
    const up = await fetch(`${target}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    const text = await up.text();
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    if (json) {
      const r = rewrite(route, json, body);
      if (r !== undefined) json = r;
    }
    res.writeHead(up.status, { "content-type": "application/json" });
    res.end(json ? JSON.stringify(json) : text);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/api`, close: () => new Promise((r) => server.close(r)) };
}

/** A /lock answer as the real node writes it (shape copied from a devnet node). */
export function lockAnswer({ lockId, sender, recipient, amount, hashLock, expiryHeight, createdHeight = 100, state = "open", assetId = "0".repeat(64), symbol = "ROOT", tip = 200, finalized = null, secret = null }) {
  return {
    block_identifier: { index: tip, hash: "ab".repeat(32) },
    timestamp: Date.now(),
    lock: {
      lock_id: lockId, kind: "htlc",
      currency: { symbol, decimals: 18, metadata: { asset_id: assetId } },
      amount: String(amount), sender, recipient, state,
      created: createdHeight == null ? null : { transaction_identifier: { hash: lockId }, height: createdHeight },
      closed: null, secret, hash_lock: hashLock, expiry_height: expiryHeight,
      expiry_final: finalized != null && finalized >= expiryHeight, safe_claim_until_height: expiryHeight,
    },
  };
}

/** A /network/status answer as the real node writes it. */
export function statusAnswer({ tip, finalized, timestampMs = Date.now(), synced = true, chainId = 27668, genesis = "c6".repeat(32), dropFinalized = false }) {
  const metadata = { chain_id: chainId, protocol_version: 1, software_version: "0.2.0", round: 1, seats: 53 };
  if (!dropFinalized) metadata.finalized_height = finalized;
  return {
    current_block_identifier: { index: tip, hash: "cd".repeat(32) },
    current_block_timestamp: timestampMs,
    genesis_block_identifier: { index: 1, hash: genesis },
    sync_status: { current_index: tip, stage: synced ? "idle" : "syncing", synced },
    metadata,
  };
}

/** Whether a devnet node answers. */
export async function devnetUp() {
  if (!existsSync(join(DEVNET_DIR, "genesis/wallets.json"))) return false;
  try {
    const r = await fetch(`${DEVNET_API}/network/list`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** The core, the devnet chain and the genesis wallets (public devnet fixtures). */
export async function devnet() {
  const { loadCore } = await import("../../src/iceroot/core.mjs");
  const network = readFileSync(join(DEVNET_DIR, "genesis/crypto/network.json"), "utf8");
  const manifest = JSON.parse(readFileSync(join(DEVNET_DIR, "devnet.json"), "utf8"));
  const wallets = JSON.parse(readFileSync(join(DEVNET_DIR, "genesis/wallets.json"), "utf8"));
  const core = await loadCore();
  const chain = core.loadChain({ network, chainId: JSON.parse(network).chainId, genesisHash: manifest.genesisHash });
  return { core, chain, wallets, network, genesisHash: manifest.genesisHash, hrp: JSON.parse(network).hrp };
}

export async function waitFor(fn, what, seconds = 120) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`timed out: ${what}`);
}

/** Random 32-byte hex. */
export const hex32 = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Two valid-looking IceRoot addresses (devnet/testnet prefix). */
export const ADDR = {
  user: "tice1382w8enc8x9lc06pj4hvxvwcqsettr4pfkyjw77zx2elga80kznqdt5kmt",
  resolver: "tice1agtt88gymt5gya9zpxkrn2r664mz8psp3eaef7lwfz44u8g8tfnqmmga4p",
};
