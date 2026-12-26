// Unit tests of SwapEscrow on an in-process EVM.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { decodeErrorResult, decodeEventLog } from "viem";
import { localEvm } from "./helpers/evm.mjs";

const hex = (b) => `0x${Buffer.from(b).toString("hex")}`;
const sha = (secretHex) => hex(createHash("sha256").update(Buffer.from(secretHex.slice(2), "hex")).digest());
const newSecret = () => {
  const s = hex(randomBytes(32));
  return { secret: s, hashLock: sha(s) };
};
const USDC = (n) => BigInt(Math.round(n * 1e6));
const ETH = (n) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const HOUR = 3600;
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ZERO = "0x0000000000000000000000000000000000000000";

let evm, escrow, usdc, oracle, A;
// accounts: 0 deployer, 2 sender (resolver), 3 recipient (user), 5 stranger
const DEPLOYER = 0, SENDER = 2, RECIPIENT = 3, STRANGER = 5;
const USDC_CAP = USDC(10_000);
const ETH_CAP = ETH(5);

before(async () => {
  evm = await localEvm();
  A = evm.accounts;
});

async function setup({ withOracle = true } = {}) {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  usdc = await evm.deploy("MockToken", ["USD Coin", "USDC", 6]);
  oracle = withOracle ? await evm.deploy("MockSanctions") : null;
  escrow = await evm.deploy("SwapEscrow", [oracle ? oracle.address : ZERO, [NATIVE, usdc.address], [ETH_CAP, USDC_CAP]]);
  await usdc.as(DEPLOYER).write("mint", [A[SENDER], USDC(1_000_000)]);
  await usdc.as(SENDER).write("approve", [escrow.address, 2n ** 256n - 1n]);
}

beforeEach(() => setup());

function lockedEvent(receipt) {
  return receipt.logs.map((l) => { try { return decodeEventLog({ abi: escrow.abi, ...l }); } catch { return null; } }).find((e) => e?.eventName === "Locked");
}

async function openLock({ amount = USDC(1000), hours = 3, token = usdc.address, from = SENDER, to = A[RECIPIENT], h } = {}) {
  const s = h ?? newSecret();
  const expiry = BigInt((await evm.now()) + hours * HOUR);
  const value = token === NATIVE ? amount : undefined;
  const receipt = await escrow.as(from).write("lock", [token, to, amount, s.hashLock, expiry], value);
  return { ...s, lockId: lockedEvent(receipt).args.lockId, expiry, amount, receipt };
}

// Finds the revert data anywhere in the error's cause chain and decodes it with the escrow's ABI.
function revertName(e) {
  for (let c = e; c; c = c.cause) {
    if (typeof c.data === "string" && c.data.startsWith("0x")) {
      try { return decodeErrorResult({ abi: escrow.abi, data: c.data }).errorName; } catch { return c.data; }
    }
    if (c.data?.errorName) return c.data.errorName;
  }
  return e.shortMessage ?? e.message;
}

async function reverts(promise, name) {
  await assert.rejects(promise, (e) => {
    assert.equal(revertName(e), name);
    return true;
  });
}

async function deployReverts(args, name) {
  const a = (await import("./helpers/evm.mjs")).artifact("SwapEscrow");
  await assert.rejects(evm.wallet(0).deployContract({ abi: a.abi, bytecode: a.bytecode, args }).then((hash) => evm.pub.waitForTransactionReceipt({ hash })).then((r) => {
    if (r.status !== "success") throw new Error("reverted");
  }), (e) => {
    if (name) {
      for (let c = e; c; c = c.cause) {
        if (typeof c.data === "string" && c.data.startsWith("0x")) {
          assert.equal(decodeErrorResult({ abi: a.abi, data: c.data }).errorName, name);
          return true;
        }
      }
    }
    return true;
  });
}

const bal = (who, token = usdc) => token.read("balanceOf", [typeof who === "number" ? A[who] : who]);

// ---------------------------------------------------------------- configuration

test("the configuration is fixed at deployment and readable", async () => {
  assert.equal((await escrow.read("sanctions")).toLowerCase(), oracle.address.toLowerCase());
  assert.equal(await escrow.read("maxLockAmount", [usdc.address]), USDC_CAP);
  assert.equal(await escrow.read("maxLockAmount", [NATIVE]), ETH_CAP);
  const tokens = await escrow.read("tokens");
  assert.deepEqual(tokens.map((t) => t.toLowerCase()), [NATIVE.toLowerCase(), usdc.address.toLowerCase()]);
  // No administrative function exists at all.
  const writable = escrow.abi.filter((x) => x.type === "function" && !["view", "pure"].includes(x.stateMutability)).map((x) => x.name).sort();
  assert.deepEqual(writable, ["claim", "claimTo", "lock", "pushNativeCredit", "refund", "refundTo", "withdrawNativeCredit"]);
});

test("deployment refuses a bad configuration", async () => {
  await deployReverts([ZERO, [], []], "BadConfig");
  await deployReverts([ZERO, [usdc.address], []], "BadConfig");
  await deployReverts([ZERO, [usdc.address], [0n]], "BadConfig");
  await deployReverts([ZERO, [usdc.address, usdc.address], [1n, 1n]], "BadConfig");
  await deployReverts([ZERO, [A[STRANGER]], [1n]], "BadConfig"); // not a contract
  await deployReverts([ZERO, [ZERO], [1n]], "ZeroAddress");
  await deployReverts([A[STRANGER], [usdc.address], [1n]], "NotAnOracle"); // no code
  const notOracle = await evm.deploy("NotOracle");
  await deployReverts([notOracle.address, [usdc.address], [1n]], "NotAnOracle");
});

// ---------------------------------------------------------------- ERC-20 locks

test("the recipient claims the whole amount with the secret; the secret becomes public", async () => {
  const l = await openLock();
  assert.equal(await bal(escrow.address), USDC(1000));
  await escrow.as(RECIPIENT).write("claim", [l.lockId, l.secret]);
  assert.equal(await bal(RECIPIENT), USDC(1000));
  assert.equal(await escrow.read("secretOf", [l.lockId]), l.secret);
  assert.equal((await escrow.read("getLock", [l.lockId])).state, 2);
  assert.equal(await bal(escrow.address), 0n);
});

test("anyone may submit the claim, and the recipient still receives everything", async () => {
  const l = await openLock();
  await escrow.as(STRANGER).write("claim", [l.lockId, l.secret]);
  assert.equal(await bal(RECIPIENT), USDC(1000));
  assert.equal(await bal(STRANGER), 0n);
});

test("a wrong secret, a second claim, a claim at or after expiry are refused", async () => {
  const l = await openLock();
  await reverts(escrow.as(RECIPIENT).simulate("claim", [l.lockId, hex(randomBytes(32))]), "WrongSecret");
  await escrow.as(RECIPIENT).write("claim", [l.lockId, l.secret]);
  await reverts(escrow.as(RECIPIENT).simulate("claim", [l.lockId, l.secret]), "NotOpen");
  const m = await openLock();
  await evm.provider.request({ method: "evm_setNextBlockTimestamp", params: [Number(m.expiry)] });
  await evm.provider.request({ method: "evm_mine", params: [] });
  await reverts(escrow.as(RECIPIENT).simulate("claim", [m.lockId, m.secret]), "Expired");
});

test("refund: only at or after expiry, to the sender, by anyone, once", async () => {
  const l = await openLock();
  const before = await bal(SENDER);
  await reverts(escrow.as(STRANGER).simulate("refund", [l.lockId]), "NotExpired");
  await evm.warp(3 * HOUR);
  await escrow.as(STRANGER).write("refund", [l.lockId]);
  assert.equal(await bal(SENDER), before + USDC(1000));
  assert.equal((await escrow.read("getLock", [l.lockId])).state, 3);
  await reverts(escrow.as(STRANGER).simulate("refund", [l.lockId]), "NotOpen");
  await reverts(escrow.as(RECIPIENT).simulate("claim", [l.lockId, l.secret]), "NotOpen");
});

test("a claimed lock cannot be refunded", async () => {
  const l = await openLock();
  await escrow.as(RECIPIENT).write("claim", [l.lockId, l.secret]);
  await evm.warp(4 * HOUR);
  await reverts(escrow.as(SENDER).simulate("refund", [l.lockId]), "NotOpen");
});

test("lock refuses: tokens not accepted, above the cap, zero amount or recipient, zero hash lock, bad expiry", async () => {
  const other = await evm.deploy("MockToken", ["Other", "OTH", 18]);
  await other.as(DEPLOYER).write("mint", [A[SENDER], 10n ** 24n]);
  await other.as(SENDER).write("approve", [escrow.address, 2n ** 256n - 1n]);
  const s = newSecret();
  const t = BigInt((await evm.now()) + 3 * HOUR);
  await reverts(escrow.as(SENDER).simulate("lock", [other.address, A[RECIPIENT], 1n, s.hashLock, t]), "TokenNotAccepted");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], USDC_CAP + 1n, s.hashLock, t]), "AboveCap");
  await escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], USDC_CAP, s.hashLock, t]); // exactly the cap is fine
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], 0n, s.hashLock, t]), "ZeroAmount");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, ZERO, 1n, s.hashLock, t]), "ZeroAddress");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, escrow.address, 1n, s.hashLock, t]), "BadRecipient");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], 1n, `0x${"0".repeat(64)}`, t]), "BadHashLock");
  const now = await evm.now();
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], 1n, s.hashLock, BigInt(now + 60)]), "BadExpiry");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], 1n, s.hashLock, BigInt(now + 8 * 24 * HOUR)]), "BadExpiry");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], 1n, s.hashLock, t], 1n), "UnexpectedTokenAmount"); // ETH with a token lock
});

test("lock ids are unique even for identical terms", async () => {
  const s = newSecret();
  const a = await openLock({ h: s });
  const b = await openLock({ h: s });
  assert.notEqual(a.lockId, b.lockId);
});

test("a fee-on-transfer token is refused even if it was listed", async () => {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  const fee = await evm.deploy("FeeOnTransferToken");
  escrow = await evm.deploy("SwapEscrow", [ZERO, [fee.address], [10n ** 24n]]);
  await fee.as(DEPLOYER).write("mint", [A[SENDER], 10n ** 21n]);
  await fee.as(SENDER).write("approve", [escrow.address, 2n ** 256n - 1n]);
  const s = newSecret();
  await reverts(escrow.as(SENDER).simulate("lock", [fee.address, A[RECIPIENT], 10n ** 20n, s.hashLock, BigInt((await evm.now()) + 3 * HOUR)]), "UnexpectedTokenAmount");
});

test("a token that returns nothing (like USDT) works", async () => {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  const t = await evm.deploy("NoReturnToken");
  escrow = await evm.deploy("SwapEscrow", [ZERO, [t.address], [10n ** 12n]]);
  await t.as(DEPLOYER).write("mint", [A[SENDER], 10n ** 9n]);
  await t.as(SENDER).write("approve", [escrow.address, 10n ** 9n]);
  const l = await openLock({ token: t.address, amount: 10n ** 8n });
  await escrow.as(STRANGER).write("claim", [l.lockId, l.secret]);
  assert.equal(await t.read("balanceOf", [A[RECIPIENT]]), 10n ** 8n);
});

test("a re-entrant token cannot claim twice", async () => {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  const re = await evm.deploy("ReentrantToken");
  escrow = await evm.deploy("SwapEscrow", [ZERO, [re.address], [10n ** 24n]]);
  await re.as(DEPLOYER).write("mint", [A[SENDER], 10n ** 21n]);
  await re.as(SENDER).write("approve", [escrow.address, 2n ** 256n - 1n]);
  const l = await openLock({ token: re.address, amount: 10n ** 20n });
  await re.as(DEPLOYER).write("arm", [escrow.address, l.lockId, l.secret]);
  // The inner claim hits the guard (Reentrancy); the token's transfer then fails as a whole.
  await reverts(escrow.as(STRANGER).simulate("claim", [l.lockId, l.secret]), "TransferFailed");
  assert.equal((await escrow.read("getLock", [l.lockId])).state, 1); // still open, nothing paid
});

test("a recipient the token refuses to pay cannot claim (the secret stays hidden); the sender refunds", async () => {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  const bl = await evm.deploy("BlocklistToken");
  escrow = await evm.deploy("SwapEscrow", [ZERO, [bl.address], [10n ** 12n]]);
  await bl.as(DEPLOYER).write("mint", [A[SENDER], 10n ** 9n]);
  await bl.as(SENDER).write("approve", [escrow.address, 10n ** 9n]);
  const l = await openLock({ token: bl.address, amount: 10n ** 6n });
  await bl.as(DEPLOYER).write("setBlocked", [A[RECIPIENT], true]);
  await reverts(escrow.as(RECIPIENT).simulate("claim", [l.lockId, l.secret]), "TransferFailed");
  assert.equal(await escrow.read("secretOf", [l.lockId]), `0x${"0".repeat(64)}`);
  await evm.warp(3 * HOUR);
  await escrow.as(STRANGER).write("refund", [l.lockId]);
  assert.equal(await bl.read("balanceOf", [A[SENDER]]), 10n ** 9n);
});

test("a blocklisted party is never stuck: the recipient claims to another address, the sender refunds to one", async () => {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  const bl = await evm.deploy("BlocklistToken");
  escrow = await evm.deploy("SwapEscrow", [ZERO, [bl.address], [10n ** 12n]]);
  await bl.as(DEPLOYER).write("mint", [A[SENDER], 10n ** 9n]);
  await bl.as(SENDER).write("approve", [escrow.address, 10n ** 9n]);
  const a = await openLock({ token: bl.address, amount: 10n ** 6n });
  await bl.as(DEPLOYER).write("setBlocked", [A[RECIPIENT], true]);
  await reverts(escrow.as(STRANGER).simulate("claimTo", [a.lockId, a.secret, A[STRANGER]]), "NotParty");
  await escrow.as(RECIPIENT).write("claimTo", [a.lockId, a.secret, A[4]]);
  assert.equal(await bl.read("balanceOf", [A[4]]), 10n ** 6n);
  assert.equal(await escrow.read("secretOf", [a.lockId]), a.secret);
  const b = await openLock({ token: bl.address, amount: 10n ** 6n });
  await bl.as(DEPLOYER).write("setBlocked", [A[SENDER], true]);
  await evm.warp(3 * HOUR);
  await reverts(escrow.as(STRANGER).simulate("refund", [b.lockId]), "TransferFailed");
  await reverts(escrow.as(RECIPIENT).simulate("refundTo", [b.lockId, A[RECIPIENT]]), "NotParty");
  await escrow.as(SENDER).write("refundTo", [b.lockId, A[6]]);
  assert.equal(await bl.read("balanceOf", [A[6]]), 10n ** 6n);
  await reverts(escrow.as(SENDER).simulate("refundTo", [b.lockId, A[6]]), "NotOpen");
});

test("lock refuses recipients that would burn the funds: the native marker or an accepted token", async () => {
  const s = newSecret();
  const expiry = BigInt((await evm.now()) + 3 * HOUR);
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, NATIVE, USDC(1), s.hashLock, expiry]), "BadRecipient");
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, usdc.address, USDC(1), s.hashLock, expiry]), "BadRecipient");
});

// ---------------------------------------------------------------- screening

test("the sanctions oracle stops a listed sender or recipient from opening a lock", async () => {
  await oracle.as(DEPLOYER).write("set", [A[STRANGER], true]);
  assert.equal(await escrow.read("isScreened", [A[STRANGER]]), true);
  const s = newSecret();
  const t = BigInt((await evm.now()) + 3 * HOUR);
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[STRANGER], 1n, s.hashLock, t]), "Screened");
  await usdc.as(DEPLOYER).write("mint", [A[STRANGER], USDC(10)]);
  await usdc.as(STRANGER).write("approve", [escrow.address, USDC(10)]);
  await reverts(escrow.as(STRANGER).simulate("lock", [usdc.address, A[RECIPIENT], 1n, s.hashLock, t]), "Screened");
});

test("a listing after a lock opened never traps it: the recipient claims, or the sender refunds", async () => {
  const a = await openLock();
  const b = await openLock();
  await oracle.as(DEPLOYER).write("set", [A[RECIPIENT], true]);
  await oracle.as(DEPLOYER).write("set", [A[SENDER], true]);
  await escrow.as(RECIPIENT).write("claim", [a.lockId, a.secret]);
  assert.equal(await bal(RECIPIENT), USDC(1000));
  await evm.warp(3 * HOUR);
  await escrow.as(SENDER).write("refund", [b.lockId]);
});

test("an oracle that cannot answer stops new locks (fail closed), never open ones", async () => {
  await evm.provider.request({ method: "hardhat_reset", params: [] });
  usdc = await evm.deploy("MockToken", ["USD Coin", "USDC", 6]);
  const broken = await evm.deploy("BrokenSanctions");
  escrow = await evm.deploy("SwapEscrow", [broken.address, [usdc.address], [USDC_CAP]]);
  await usdc.as(DEPLOYER).write("mint", [A[SENDER], USDC(10_000)]);
  await usdc.as(SENDER).write("approve", [escrow.address, 2n ** 256n - 1n]);
  const l = await openLock();
  await broken.as(DEPLOYER).write("setBroken", [true]);
  const s = newSecret();
  await reverts(escrow.as(SENDER).simulate("lock", [usdc.address, A[RECIPIENT], 1n, s.hashLock, BigInt((await evm.now()) + 3 * HOUR)]), "ScreeningUnavailable");
  await escrow.as(RECIPIENT).write("claim", [l.lockId, l.secret]);
  assert.equal(await bal(RECIPIENT), USDC(1000));
});

test("without an oracle (test networks) nobody is screened", async () => {
  await setup({ withOracle: false });
  assert.equal(await escrow.read("sanctions"), ZERO);
  assert.equal(await escrow.read("isScreened", [A[STRANGER]]), false);
  await openLock({ to: A[STRANGER] });
});

// ---------------------------------------------------------------- native ETH

test("native ETH: lock with the value, the recipient receives exactly the amount", async () => {
  const before = await evm.pub.getBalance({ address: A[RECIPIENT] });
  const l = await openLock({ token: NATIVE, amount: ETH(1) });
  assert.equal(await evm.pub.getBalance({ address: escrow.address }), ETH(1));
  await escrow.as(STRANGER).write("claim", [l.lockId, l.secret]); // a third party pays the gas
  assert.equal(await evm.pub.getBalance({ address: A[RECIPIENT] }), before + ETH(1));
  assert.equal(await evm.pub.getBalance({ address: escrow.address }), 0n);
});

test("native ETH: the value must equal the amount; the cap applies", async () => {
  const s = newSecret();
  const t = BigInt((await evm.now()) + 3 * HOUR);
  await reverts(escrow.as(SENDER).simulate("lock", [NATIVE, A[RECIPIENT], ETH(1), s.hashLock, t], ETH(1) - 1n), "UnexpectedTokenAmount");
  await reverts(escrow.as(SENDER).simulate("lock", [NATIVE, A[RECIPIENT], ETH(1), s.hashLock, t], 0n), "UnexpectedTokenAmount");
  await reverts(escrow.as(SENDER).simulate("lock", [NATIVE, A[RECIPIENT], ETH_CAP + 1n, s.hashLock, t], ETH_CAP + 1n), "AboveCap");
});

test("native ETH: refund after expiry returns the amount to the sender", async () => {
  const l = await openLock({ token: NATIVE, amount: ETH(2) });
  await evm.warp(3 * HOUR);
  const before = await evm.pub.getBalance({ address: A[SENDER] });
  await escrow.as(STRANGER).write("refund", [l.lockId]);
  assert.equal(await evm.pub.getBalance({ address: A[SENDER] }), before + ETH(2));
});

test("native ETH: a recipient that rejects ETH or burns the gas is credited; the claim still completes", async () => {
  for (const burn of [false, true]) {
    const rejecter = await evm.deploy("EthRejecter");
    await rejecter.as(DEPLOYER).write("setBurn", [burn]);
    const l = await openLock({ token: NATIVE, amount: ETH(1), to: rejecter.address });
    await escrow.as(STRANGER).write("claim", [l.lockId, l.secret]);
    assert.equal(await escrow.read("secretOf", [l.lockId]), l.secret); // revealed: the other side can claim
    assert.equal(await escrow.read("nativeCredit", [rejecter.address]), ETH(1));
    await rejecter.as(DEPLOYER).write("withdraw", [escrow.address, A[STRANGER]]);
    assert.equal(await escrow.read("nativeCredit", [rejecter.address]), 0n);
  }
});

test("native ETH: a sender that rejects ETH is credited on refund", async () => {
  const rejecter = await evm.deploy("EthRejecter");
  const s = newSecret();
  const expiry = BigInt((await evm.now()) + 3 * HOUR);
  await rejecter.as(DEPLOYER).write("lockNative", [escrow.address, A[RECIPIENT], s.hashLock, expiry], ETH(1));
  const logs = await evm.pub.getContractEvents({ address: escrow.address, abi: escrow.abi, eventName: "Locked", fromBlock: 0n });
  const lockId = logs.at(-1).args.lockId;
  await evm.warp(3 * HOUR);
  await escrow.as(STRANGER).write("refund", [lockId]);
  assert.equal(await escrow.read("nativeCredit", [rejecter.address]), ETH(1));
  await reverts(escrow.as(STRANGER).simulate("withdrawNativeCredit", [A[STRANGER]]), "ZeroAmount");
});

test("native ETH: a credit for a contract that needs more gas can be pushed to it by anyone", async () => {
  const hungry = await evm.deploy("GasHungryReceiver");
  const l = await openLock({ token: NATIVE, amount: ETH(1), to: hungry.address });
  await escrow.as(STRANGER).write("claim", [l.lockId, l.secret]);
  assert.equal(await escrow.read("nativeCredit", [hungry.address]), ETH(1));
  await escrow.as(STRANGER).write("pushNativeCredit", [hungry.address]);
  assert.equal(await escrow.read("nativeCredit", [hungry.address]), 0n);
  assert.equal(await evm.pub.getBalance({ address: hungry.address }), ETH(1));
  await reverts(escrow.as(STRANGER).simulate("pushNativeCredit", [hungry.address]), "ZeroAmount");
});

test("native ETH: a receiver that answers with huge return data costs the claimer nothing extra", async () => {
  const bomb = await evm.deploy("ReturnBombReceiver");
  const l = await openLock({ token: NATIVE, amount: ETH(1), to: bomb.address });
  const r = await escrow.as(STRANGER).write("claim", [l.lockId, l.secret]);
  assert.equal(r.status, "success");
  assert.equal(await evm.pub.getBalance({ address: bomb.address }), ETH(1));
  assert.ok(r.gasUsed < 150_000n, `claim used ${r.gasUsed} gas`);
});

test("ETH and USDC locks never mix balances", async () => {
  const e = await openLock({ token: NATIVE, amount: ETH(1) });
  const u = await openLock({ token: usdc.address, amount: USDC(500) });
  await escrow.as(RECIPIENT).write("claim", [u.lockId, u.secret]);
  assert.equal(await evm.pub.getBalance({ address: escrow.address }), ETH(1));
  assert.equal(await bal(escrow.address), 0n);
  await escrow.as(RECIPIENT).write("claim", [e.lockId, e.secret]);
  assert.equal(await evm.pub.getBalance({ address: escrow.address }), 0n);
});
