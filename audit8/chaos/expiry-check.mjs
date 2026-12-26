// After a scenario run whose process stopped before the expiry (scenario.mjs --wait-expiry was cut
// short): reads, for each "<resolver log> <user lock id prefix>", the user's ROOT lock sent to that
// resolver and says whether it is still open past its expiry (the resolver can no longer claim it;
// its sender can take it back), with the secret already public on Ethereum.
// Usage: node audit8/chaos/expiry-check.mjs [--devnet /tmp/r10-devnet] <RS.log> <prefix> [<RS.log> <prefix> ...]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IceRootApi } from "../../src/iceroot/api.mjs";

const argv = process.argv.slice(2);
const DEVNET = argv.includes("--devnet") ? argv.splice(argv.indexOf("--devnet"), 2)[1] : "/tmp/r10-devnet";
const manifest = JSON.parse(readFileSync(join(DEVNET, "devnet.json"), "utf8"));
const NET = JSON.parse(readFileSync(join(DEVNET, "genesis/crypto/network.json"), "utf8"));
const api = new IceRootApi(`http://${manifest.nodes[1]?.address ?? manifest.nodes[0].address}:${NET.ports.api}/api`, { expect: { chainId: NET.chainId, genesisHash: manifest.genesisHash, maxStaleSeconds: 120, epoch: manifest.epoch, blockSeconds: 8, cacheMs: 0, lockCacheMs: 0 } });
const tip = await api.status();
console.log(`IceRoot tip ${tip.height}, finalized ${tip.finalizedHeight}`);
for (let i = 0; i < argv.length; i += 2) {
  const [file, prefix] = [argv[i], argv[i + 1]];
  const ice = /resolver 0x[0-9a-fA-F]{40} \/ (\S+)/.exec(readFileSync(file, "utf8"))[1];
  const open = await api.incomingHashLocks(ice, { max: 100_000 });
  const hit = open.find((l) => l.lock_id.startsWith(prefix));
  if (!hit) {
    console.log(`${file}: lock ${prefix}… is not open any more`);
    continue;
  }
  const l = await api.lock(hit.lock_id);
  const known = readFileSync(file.replace(/\.log$/, ".json"), "utf8").includes(hit.lock_id);
  console.log(`${file}: lock ${hit.lock_id.slice(0, 16)}… ${l.state}, ${l.amount} units, expiry height ${l.expiryHeight} (${tip.height - l.expiryHeight} blocks past it), expiry final ${l.expiryFinal}; the resolver's state file ${known ? "names" : "does not name"} it`);
}
process.exit(0);
