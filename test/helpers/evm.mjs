// In-process EVM for tests: Hardhat's network, driven with viem.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, custom, getContract } from "viem";

const require = createRequire(import.meta.url);
const root = new URL("../..", import.meta.url).pathname;

export function artifact(name) {
  return JSON.parse(readFileSync(`${root}build/contracts/${name}.json`, "utf8"));
}

export async function localEvm() {
  process.chdir(root);
  const hre = require("hardhat");
  const provider = hre.network.provider;
  await provider.request({ method: "hardhat_reset", params: [] });
  const chain = { id: 31337, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [] } } };
  const transport = custom(provider);
  const pub = createPublicClient({ chain, transport, pollingInterval: 10 });
  const accounts = await provider.request({ method: "eth_accounts", params: [] });
  const wallet = (i) => createWalletClient({ chain, transport, account: accounts[i] });

  async function deploy(name, args = [], from = 0) {
    const a = artifact(name);
    const hash = await wallet(from).deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    return contract(name, receipt.contractAddress);
  }

  function contract(name, address) {
    const a = artifact(name);
    return {
      address,
      abi: a.abi,
      read: (fn, args = []) => pub.readContract({ address, abi: a.abi, functionName: fn, args }),
      as: (i) => ({
        write: async (fn, args = [], value) => {
          const hash = await wallet(i).writeContract({ address, abi: a.abi, functionName: fn, args, ...(value !== undefined ? { value } : {}) });
          return pub.waitForTransactionReceipt({ hash });
        },
        simulate: (fn, args = [], value) =>
          pub.simulateContract({ address, abi: a.abi, functionName: fn, args, account: accounts[i], ...(value !== undefined ? { value } : {}) }),
      }),
      at: getContract({ address, abi: a.abi, client: pub }),
    };
  }

  async function now() {
    const b = await pub.getBlock();
    return Number(b.timestamp);
  }

  async function warp(seconds) {
    await provider.request({ method: "evm_increaseTime", params: [seconds] });
    await provider.request({ method: "evm_mine", params: [] });
  }

  return { hre, provider, pub, accounts, wallet, deploy, contract, now, warp };
}
