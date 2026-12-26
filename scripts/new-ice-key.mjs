// Makes a new IceRoot test key for a resolver and writes its seed to a file only you can read.
// The seed is never printed. Usage: node scripts/new-ice-key.mjs [file, default config/resolver-ice.seed]
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadCore } from "../src/iceroot/core.mjs";

const file = process.argv[2] ?? "data/resolver-ice.seed"; // data/ is ignored by git
const network = readFileSync(new URL("../config/iceroot-testnet.network.json", import.meta.url), "utf8");
const net = JSON.parse(network);
let seed;
if (existsSync(file)) {
  if (statSync(file).mode & 0o077) throw new Error(`${file} is readable by others: chmod 600 it first`);
  seed = readFileSync(file, "utf8").trim();
}
else {
  seed = randomBytes(32).toString("hex");
  writeFileSync(file, `${seed}\n`, { mode: 0o600 });
}
const core = await loadCore();
const chain = core.loadChain({ network, chainId: net.chainId, genesisHash: net.genesisHash });
console.log(`IceRoot address: ${core.keyFromSeed(chain, seed).address}`);
console.log(`seed kept in ${file} (readable by you only). Back it up in KeePassXC if you want to keep this account.`);
core.close();
