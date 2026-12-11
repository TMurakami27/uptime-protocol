// Runs dist/uptime-deploy.js against an in-process Hardhat chain, the way Remix would:
// globals `ethers`, `web3Provider` (EIP-1193) and `remix` (fileManager shim).
// Run 1 simulates a MetaMask rejection at transaction REJECT_AT; run 2 must resume and finish.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

async function main() {
  const which = process.env.ETHERS || "v6";
  const E = which === "v5" ? require("ethers5") : require("ethers");
  const base = hre.network.provider;
  const rejectAt = Number(process.env.REJECT_AT || 0);
  const sent = [];
  let sendCount = 0;
  let rejectArmed = rejectAt > 0;
  // SIMULATE_SWITCH=1: the wallet starts on Base until the script asks to switch.
  // SIMULATE_SWITCH=4902: as above, but the first switch fails because the chain is not added yet.
  const simSwitch = process.env.SIMULATE_SWITCH || "";
  let switched = !simSwitch;
  let switchCalls = 0;
  let addCalls = 0;
  global.__switchLog = () => ({ switchCalls, addCalls, switched });
  const web3Provider = {
    isMetaMask: false,
    request: async (args) => {
      if (args.method === "eth_chainId" && !switched) return "0x2105";
      if (args.method === "wallet_switchEthereumChain") {
        switchCalls++;
        if (simSwitch === "4902" && addCalls === 0) {
          const e = new Error("Unrecognized chain ID \"0xa4b1\". Try adding the chain using wallet_addEthereumChain first.");
          e.code = 4902;
          throw e;
        }
        if (!simSwitch) throw new Error("Method wallet_switchEthereumChain is not supported");
        if (simSwitch === "reject") {
          const e = new Error("User rejected the request.");
          e.code = 4001;
          throw e;
        }
        switched = true;
        return null;
      }
      if (args.method === "wallet_addEthereumChain") {
        addCalls++;
        return null;
      }
      if (args.method === "eth_sendTransaction") {
        sendCount++;
        if (rejectArmed && sendCount === rejectAt) {
          rejectArmed = false;
          const e = new Error("MetaMask Tx Signature: User denied transaction signature.");
          e.code = 4001;
          throw e;
        }
        // SIMULATE_DROP=1: MetaMask returns a hash for the failing month-3 transaction but never sends it.
        if (process.env.SIMULATE_DROP && args.params && args.params[0] && /^0x[0-9a-f]{8}/i.test(args.params[0].data || "") &&
            String(args.params[0].gas || "") === "0x16e360") {
          return "0x" + "ab".repeat(32);
        }
        const h = await base.request(args);
        sent.push(h);
        return h;
      }
      return base.request(args);
    },
    on() {},
    removeListener() {},
  };
  const files = new Map();
  const remix = {
    call: async (plugin, method, p, content) => {
      if (plugin !== "fileManager") throw new Error("unsupported plugin " + plugin);
      if (method === "readFile") {
        if (!files.has(p)) throw new Error("file not found " + p);
        return files.get(p);
      }
      if (method === "writeFile") {
        files.set(p, content);
        return;
      }
      throw new Error("unsupported method " + method);
    },
  };
  global.ethers = E;
  global.web3Provider = web3Provider;
  global.remix = remix;

  const src = fs.readFileSync(path.join(__dirname, "..", "dist", "uptime-deploy.js"), "utf8");
  console.log("\n######## RUN 1 (ethers " + which + ", reject at tx " + (rejectAt || "none") + ")");
  await vm.runInThisContext(src, { filename: "uptime-deploy.js" });
  if (rejectAt && process.env.CORRUPT) {
    // Simulate a lost state write: forget the last two completed steps, which are already on-chain.
    const key = [...files.keys()].find((k) => k.startsWith("uptime-demo-state-"));
    const st = JSON.parse(files.get(key));
    const dropped = st.done.splice(-2);
    files.set(key, JSON.stringify(st));
    console.log("\n######## state file now forgets: " + dropped.join(", "));
  }
  const run1Sends = sendCount;
  if (rejectAt) {
    console.log("\n######## RUN 2 (resume)");
    await vm.runInThisContext(src, { filename: "uptime-deploy.js" });
    console.log("\n######## run 1 sent " + run1Sends + " transactions (+1 rejected), run 2 sent " + (sendCount - run1Sends - 1));
    console.log("\n######## RUN 3 (already complete: must send nothing)");
    const before = sendCount;
    await vm.runInThisContext(src, { filename: "uptime-deploy.js" });
    if (sendCount !== before) throw new Error("run 3 sent transactions");
  }

  if (simSwitch) console.log("\n######## switch simulation: " + JSON.stringify(global.__switchLog()));
  if (simSwitch === "reject") return;
  // ---------------- checks
  const out = JSON.parse(files.get("uptime-deployment-31337.json"));
  const { ethers } = hre;
  const vault = await ethers.getContractAt("FleetVault", out.contracts.FleetVault.address);
  const log = await ethers.getContractAt("UptimeLog", out.contracts.UptimeLog.address);
  const reg = await ethers.getContractAt("RobotRegistry", out.contracts.RobotRegistry.address);
  const assert = (c, m) => {
    if (!c) throw new Error("CHECK FAILED: " + m);
    console.log("  ok  " + m);
  };
  console.log("\n######## CHECKS");
  assert((await reg.totalRobots()) === 3n, "3 passports minted");
  assert(await vault.distributed(202701), "202701 distributed");
  assert(await vault.distributed(202702), "202702 distributed");
  assert(!(await vault.distributed(202703)), "202703 not distributed");
  assert((await vault.rentPaid(202703)) === 5_400_000_000n, "202703 rent sits in the vault");
  const failHash = out.transactions["distribute 202703 (failed)"];
  if (process.env.SIMULATE_DROP) {
    assert(/dropped by MetaMask/.test(failHash), "dropped month-3 transaction reported, script finished: " + failHash);
    assert(out.month3OnChain && out.month3OnChain.periodFinal === false && out.month3OnChain.distributed === false &&
      out.month3OnChain.rentInVault === "5400000000", "on-chain month-3 evidence recorded");
  } else if (rejectAt === 20) {
    assert(failHash === "not sent", "month 3 transaction rejected by the user, recorded as not sent");
  } else {
    const failRc = await ethers.provider.getTransactionReceipt(failHash);
    assert(failRc && failRc.status === 0, "month 3 transaction mined and failed (status 0)");
  }
  assert(/PeriodNotConfirmed\(202703\)/.test(out.month3Revert), "revert decoded: " + out.month3Revert);
  const w1 = out.waterfalls["202701"], w2 = out.waterfalls["202702"];
  const usd = (x) => Number(x) / 1e6;
  assert(Math.abs(usd(w1.operatorResidual) - 2102.16) < 0.01, "202701 operator 2,102.16 (got " + usd(w1.operatorResidual) + ")");
  assert(usd(w1.slaRebate) === 0, "202701 no rebate");
  assert(usd(w2.slaRebate) === 540, "202702 rebate 540");
  assert(Math.abs(usd(w2.operatorResidual) - 1564.33) < 0.01, "202702 operator 1,564.33 (got " + usd(w2.operatorResidual) + ")");
  assert(out.robotDays.length === 3 && out.robotDays.every((d) => d.verified === true), "3 robot-days verified on-chain");
  assert((await log.periodStatus(1, 202703))[0] === false, "202703 not final");

  // constructor args printed for verification must match the creation transactions
  for (const name of ["MockUSDC", "RobotRegistry", "UptimeLog", "FleetVault"]) {
    const h = out.transactions["deploy " + name];
    const tx = await ethers.provider.getTransaction(h);
    const a = await hre.artifacts.readArtifact(name);
    const args = out.verification.constructorArgs[name];
    assert(tx.data.toLowerCase() === (a.bytecode + args).toLowerCase(), name + " creation code = bytecode + printed constructor args");
  }

  // gas
  let total = 0n;
  const rows = [];
  for (const h of sent) {
    const rc = await ethers.provider.getTransactionReceipt(h);
    total += rc.gasUsed;
    rows.push(rc.gasUsed);
  }
  console.log("\n######## GAS: " + sent.length + " transactions, total gas " + total.toString());
  console.log("  per tx: " + rows.map(String).join(", "));
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
