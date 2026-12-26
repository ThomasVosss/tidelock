// Deploys SwapEscrow. Run it in your own terminal; the key is read from the environment and never
// printed or stored. The contract has no owner: what you deploy here is fixed for good (tokens,
// caps, sanctions oracle). To change anything later, deploy a new escrow.
//
//   DEPLOYER_KEY=0x... node scripts/deploy-escrow.mjs --network sepolia
//   DEPLOYER_KEY=0x... node scripts/deploy-escrow.mjs --network ethereum --eth-cap 2 --usdc-cap 5000
//
// Defaults per network: the RPC, ETH and Circle's USDC as the accepted tokens, and on Ethereum the
// Chainalysis sanctions oracle (Sepolia has none). Caps are the largest amount one lock may hold.
// Options: --rpc URL, --eth-cap ETH, --usdc-cap USDC, --usdc ADDRESS, --oracle ADDRESS|none.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { SANCTIONS_ORACLES } from "../src/risk.mjs";

const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const NETWORKS = {
  sepolia: { chainId: 11155111, rpc: "https://ethereum-sepolia-rpc.publicnode.com", usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", ethCap: "1", usdcCap: "5000" },
  ethereum: { chainId: 1, rpc: "https://ethereum-rpc.publicnode.com", usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", ethCap: "0.5", usdcCap: "2000" },
};
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const net = NETWORKS[arg("network", "")];
if (!net || !process.env.DEPLOYER_KEY) {
  console.error("usage: DEPLOYER_KEY=0x... node scripts/deploy-escrow.mjs --network sepolia|ethereum [--eth-cap N] [--usdc-cap N] [--rpc URL] [--oracle ADDRESS|none]");
  process.exit(2);
}
const rpc = arg("rpc", net.rpc);
const usdc = arg("usdc", net.usdc);
const ethCap = parseUnits(arg("eth-cap", net.ethCap), 18);
const usdcCap = parseUnits(arg("usdc-cap", net.usdcCap), 6);
const oracleArg = arg("oracle");
const oracle = oracleArg === "none" ? "0x0000000000000000000000000000000000000000" : oracleArg ?? SANCTIONS_ORACLES[net.chainId] ?? "0x0000000000000000000000000000000000000000";

const a = JSON.parse(readFileSync(new URL("../build/contracts/SwapEscrow.json", import.meta.url), "utf8"));
const chain = { id: net.chainId, name: `chain-${net.chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const account = privateKeyToAccount(process.env.DEPLOYER_KEY);
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ chain, transport: http(rpc), account });
if ((await pub.getChainId()) !== net.chainId) throw new Error("the RPC is on another chain");

console.log(`deploying from ${account.address} on chain ${net.chainId}`);
console.log(`  tokens: ETH (cap ${arg("eth-cap", net.ethCap)}), USDC ${usdc} (cap ${arg("usdc-cap", net.usdcCap)})`);
console.log(`  sanctions oracle: ${/^0x0{40}$/.test(oracle) ? "none" : oracle}`);
const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args: [oracle, [NATIVE, usdc], [ethCap, usdcCap]] });
const receipt = await pub.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") throw new Error(`the deployment failed: ${hash}`);
console.log(JSON.stringify({ escrow: receipt.contractAddress, fromBlock: Number(receipt.blockNumber), tx: hash }, null, 2));
console.log("Put the escrow address and fromBlock into the web config (web/config/*.json) and the resolver config.");
