# Testing on the public test networks

A full test from your own wallets: ROOT on the IceRoot testnet against ETH and USDC on Ethereum
Sepolia. Everything here uses test tokens only. Use a **new wallet made only for testing** on both
sides; never a wallet that holds real funds.

What you need:

- a computer with Node.js 22 (your Mac), and a small Linux server for the resolver (the Contabo one);
- MetaMask (or Rabby) with a new test account, and a little Sepolia ETH from a faucet;
- test ROOT on the IceRoot testnet (from the faucet, or sent from your validator's test wallet).

The steps: deploy the escrow once, start a board relay and a resolver on the server, build the page,
then swap from the browser.

## 1. Deploy the escrow on Sepolia (once, from your Mac)

```sh
cd ~/Downloads/tidelock
npm install
npm run compile
DEPLOYER_KEY=0xYOUR_TEST_KEY node scripts/deploy-escrow.mjs --network sepolia
```

Type the key only in the Terminal. The script prints `escrow` and `fromBlock`: write both down. On
Sepolia there is no sanctions oracle, and the caps are 1 ETH and 5,000 USDC per lock.

## 2. The server: a board relay and a resolver

On the server (Ubuntu), with Node.js 22 installed:

```sh
git clone https://github.com/YOUR_ACCOUNT/tidelock.git && cd tidelock
npm install && npm run compile
mkdir -p data
nohup node src/relay/server.mjs --host 0.0.0.0 --port 7447 --file ./data/relay.jsonl > relay.log 2>&1 &
```

Browsers on an HTTPS page need `wss://`: put the relay behind a TLS proxy (Caddy does it in two
lines: `relay.your-domain.org { reverse_proxy 127.0.0.1:7447 }`). For a first test from a page
opened on your own computer, `ws://SERVER_IP:7447` also works.

The resolver needs a test EVM key with Sepolia ETH (and Sepolia USDC, if you test USDC) and a test
IceRoot account with ROOT. Copy the example config and fill in the escrow:

```sh
cp config/resolver.sepolia.example.json config/resolver.json
nano config/resolver.json        # escrow, fromBlock, board.relays (put your relay first), prices
cp config/risk-extra.example.txt config/risk-extra.txt
RESOLVER_EVM_KEY=0x... RESOLVER_ICE_PHRASE="..." nohup node src/resolver/bot.mjs config/resolver.json > resolver.log 2>&1 &
tail -f resolver.log
```

The log shows the resolver's two addresses and its board key. Send test ROOT to its IceRoot address
and Sepolia ETH/USDC to its EVM address. Every few minutes it publishes its entry in the registry
with the amounts it can quote.

## 3. The page

On your Mac, put the escrow and your relay into the web config, then build:

```sh
nano web/config/testnet-sepolia.json      # evm.escrow, evm.fromBlock, board.relays (your relay first)
node scripts/build-web.mjs web/config/testnet-sepolia.json
npx --yes http-server web/dist -p 8080 -c-1
```

Open http://localhost:8080. The pill at the top says "Testnet · Sepolia", and "Resolvers online"
shows 1 within a few seconds.

## 4. Swap

**Sell ROOT for ETH (test key in the tab).**

1. Connect MetaMask (test account, Sepolia).
2. Under "Your IceRoot account" choose "Key in this tab (test)". The page makes a key and shows its
   address. Press "download" to save its backup, then send it some test ROOT from your wallet and
   press "refresh" until the balance shows.
3. Choose ETH, type an amount (for example 10), press "Get firm quotes", then "Take".
4. The page locks the ROOT with the tab's key. The resolver waits for IceRoot finality (a few
   minutes), then locks the ETH for you.
5. When "Claim" appears, press it and confirm in MetaMask. The ETH arrives; the resolver takes the
   ROOT a moment later. Press "Download receipt".

**Sell ROOT with the IceRoot desktop wallet.** Choose "IceRoot wallet", paste your address, take a
quote, and enter the values the page shows in the wallet (More → Locks → Lock with a hash → "I have
a hash"). The page finds the lock by itself and goes on as above.

**Buy ROOT with USDC.** Get Sepolia USDC from Circle's faucet, choose "Buy ROOT" and USDC. MetaMask
asks twice: the approval, then the lock. When the resolver's ROOT lock passes the checks, press
"Claim" (test key) or enter the lock and the secret shown in the desktop wallet (More → Locks →
Claim).

**What to try on purpose.**

- Stop the resolver after you took a quote: your lock comes back after its expiry (the page shows
  when, and offers "Refund" / "Take back").
- Close the tab in the middle of a swap and open the page again: the swap is in "Your swaps on this
  device" and resumes.
- Documents and settings → Provenance report, with your test address.

## If something does not work

- "Resolvers online: 0": the relay in `board.relays` is not reachable from the browser, or the
  resolver is not running (`tail resolver.log`).
- No quote comes back: the amount is outside the resolver's limits, or it lacks inventory (its log
  says which).
- The IceRoot side does not load: the page reads `https://api-testnet.iceroot.com/api` from the
  browser. If that address refuses requests from a web page, set `ice.relays` to a relay you run.
- For a stronger check, list two IceRoot relays in `ice.relays` (the public one and one you run,
  behind HTTPS): before the page claims ROOT with the secret, both must report the same lock.
