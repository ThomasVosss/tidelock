// FINDING B (High; precondition: the user's wallet RPC and the configured RPC are both the
// attacker's). The round-3 fix for the SELL reveal added evm.requireSecondView (true in the shipped
// mainnet config) and a cross-read against act.evm.checkPub. But:
//   1. the gate only checks that checkPub EXISTS (swap.mjs ~429): "requireSecondView && !checkPub";
//      it never checks that checkPub is a DIFFERENT node from m.evmPub;
//   2. web/app.mjs evmAct() builds checkPub = createPublicClient(custom(window.ethereum)) -- the
//      user's wallet provider -- while m.evmPub is cfg.evm.rpcUrl. If the user's wallet is pointed at
//      the same endpoint as cfg.evm.rpcUrl (the model's "an Ethereum RPC endpoint the victim uses",
//      e.g. a network the resolver told them to add), the two "views" are one attacker endpoint.
//
// Then the cross-read compares the attacker's answer with the attacker's answer: it always matches,
// requireSecondView is satisfied, and the client reveals the secret against a token lock that was
// never funded. The attacker claims the user's real ROOT. requireSecondView gives false assurance.
//
// Run: node --test audit4/apt/poc-requiresecondview-not-independent.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { strip0x } from "../../src/protocol.mjs";
import { sellRecord, fabricatedEvmLock, stubPub, capturingWallet, sellMarket } from "./_lib.mjs";

const secret = "a1".repeat(32);

test("requireSecondView=true still reveals when checkPub is the SAME attacker endpoint as the RPC", async () => {
  const rec = sellRecord({ secret });
  const pub = stubPub(fabricatedEvmLock(rec));        // the attacker's configured RPC
  const checkPub = stubPub(fabricatedEvmLock(rec));   // the wallet's RPC -> same attacker, same lie
  const m = sellMarket(pub, { requireSecondView: true });
  const wallet = capturingWallet();

  await advance(m, rec, { evm: { pub, wallet, account: wallet.account, checkPub }, persist: () => {} });

  const claim = wallet.calls.find((c) => c.functionName === "claim");
  assert.ok(claim, "the client broadcast the claim despite requireSecondView");
  assert.equal(strip0x(claim.args[1]), secret, "the real secret left the device");
  assert.equal(rec.secretOut, true);
  console.log("  requireSecondView=true, but the 'second view' was the same attacker endpoint: secret revealed against a lock that was never funded");
});

test("a genuinely independent honest checkPub refuses (what the design assumes but does not enforce)", async () => {
  const rec = sellRecord({ secret });
  const pub = stubPub(fabricatedEvmLock(rec));
  const checkPub = stubPub(null); // honest node: no such lock
  const m = sellMarket(pub, { requireSecondView: true });
  const wallet = capturingWallet();

  await advance(m, rec, { evm: { pub, wallet, account: wallet.account, checkPub }, persist: () => {} });

  assert.equal(wallet.calls.some((c) => c.functionName === "claim"), false, "independent node prevents the reveal");
  assert.equal(rec.secretOut, false, "secret stayed private");
  assert.match(rec.next, /sees this lock differently/);
});
