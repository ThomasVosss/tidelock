// Builds the web app into a folder of static files that runs from anywhere, IPFS included: every
// path is relative, nothing is loaded from another site, and the network settings are in
// config.json next to the page.
//
// Usage: node scripts/build-web.mjs [web/config/testnet-sepolia.json] [out dir, default web/dist]
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const root = new URL("..", import.meta.url).pathname;
const configPath = process.argv[2] ?? `${root}web/config/testnet-sepolia.json`;
const out = process.argv[3] ?? `${root}web/dist`;
const config = JSON.parse(readFileSync(configPath, "utf8"));
if (/^0x0{40}$/i.test(config.evm.escrow)) console.warn("warning: config.evm.escrow is not set yet (deploy the escrow first)");

// The page refuses any config.json but this one: its SHA-256 is built into app.js.
const configText = JSON.stringify(config, null, 2);
const configSha256 = createHash("sha256").update(configText).digest("hex");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [`${root}web/app.mjs`],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  outfile: `${out}/app.js`,
  legalComments: "eof",
  define: { __TIDELOCK_CONFIG_SHA256__: JSON.stringify(configSha256) },
});
// The page may connect only to the hosts its configuration names (and the free screening service it
// offers): a script that ever ran in the page could not send anything elsewhere.
const urls = [config.evm?.rpcUrl, config.evm?.secondViewRpcUrl, ...(config.ice?.relays ?? []), config.ice?.indexer, ...(config.board?.relays ?? []), config.risk?.explorerUrl, ...(config.risk?.listUrls ?? []), "https://public.chainalysis.com"].filter(Boolean);
// Each one must be a plain endpoint: TLS (cleartext only for this machine), no user info that
// hides the real host, no wildcard, no data:/blob: or other scheme.
const LOCAL = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;
const origins = [...new Set(urls.map((u) => {
  const x = new URL(u);
  const ok = ["https:", "wss:"].includes(x.protocol) || (["http:", "ws:"].includes(x.protocol) && LOCAL.test(x.hostname));
  if (!ok) throw new Error(`config: ${u}: only https:// and wss:// endpoints (http:// and ws:// only on this machine)`);
  if (x.username || x.password) throw new Error(`config: ${u}: no user info in an endpoint URL`);
  if (!/^[a-z0-9.\-]+$|^\[[0-9a-f:]+\]$/i.test(x.hostname) || x.hostname.includes("*")) throw new Error(`config: ${u}: not a plain host name`);
  return x.origin;
}))];
const html = readFileSync(`${root}web/index.html`, "utf8");
if (!html.includes("connect-src *")) throw new Error("index.html: the CSP placeholder 'connect-src *' is missing");
writeFileSync(`${out}/index.html`, html.replace("connect-src *", `connect-src 'self' ${origins.join(" ")}`));
copyFileSync(`${root}web/style.css`, `${out}/style.css`);
copyFileSync(`${root}src/iceroot/wasm/iceroot_sdk_ffi.wasm`, `${out}/iceroot_sdk_ffi.wasm`);
writeFileSync(`${out}/config.json`, configText);
// A checksum list of what is published, so anyone can compare an IPFS copy with a build of the source.
const files = ["index.html", "app.js", "style.css", "config.json", "iceroot_sdk_ffi.wasm"];
writeFileSync(`${out}/SHA256SUMS`, files.map((f) => `${createHash("sha256").update(readFileSync(`${out}/${f}`)).digest("hex")}  ${f}`).join("\n") + "\n");
console.log(`built ${out} for ${config.name}`);
