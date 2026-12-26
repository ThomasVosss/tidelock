// Counterparty risk checks, without network: the chain and the APIs are stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeRiskChecker, riskIndex } from "../src/risk.mjs";

const CLEAN = "0x1111111111111111111111111111111111111111";
const SANCTIONED = "0x2222222222222222222222222222222222222222";
const EXPOSED = "0x3333333333333333333333333333333333333333";
const FLAGGED = "0x4444444444444444444444444444444444444444";
const MIXER = "0x910Cbd523D972eb0a6f4cAe4618aD62622b39DbF";
const list = JSON.parse(readFileSync(new URL("../data/risk-list.json", import.meta.url), "utf8"));
const listed = riskIndex(list.entries);

const pub = ({ down = false } = {}) => ({
  async readContract({ functionName, args }) {
    if (functionName === "sanctions") return "0x40C57923924B5c5c5455c48D93317139ADDaC8fb";
    assert.equal(functionName, "isScreened");
    if (down) throw new Error("rpc down");
    return args[0] === SANCTIONED;
  },
});

function explorer({ status = 200, rateLimited = false } = {}) {
  const f = async (url) => {
    const u = new URL(url);
    f.calls.push(u.searchParams.get("action"));
    if (status !== 200) return { ok: false, status };
    if (rateLimited) return { ok: true, json: async () => ({ status: "0", message: "NOTOK", result: "Max rate limit reached" }) };
    const who = u.searchParams.get("address");
    if (who === EXPOSED && u.searchParams.get("action") === "txlistinternal") return { ok: true, json: async () => ({ status: "1", result: [{ from: MIXER, to: EXPOSED, value: "1" }] }) };
    return { ok: true, json: async () => ({ status: "0", message: "No transactions found", result: [] }) };
  };
  f.calls = [];
  return f;
}
const EXP = { url: "https://api.etherscan.io/v2/api", chainId: 1, apiKey: "k" };

test("the starter list is well formed and indexed", () => {
  assert.ok(listed.size >= 6);
  for (const a of listed.keys()) assert.match(a, /^0x[0-9a-f]{40}$/);
  assert.match(listed.get(MIXER.toLowerCase()), /Tornado/);
});

test("a listed address, a sanctioned one and one that dealt with a mixer are refused; a clean one passes", async () => {
  const fetchImpl = explorer();
  const r = makeRiskChecker({ pub: pub(), escrow: "0xe", listed, explorer: EXP, fetchImpl });
  const mixer = await r.check(MIXER);
  assert.equal(mixer.ok, false);
  assert.match(mixer.reason, /risk list/);
  const s = await r.check(SANCTIONED);
  assert.equal(s.ok, false);
  assert.match(s.reason, /sanctions oracle/);
  const x = await r.check(EXPOSED);
  assert.equal(x.ok, false);
  assert.match(x.reason, /dealt directly with Tornado Cash \(10 ETH pool\)/);
  const c = await r.check(CLEAN);
  assert.equal(c.ok, true);
  assert.deepEqual(c.checked, ["lists", "sanctions oracle", "direct exposure"]);
});

test("a screening API that flags the address refuses it", async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers["X-API-Key"], "secret");
    return { ok: true, json: async () => ({ identifications: url.includes(FLAGGED) ? [{ category: "sanctions" }] : [] }) };
  };
  const r = makeRiskChecker({ api: { url: "https://screen.example/{address}", apiKey: "secret" }, fetchImpl });
  assert.equal((await r.check(FLAGGED)).ok, false);
  assert.equal((await r.check(CLEAN)).ok, true);
});

test("fail closed: an outage refuses and is not cached; fail open passes and says it was incomplete", async () => {
  const closed = makeRiskChecker({ pub: pub({ down: true }), escrow: "0xe", listed });
  const r1 = await closed.check(CLEAN);
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /unavailable/);
  const rl = makeRiskChecker({ listed, explorer: EXP, fetchImpl: explorer({ rateLimited: true }) });
  assert.equal((await rl.check(CLEAN)).ok, false);
  const open = makeRiskChecker({ listed, explorer: EXP, fetchImpl: explorer({ status: 503 }), failClosed: false });
  const r2 = await open.check(CLEAN);
  assert.equal(r2.ok, true);
  assert.match(r2.incomplete, /503/);
});

test("results are cached", async () => {
  const fetchImpl = explorer();
  const r = makeRiskChecker({ listed, explorer: EXP, fetchImpl });
  await r.check(CLEAN);
  const n = fetchImpl.calls.length;
  await r.check(CLEAN);
  assert.equal(fetchImpl.calls.length, n);
});

test("an escrow without an oracle (test networks) is not reported as checked by one", async () => {
  const noOracle = { readContract: async ({ functionName }) => (functionName === "sanctions" ? "0x0000000000000000000000000000000000000000" : assert.fail("no oracle call expected")) };
  const r = await makeRiskChecker({ pub: noOracle, escrow: "0xe", listed }).check(CLEAN);
  assert.equal(r.ok, true);
  assert.deepEqual(r.checked, ["lists"]);
});

test("downloaded lists: plain text with comments, JSON arrays and entries, other chains skipped", async () => {
  const { parseRiskList } = await import("../src/risk.mjs");
  const txt = parseRiskList(`# OFAC\n${SANCTIONED}\nbc1qnotanevmaddress\n${FLAGGED} # comment\n`, "ofac");
  assert.deepEqual(txt.map((x) => x.address), [SANCTIONED, FLAGGED]);
  assert.equal(txt[0].label, "ofac");
  assert.equal(parseRiskList(JSON.stringify([CLEAN])).length, 1);
  assert.equal(parseRiskList(JSON.stringify({ entries: [{ address: MIXER, label: "mixer" }, { address: "x" }] }))[0].label, "mixer");
  const r = makeRiskChecker({ listed: riskIndex(txt) });
  assert.equal((await r.check(FLAGGED)).ok, false);
});
