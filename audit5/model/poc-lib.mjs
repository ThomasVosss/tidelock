// Shared pieces for the r5 PoCs: relays in front of the harness's fake IceRoot node that can rewrite
// or delay any answer (a relay run by the counterparty), the IceRoot nonce rule on that node, and
// SELL / BUY swaps driven against the real resolver (src/resolver/bot.mjs) through the harness of
// test/helpers/resolver-harness.mjs.
import { createServer } from "node:http";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { ROOT, newSecret, setup, users, nowS, sleep, startFakeIce, iceCore, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
export { ROOT, nowS, sleep, iceCore };
export const T = DEFAULT_TIMING;

/**
 * A relay in front of `target`. `rule(route, body, answer, status)` may return (or resolve to) a
 * replacement answer ([status, json] or json), "down" (HTTP 503), "drop" (accept a submitted
 * transaction without forwarding it), or undefined to pass the honest answer through.
 */
export async function lyingRelay(target) {
  const relay = { rule: null, seen: [], submits: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const route = req.url.replace(/^\/api/, "");
      const parsed = JSON.parse(body || "{}");
      relay.seen.push(route);
      if (route === "/transaction/submit") relay.submits.push(parsed.transactions?.[0]?.signed_transaction);
      const up = await fetch(`${target}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      let status = up.status;
      let json = JSON.parse(await up.text());
      const r = await relay.rule?.(route, parsed, json, status);
      if (r === "down") [status, json] = [503, { error: { message: "unavailable" } }];
      else if (Array.isArray(r)) [status, json] = r;
      else if (r !== undefined) json = r;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  relay.url = `http://127.0.0.1:${server.address().port}/api`;
  relay.close = () => server.close();
  return relay;
}

/** IceRoot's base rule on the fake node: the nonce of a transaction is the sender's nonce plus 1. */
export function enforceNonce(ice) {
  ice.state.beforeSubmit = (tx) => {
    const current = ice.state.nonces.get(tx.sender) ?? 0n;
    if (BigInt(tx.nonce) !== current + 1n) return { refuse: "bad_nonce" };
    return undefined;
  };
}

/**
 * The real resolver with two IceRoot relays in front of one fake node: `honest` passes every answer
 * through, `liar` is run by the counterparty. `liarFirst` puts it first in config.ice.relays.
 */
export async function relaySetup({ liarFirst = true, config = {} } = {}) {
  const ice = await startFakeIce();
  enforceNonce(ice);
  const honest = await lyingRelay(ice.url);
  const liar = await lyingRelay(ice.url);
  const relays = liarFirst ? [liar.url, honest.url] : [honest.url, liar.url];
  const env = await setup({ ice, config: { ice: { relays, network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS }, ...config } });
  const close = env.close;
  env.close = async () => {
    await close();
    honest.close();
    liar.close();
  };
  return { env, liar, honest };
}

/** A BUY taken by a user: the user's ETH lock for the resolver, `expirySeconds` from now. */
export async function buySwap(env, { rootAmount = 100n * ROOT, expirySeconds = T.evmLongSeconds } = {}) {
  const [u] = await users(env, 1);
  const sec = newSecret();
  const { request, boardSecret } = await env.request({ side: "buy", rootAmount, userIce: u.ice, userEvm: u.evm, hashLock: sec.hashLock });
  const quote = await env.waitQuote(request.id);
  if (!quote) throw new Error("no quote");
  const now = Number((await env.evm.pub.getBlock()).timestamp);
  const lockId = await env.evm.userLock(u.evmIndex, { recipient: env.resolverEvm, amount: BigInt(quote.tokenAmount), hashLock: sec.hashLock, expiry: now + expirySeconds });
  await env.take(boardSecret, request, quote, lockId.slice(2));
  await sleep(300);
  return { u, sec, request, quote, userLock: lockId };
}

/** A SELL taken by a user: the user's ROOT lock for the resolver, already final. */
export async function sellSwap(env, { rootAmount = 100n * ROOT, expiryBlocks = T.iceLongBlocks } = {}) {
  const [u] = await users(env, 1);
  env.ice.setBalance(u.ice, 1_000_000n * ROOT);
  const sec = newSecret();
  const { request, boardSecret } = await env.request({ side: "sell", rootAmount, userIce: u.ice, userEvm: u.evm, hashLock: sec.hashLock });
  const quote = await env.waitQuote(request.id);
  if (!quote) throw new Error("no quote");
  const lockId = env.ice.addLock({ sender: u.ice, recipient: env.resolverIce, amount: rootAmount, hashLock: sec.hashLock, expiryHeight: env.ice.state.height + expiryBlocks, createdHeight: env.ice.state.height - 10 });
  await env.take(boardSecret, request, quote, lockId);
  await sleep(300);
  return { u, sec, request, quote, lockId };
}

/** Runs the resolver's tick `n` times, `gap` seconds of clock apart (past the 1.5 s read caches). */
export async function ticks(env, n, gap = 5) {
  for (let i = 0; i < n; i++) {
    await env.advance(gap);
    await env.resolver.tick();
  }
}

/** The resolver's state entry for a swap. */
export const entry = (env, hashLock) => Object.values(env.resolver.state).find((x) => x.request.hashLock === hashLock);
