require("@nomicfoundation/hardhat-toolbox");
const path = require("path");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");

// binaries.soliditylang.org is unreachable from this sandbox, so use the solc-js
// build that ships in the npm "solc" package (same compiler, wasm build).
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
  if (args.solcVersion === "0.8.28") {
    const compilerPath = path.join(__dirname, "node_modules", "solc", "soljson.js");
    return { compilerPath, isSolcJs: true, version: args.solcVersion, longVersion: "0.8.28+commit.7893614a" };
  }
  return runSuper();
});

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
    },
  },
  networks: {
    // DRYRUN=1 mimics a public chain for the Remix dry run: a reverted transaction is mined
    // and returns a hash instead of throwing at send time.
    hardhat: { chainId: 31337, throwOnTransactionFailures: !process.env.DRYRUN },
  },
  mocha: { timeout: 300000 },
};
