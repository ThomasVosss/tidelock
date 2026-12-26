// MEDIUM (real in the usual container deployment; liveness of every open swap).
//
// G-1 takes over a state-file lock left by a process that no longer runs, by asking the kernel
// whether the recorded PID is alive. A lock that names the current process's own PID is always
// treated as held ("this one included"). In a container the resolver is started as the same PID on
// every start (PID 1 when node is the entry point, a fixed small PID under tini or a shell), so after
// a crash, an OOM kill or a host reboot the new process finds its own PID in the lock and refuses to
// start, on every restart, until someone deletes the file by hand. Meanwhile nothing claims or
// refunds: a sale whose user already claimed the tokens loses its ROOT at the user's expiry.
//
// The PoC writes a lock with this process's PID, as a crashed container would leave it, and starts
// the resolver. Asserts the refusal on r11; patch 02 takes the lock over (and still refuses a lock
// held by a resolver running in this very process).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, startBot } from "../../test/helpers/resolver-harness.mjs";

test("a lock left by an earlier process with the same PID (a restarted container) blocks every start", async () => {
  const env = await setup();
  try {
    env.resolver.stop(); // a clean stop removes the lock...
    writeFileSync(`${env.config.stateFile}.lock`, `${process.pid}\n`); // ...a crash leaves it, with the PID the next start gets again
    let err = null;
    try {
      env.resolver = await startBot(env.config, env.resolverEvmKey, env.resolverIceSeed);
    } catch (e) {
      err = e;
    }
    console.log(`start with a stale lock naming PID ${process.pid}: ${err ? err.message : "started"}`);
    // PATCHED: the stale lock is taken over and the resolver starts.
    assert.ok(err && /exists: another resolver may be running/.test(err.message), "the resolver refuses to start");
    env.resolver = { stop: () => {} };
  } finally {
    await env.close();
  }
});

test("control: a second resolver on the same state file in the same process is still refused", async () => {
  const env = await setup();
  try {
    await assert.rejects(startBot(env.config, env.resolverEvmKey, env.resolverIceSeed), /exists: another resolver may be running/);
  } finally {
    await env.close();
  }
});
