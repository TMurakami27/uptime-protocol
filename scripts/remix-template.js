/*
  Uptime Protocol: one-click deploy and demo script for Remix IDE
  ----------------------------------------------------------------
  What it does (about 20 MetaMask confirmations, all from your own wallet):
    1. Deploys MockUSDC, RobotRegistry, UptimeLog and FleetVault.
    2. Registers 3 robots (3 passports), groups them into fleet 1 and pledges them to the vault.
    3. Funds the vault: senior deposit 127,500 mUSDC, operator first loss 22,500 mUSDC, then draws 150,000.
    4. Signs one day of uptime with each robot's device key and posts the fleet's Merkle root;
       checks every robot-day on-chain with verifyRobotDay.
    5. Month 1 (202701): rent 5,400, customer confirms 97.00%, distribute -> paid in full.
       Month 2 (202702): rent 5,400, customer confirms 90.00%, distribute -> 540 SLA rebate, senior still paid.
       Month 3 (202703): rent 5,400, NOT confirmed, distribute -> reverts (PeriodNotConfirmed).

  How to run: in Deploy & Run Transactions set Environment to "Browser Extension" (MetaMask; older Remix versions
  call it "Injected Provider - MetaMask"), open this file and press "Run script". If MetaMask is not on Arbitrum One,
  the script asks MetaMask to switch; approve it. Then confirm each MetaMask request.
  The month 3 transaction is meant to fail: MetaMask warns about it; confirm it anyway.
  Free practice: run it once with Environment "Remix VM" first; no MetaMask, no real ETH.

  Notes
    - One wallet plays every role in the demo (operator, senior investor, customer, protocol treasury).
    - mUSDC is a mock token with no value. Months are labels; the demo compresses three months into minutes.
    - Robot device keys below are PUBLIC demo keys derived from fixed strings. They only sign demo data.
      Never send funds to them.
    - If the run stops (rejected request, network error), run the script again: it resumes from the last
      completed step using the state file it writes to the Remix workspace. Delete that file to start over.
*/

(async () => {
  const STEPS_TOTAL = 20;
  const DEMO = {
    usdcMint: "1000000",
    robots: 3,
    day: 20270115,
    robotUptimesBps: [9800, 9650, 9720],
    senior: "127500",
    firstLoss: "22500",
    draw: "150000",
    rent: "5400",
    months: [
      { month: 202701, uptimeBps: 9700, confirm: true },
      { month: 202702, uptimeBps: 9000, confirm: true },
      { month: 202703, uptimeBps: 0, confirm: false },
    ],
    vaultName: "Uptime Fleet 1 Senior",
    vaultSymbol: "uF1-SNR",
  };
  const ARBITRUM_ONE_PARAMS = {
    chainId: "0xa4b1",
    chainName: "Arbitrum One",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://arb1.arbitrum.io/rpc"],
    blockExplorerUrls: ["https://arbiscan.io"],
  };
  const ALLOWED_CHAINS = {
    42161: { name: "Arbitrum One", explorer: "https://arbiscan.io" },
    421614: { name: "Arbitrum Sepolia", explorer: "https://sepolia.arbiscan.io" },
    31337: { name: "local test chain", explorer: null },
    1337: { name: "Remix VM practice run (no real ETH)", explorer: null },
  };

  const ART = __ARTIFACTS__;

  const log = (...a) => console.log(...a);
  const E = typeof ethers !== "undefined" && ethers ? ethers : require("ethers");
  const v6 = typeof E.BrowserProvider === "function";
  const X = v6
    ? {
        keccak256: E.keccak256,
        id: E.id,
        concat: E.concat,
        getBytes: E.getBytes,
        encode: (t, v) => E.AbiCoder.defaultAbiCoder().encode(t, v),
        parseUnits: E.parseUnits,
        formatUnits: E.formatUnits,
        formatEther: E.formatEther,
      }
    : {
        keccak256: E.utils.keccak256,
        id: E.utils.id,
        concat: E.utils.concat,
        getBytes: E.utils.arrayify,
        encode: (t, v) => E.utils.defaultAbiCoder.encode(t, v),
        parseUnits: E.utils.parseUnits,
        formatUnits: E.utils.formatUnits,
        formatEther: E.utils.formatEther,
      };
  const big = (x) => BigInt(x.toString());
  const U = (s) => big(X.parseUnits(String(s), 6));
  const usd = (x) =>
    Number(X.formatUnits(x.toString(), 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (bps) => (Number(bps) / 100).toFixed(2) + "%";

  // ------------------------------------------------------------------ wallet and network
  if (typeof web3Provider === "undefined") {
    log("ERROR: Remix's web3Provider is not available. Run this file with Remix's Run button.");
    return;
  }
  const rawRequest = (method, params) => web3Provider.request({ method, params: params || [] });
  try {
    await rawRequest("eth_requestAccounts"); // asks MetaMask to connect if it is not yet connected
  } catch (_) {
    // some providers do not support this call; the account check below decides
  }
  // Ask the wallet to use Arbitrum One. MetaMask shows a prompt; Remix VM and test chains are left alone.
  try {
    const current = parseInt(await rawRequest("eth_chainId"), 16);
    if (!ALLOWED_CHAINS[current]) {
      log(" Your wallet is on chainId " + current + ". Asking MetaMask to switch to Arbitrum One: approve it in MetaMask.");
      try {
        await rawRequest("wallet_switchEthereumChain", [{ chainId: ARBITRUM_ONE_PARAMS.chainId }]);
      } catch (e) {
        const code = e && (e.code || (e.data && e.data.originalError && e.data.originalError.code));
        if (code === 4902 || /4902|unrecognized chain|not been added/i.test(String((e && e.message) || e))) {
          log(" Arbitrum One is not in MetaMask yet. Asking MetaMask to add it: approve it in MetaMask.");
          await rawRequest("wallet_addEthereumChain", [ARBITRUM_ONE_PARAMS]);
          try {
            await rawRequest("wallet_switchEthereumChain", [{ chainId: ARBITRUM_ONE_PARAMS.chainId }]);
          } catch (_) {}
        } else {
          throw e;
        }
      }
    }
  } catch (e) {
    log(" Could not switch networks automatically (" + String((e && e.message) || e).slice(0, 100) + ").");
  }
  const provider = v6 ? new E.BrowserProvider(web3Provider) : new E.providers.Web3Provider(web3Provider);
  try {
    provider.pollingInterval = 1000;
  } catch (_) {}
  let signer, me;
  try {
    signer = v6 ? await provider.getSigner() : provider.getSigner();
    me = await signer.getAddress();
  } catch (e) {
    log("ERROR: no wallet account. In Deploy & Run Transactions set Environment to \"Browser Extension\" (MetaMask),");
    log("connect MetaMask, then run this script again. Nothing was sent.");
    return;
  }
  const chainId = Number((await provider.getNetwork()).chainId);
  const chain = ALLOWED_CHAINS[chainId];
  log("==================================================================");
  log(" Uptime Protocol demo deploy (ethers " + (v6 ? "v6" : "v5") + ")");
  log(" Wallet : " + me);
  log(" Network: chainId " + chainId + (chain ? " (" + chain.name + ")" : ""));
  log("==================================================================");
  if (!chain) {
    log("STOPPED: MetaMask is not on Arbitrum One (chainId 42161). Switch the network for this site to");
    log("Arbitrum One in MetaMask and run the script again. Nothing was sent.");
    return;
  }
  const ethBal = big(await provider.getBalance(me));
  const gasPrice = big(await provider.send("eth_gasPrice", []));
  const estCost = BigInt(10000000) * gasPrice; // the full run uses about 9.3 million gas
  log(" ETH balance: " + X.formatEther(ethBal.toString()) + " ETH; estimated cost of the full run: about " +
    X.formatEther(estCost.toString()) + " ETH at the current gas price");
  if (ethBal < estCost * BigInt(2)) {
    log("STOPPED: not enough ETH for gas (keep at least " + X.formatEther((estCost * BigInt(2)).toString()) + " ETH). Nothing was sent.");
    return;
  }
  const link = (kind, v) => (chain.explorer ? chain.explorer + "/" + kind + "/" + v : v);

  // ------------------------------------------------------------------ resumable state
  const STATE_FILE = "uptime-demo-state-" + chainId + "-" + me.slice(2, 8).toLowerCase() + ".json";
  const OUT_FILE = "uptime-deployment-" + chainId + ".json";
  async function readFile(path) {
    if (typeof remix === "undefined") return null;
    for (const m of ["readFile", "getFile"]) {
      try {
        const s = await remix.call("fileManager", m, path);
        if (s) return s;
      } catch (_) {}
    }
    return null;
  }
  async function writeFile(path, content) {
    if (typeof remix === "undefined") return false;
    for (const m of ["writeFile", "setFile"]) {
      try {
        await remix.call("fileManager", m, path, content);
        return true;
      } catch (_) {}
    }
    return false;
  }
  let state = { version: 1, chainId, wallet: me, addresses: {}, txs: {}, data: {}, done: [] };
  const saved = await readFile(STATE_FILE);
  if (saved) {
    try {
      const s = JSON.parse(saved);
      if (s.chainId === chainId && s.wallet === me) {
        state = s;
        log(" Resuming from " + STATE_FILE + " (" + state.done.length + " steps already done).");
      }
    } catch (_) {}
  }
  let canSave = await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  if (!canSave) log(" Note: could not write a state file, so an interrupted run cannot resume.");
  const save = async () => {
    if (canSave) canSave = await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  };

  // ------------------------------------------------------------------ helpers
  const isRejection = (e) =>
    e && (e.code === 4001 || e.code === "ACTION_REJECTED" || (e.info && e.info.error && e.info.error.code === 4001) ||
      /user (rejected|denied)/i.test(String(e.message || e)));
  let stepNo = 0;
  async function step(key, title, fn, alreadyOnChain) {
    stepNo += 1;
    const tag = "[" + String(stepNo).padStart(2, " ") + "/" + STEPS_TOTAL + "] ";
    if (state.done.includes(key)) {
      log(tag + title + " (already done)");
      return;
    }
    if (alreadyOnChain) {
      let onChain = false;
      try {
        onChain = await alreadyOnChain();
      } catch (_) {}
      if (onChain) {
        log(tag + title + " (already on-chain)");
        state.done.push(key);
        await save();
        return;
      }
    }
    log(tag + title + " ... confirm in MetaMask");
    try {
      await fn();
    } catch (e) {
      if (isRejection(e)) throw new Error("You rejected the MetaMask request at step " + stepNo + ". Run the script again to continue from here.");
      throw e;
    }
    state.done.push(key);
    await save();
  }
  const contractAt = (name, addr) => new E.Contract(addr, ART[name].abi, signer);
  async function deploy(name, args) {
    const factory = new E.ContractFactory(ART[name].abi, ART[name].bytecode, signer);
    const c = await factory.deploy(...args);
    const tx = v6 ? c.deploymentTransaction() : c.deployTransaction;
    if (v6) await c.waitForDeployment();
    else await c.deployed();
    const addr = v6 ? await c.getAddress() : c.address;
    state.addresses[name] = addr;
    state.txs["deploy " + name] = tx.hash;
    log("       " + name + " at " + addr);
    return contractAt(name, addr);
  }
  async function send(label, txPromise) {
    const tx = await txPromise;
    const rc = await tx.wait();
    state.txs[label] = tx.hash;
    return rc;
  }
  function events(contract, rc, name) {
    const out = [];
    for (const l of rc.logs) {
      try {
        const ev = contract.interface.parseLog(l);
        if (ev && ev.name === name) out.push(ev.args);
      } catch (_) {}
    }
    return out;
  }
  function decodeRevert(contract, e) {
    const seen = new Set();
    const hexes = [];
    (function walk(o, depth) {
      if (!o || depth > 6 || seen.has(o)) return;
      if (typeof o === "string") {
        const m = o.match(/0x[0-9a-fA-F]{8,}/g);
        if (m) hexes.push(...m);
        return;
      }
      if (typeof o !== "object") return;
      seen.add(o);
      for (const k of Object.keys(o)) walk(o[k], depth + 1);
    })(e, 0);
    if (e && e.revert && e.revert.name) return e.revert.name + "(" + e.revert.args.join(", ") + ")";
    if (e && e.errorName) return e.errorName + "(" + (e.errorArgs || []).join(", ") + ")";
    for (const h of hexes) {
      try {
        const d = contract.interface.parseError(h);
        if (d) return d.name + "(" + d.args.join(", ") + ")";
      } catch (_) {}
    }
    return String((e && (e.shortMessage || e.reason || e.message)) || e).slice(0, 160);
  }

  // Sorted-pair Merkle tree, as OpenZeppelin's MerkleProof expects.
  const hashPair = (a, b) => (BigInt(a) < BigInt(b) ? X.keccak256(X.concat([a, b])) : X.keccak256(X.concat([b, a])));
  function buildTree(leaves) {
    const layers = [leaves];
    while (layers[layers.length - 1].length > 1) {
      const prev = layers[layers.length - 1];
      const next = [];
      for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
      layers.push(next);
    }
    return layers;
  }
  function proofFor(layers, index) {
    const proof = [];
    for (let l = 0; l < layers.length - 1; l++) {
      if ((index ^ 1) < layers[l].length) proof.push(layers[l][index ^ 1]);
      index >>= 1;
    }
    return proof;
  }

  // Public demo device keys (fixed strings, so a resumed run gets the same keys).
  const devices = Array.from({ length: DEMO.robots }, (_, i) => new E.Wallet(X.id("uptime-demo-device-key-" + (i + 1))));
  const TERMS = {
    fleetCost: U(DEMO.draw),
    seniorTarget: U(DEMO.senior),
    monthlyFee: U(DEMO.rent),
    seniorRateBps: 900,
    termMonths: 48,
    servicingFeeBps: 100,
    originationFeeBps: 150,
    slaBps: 9500,
    rebateMultiplier: 2,
    firstMonth: DEMO.months[0].month,
  };
  const TERMS_TUPLE = [
    TERMS.fleetCost, TERMS.seniorTarget, TERMS.monthlyFee, TERMS.seniorRateBps, TERMS.termMonths,
    TERMS.servicingFeeBps, TERMS.originationFeeBps, TERMS.slaBps, TERMS.rebateMultiplier, TERMS.firstMonth,
  ];

  let usdc, registry, uptimeLog, vault;
  const attach = () => {
    const a = state.addresses;
    if (a.MockUSDC) usdc = contractAt("MockUSDC", a.MockUSDC);
    if (a.RobotRegistry) registry = contractAt("RobotRegistry", a.RobotRegistry);
    if (a.UptimeLog) uptimeLog = contractAt("UptimeLog", a.UptimeLog);
    if (a.FleetVault) vault = contractAt("FleetVault", a.FleetVault);
  };
  attach();

  try {
    // -------------------------------------------------------------- 1-3 core contracts
    await step("deploy-usdc", "Deploy MockUSDC (mints 1,000,000 mUSDC to you)", async () => {
      usdc = await deploy("MockUSDC", [me, U(DEMO.usdcMint)]);
    });
    await step("deploy-registry", "Deploy RobotRegistry", async () => {
      registry = await deploy("RobotRegistry", []);
    });
    await step("deploy-log", "Deploy UptimeLog", async () => {
      uptimeLog = await deploy("UptimeLog", [state.addresses.RobotRegistry]);
    });

    // -------------------------------------------------------------- 4-7 robots, fleet, vault
    await step("robots", "Register 3 robots (3 passports)", async () => {
      const serials = devices.map((_, i) => X.id("UPTIME-DEMO-AMR-" + String(i + 1).padStart(4, "0")));
      const uris = devices.map(
        (_, i) =>
          'data:application/json;utf8,{"name":"Uptime Robot #' + (i + 1) +
          '","description":"Demo AMR passport, Uptime Protocol class build"}'
      );
      const rc = await send("registerRobots", registry.registerRobots(serials, devices.map((d) => d.address), uris));
      state.data.robotIds = events(registry, rc, "RobotRegistered").map((a) => Number(a.robotId.toString()));
      log("       robot IDs " + state.data.robotIds.join(", "));
    }, async () => big(await registry.totalRobots()) >= BigInt(DEMO.robots));
    if (!state.data.robotIds) state.data.robotIds = devices.map((_, i) => i + 1);
    await step("fleet", "Create fleet (your wallet is the customer)", async () => {
      const rc = await send("createFleet", uptimeLog.createFleet(me, state.data.robotIds));
      state.data.fleetId = Number(events(uptimeLog, rc, "FleetCreated")[0].fleetId.toString());
      log("       fleet ID " + state.data.fleetId);
    }, async () => big(await uptimeLog.fleetCount()) >= BigInt(1));
    if (!state.data.fleetId) state.data.fleetId = 1;
    await step("deploy-vault", "Deploy FleetVault (ERC-4626, senior shares)", async () => {
      vault = await deploy("FleetVault", [
        state.addresses.MockUSDC, state.addresses.UptimeLog, state.data.fleetId, me, TERMS, DEMO.vaultName, DEMO.vaultSymbol,
      ]);
    });
    await step("pledge", "Pledge the 3 robots to the vault", async () => {
      await send("pledgeMany", registry.pledgeMany(state.data.robotIds, state.addresses.FleetVault));
    }, async () =>
      (await registry.pledgedTo(state.data.robotIds[state.data.robotIds.length - 1])).toLowerCase() ===
      state.addresses.FleetVault.toLowerCase());

    // -------------------------------------------------------------- 8-11 funding
    const needed = U(DEMO.senior) + U(DEMO.firstLoss) + U(DEMO.rent) * BigInt(DEMO.months.length);
    await step("approve", "Approve the vault to pull " + usd(needed) + " mUSDC", async () => {
      await send("approve", usdc.approve(state.addresses.FleetVault, needed));
    }, async () => (await vault.drawn()) || big(await usdc.allowance(me, state.addresses.FleetVault)) >= needed);
    await step("deposit", "Senior investor deposits " + usd(U(DEMO.senior)) + " mUSDC", async () => {
      await send("deposit", vault.deposit(U(DEMO.senior), me));
    }, async () => big(await vault.balanceOf(me)) > BigInt(0));
    await step("first-loss", "Operator posts " + usd(U(DEMO.firstLoss)) + " mUSDC first loss", async () => {
      await send("postFirstLoss", vault.postFirstLoss(U(DEMO.firstLoss)));
    }, async () => big(await vault.juniorBalance()) > BigInt(0));
    await step("draw", "Operator draws " + usd(U(DEMO.draw)) + " mUSDC to buy the robots", async () => {
      const rc = await send("drawCapital", vault.drawCapital(U(DEMO.draw)));
      const ev = events(vault, rc, "CapitalDrawn")[0];
      log("       origination fee " + usd(ev.originationFee) + "; senior payment " + usd(ev.monthlySeniorPayment) + " a month");
    }, async () => await vault.drawn());

    // -------------------------------------------------------------- 12 daily root
    const reg = state.addresses.RobotRegistry;
    const rows = devices.map((d, i) => ({
      robotId: state.data.robotIds[i],
      uptimeBps: DEMO.robotUptimesBps[i],
      logHash: X.id("demo log: robot " + state.data.robotIds[i] + ", day " + DEMO.day),
    }));
    const leaves = rows.map((r) =>
      X.keccak256(
        X.keccak256(
          X.encode(["uint256", "address", "uint256", "uint32", "uint16", "bytes32"], [chainId, reg, r.robotId, DEMO.day, r.uptimeBps, r.logHash])
        )
      )
    );
    const sigs = await Promise.all(devices.map((d, i) => d.signMessage(X.getBytes(leaves[i]))));
    const layers = buildTree(leaves);
    const root = layers[layers.length - 1][0];
    await step("root", "Post the fleet's Merkle root for day " + DEMO.day, async () => {
      await send("postDailyRoot", uptimeLog.postDailyRoot(state.data.fleetId, DEMO.day, root));
    }, async () => !/^0x0+$/.test(await uptimeLog.dailyRoot(state.data.fleetId, DEMO.day)));
    state.data.robotDays = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const proof = proofFor(layers, i);
      const ok = await uptimeLog.verifyRobotDay(r.robotId, DEMO.day, r.uptimeBps, r.logHash, proof, sigs[i]);
      state.data.robotDays.push({ ...r, day: DEMO.day, proof, deviceSig: sigs[i], deviceKey: devices[i].address, verified: ok });
      log("       verifyRobotDay robot " + r.robotId + ", uptime " + pct(r.uptimeBps) + ": " + (ok ? "true" : "FALSE"));
    }
    await save();

    // -------------------------------------------------------------- 13-20 months
    const printWaterfall = (ev) => {
      log("       month " + ev.month + " at " + pct(ev.uptimeBps) + ", rent " + usd(ev.rent) + " mUSDC:");
      log("         1 servicing fee (treasury) " + usd(ev.servicingFee).padStart(10));
      log("         2 senior interest          " + usd(ev.seniorInterest).padStart(10));
      log("           senior principal         " + usd(ev.seniorPrincipal).padStart(10));
      log("         3 SLA rebate (customer)    " + usd(ev.slaRebate).padStart(10));
      log("         4 operator                 " + usd(ev.operatorResidual).padStart(10));
    };
    state.data.waterfalls = state.data.waterfalls || {};
    for (const m of DEMO.months) {
      await step("rent-" + m.month, "Customer pays " + usd(U(DEMO.rent)) + " mUSDC rent for " + m.month, async () => {
        await send("payRent " + m.month, vault.payRent(m.month, U(DEMO.rent)));
      }, async () => big(await vault.rentPaid(m.month)) > BigInt(0));
      if (m.confirm) {
        await step("confirm-" + m.month, "Customer confirms " + m.month + " at " + pct(m.uptimeBps), async () => {
          await send("confirmPeriod " + m.month, uptimeLog.confirmPeriod(state.data.fleetId, m.month, m.uptimeBps));
        }, async () => (await uptimeLog.periodStatus(state.data.fleetId, m.month))[0] === true);
        await step("distribute-" + m.month, "distribute(" + m.month + ")", async () => {
          const rc = await send("distribute " + m.month, vault.distribute(m.month));
          const ev = events(vault, rc, "Distributed")[0];
          const w = {};
          for (const k of ["month", "uptimeBps", "rent", "servicingFee", "seniorInterest", "seniorPrincipal", "slaRebate", "forfeited", "operatorResidual"]) w[k] = ev[k].toString();
          state.data.waterfalls[m.month] = w;
          printWaterfall(w);
        }, async () => await vault.distributed(m.month));
      } else {
        await step("distribute-" + m.month, "distribute(" + m.month + ") without customer sign-off: should revert", async () => {
          let reason = "(call did not revert)";
          try {
            if (v6) await vault.distribute.staticCall(m.month);
            else await vault.callStatic.distribute(m.month);
          } catch (e) {
            reason = decodeRevert(vault, e);
          }
          state.data.month3Revert = reason;
          log("       simulated call reverts with " + reason);
          const st = await uptimeLog.periodStatus(state.data.fleetId, m.month);
          state.data.month3OnChain = {
            periodFinal: Boolean(st[0]),
            distributed: Boolean(await vault.distributed(m.month)),
            rentInVault: (await vault.rentPaid(m.month)).toString(),
          };
          log("       on-chain now: month final " + state.data.month3OnChain.periodFinal + ", distributed " +
            state.data.month3OnChain.distributed + ", rent in vault " + usd(state.data.month3OnChain.rentInVault) + " mUSDC");
          log("       Sending it anyway so the failure can be recorded on-chain. MetaMask warns that it is likely");
          log("       to fail: that is expected, so confirm it. If MetaMask drops it, the script moves on in about a minute.");
          const key = "distribute " + m.month + " (failed)";
          const pause = (ms) => new Promise((r) => setTimeout(() => r("timeout"), ms));
          let hash;
          let timer;
          try {
            hash = await Promise.race([
              signer.sendUncheckedTransaction({
                to: state.addresses.FleetVault,
                data: vault.interface.encodeFunctionData("distribute", [m.month]),
                gasLimit: 1500000,
              }),
              new Promise((r) => {
                timer = setTimeout(() => r("timeout"), 300000);
              }),
            ]);
            clearTimeout(timer);
          } catch (e) {
            clearTimeout(timer);
            log(isRejection(e)
              ? "       You rejected the failing transaction; the simulated revert above is the evidence."
              : "       The wallet did not send it (" + String((e && (e.shortMessage || e.reason || e.code)) || e).slice(0, 80) +
                "); the simulated revert above is the evidence.");
            state.txs[key] = "not sent";
            return;
          }
          if (hash === "timeout") {
            log("       No answer from MetaMask; skipped. The simulated revert above is the evidence.");
            state.txs[key] = "not sent";
            return;
          }
          let rc = null;
          for (let i = 0; i < 30 && !rc; i++) {
            try {
              rc = await provider.getTransactionReceipt(hash);
            } catch (_) {}
            if (!rc) await pause(2000);
          }
          if (!rc) {
            log("       MetaMask did not put it on-chain (its Smart Transactions protection drops transactions that");
            log("       would fail). The simulated revert and the on-chain state above are the evidence.");
            state.txs[key] = "dropped by MetaMask, not on-chain";
            return;
          }
          log(Number(rc.status) === 0 ? "       Recorded as failed on-chain, as intended." : "       WARNING: the transaction did not fail.");
          state.txs[key] = hash;
        });
      }
    }
  } catch (e) {
    await save();
    log("STOPPED: " + (e && e.message ? e.message : e));
    log("Progress is saved in " + STATE_FILE + ". Run the script again to continue.");
    return;
  }

  // ------------------------------------------------------------------ summary
  const constructorArgs = {
    MockUSDC: X.encode(["address", "uint256"], [me, U(DEMO.usdcMint)]).slice(2),
    RobotRegistry: "",
    UptimeLog: X.encode(["address"], [state.addresses.RobotRegistry]).slice(2),
    FleetVault: X.encode(
      ["address", "address", "uint256", "address", "tuple(uint256,uint256,uint256,uint16,uint16,uint16,uint16,uint16,uint16,uint32)", "string", "string"],
      [state.addresses.MockUSDC, state.addresses.UptimeLog, state.data.fleetId, me, TERMS_TUPLE, DEMO.vaultName, DEMO.vaultSymbol]
    ).slice(2),
  };
  const summary = {
    network: chain.name,
    chainId,
    wallet: me,
    contracts: Object.fromEntries(Object.entries(state.addresses).map(([k, v]) => [k, { address: v, url: link("address", v) }])),
    fleetId: state.data.fleetId,
    robotIds: state.data.robotIds,
    transactions: Object.fromEntries(Object.entries(state.txs).map(([k, v]) => [k, v.startsWith("0x") ? link("tx", v) : v])),
    waterfalls: state.data.waterfalls,
    month3Revert: state.data.month3Revert,
    month3OnChain: state.data.month3OnChain,
    robotDays: state.data.robotDays,
    verification: {
      compiler: "v0.8.28+commit.7893614a",
      optimizer: "enabled, 200 runs",
      evmVersion: "cancun",
      license: "MIT",
      constructorArgs,
    },
  };
  state.summary = summary;
  await save();
  await writeFile(OUT_FILE, JSON.stringify(summary, null, 2));

  log("==================== DONE: copy everything below and send it to Claude ====================");
  log("Network: " + chain.name + " (" + chainId + "), wallet " + me);
  for (const [k, v] of Object.entries(summary.contracts)) log(k.padEnd(14) + " " + v.url);
  log("Fleet " + summary.fleetId + ", robots " + summary.robotIds.join(", "));
  log("Transactions:");
  for (const [k, v] of Object.entries(summary.transactions)) log("  " + k.padEnd(28) + " " + v);
  log("Month 3 simulated revert: " + summary.month3Revert);
  if (summary.month3OnChain) log("Month 3 on-chain: " + JSON.stringify(summary.month3OnChain));
  log("Constructor arguments (ABI-encoded, for Arbiscan verification):");
  for (const [k, v] of Object.entries(constructorArgs)) log("  " + k + ": " + (v || "(none)"));
  log("Saved to " + OUT_FILE + " in the Remix file explorer.");
  log("===========================================================================================");
})();
