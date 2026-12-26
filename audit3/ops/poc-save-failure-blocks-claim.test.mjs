// MEDIUM. Every step writes the state before it acts, claims included: handleSell sets e.secret
// and calls save() before it signs the claim. When save() throws (disk full, a read-only remount,
// an I/O error, or a state so large that JSON.stringify passes V8's string limit) the claim is
// never sent, every tick, until the disk is fixed. A claim with a public secret needs no
// write-ahead: the secret can be read from the chain again after a crash. Turning a disk problem
// into a missed claim window is a loss path. The disk can be filled from outside: the bot logs
// relay NOTICE text of any size (see poc-log-injection.test.mjs) and one line per refused request.
//
// Here a directory at <stateFile>.tmp makes writeFileSync fail with EISDIR, as ENOSPC would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { setup, logs } from "../../test/helpers/resolver-harness.mjs";
import { sellToResolverLock, ticks, say } from "./_lib.mjs";

test("SELL: state writes failing after the reveal -> the claim is never sent", { timeout: 300_000 }, async () => {
  const env = await setup();
  try {
    const s = await sellToResolverLock(env);
    assert.ok(s.tokLock);
    await env.evm.escrow.as(s.userIdx).write("claim", [s.tokLock.lockId, `0x${s.secret}`]);
    mkdirSync(`${env.config.stateFile}.tmp`); // every save() now throws
    for (let h = 0; h < 3; h++) {
      env.ice.mine(450);
      await env.advance(3600);
      await ticks(env, 1);
    }
    assert.equal(env.ice.state.submitted.filter((t) => t.kind === "htlc-claim").length, 0, "no claim while the state cannot be written");
    say(`save failure: ${logs.filter((l) => /EISDIR/.test(l)).at(-1)}`);
  } finally {
    await env.close();
  }
});
