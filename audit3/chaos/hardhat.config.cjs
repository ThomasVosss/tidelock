// Only the in-process network is used (tests and the local end-to-end run). Contracts are compiled
// by scripts/compile.mjs with the pinned solc, so Hardhat's compiler download is never needed.
module.exports = {
  networks: {
    hardhat: { chainId: 31337, hardfork: "cancun", mining: { auto: true } },
  },
};
