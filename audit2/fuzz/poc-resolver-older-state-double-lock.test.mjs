// PoC (F-8): the resolver's only guard against locking twice for one user lock is its state file.
// Started from an older copy of that file (a restored backup or disk snapshot, a file whose last
// writes were lost), it finds the swap taken but not yet funded and funds it again: two token locks
// for the user with the same hash lock, both claimable with the one secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { sellSwap } from "./lib/poc-resolver.mjs";
import { startBot } from "../../test/helpers/resolver-harness.mjs";

test("an older state file makes the resolver lock a second time", async () => {
  const { env, resolverLocks } = await sellSwap();
  const f = env.config.stateFile;
  const older = readFileSync(f, "utf8"); // taken, not funded yet
  await env.resolver.tick();
  await env.resolver.tick();
  assert.equal((await resolverLocks()).length, 1, "funded once");
  env.resolver.stop();
  writeFileSync(f, older);
  env.resolver = await startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
  await env.resolver.tick();
  await env.resolver.tick();
  assert.equal((await resolverLocks()).length, 2, "funded twice: the user can claim both");
  await env.close();
  setTimeout(() => process.exit(0), 500);
});
