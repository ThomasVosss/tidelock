// Events, views and storage: what an off-chain watcher can and cannot learn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, encodeAbiParameters, keccak256 } from "viem";
import { auditEvm, openLock, newSecret, escrowStorageLayout, HOUR, NATIVE, ZERO, ZERO32 } from "./lib.mjs";
import { buildReceipt } from "../../src/client/report.mjs";

test("storage layout: Lock packs into 5 slots, raw storage equals getLock, unknown ids read as all-zero None", async () => {
  const layout = escrowStorageLayout();
  const vars = Object.fromEntries(layout.storage.map((s) => [s.label, Number(s.slot)]));
  assert.deepEqual(vars, { maxLockAmount: 0, _tokens: 1, _locks: 2, secretOf: 3, lockNonce: 4, nativeCredit: 5, _entered: 6 });
  const lockType = Object.values(layout.types).find((t) => t.label === "struct SwapEscrow.Lock");
  assert.equal(lockType.numberOfBytes, "160");
  const m = Object.fromEntries(lockType.members.map((x) => [x.label, [Number(x.slot), x.offset]]));
  assert.deepEqual(m, { sender: [0, 0], recipient: [1, 0], token: [2, 0], expiry: [2, 20], state: [2, 28], amount: [3, 0], hashLock: [4, 0] });

  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 12345n, hashLock: s.hashLock });
  const baseSlot = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 2n])));
  const raw = [];
  for (let i = 0n; i < 5n; i++) raw.push(await evm.rpc("eth_getStorageAt", [escrow.address, `0x${(baseSlot + i).toString(16)}`, "latest"]));
  const l = await escrow.read("getLock", [id]);
  const w2 = BigInt(raw[2]);
  assert.equal(`0x${(w2 & ((1n << 160n) - 1n)).toString(16).padStart(40, "0")}`, NATIVE.toLowerCase());
  assert.equal((w2 >> 160n) & ((1n << 64n) - 1n), l.expiry);
  assert.equal(Number((w2 >> 224n) & 0xffn), l.state);
  assert.equal(BigInt(raw[3]), l.amount);
  assert.equal(raw[4], l.hashLock);
  const none = await escrow.read("getLock", [`0x${"ab".repeat(32)}`]);
  assert.equal(none.state, 0);
  assert.equal(none.sender, ZERO);
});

test("every state change emits an event; what each event does not say", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const rej = await evm.deploy("Party");
  await rej.send(A[0], "setRejectEth", [true]);
  await rej.send(A[0], "arm", [escrow.address, ZERO32, ZERO32]);
  const names = (r) => escrow.events(r.receipt).map((e) => e.eventName).join(",");

  // claimTo: Claimed + Redirected. Neither getLock nor Claimed records where the funds went or how much.
  const s1 = newSecret();
  const id1 = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 10n, hashLock: s1.hashLock });
  const c1 = await escrow.send(A[2], "claimTo", [id1, s1.secret, A[7]]);
  assert.equal(names(c1), "Claimed,Redirected");
  assert.equal((await escrow.read("getLock", [id1])).recipient.toLowerCase(), A[2].toLowerCase()); // still the original recipient
  assert.equal(escrow.events(c1.receipt)[0].args.submitter.toLowerCase(), A[2].toLowerCase()); // "submitter", not the payee

  // A credit pushed by a stranger and a credit the account withdrew to itself log the same event.
  const s2 = newSecret();
  const id2 = await openLock(evm, escrow, A[1], { recipient: rej.address, amount: 10n, hashLock: s2.hashLock });
  assert.equal(names(await escrow.send(A[3], "claim", [id2, s2.secret])), "NativeCredited,Claimed");
  await rej.send(A[0], "setRejectEth", [false]);
  const p = await escrow.send(A[9], "pushNativeCredit", [rej.address]);
  const ev = escrow.events(p.receipt)[0];
  assert.equal(ev.eventName, "NativeCreditWithdrawn");
  assert.equal(ev.args.account.toLowerCase(), rej.address.toLowerCase());
  assert.equal(ev.args.to.toLowerCase(), rej.address.toLowerCase()); // no trace of who pushed it, nor that it was a push
});

test("the project's swap receipt names the lock's recipient as the receiver after a claimTo to another address", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 10n ** 18n, hashLock: s.hashLock, expiry: evm.now() + 3 * HOUR });
  const before = await evm.balance(A[7]);
  assert.ok((await escrow.send(A[2], "claimTo", [id, s.secret, A[7]])).ok);
  assert.equal((await evm.balance(A[7])) - before, 10n ** 18n); // the coin went to A[7]
  const pub = createPublicClient({ transport: custom(evm.provider) });
  const rec = {
    id: "x", side: "sell", resolverLock: id, userLock: null, lockedAt: evm.now(),
    request: { id: "x", side: "sell", rootAmount: "1000000000000000000", token: NATIVE, escrow: escrow.address, evmChainId: 31337, hashLock: s.hashLock.slice(2), userIce: "ice1user", userEvm: A[2] },
    quote: { tokenAmount: "1000000000000000000", resolverIce: "ice1res", resolverEvm: A[1], validUntil: evm.now() },
  };
  const m = { evmPub: pub, market: { escrow: escrow.address }, ice: { lock: async () => null }, fromBlock: 0 };
  const r = await buildReceipt(m, rec, { token: { symbol: "ETH", decimals: 18 } });
  assert.equal(r.evmLeg.to.toLowerCase(), A[2].toLowerCase()); // says the user's address received it
  assert.equal(r.evmLeg.state, "claimed");
});
