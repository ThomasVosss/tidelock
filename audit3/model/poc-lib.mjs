// Shared pieces for the PoCs: an IceRoot relay that forwards to the harness's fake node and
// rewrites chosen answers (a relay run by the counterparty, or one that is down), and a BUY or
// SELL swap driven against the real resolver (src/resolver/bot.mjs) through the harness of
// test/helpers/resolver-harness.mjs.
import { createServer } from "node:http";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { ROOT, newSecret, setup, users, nowS, startFakeIce, NETWORK_FILE, ICE_CHAIN_ID, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";
export { ROOT, nowS };
export const T = DEFAULT_TIMING;

/**
 * A relay in front of `target`. `rule(route, body, answer)` may return a replacement answer
 * ([status, json] or json), "down" (HTTP 503), or undefined to pass the honest answer through.
 */
export async function lyingRelay(target) {
  const relay = { rule: null, seen: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const route = req.url.replace(/^\/api/, "");
      const parsed = JSON.parse(body || "{}");
      relay.seen.push(route);
      const up = await fetch(`${target}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      let status = up.status;
      let json = JSON.parse(await up.text());
      const r = relay.rule?.(route, parsed, json, status);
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

/**
 * The real resolver with two IceRoot relays in front of the same fake node: `honest` passes every
 * answer through (and can be taken down), `liar` is run by the user.
 */
export async function twoRelaySetup() {
  const ice = await startFakeIce();
  // The harness's fake node judges a claim on the tip; IceRoot judges it on the finalized height
  // as of the parent block (htlc.rs). Both give the same answer in these PoCs (no claim near expiry).
  const honest = await lyingRelay(ice.url);
  const liar = await lyingRelay(ice.url);
  const env = await setup({ ice, config: { ice: { relays: [honest.url, liar.url], network: NETWORK_FILE, chainId: ICE_CHAIN_ID, genesisHash: ICE_GENESIS } } });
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
  await new Promise((r) => setTimeout(r, 300));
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
  await new Promise((r) => setTimeout(r, 300));
  return { u, sec, request, quote, lockId };
}

export const ticks = async (env, n) => {
  for (let i = 0; i < n; i++) await env.resolver.tick();
};
