// Fixtures for the resolver PoCs: the harness of test/helpers/resolver-harness.mjs, plus one SELL
// swap taken by a funded user.
import { DEFAULT_TIMING } from "../../../src/protocol.mjs";
import { ROOT, newSecret, setup, users } from "../../../test/helpers/resolver-harness.mjs";
export { ROOT };
export const T = DEFAULT_TIMING;

export async function sellSwap({ expiryBlocks = T.iceLongBlocks, rootAmount = 100n * ROOT } = {}) {
  const env = await setup();
  const [u] = await users(env, 1);
  env.ice.setBalance(u.ice, 1_000_000n * ROOT); // proof of funds
  const sec = newSecret();
  const { request, boardSecret } = await env.request({ side: "sell", rootAmount, userIce: u.ice, userEvm: u.evm, hashLock: sec.hashLock });
  const quote = await env.waitQuote(request.id);
  if (!quote) throw new Error("no quote");
  const lockId = env.ice.addLock({ sender: u.ice, recipient: env.resolverIce, amount: rootAmount, hashLock: sec.hashLock, expiryHeight: env.ice.state.height + expiryBlocks, createdHeight: env.ice.state.height - 10 });
  await env.take(boardSecret, request, quote, lockId);
  await new Promise((r) => setTimeout(r, 300));
  return { env, u, sec, request, quote, lockId, resolverLocks: async () => (await env.evm.locks({ sender: env.resolverEvm })).filter((l) => l.hashLock === `0x${sec.hashLock}`) };
}
