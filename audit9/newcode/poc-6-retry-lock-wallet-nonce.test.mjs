// MEDIUM (bypass of the I-1 fix; needs a wallet that keeps a transaction its node does not show and
// assigns nonces itself, and a dishonest first resolver).
//
// I-1: a retry refuses while a transaction from the account "may be pending", judged by the
// pending and latest counts of the RPC and of the wallet's provider. The argument is that a dropped
// first lock and the new one then share one nonce, so at most one lands. Nothing makes them share it:
// the page never chooses the lock's nonce, the wallet does. Wallets keep their own queue of signed
// transactions and assign the next nonce from it (the highest of the node's pending count and their
// own last nonce + 1), and they re-broadcast what they hold; a node that dropped the first lock (a
// low fee, a restart, a submission that failed after signing) shows pending == latest, the guard
// passes, the wallet gives the second lock the NEXT nonce, then re-broadcasts the first: both land.
// Two locks with one secret, the I-1 loss: resolver A, which the swap no longer follows, claims the
// first lock with the secret the user's claim on B's ROOT reveals.
//
// The wallet below behaves like that (local nonce queue, re-broadcast). Asserts the two locks on r11;
// patch 05 records the nonce of the first lock before it is sent, pins it, and refuses a retry until
// that nonce is used up on chain (then the earlier lock is found, or it can never land).
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { startEvm, newSecret, ETH, sleep, hardhatKey } from "../../test/helpers/resolver-harness.mjs";
import { takeQuote } from "../../src/client/swap.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { ESCROW_ABI, NATIVE } from "../../src/evm.mjs";
import { newBoardKey } from "../../src/board/nostr.mjs";

/** A browser wallet with its own nonce queue: the first send is signed and kept, then "fails". */
function queuingWallet(evm, index) {
  const signer = privateKeyToAccount(hardhatKey(index));
  const held = []; // signed, not (yet) on the node
  let last = null; // the last nonce this wallet used
  let calls = 0;
  const send = (raw) => evm.provider.request({ method: "eth_sendRawTransaction", params: [raw] });
  return {
    held,
    rebroadcast: async () => { for (const raw of held.splice(0)) await send(raw); },
    writeContract: async (args) => {
      calls++;
      const node = Number(await evm.pub.getTransactionCount({ address: signer.address, blockTag: "pending" }));
      // A dapp-chosen nonce is used when it is given; otherwise the wallet's own queue decides.
      const nonce = args.nonce ?? Math.max(node, last == null ? 0 : last + 1);
      last = nonce;
      const block = await evm.pub.getBlock();
      const raw = await signer.signTransaction({
        chainId: 31337, type: "eip1559", nonce, to: args.address, gas: 300_000n, value: args.value ?? 0n,
        data: encodeFunctionData({ abi: args.abi, functionName: args.functionName, args: args.args }),
        maxPriorityFeePerGas: 10n ** 9n, maxFeePerGas: 2n * (block.baseFeePerGas ?? 0n) + 10n ** 9n,
      });
      if (calls === 1) {
        held.push(raw); // the submission failed after signing: kept in the wallet's queue
        throw Object.assign(new Error("request timed out"), { shortMessage: "request timed out" });
      }
      return send(raw);
    },
  };
}

test("a retry after a failed submission: the wallet gives the second lock the next nonce and both land", async () => {
  const evm = await startEvm();
  try {
    const [user, resolverA, resolverB] = [evm.accounts[2], evm.accounts[3], evm.accounts[4]];
    const m = { market: { escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: "00".repeat(32) }, timing: DEFAULT_TIMING, evmPub: evm.pub, fromBlock: 0, pool: { publish: async () => {} } };
    const { secret, hashLock } = newSecret();
    const request = { id: "22".repeat(32), side: "buy", rootAmount: (1000n * 10n ** 18n).toString(), userIce: "x", userEvm: user, token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, hashLock };
    const quote = (resolverEvm) => ({ ...request, requestId: request.id, resolverEvm, resolverIce: "y", tokenAmount: ETH.toString(), validUntil: Math.floor(Date.now() / 1000) + 300, id: resolverEvm, pubkey: "p" });
    const rec = { v: 1, id: request.id, side: "buy", secret, boardSecret: newBoardKey(), request, quotes: [quote(resolverA), quote(resolverB)], quote: null, notes: [] };

    const wallet = queuingWallet(evm, 2);
    // The wallet's provider forwards reads to its node, which never got the first lock.
    const act = { pub: evm.pub, wallet, account: { address: user }, walletPub: evm.pub };
    await evm.automine(false);

    await assert.rejects(takeQuote(m, rec, rec.quotes[0], { evm: act }), /timed out/);
    // web/app.mjs take(): nothing recorded as locked, so the quote may be taken again.
    assert.ok(!rec.userLock && !rec.userLockTx);
    rec.quote = null;
    rec.state = "quoted";

    let settled = false, error = null;
    const retry = takeQuote(m, rec, rec.quotes[1], { evm: act }).catch((e) => (error = e)).finally(() => (settled = true));
    await sleep(300);
    await wallet.rebroadcast(); // the wallet re-sends what it holds
    for (let i = 0; i < 60 && !settled; i++) {
      await evm.provider.request({ method: "evm_mine", params: [] });
      await sleep(50);
    }
    await retry;
    await evm.automine(true);
    await evm.mine(1);

    const locks = (await evm.locks({ sender: user })).filter((l) => l.hashLock === `0x${hashLock}`);
    console.log(`retry: ${error ? `refused (${error.message.slice(0, 60)})` : "sent"}; locks with one secret: ${locks.length}`);
    // PATCHED: the retry is refused while the first lock's nonce is unused; one lock at most.
    assert.equal(error, null, "the I-1 guard lets the retry through");
    assert.equal(locks.length, 2, "two locks with one secret");
    const toA = locks.find((l) => l.recipient.toLowerCase() === resolverA.toLowerCase());
    const before = await evm.balance(resolverA);
    await evm.escrow.as(3).write("claim", [toA.lockId, `0x${secret}`]); // once B's ROOT claim reveals it
    assert.ok((await evm.balance(resolverA)) - before > (ETH * 99n) / 100n, "resolver A takes the first lock without locking anything");
  } finally {
    await evm.automine(true).catch(() => {});
    evm.close();
  }
});

test("control: a lock refused in the wallet can be taken again at once (no deadlock)", async () => {
  const evm = await startEvm();
  try {
    const [user, resolverA] = [evm.accounts[2], evm.accounts[3]];
    const m = { market: { escrow: evm.escrow.address, evmChainId: 31337, iceGenesis: "00".repeat(32) }, timing: DEFAULT_TIMING, evmPub: evm.pub, fromBlock: 0, pool: { publish: async () => {} } };
    const { secret, hashLock } = newSecret();
    const request = { id: "33".repeat(32), side: "buy", rootAmount: (1000n * 10n ** 18n).toString(), userIce: "x", userEvm: user, token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, hashLock };
    const q = { ...request, requestId: request.id, resolverEvm: resolverA, resolverIce: "y", tokenAmount: ETH.toString(), validUntil: Math.floor(Date.now() / 1000) + 300, id: resolverA, pubkey: "p" };
    const rec = { v: 1, id: request.id, side: "buy", secret, boardSecret: newBoardKey(), request, quotes: [q], quote: null, notes: [] };
    const real = evm.wallet(2);
    let calls = 0;
    const wallet = { writeContract: async (args) => { if (++calls === 1) throw Object.assign(new Error("User rejected the request."), { code: 4001 }); return real.writeContract(args); } };
    const act = { pub: evm.pub, wallet, account: user, walletPub: evm.pub };
    await assert.rejects(takeQuote(m, rec, q, { evm: act }), /rejected/);
    rec.quote = null;
    rec.state = "quoted";
    await takeQuote(m, rec, q, { evm: act });
    const locks = (await evm.locks({ sender: user })).filter((l) => l.hashLock === `0x${hashLock}`);
    assert.equal(locks.length, 1, "the retry after a refusal locks once");
  } finally {
    evm.close();
  }
});
