// Shared helpers for the third escrow review. Compiles Mocks3.sol in memory with the project's
// pinned solc, builds the project contracts with scripts/compile.mjs, and drives the in-process EVM
// with zero gas price and exact block timestamps so every balance change is predictable.
//
// ESCROW_BUILD selects the escrow bytecode the tests deploy:
//   default   build/contracts/SwapEscrow.json (scripts/compile.mjs: optimizer 1000 runs, legacy codegen)
//   viair     the same source compiled in memory with viaIR: true (optimizer 1000 runs)
//   noopt     the same source compiled in memory with the optimizer off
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
export const precompile = (n) => `0x${n.toString(16).padStart(40, "0")}`;
export const hex = (b) => `0x${Buffer.from(b).toString("hex")}`;
export const sha = (secretHex) => hex(createHash("sha256").update(Buffer.from(secretHex.slice(2), "hex")).digest());
export const newSecret = () => {
  const s = hex(randomBytes(32));
  return { secret: s, hashLock: sha(s) };
};

function solcCompile(sources, settings) {
  const solc = require("solc");
  const input = { language: "Solidity", sources, settings: { evmVersion: "cancun", ...settings, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "storageLayout"] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errs = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errs.length) throw new Error(errs.map((e) => e.formattedMessage).join("\n"));
  return out;
}

const projectArts = {};
let arts;
function compileAll() {
  if (arts) return arts;
  // Set AUDIT_SKIP_COMPILE=1 when build/contracts is already fresh (parallel runs).
  if (!process.env.AUDIT_SKIP_COMPILE) execFileSync(process.execPath, [`${root}scripts/compile.mjs`], { stdio: "ignore" });
  for (const n of ["SwapEscrow", "MockToken", "NoReturnToken", "BlocklistToken", "FeeOnTransferToken", "MockSanctions", "EthRejecter"]) projectArts[n] = artifact(n);
  const out = solcCompile({ "Mocks3.sol": { content: readFileSync(`${here}Mocks3.sol`, "utf8") } }, { optimizer: { enabled: true, runs: 1000 } });
  arts = {};
  for (const [name, c] of Object.entries(out.contracts["Mocks3.sol"])) arts[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
  const build = process.env.ESCROW_BUILD ?? "default";
  if (process.env.ESCROW_SOURCE) {
    // A modified copy of the contract (mutation testing of the fuzzer itself).
    const e = solcCompile({ "contracts/SwapEscrow.sol": { content: readFileSync(process.env.ESCROW_SOURCE, "utf8") } }, { optimizer: { enabled: true, runs: 1000 } });
    const c = e.contracts["contracts/SwapEscrow.sol"].SwapEscrow;
    arts.SwapEscrow = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
  } else if (build !== "default") {
    const settings = build === "viair" ? { optimizer: { enabled: true, runs: 1000 }, viaIR: true } : build === "noopt" ? { optimizer: { enabled: false } } : null;
    if (!settings) throw new Error(`unknown ESCROW_BUILD ${build}`);
    const e = solcCompile({ "contracts/SwapEscrow.sol": { content: readFileSync(`${root}contracts/SwapEscrow.sol`, "utf8") } }, settings);
    const c = e.contracts["contracts/SwapEscrow.sol"].SwapEscrow;
    arts.SwapEscrow = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
  }
  return arts;
}

/** Storage layout of SwapEscrow as compiled by the project settings. */
export function escrowStorageLayout() {
  const out = solcCompile({ "contracts/SwapEscrow.sol": { content: readFileSync(`${root}contracts/SwapEscrow.sol`, "utf8") } }, { optimizer: { enabled: true, runs: 1000 } });
  return out.contracts["contracts/SwapEscrow.sol"].SwapEscrow.storageLayout;
}

// Project artifacts are read once per process and kept: another test process may be rewriting
// build/contracts/*.json (scripts/compile.mjs) at the same moment.
export function art(name) {
  const a = compileAll();
  if (a[name]) return a[name];
  if (!projectArts[name]) projectArts[name] = artifact(name);
  return projectArts[name];
}

export const escrowAbi = () => art("SwapEscrow").abi;

// Finds revert data in an error's cause chain and decodes it with the escrow's ABI.
export function revertData(e) {
  for (let c = e; c; c = c.cause) {
    if (typeof c.data === "string" && c.data.startsWith("0x")) return c.data;
    if (c.data?.data && typeof c.data.data === "string") return c.data.data;
  }
  return null;
}
export function revertName(e) {
  if (!e) return null;
  const d = revertData(e);
  if (d === "0x") return "empty revert";
  if (d) {
    if (d.startsWith("0x4e487b71")) return `Panic(0x${d.slice(-2)})`;
    if (d.startsWith("0x08c379a0")) return "Error(string)";
    try { return decodeErrorResult({ abi: escrowAbi(), data: d }).errorName; } catch { return d; }
  }
  const m = e.shortMessage ?? e.message ?? String(e);
  if (/out of gas/i.test(m)) return "out of gas";
  return m;
}

/** An EVM where transactions cost nothing and every block timestamp is chosen by the test. */
export async function auditEvm() {
  compileAll();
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
    if (!r.ok) throw new Error(`deploy ${name} failed: ${revertName(r.error)}`);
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
        try { return decodeEventLog({ abi: escrowAbi(), data: l.data, topics: l.topics }); } catch { return null; }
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

/** Opens a lock and returns its id (throws if the lock reverts). */
export async function openLock(evm, escrow, from, { token = NATIVE, recipient, amount, hashLock, expiry, value }) {
  const v = value ?? (token === NATIVE ? amount : 0n);
  const r = await escrow.send(from, "lock", [token, recipient, amount, hashLock, BigInt(expiry ?? evm.now() + 3 * HOUR)], v);
  if (!r.ok) throw new Error(`lock reverted: ${revertName(r.error)}`);
  return escrow.events(r.receipt).find((e) => e.eventName === "Locked").args.lockId;
}
