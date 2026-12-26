// Replays every client case the fuzzer saved (cases/client-<kind>-<seed>.json, already shrunk) and
// checks the violation it was saved for still shows. A case that stops showing it is fixed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { runTrace } from "./lib/client-world.mjs";

const dir = new URL("./cases/", import.meta.url).pathname;
for (const f of readdirSync(dir).filter((x) => /^client-.*\.json$/.test(x)).sort()) {
  test(f, async () => {
    const { kind, run } = JSON.parse(readFileSync(dir + f, "utf8"));
    const res = await runTrace(run);
    assert.ok(res.violations.some((v) => v.kind === kind), `${kind} no longer shows: ${JSON.stringify(res.violations)}`);
  });
}
