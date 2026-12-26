// HIGH. save() (src/resolver/bot.mjs) replaces the state file in two steps:
//   renameSync(stateFile, stateFile + ".bak"); renameSync(stateFile + ".tmp", stateFile);
// A crash, OOM kill or power loss between the two leaves no stateFile, only .bak and .tmp. At
// start, readState(stateFile) returns null for a missing file and `mine = {}`: the .bak fallback
// is used only when the main file fails to PARSE, never when it is missing. The resolver starts
// with an empty state, without a warning, and forgets every open swap. Nothing on chain is
// searched at start, so its own token locks and the users' ROOT locks are never claimed.
// The same silent empty start happens when the operator runs the bot from another working
// directory (stateFile is relative in the example config) or mistypes the path.
//
// Steps: a sale up to the resolver's token lock; the files are left as the crash window leaves
// them (main gone, .bak current); restart; the user claims the tokens; hours of ticks; no claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, copyFileSync } from "node:fs";
import { setup, ROOT } from "../../test/helpers/resolver-harness.mjs";
import { sellToResolverLock, ticks, say } from "./_lib.mjs";

test("a state file missing after a crash between the two renames: the resolver starts empty and never claims", { timeout: 300_000 }, async () => {
  const env = await setup();
  try {
    const s = await sellToResolverLock(env);
    assert.ok(s.tokLock, "the resolver locked tokens");
    await ticks(env, 1);
    env.resolver.stop();
    const f = env.config.stateFile;
    // The crash window: state.json already renamed to .bak, .tmp not yet renamed into place.
    copyFileSync(f, `${f}.tmp`);
    renameSync(f, `${f}.bak`);
    assert.ok(!existsSync(f) && s.r.request.id in JSON.parse(readFileSync(`${f}.bak`, "utf8")), ".bak holds the swap");

    // The process stays down a few minutes (a restart loop, a host reboot): past the 120 s window in
    // which the bot re-reads old requests from the board at start.
    await env.advance(600);
    await env.restart();
    assert.equal(Object.keys(env.resolver.state).length, 0, "the resolver started with an EMPTY state, ignoring .bak and .tmp");
    await env.evm.escrow.as(s.userIdx).write("claim", [s.tokLock.lockId, `0x${s.secret}`]);
    const before = env.ice.balance(env.resolverIce);
    for (let h = 0; h < 4; h++) {
      env.ice.mine(450);
      await env.advance(3600);
      await ticks(env, 1);
    }
    assert.equal(env.ice.state.submitted.filter((t) => t.kind === "htlc-claim").length, 0, "no claim of the user's ROOT");
    env.ice.mine(Math.max(0, env.ice.state.locks.get(s.userLock).expiry_height - env.ice.state.height + 5));
    env.ice.refundDirect(s.userLock);
    assert.equal(env.ice.balance(env.resolverIce), before, "the resolver paid the tokens and received nothing");
    say(`missing main state: started empty; user kept ${s.tokLock.amount} wei and its ${s.rootAmount / ROOT} ROOT`);
  } finally {
    await env.close();
  }
});
