// Shared helpers for the economic PoCs. Uses the project's own resolver harness (read only).
import { randomBytes, createHash } from "node:crypto";
import { iceAddress, iceCore, newSecret, sleep, ROOT } from "../../test/helpers/resolver-harness.mjs";
export * from "../../test/helpers/resolver-harness.mjs";

/** A random EVM address (free to mint: nothing on chain needs to exist). */
export const randomEvm = () => `0x${randomBytes(20).toString("hex")}`;
/** A fresh IceRoot identity (seed and address). */
export async function freshIce() {
  const seed = createHash("sha256").update(randomBytes(32)).digest("hex");
  return { seed, address: await iceAddress(seed) };
}

/** Publishes a request with fresh free identities and waits for the resolver's quote. */
export async function farmQuote(env, { side = "sell", rootAmount, userEvm = randomEvm(), waitMs = 6000 }) {
  const { address: userIce } = await freshIce();
  const s = newSecret();
  const r = await env.request({ side, rootAmount, userIce, userEvm, hashLock: s.hashLock });
  const q = await env.waitQuote(r.request.id, waitMs);
  return { ...r, quote: q, userIce, userEvm, ...s };
}

/** TAKE with a lock id that exists nowhere (32 random bytes). */
export async function phantomTake(env, f) {
  const lockId = randomBytes(32).toString("hex");
  await env.take(f.boardSecret, f.request, f.quote, lockId);
  return lockId;
}

/** Waits until the resolver recorded a user lock for this request id. */
export async function untilTaken(env, requestId, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (env.resolver.state[requestId]?.userLock) return true;
    await sleep(30);
  }
  return false;
}

/** The IceRoot fee (ROOT units) of a lock, claim and refund signed offline by the real core. */
export async function iceFees() {
  const { core, chain } = await iceCore();
  const key = core.keyFromSeed(chain, "ab".repeat(32));
  const ctx = {};
  const s = newSecret();
  const lock = core.htlcLock(chain, key, 1n, ctx, { recipient: key.address, amount: 10n * ROOT, hashLock: s.hashLock, expiryHeight: 20_000 });
  const claim = core.htlcClaim(chain, key, 2n, ctx, { lockId: lock.lockId, secret: s.secret });
  const refund = core.htlcRefund(chain, key, 2n, ctx, { lockId: lock.lockId });
  return { lock: BigInt(lock.fee), claim: BigInt(claim.fee), refund: BigInt(refund.fee) };
}

export const fmt = (units, dec = 18, digits = 6) => (Number(units) / 10 ** dec).toFixed(digits);
