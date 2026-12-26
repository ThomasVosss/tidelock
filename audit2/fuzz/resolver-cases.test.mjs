// Replays every resolver case the fuzzer saved (cases/resolver-<kind>-<seed>.json) and checks the
// violation it was saved for still shows. Resolver runs are not bit-for-bit deterministic (board
// event ids and secrets are fresh), so a case is retried up to three times.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { runTrace, world } from "./lib/resolver-world.mjs";

const dir = new URL("./cases/", import.meta.url).pathname;
for (const f of readdirSync(dir).filter((x) => /^resolver-.*\.json$/.test(x)).sort()) {
  test(f, { timeout: 1_800_000 }, async () => {
    const { kind, run } = JSON.parse(readFileSync(dir + f, "utf8"));
    let seen = [];
    for (let k = 0; k < 3; k++) {
      const res = await runTrace(run);
      seen = res.violations.map((v) => v.kind);
      if (seen.includes(kind)) return;
    }
    assert.fail(`${kind} no longer shows (saw ${seen.join(", ") || "nothing"})`);
  });
}
after(async () => {
  const W = await world();
  W.proxies.forEach((p) => p.server.close());
  await W.env.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500);
});
