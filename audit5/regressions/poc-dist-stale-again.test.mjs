// MEDIUM (the round-2 "stale dist" problem, still present in r6). web/dist was built at 23:54 on
// the 24th; src/client/swap.mjs changed at 09:48 on the 25th. The shipped SHA256SUMS matches the
// shipped files, so the documented check passes, but the page that would be published lacks the
// r6 client changes: a sale is "completed" there on a claim of any depth (no claimBlock /
// confirmationsOf), and the claim nonce is still the higher of both views.
//
// Needs data/risk-list.json to build (see poc-missing-risk-list.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../..", import.meta.url).pathname;
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

test("web/dist is not the build of the current source and lacks its last fixes", () => {
  for (const line of readFileSync(`${root}web/dist/SHA256SUMS`, "utf8").trim().split("\n")) {
    const [h, f] = line.split(/\s+/);
    assert.equal(sha(`${root}web/dist/${f}`), h, `${f} matches the shipped SHA256SUMS`);
  }
  const out = join(mkdtempSync(join(tmpdir(), "r5-dist-")), "dist");
  execFileSync(process.execPath, [`${root}scripts/build-web.mjs`, `${root}web/config/testnet-sepolia.json`, out], { stdio: "ignore" });
  const shipped = readFileSync(`${root}web/dist/app.js`, "utf8");
  const fresh = readFileSync(join(out, "app.js"), "utf8");
  assert.notEqual(sha(`${root}web/dist/app.js`), sha(join(out, "app.js")), "the shipped app.js is another build");
  // advanceSell: "completed" only once the Claimed event is deep enough (claimBlock).
  assert.match(fresh, /eventName:"Claimed"/);
  assert.doesNotMatch(shipped, /eventName:"Claimed"/, "the shipped page completes a sale on a claim of any depth");
});
