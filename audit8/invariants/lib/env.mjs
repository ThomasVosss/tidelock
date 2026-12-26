// Shared setup for this round's proofs of concept: the project's own resolver harness (read only),
// with a USDC market next to ETH, so that unit and token confusion between the two can be tried.
import { setup, newSecret, iceAddress, ROOT, sleep, until } from "../../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../../src/evm.mjs";
export * from "../../../test/helpers/resolver-harness.mjs";
export { NATIVE };

export const USDC = 10n ** 6n;
export const USDC_PRICES = { sellPricePerRoot: "245000", buyPricePerRoot: "255000" }; // USDC units per whole ROOT

/** Starts the harness with markets built after the EVM is up (the USDC address is only known then). */
export async function setupWith(build) {
  const { startEvm } = await import("../../../test/helpers/resolver-harness.mjs");
  const evm = await startEvm();
  const markets = [
    { token: NATIVE, symbol: "ETH", decimals: 18, gasReserve: (10n ** 17n).toString(), pricing: { source: "fixed", sellPricePerRoot: (98n * 10n ** 12n).toString(), buyPricePerRoot: (102n * 10n ** 12n).toString() }, limits: { minRoot: (10n * ROOT).toString(), maxRoot: (50_000n * ROOT).toString() } },
    { token: evm.usdc.address, symbol: "USDC", decimals: 6, pricing: { source: "fixed", ...USDC_PRICES }, limits: { minRoot: (10n * ROOT).toString(), maxRoot: (50_000n * ROOT).toString() } },
  ];
  const config = build ? build({ evm, markets }) : { markets };
  return setup({ evm, config });
}

/** Mints `amount` mock USDC to `to`. */
export async function mintUsdc(env, to, amount) {
  await env.evm.usdc.as(0).write("mint", [to, amount]);
}

/** Publishes a request and waits for its quote (null when none comes). */
export async function quoted(env, args, ms = 6000) {
  const s = args.hashLock ? { hashLock: args.hashLock, secret: args.secret } : newSecret();
  const r = await env.request({ ...args, hashLock: s.hashLock });
  const q = await env.waitQuote(r.request.id, ms);
  return { ...r, quote: q, ...s };
}

/** Ticks the resolver `n` times with a short pause (board events need a moment to arrive). */
export async function ticks(env, n = 2, pause = 150) {
  for (let i = 0; i < n; i++) {
    await env.resolver.tick();
    await sleep(pause);
  }
}

export { newSecret, iceAddress, ROOT, sleep, until };
