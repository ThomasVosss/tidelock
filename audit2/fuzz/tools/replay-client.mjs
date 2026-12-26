// Replays one client run verbosely: node audit2/fuzz/tools/replay-client.mjs <seed | case.json>
import { readFileSync } from "node:fs";
import { genRun, runTrace } from "../lib/client-world.mjs";
const arg = process.argv[2];
const run = /^\d+$/.test(arg) ? genRun(Number(arg)) : JSON.parse(readFileSync(arg, "utf8")).run;
if (process.argv[3] === "steps") for (const s of run.steps) console.log(JSON.stringify(s));
const res = await runTrace(run, { verbose: true });
console.log(JSON.stringify({ ...res, throws: res.throws.slice(0, 8) }, null, 1));
process.exit(0);
