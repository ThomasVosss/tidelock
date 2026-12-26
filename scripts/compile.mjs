// Compiles the contracts with the pinned solc (0.8.28, optimizer on) into build/contracts/*.json.
// Usage: node scripts/compile.mjs
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const solc = require("solc");
const root = new URL("..", import.meta.url).pathname;

const sources = {};
for (const dir of ["contracts", "contracts/test"]) {
  for (const file of readdirSync(join(root, dir))) {
    if (file.endsWith(".sol")) sources[`${dir}/${file}`] = { content: readFileSync(join(root, dir, file), "utf8") };
  }
}

const input = {
  language: "Solidity",
  sources,
  settings: {
    optimizer: { enabled: true, runs: 1000 },
    evmVersion: "cancun",
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = (output.errors ?? []).filter((e) => e.severity === "error");
for (const e of output.errors ?? []) console.error(e.formattedMessage);
if (errors.length) process.exit(1);

const out = join(root, "build/contracts");
mkdirSync(out, { recursive: true });
for (const [file, contracts] of Object.entries(output.contracts)) {
  for (const [name, c] of Object.entries(contracts)) {
    writeFileSync(
      join(out, `${name}.json`),
      JSON.stringify({ contractName: name, sourceName: file, compiler: solc.version(), abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` }, null, 2),
    );
  }
}
console.log(`compiled with solc ${solc.version()}: ${Object.values(output.contracts).flatMap(Object.keys).join(", ")}`);
