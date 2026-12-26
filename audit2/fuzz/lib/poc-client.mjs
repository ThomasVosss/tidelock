// Fixtures for the client PoCs: a SELL or BUY swap on the real escrow (in-process EVM), fake
// IceRoot relays with the IceRootApi interface, a clock that follows the EVM, and user wallets whose
// transactions can be dropped after they were broadcast.
import { ESCROW_ABI, readEvmLock } from "../../../src/evm.mjs";
import { advance, takeQuote } from "../../../src/client/swap.mjs";
import { with0x, strip0x } from "../../../src/protocol.mjs";
import { FakeRelay, RESOLVER, USER, evmSetup, fakePool, iceLock, jsonRpcAccount, market, swapRecord, USER_ICE, RESOLVER_ICE, randHex } from "../../../audit/resolver-vs-user/helpers.mjs";

const realNow = Date.now.bind(Date);
let offsetMs = 0;
Date.now = () => realNow() + offsetMs;

export async function swapFixture(side, { relays: n = 2 } = {}) {
  const S = await evmSetup();
  const { evm, A, usdc, escrow } = S;
  const sync = async () => (offsetMs = Number((await evm.pub.getBlock()).timestamp) * 1000 - realNow());
  await sync();
  const pub = new Proxy(evm.pub, {
    get(t, k) {
      if (k === "waitForTransactionReceipt") return (a) => t.waitForTransactionReceipt({ ...a, timeout: 500, pollingInterval: 20 });
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const pool = fakePool();
  const locks = {};
  const tip = { height: 5000, finalizedHeight: 4995 };
  const relays = Array.from({ length: n }, (_, k) => new FakeRelay(`r${k}`, { tip, locks }));
  const m = market({ pool, evmPub: pub, escrow: escrow.address, relays });
  const sw = swapRecord({ side, token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });
  const F = {
    ...S, pub, pool, locks, tip, relays, m, ...sw,
    sent: [], // what the user's wallet broadcast: { fn, args }
    drop: false, // the next transactions are broadcast and then dropped
    /** Moves the EVM time, the clock and the IceRoot tip by `seconds`. */
    async warp(seconds) {
      await evm.warp(seconds);
      await sync();
      const blocks = Math.floor(seconds / 8);
      for (const r of relays) r.tip.height += blocks, r.tip.finalizedHeight += blocks;
      tip.height += blocks;
      tip.finalizedHeight += blocks;
      for (const l of Object.values(locks)) l.expiryFinal = relays[0].tip.finalizedHeight >= l.expiryHeight;
    },
    wallet: {
      writeContract: async (p) => {
        F.sent.push({ fn: p.functionName, args: p.args });
        if (F.drop && p.functionName !== "lock") return `0x${randHex()}`;
        return evm.wallet(USER).writeContract(p);
      },
    },
    act() {
      return { pub, wallet: F.wallet, account: jsonRpcAccount(A[USER]) };
    },
    refunds: [],
    iceSigner: {
      address: USER_ICE, manual: false,
      lock: async ({ amount, hashLock, expiryHeight }) => {
        const l = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, amount, hashLock, createdHeight: tip.height, expiryHeight });
        locks[l.lockId] = l;
        return l.lockId;
      },
      claim: async ({ lockId, secret }) => (F.sent.push({ fn: "ice-claim", args: [lockId, secret] }), `c-${F.sent.length}`),
      refund: async ({ lockId }) => {
        F.refunds.push(lockId);
        if (!F.drop) Object.assign(locks[lockId], { state: "refunded", closedHeight: tip.height });
        return `r-${F.refunds.length}`;
      },
    },
    /** The resolver's honest token lock for the user (SELL), named on the board. */
    async resolverEvmLock(seconds = 3 * 3600) {
      const now = Number((await evm.pub.getBlock()).timestamp);
      const hash = await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "lock", args: [usdc.address, A[USER], BigInt(sw.quote.tokenAmount), with0x(sw.rec.request.hashLock), BigInt(now + seconds)] });
      const rc = await evm.pub.waitForTransactionReceipt({ hash });
      const id = strip0x(rc.logs.find((x) => x.address.toLowerCase() === escrow.address.toLowerCase()).topics[1]);
      pool.locked.push(sw.lockedMsg(id));
      return id;
    },
    evmLock: (id) => readEvmLock(evm.pub, escrow.address, with0x(id)),
    take: () => (side === "sell" ? takeQuote(m, sw.rec, sw.quote, { iceSigner: F.iceSigner }) : takeQuote(m, sw.rec, sw.quote, { evm: { pub, wallet: evm.wallet(USER), account: jsonRpcAccount(A[USER]) } })),
    /** advance(), as the web app calls it; returns the error if it throws. */
    async step(act = {}) {
      try {
        await advance(m, sw.rec, act);
        return null;
      } catch (e) {
        return e;
      }
    },
  };
  return F;
}
