// PoC (F-11): the resolver parses its state file with a bare JSON.parse at start. A file cut short
// (disk full during a write elsewhere, a copy interrupted, a restore from a partial backup) stops
// the resolver from starting at all, with every open swap in it: no claims of users' locks whose
// secret is already public, no refunds of its own locks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { sellSwap } from "./lib/poc-resolver.mjs";

test("a truncated state file stops the resolver from starting", async () => {
  const { env } = await sellSwap();
  await env.resolver.tick();
  const f = env.config.stateFile;
  const full = readFileSync(f, "utf8");
  env.resolver.stop();
  writeFileSync(f, full.slice(0, Math.floor(full.length / 2)));
  const { startResolver } = await import("../../src/resolver/bot.mjs");
  await assert.rejects(startResolver(env.config, { RESOLVER_EVM_KEY: env.resolverEvmKey, RESOLVER_ICE_SEED: env.resolverIceSeed }), /JSON/);
  writeFileSync(f, full);
  env.resolver = await (await import("../../test/helpers/resolver-harness.mjs")).startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
  await env.close();
  setTimeout(() => process.exit(0), 500);
});
