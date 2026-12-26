// HIGH (regression from the exclusive state-file lock, ops patch 02). startResolver creates
// `<stateFile>.lock` with O_EXCL and removes it only in stop(). Nothing removes it when the process
// dies (crash, kill, OOM, reboot) or when startResolver itself throws after taking it (the RPC is
// down while the escrow caps are read, a board relay is unreachable...), and the pid written into it
// is never checked. Every later start then refuses: a service manager that restarts the resolver
// keeps failing until someone deletes the file by hand. Meanwhile nobody claims the ROOT of sales
// whose secret is public, or refunds the resolver's expired locks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, hardhatKey, sleep } from "../../test/helpers/resolver-harness.mjs";
import { startResolver } from "../../src/resolver/bot.mjs";

const botEnv = (env) => ({ RESOLVER_EVM_KEY: env.resolverEvmKey, RESOLVER_ICE_SEED: env.resolverIceSeed, RESOLVER_FIRST_RUN: "1" });

test("a start that fails after taking the lock leaves it behind: the next start refuses for good", { timeout: 120_000 }, async () => {
  const env = await setup();
  const dir = mkdtempSync(join(tmpdir(), "tidelock-r5-lock-"));
  const config = { ...env.config, stateFile: join(dir, "state.json") };
  try {
    // The RPC fails the escrow's maxLockAmount read once (a transient outage at start).
    let fail = true;
    env.evm.rpc.hook = async (method, params, forward) => {
      if (method === "eth_call" && fail) throw Object.assign(new Error("upstream unavailable"), { code: -32603 });
      return forward(method, params);
    };
    await assert.rejects(startResolver(config, botEnv(env)), /unavailable|HTTP|request failed|RPC/i);
    assert.ok(existsSync(`${config.stateFile}.lock`), "the lock file stays after the failed start");

    // The RPC is back; the service manager starts the resolver again.
    fail = false;
    await assert.rejects(startResolver(config, botEnv(env)), /lock exists: another resolver may be running/);
  } finally {
    env.evm.rpc.hook = null;
    await env.close();
  }
});

test("a resolver process that is killed leaves the lock: the restart refuses although nothing runs", { timeout: 120_000 }, async () => {
  const env = await setup();
  const dir = mkdtempSync(join(tmpdir(), "tidelock-r5-kill-"));
  const config = { ...env.config, stateFile: join(dir, "state.json"), pollMs: 1000 };
  try {
    const bot = new URL("../../src/resolver/bot.mjs", import.meta.url).pathname;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { startResolver } = await import(${JSON.stringify(bot)});
      await startResolver(JSON.parse(process.env.CFG), process.env);
      console.log("STARTED");
      setInterval(() => {}, 1000);`], { env: { ...process.env, ...botEnv(env), CFG: JSON.stringify(config) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    for (let i = 0; i < 300 && !out.includes("STARTED"); i++) await sleep(100);
    assert.ok(out.includes("STARTED"), `child started: ${out.slice(-400)}`);
    await sleep(1500); // at least one tick: the state file exists
    child.kill("SIGKILL");
    await new Promise((r) => child.on("exit", r));
    assert.ok(existsSync(config.stateFile), "the state file is there");
    assert.ok(existsSync(`${config.stateFile}.lock`), "the lock of the dead process is still there");

    await assert.rejects(startResolver(config, botEnv(env)), /lock exists: another resolver may be running/);
  } finally {
    await env.close();
  }
});
