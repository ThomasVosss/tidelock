// Shared helpers for the chain-level PoCs (round 2): the devnet location, a fault-injecting proxy in
// front of an IceRoot node API, and the user's IceRoot key signer.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { keySigner } from "../../src/client/swap.mjs";

export const HEARTWOOD = process.env.HEARTWOOD ?? "/tmp/iceroot/heartwood-core/target/release/heartwood";
export const DEVNET_DIR = process.env.R2_DEVNET ?? "/tmp/r2-chain/devnet";
export const DEVNET_API = process.env.R2_DEVNET_API ?? "http://127.83.0.11:27669/api";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function devnetUp() {
  if (!existsSync(join(DEVNET_DIR, "genesis/wallets.json"))) return false;
  try {
    const r = await fetch(`${DEVNET_API}/network/list`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

export async function devnet() {
  const { loadCore } = await import("../../src/iceroot/core.mjs");
  const network = readFileSync(join(DEVNET_DIR, "genesis/crypto/network.json"), "utf8");
  const manifest = JSON.parse(readFileSync(join(DEVNET_DIR, "devnet.json"), "utf8"));
  const wallets = JSON.parse(readFileSync(join(DEVNET_DIR, "genesis/wallets.json"), "utf8"));
  const core = await loadCore();
  const chain = core.loadChain({ network, chainId: JSON.parse(network).chainId, genesisHash: manifest.genesisHash });
  return { core, chain, wallets, network, manifest, genesisHash: manifest.genesisHash, hrp: JSON.parse(network).hrp };
}

/** Stops or starts the devnet's block producer (the relay keeps serving the API). */
export function forger(action) {
  execFileSync(HEARTWOOD, ["devnet", "--dir", DEVNET_DIR, `${action}-node`, "1", "--role", "forger"], { stdio: "pipe" });
}

export async function waitFor(fn, what, seconds = 120) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(500);
  }
  throw new Error(`timed out: ${what}`);
}

/**
 * An HTTP proxy in front of an IceRoot node API (or the harness's fake node). `fault.mode`:
 *   null       forward everything
 *   "stale"    /network/status answers with a tip timestamp 20 minutes old (a relay that stopped
 *              following the chain: partitioned, eclipsed, or stuck on a fork)
 *   "down"     every call answers HTTP 503
 *   "swallow"  /transaction/submit answers "accepted" but never forwards (a relay that drops what it
 *              is given); the raw bytes are kept in `fault.swallowed`
 */
export async function faultyRelay(target) {
  const fault = { mode: null, swallowed: [], seen: [] };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const route = req.url.replace(/^\/api/, "");
    const send = (status, json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    if (route === "/transaction/submit") fault.seen.push(JSON.parse(raw).transactions[0].signed_transaction);
    if (fault.mode === "down" && route !== "/network/list") return send(503, { error: { message: "unavailable" } });
    if (fault.mode === "swallow" && route === "/transaction/submit") {
      fault.swallowed.push(JSON.parse(raw).transactions[0].signed_transaction);
      return send(200, { accepted: [{ hash: "00".repeat(32) }] });
    }
    const up = await fetch(`${target}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    let json = JSON.parse(await up.text());
    if (fault.mode === "stale" && route === "/network/status") json = { ...json, current_block_timestamp: Date.now() - 20 * 60_000 };
    send(up.status, json);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/api`, fault, close: () => new Promise((r) => server.close(r)) };
}

/** The user's IceRoot signer: src/client/swap.mjs keySigner (fixed in this copy, R-12). */
export function userSigner(args) {
  return keySigner(args);
}
