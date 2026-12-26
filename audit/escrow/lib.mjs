// Shared helpers for the escrow audit tests: compiles the audit mocks in memory, builds the project
// contracts with the pinned compiler, and drives the in-process EVM with zero gas price and exact
// block timestamps so every balance change is predictable.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { decodeErrorResult, decodeEventLog, decodeFunctionResult, encodeDeployData, encodeFunctionData } from "viem";
import { localEvm, artifact } from "../../test/helpers/evm.mjs";

const require = createRequire(import.meta.url);
const here = new URL(".", import.meta.url).pathname;
const root = new URL("../..", import.meta.url).pathname;

export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const ZERO = "0x0000000000000000000000000000000000000000";
export const ZERO32 = `0x${"0".repeat(64)}`;
export const HOUR = 3600;
export const hex = (b) => `0x${Buffer.from(b).toString("hex")}`;
export const sha = (secretHex) => hex(createHash("sha256").update(Buffer.from(secretHex.slice(2), "hex")).digest());
export const newSecret = () => {
  const s = hex(randomBytes(32));
  return { secret: s, hashLock: sha(s) };
};

let auditArtifacts;
function compileAudit() {
  if (auditArtifacts) return auditArtifacts;
  execFileSync(process.execPath, [`${root}scripts/compile.mjs`], { stdio: "ignore" });
  const solc = require("solc");
  const input = {
    language: "Solidity",
    sources: { "AuditMocks.sol": { content: readFileSync(`${here}AuditMocks.sol`, "utf8") } },
    settings: { optimizer: { enabled: true, runs: 1000 }, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errs = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errs.length) throw new Error(errs.map((e) => e.formattedMessage).join("\n"));
  auditArtifacts = {};
  for (const [name, c] of Object.entries(out.contracts["AuditMocks.sol"])) auditArtifacts[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
  return auditArtifacts;
}

export function art(name) {
  const a = compileAudit();
  return a[name] ?? artifact(name);
}

export const escrowAbi = () => art("SwapEscrow").abi;

// Finds revert data in an error's cause chain and decodes it with the escrow's ABI.
export function revertName(e) {
  if (!e) return null;
  for (let c = e; c; c = c.cause) {
    if (typeof c.data === "string" && c.data.startsWith("0x")) {
      if (c.data === "0x") return "empty revert";
      try { return decodeErrorResult({ abi: escrowAbi(), data: c.data }).errorName; } catch { return c.data; }
    }
    if (c.data?.data && typeof c.data.data === "string") {
      try { return decodeErrorResult({ abi: escrowAbi(), data: c.data.data }).errorName; } catch { return c.data.data; }
    }
    if (c.data?.errorName) return c.data.errorName;
  }
  return e.shortMessage ?? e.message;
}

/** An EVM where transactions cost nothing and every block timestamp is chosen by the test. */
export async function auditEvm() {
  compileAudit();
  const evm = await localEvm();
  const { provider, accounts } = evm;
  const rpc = (method, params = []) => provider.request({ method, params });
  await rpc("hardhat_setNextBlockBaseFeePerGas", ["0x0"]);
  let clock = Number((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp) + 10;

  /** Sends a transaction in a block at `clock` (then clock += 1). Returns { ok, receipt, error }. */
  async function send(from, to, data, value = 0n, gas = 5_000_000n) {
    await rpc("evm_setNextBlockTimestamp", [clock]);
    clock += 1;
    const tx = { from, data, value: `0x${value.toString(16)}`, gas: `0x${gas.toString(16)}`, gasPrice: "0x0" };
    if (to) tx.to = to;
    try {
      const hash = await rpc("eth_sendTransaction", [tx]);
      const receipt = await rpc("eth_getTransactionReceipt", [hash]);
      return { ok: receipt.status === "0x1", receipt };
    } catch (error) {
      return { ok: false, error };
    }
  }

  async function deploy(name, args = [], from = accounts[0]) {
    const a = art(name);
    const r = await send(from, null, encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args }));
    if (!r.ok) throw new Error(`deploy ${name} failed: ${r.error?.message}`);
    return bind(name, r.receipt.contractAddress);
  }

  function bind(name, address) {
    const a = art(name);
    return {
      address,
      abi: a.abi,
      data: (fn, args = []) => encodeFunctionData({ abi: a.abi, functionName: fn, args }),
      read: async (fn, args = []) => {
        const data = await rpc("eth_call", [{ to: address, data: encodeFunctionData({ abi: a.abi, functionName: fn, args }) }, "latest"]);
        return decodeFunctionResult({ abi: a.abi, functionName: fn, data });
      },
      send: (from, fn, args = [], value = 0n, gas) => send(from, address, encodeFunctionData({ abi: a.abi, functionName: fn, args }), value, gas),
      events: (receipt) => receipt.logs.filter((l) => l.address.toLowerCase() === address.toLowerCase()).map((l) => {
        try { return decodeEventLog({ abi: a.abi, data: l.data, topics: l.topics }); } catch { return null; }
      }).filter(Boolean),
    };
  }

  const now = () => clock;
  const setClock = (t) => { clock = t; };
  const warp = (s) => { clock += s; };
  const balance = async (a) => BigInt(await rpc("eth_getBalance", [a, "latest"]));
  const snapshot = () => rpc("evm_snapshot");
  const revert = (id) => rpc("evm_revert", [id]);
  return { ...evm, rpc, send, deploy, bind, now, setClock, warp, balance, snapshot, revert };
}
