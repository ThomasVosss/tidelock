# Run a resolver

A resolver is the other side of every swap: it posts quotes on the board, locks its own ETH, USDC or
ROOT once the user's lock is final on chain, and keeps the spread. Anyone can run one. Users pick
the quote they prefer, so more resolvers mean better prices and no single point of failure.

This guide sets one up on the public test network (IceRoot testnet and Ethereum Sepolia). Use test
keys only: never a key that holds real funds, a validator key or a wallet that votes for one.

## What you need

- A machine that stays online: a small cloud server (1 vCPU, 1 GB of memory is enough) or a computer
  you leave on. Debian or Ubuntu for the service script below; any system with Node.js 20+ works by
  hand.
- An Ethereum key with some Sepolia ETH (gas, and the ETH you sell), and, if you quote USDC, some
  Sepolia USDC.
- An IceRoot test key with some tROOT (the ROOT you sell, plus fees).

## 1. Get the code

```sh
git clone https://github.com/ThomasVosss/tidelock.git
cd tidelock
npm ci
npm run compile
```

## 2. Make the IceRoot key

```sh
node scripts/new-ice-key.mjs config/resolver-ice.seed
```

It prints the new address and keeps the seed in a file only you can read. Send tROOT to that
address. Back the seed up somewhere safe if you want to keep the account.

## 3. Configure

```sh
cp config/resolver.public-testnet.example.json config/resolver.json
cp config/risk-extra.example.txt config/risk-extra.txt
```

In `config/resolver.json`, set a `name` and check each market:

- `pricing.sellPricePerRoot` and `buyPricePerRoot`: what you pay and ask per ROOT, in the token's
  smallest unit. The gap between them is your spread.
- `limits.minRoot` and `maxRoot`: the smallest and largest swap you quote.
- `gasReserve`: ETH you never quote away, kept for gas.
- `evm.logLookbackBlocks`: how far back the bot looks for escrow events (9,000 blocks, about 30 hours).
  Free public nodes keep only recent history; keep it below what your node keeps.

The board relays are public Nostr relays. Add any relay you run yourself
(`node src/relay/server.mjs`); every resolver and every user should share at least one.

## 4. Run it

By hand (the key is read without being shown):

```sh
read -s K && export RESOLVER_EVM_KEY="0x${K#0x}" && unset K
export RESOLVER_ICE_SEED_FILE=config/resolver-ice.seed
RESOLVER_FIRST_RUN=1 node src/resolver/bot.mjs config/resolver.json   # first start only
node src/resolver/bot.mjs config/resolver.json                        # later starts
```

As a service on a Debian or Ubuntu server, from the repository folder:

```sh
sudo bash deploy/install-server.sh
sudo bash /opt/tidelock/deploy/set-keys.sh
```

and follow the steps it prints. The service restarts by itself after a crash or a reboot, and reads
its keys from files only it can read.

On a small server (1 GB of memory or less), add swap before the install, which compiles the contract
and can otherwise run out of memory:

```sh
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

The running resolver itself needs about 150 to 250 MB.

## 5. Check it works

- The log shows `announced` every few minutes and a line for each quote, lock and claim.
- Open the app, request a small swap, and your quote should appear among the others.

## Rules that keep your funds safe

- One IceRoot key per resolver process, and one state file per key. Two processes sharing a key can
  both pay for the same swap.
- To move a resolver to another machine: stop it first, copy its `data/` folder (state file and its
  `.locks` and `.closed` journals) with the keys, then start it on the new machine. Never run both.
- Keep the amounts small: these are test networks, and the escrow caps each lock.
- Watch the log for `stalled` or `refund` lines: they are normal when a user abandons a swap, but a
  long run of them means one of the networks is having trouble.

## On mainnet

Running a resolver means trading your own capital with the public. In many countries, the European
Union included, doing that as a business needs a licence. Check what applies to you before you run a
resolver on mainnet.
