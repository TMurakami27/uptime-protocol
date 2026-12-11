const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (x) => ethers.parseUnits(String(x), 6); // USDC has 6 decimals
const usd = (v) => Number(v) / 1e6;
const CENT = 0.01;
const DAY = 24 * 3600;

// Base case from the paper (Table 2): 20 robots, $1M, 85/15, 9%, 48 months, $36,000/month, 95% SLA, 2x rebate.
const BASE = {
  fleetCost: U(1_000_000),
  seniorTarget: U(850_000),
  monthlyFee: U(36_000),
  seniorRateBps: 900,
  termMonths: 48,
  servicingFeeBps: 100,
  originationFeeBps: 150,
  slaBps: 9500,
  rebateMultiplier: 2,
  firstMonth: 202701,
};

// Independent float model of the paper's numbers.
const r = 0.09 / 12;
const PMT = (850_000 * r) / (1 - Math.pow(1 + r, -48)); // 21,152.29

const nextMonth = (m) => (m % 100 === 12 ? (Math.floor(m / 100) + 1) * 100 + 1 : m + 1);

// Sorted-pair Merkle tree, the convention OpenZeppelin's MerkleProof expects.
function hashPair(a, b) {
  return BigInt(a) < BigInt(b) ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a]));
}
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
    const sibling = index ^ 1;
    if (sibling < layers[l].length) proof.push(layers[l][sibling]);
    index >>= 1;
  }
  return proof;
}

async function deployFleet(nRobots, terms, { pledgeAll = true } = {}) {
  const [owner, operator, customer, investor, outsider, treasury] = await ethers.getSigners();
  const usdc = await ethers.deployContract("MockUSDC", [owner.address, U(1_000_000)]);
  const registry = await ethers.deployContract("RobotRegistry");
  const log = await ethers.deployContract("UptimeLog", [await registry.getAddress()]);

  const devices = Array.from({ length: nRobots }, () => ethers.Wallet.createRandom());
  const ids = devices.map((_, i) => i + 1);
  await registry.connect(operator).registerRobots(
    devices.map((_, i) => ethers.id(`AMR-${i + 1}`)),
    devices.map((d) => d.address),
    devices.map((_, i) => `ipfs://uptime/robot/${i + 1}`)
  );
  await log.connect(operator).createFleet(customer.address, ids);

  const vault = await ethers.deployContract("FleetVault", [
    await usdc.getAddress(),
    await log.getAddress(),
    1,
    treasury.address,
    terms,
    "Uptime Fleet 1 Senior",
    "uF1-SNR",
  ]);
  const vaultAddr = await vault.getAddress();
  await registry.connect(operator).pledgeMany(pledgeAll ? ids : ids.slice(0, -1), vaultAddr);
  await vault.setAllowed(investor.address, true);

  for (const s of [operator, customer, investor]) {
    await usdc.mint(s.address, U(5_000_000));
    await usdc.connect(s).approve(vaultAddr, ethers.MaxUint256);
  }
  return { owner, operator, customer, investor, outsider, treasury, usdc, registry, log, vault, devices, ids };
}

async function baseFixture() {
  return deployFleet(20, BASE);
}

async function fundedFixture() {
  const f = await deployFleet(20, BASE);
  await f.vault.connect(f.investor).deposit(U(850_000), f.investor.address);
  await f.vault.connect(f.operator).postFirstLoss(U(150_000));
  await f.vault.connect(f.operator).drawCapital(U(1_000_000));
  return f;
}

async function distributed(vault, month) {
  const rc = await (await vault.distribute(month)).wait();
  for (const l of rc.logs) {
    try {
      const ev = vault.interface.parseLog(l);
      if (ev && ev.name === "Distributed") return ev.args;
    } catch (_) {}
  }
  throw new Error("no Distributed event");
}

function expectSplitsSumToRent(ev) {
  const sum =
    ev.servicingFee + ev.seniorInterest + ev.seniorPrincipal + ev.slaRebate + ev.forfeited + ev.operatorResidual;
  expect(sum).to.equal(ev.rent);
}

describe("Uptime protocol, base case from the paper", function () {
  it("draws $1M: 1.5% origination fee to treasury, the rest to the operator, level payment $21,152.29", async function () {
    const f = await loadFixture(baseFixture);
    await f.vault.connect(f.investor).deposit(U(850_000), f.investor.address);
    await f.vault.connect(f.operator).postFirstLoss(U(150_000));
    const opBefore = await f.usdc.balanceOf(f.operator.address);
    await expect(f.vault.connect(f.operator).drawCapital(U(1_000_000))).to.emit(f.vault, "CapitalDrawn");

    expect(await f.usdc.balanceOf(f.treasury.address)).to.equal(U(15_000));
    expect((await f.usdc.balanceOf(f.operator.address)) - opBefore).to.equal(U(985_000));
    expect(usd(await f.vault.seniorPayment())).to.be.closeTo(PMT, CENT);
    expect(usd(await f.vault.seniorPayment())).to.be.closeTo(21_152.29, CENT); // paper rounds to $21,152
    expect(await f.vault.totalAssets()).to.equal(U(850_000));
    expect(await f.vault.balanceOf(f.investor.address)).to.equal(U(850_000));
    expect(await f.vault.juniorBalance()).to.equal(U(150_000));
  });

  it("month 1 at 97%: servicing, senior, then operator; no rebate", async function () {
    const f = await loadFixture(fundedFixture);
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    const ev = await distributed(f.vault, 202701);

    expect(usd(ev.servicingFee)).to.be.closeTo(1_000_000 * 0.01 / 12, CENT); // 833.33
    expect(usd(ev.seniorInterest)).to.be.closeTo(6_375, CENT);
    expect(usd(ev.seniorPrincipal)).to.be.closeTo(PMT - 6_375, CENT); // 14,777.29
    expect(ev.slaRebate).to.equal(0n);
    expect(usd(ev.operatorResidual)).to.be.closeTo(36_000 - 833.333333 - PMT, CENT); // 14,014.38
    expect(usd(ev.operatorResidual)).to.be.closeTo(14_014.38, CENT);
    expectSplitsSumToRent(ev);

    // Senior investors: share value rises by the interest; idle cash is the full debt service.
    expect(usd(await f.vault.totalAssets())).to.be.closeTo(850_000 + 6_375, CENT);
    expect(usd(await f.vault.seniorCash())).to.be.closeTo(PMT, CENT);
    expect(await f.vault.nextMonth()).to.equal(202702);
  });

  it("month 2 at 90%: $3,600 rebate comes out of the operator's share; senior still paid in full", async function () {
    const f = await loadFixture(fundedFixture);
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    await f.vault.distribute(202701);

    await f.vault.connect(f.customer).payRent(202702, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202702, 9000);
    const custBefore = await f.usdc.balanceOf(f.customer.address);
    const ev = await distributed(f.vault, 202702);

    const B1 = 850_000 - (PMT - 6_375);
    expect(ev.slaRebate).to.equal(U(3_600));
    expect((await f.usdc.balanceOf(f.customer.address)) - custBefore).to.equal(U(3_600));
    expect(usd(ev.servicingFee)).to.be.closeTo((833.3333333 * B1) / 850_000, CENT); // 818.85
    expect(usd(ev.seniorInterest)).to.be.closeTo(B1 * r, CENT); // 6,264.17
    expect(usd(ev.seniorInterest + ev.seniorPrincipal)).to.be.closeTo(PMT, CENT);
    expect(usd(ev.operatorResidual)).to.be.closeTo(36_000 - (833.3333333 * B1) / 850_000 - PMT - 3_600, CENT);
    expect(usd(ev.operatorResidual)).to.be.closeTo(10_428.87, CENT);
    expectSplitsSumToRent(ev);
  });

  it("month 3 not confirmed: distribute reverts even though the rent is in the vault", async function () {
    const f = await loadFixture(fundedFixture);
    for (const [m, u] of [[202701, 9700], [202702, 9000]]) {
      await f.vault.connect(f.customer).payRent(m, U(36_000));
      await f.log.connect(f.customer).confirmPeriod(1, m, u);
      await f.vault.distribute(m);
    }
    await f.vault.connect(f.customer).payRent(202703, U(36_000));
    await expect(f.vault.distribute(202703))
      .to.be.revertedWithCustomError(f.vault, "PeriodNotConfirmed")
      .withArgs(202703);
    expect(await f.vault.rentPaid(202703)).to.equal(U(36_000));
  });

  it("months are distributed strictly in order and only once", async function () {
    const f = await loadFixture(fundedFixture);
    await f.log.connect(f.customer).confirmPeriod(1, 202702, 9700);
    await expect(f.vault.distribute(202702)).to.be.revertedWithCustomError(f.vault, "WrongMonth").withArgs(202701);
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    await f.vault.distribute(202701);
    await expect(f.vault.distribute(202701)).to.be.revertedWithCustomError(f.vault, "WrongMonth");
    await expect(f.vault.connect(f.customer).payRent(202701, U(1))).to.be.revertedWithCustomError(
      f.vault,
      "MonthAlreadyDistributed"
    );
  });

  it("full 48-month term repays senior exactly, about $21,600 of servicing, then releases the robots", async function () {
    const f = await loadFixture(fundedFixture);
    let m = 202701;
    let servicing = 0n;
    let interest = 0n;
    let modelBalance = 850_000;
    let modelServicing = 0;
    for (let k = 0; k < 48; k++) {
      await f.vault.connect(f.customer).payRent(m, U(36_000));
      await f.log.connect(f.customer).confirmPeriod(1, m, 9700);
      const ev = await distributed(f.vault, m);
      expectSplitsSumToRent(ev);
      servicing += ev.servicingFee;
      interest += ev.seniorInterest;
      modelServicing += (1_000_000 * 0.01 / 12) * (modelBalance / 850_000);
      modelBalance -= PMT - modelBalance * r;
      m = nextMonth(m);
    }
    expect(m).to.equal(203101);
    expect(await f.vault.seniorOutstanding()).to.equal(0n);
    expect(await f.vault.interestArrears()).to.equal(0n);
    expect(usd(servicing)).to.be.closeTo(modelServicing, 1); // ~21,609
    expect(usd(servicing)).to.be.closeTo(21_600, 15);
    expect(usd(interest)).to.be.closeTo(48 * PMT - 850_000, 1); // ~165,309

    // Investors redeem everything: principal plus all interest.
    const before = await f.usdc.balanceOf(f.investor.address);
    await f.vault.connect(f.investor).redeem(await f.vault.balanceOf(f.investor.address), f.investor.address, f.investor.address);
    const received = (await f.usdc.balanceOf(f.investor.address)) - before;
    expect(usd(received)).to.be.closeTo(850_000 + usd(interest), CENT);

    // Robots are released and can move again.
    await f.vault.releaseRobots();
    expect(await f.registry.pledgedTo(1)).to.equal(ethers.ZeroAddress);
    await f.registry.connect(f.operator).transferFrom(f.operator.address, f.outsider.address, 1);
    expect(await f.registry.ownerOf(1)).to.equal(f.outsider.address);
  });

  it("short rent goes to arrears: interest first, then missed principal is caught up", async function () {
    const f = await loadFixture(fundedFixture);
    // Month 1: customer pays only $5,000, which does not even cover the interest.
    await f.vault.connect(f.customer).payRent(202701, U(5_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    let ev = await distributed(f.vault, 202701);
    expect(usd(ev.servicingFee)).to.be.closeTo(833.33, CENT);
    expect(usd(ev.seniorInterest)).to.be.closeTo(5_000 - 833.333333, CENT);
    expect(ev.seniorPrincipal).to.equal(0n);
    expect(ev.operatorResidual).to.equal(0n);
    expect(usd(await f.vault.interestArrears())).to.be.closeTo(6_375 - (5_000 - 833.333333), CENT);
    expect(await f.vault.seniorOutstanding()).to.equal(U(850_000));

    // Month 2: full rent clears the interest arrears; all remaining cash goes to principal, none to the operator.
    await f.vault.connect(f.customer).payRent(202702, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202702, 9700);
    ev = await distributed(f.vault, 202702);
    expectSplitsSumToRent(ev);
    expect(await f.vault.interestArrears()).to.equal(0n);
    expect(ev.operatorResidual).to.equal(0n);
    const behind = (await f.vault.seniorOutstanding()) - (await f.vault.scheduledBalance());
    expect(usd(behind)).to.be.closeTo(3_082.07, 0.05); // what one full month could not catch up

    // Month 3: the schedule is fully caught up and the operator is paid again.
    await f.vault.connect(f.customer).payRent(202703, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202703, 9700);
    ev = await distributed(f.vault, 202703);
    expectSplitsSumToRent(ev);
    expect(await f.vault.seniorOutstanding()).to.equal(await f.vault.scheduledBalance());
    expect(ev.operatorResidual).to.be.greaterThan(0n);
    expect(usd(ev.operatorResidual)).to.be.lessThan(14_014.38 - 3_000);
  });

  it("unpaid SLA rebates carry forward and are paid before the operator", async function () {
    const f = await loadFixture(fundedFixture);
    // Month 1: 50% uptime means a $32,400 rebate, more than is left after servicing and senior.
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 5000);
    let ev = await distributed(f.vault, 202701);
    expect(ev.operatorResidual).to.equal(0n);
    expect(usd(ev.seniorInterest + ev.seniorPrincipal)).to.be.closeTo(PMT, CENT); // senior still paid in full
    expect(usd(ev.slaRebate + (await f.vault.rebateArrears()))).to.be.closeTo(32_400, CENT);

    // Month 2 at 97%: everything left after senior goes to the customer's rebate arrears.
    await f.vault.connect(f.customer).payRent(202702, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202702, 9700);
    ev = await distributed(f.vault, 202702);
    expect(ev.operatorResidual).to.equal(0n);
    expect(await f.vault.rebateArrears()).to.be.greaterThan(0n);

    // Month 3: the arrears are cleared and the operator gets the rest.
    await f.vault.connect(f.customer).payRent(202703, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202703, 9700);
    ev = await distributed(f.vault, 202703);
    expect(await f.vault.rebateArrears()).to.equal(0n);
    expect(ev.operatorResidual).to.be.greaterThan(0n);
    expectSplitsSumToRent(ev);
  });
});

describe("UptimeLog: sign-off, disputes and device data", function () {
  it("an undisputed operator proposal becomes final after 7 days", async function () {
    const f = await loadFixture(fundedFixture);
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.operator).proposePeriod(1, 202701, 9600);
    await expect(f.vault.distribute(202701)).to.be.revertedWithCustomError(f.vault, "PeriodNotConfirmed");
    await time.increase(7 * DAY);
    const ev = await distributed(f.vault, 202701);
    expect(ev.uptimeBps).to.equal(9600);
  });

  it("a disputed month stays blocked until the customer confirms or governance resolves it", async function () {
    const f = await loadFixture(fundedFixture);
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.operator).proposePeriod(1, 202701, 9900);
    await expect(f.log.connect(f.customer).disputePeriod(1, 202701, "robots 4 and 9 were down for two days"))
      .to.emit(f.log, "PeriodDisputed");
    await time.increase(8 * DAY);
    await expect(f.vault.distribute(202701)).to.be.revertedWithCustomError(f.vault, "PeriodNotConfirmed");
    await expect(f.log.connect(f.outsider).resolveDispute(1, 202701, 9300)).to.be.revertedWithCustomError(
      f.log,
      "OwnableUnauthorizedAccount"
    );
    await f.log.connect(f.owner).resolveDispute(1, 202701, 9300);
    const ev = await distributed(f.vault, 202701);
    expect(ev.slaRebate).to.equal(U(1_440)); // 2 x 2% x 36,000
  });

  it("disputes must come from the customer, within the window, against a proposal", async function () {
    const f = await loadFixture(fundedFixture);
    await expect(f.log.connect(f.customer).disputePeriod(1, 202701, "x")).to.be.revertedWithCustomError(
      f.log,
      "NothingToDispute"
    );
    await f.log.connect(f.operator).proposePeriod(1, 202701, 9900);
    await expect(f.log.connect(f.outsider).disputePeriod(1, 202701, "x")).to.be.revertedWithCustomError(
      f.log,
      "NotCustomer"
    );
    await time.increase(7 * DAY);
    await expect(f.log.connect(f.customer).disputePeriod(1, 202701, "late")).to.be.revertedWithCustomError(
      f.log,
      "DisputeWindowClosed"
    );
    await expect(f.log.connect(f.owner).resolveDispute(1, 202701, 9000)).to.be.revertedWithCustomError(
      f.log,
      "NotDisputed"
    );
  });

  it("only the customer can confirm, once, with a valid month and uptime", async function () {
    const f = await loadFixture(fundedFixture);
    await expect(f.log.connect(f.operator).confirmPeriod(1, 202701, 9700)).to.be.revertedWithCustomError(
      f.log,
      "NotCustomer"
    );
    await expect(f.log.connect(f.customer).confirmPeriod(1, 202713, 9700)).to.be.revertedWithCustomError(
      f.log,
      "InvalidMonth"
    );
    await expect(f.log.connect(f.customer).confirmPeriod(1, 202701, 10_001)).to.be.revertedWithCustomError(
      f.log,
      "InvalidUptime"
    );
    await expect(f.log.connect(f.customer).confirmPeriod(2, 202701, 9700)).to.be.revertedWithCustomError(
      f.log,
      "UnknownFleet"
    );
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    await expect(f.log.connect(f.customer).confirmPeriod(1, 202701, 9800)).to.be.revertedWithCustomError(
      f.log,
      "AlreadyConfirmed"
    );
  });

  it("anyone can submit the customer's EIP-712 sign-off; other signers are rejected", async function () {
    const f = await loadFixture(fundedFixture);
    const domain = {
      name: "Uptime Protocol",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await f.log.getAddress(),
    };
    const types = {
      ConfirmPeriod: [
        { name: "fleetId", type: "uint256" },
        { name: "month", type: "uint32" },
        { name: "uptimeBps", type: "uint16" },
      ],
    };
    const sig = await f.customer.signTypedData(domain, types, { fleetId: 1, month: 202701, uptimeBps: 9700 });
    // The same signature cannot be replayed for a different figure.
    await expect(f.log.connect(f.outsider).confirmPeriodWithSig(1, 202701, 9800, sig)).to.be.revertedWithCustomError(
      f.log,
      "NotCustomer"
    );
    await f.log.connect(f.outsider).confirmPeriodWithSig(1, 202701, 9700, sig);
    const [isFinal, uptime] = await f.log.periodStatus(1, 202701);
    expect(isFinal).to.equal(true);
    expect(uptime).to.equal(9700);

    const forged = await f.operator.signTypedData(domain, types, { fleetId: 1, month: 202702, uptimeBps: 9900 });
    await expect(f.log.confirmPeriodWithSig(1, 202702, 9900, forged)).to.be.revertedWithCustomError(f.log, "NotCustomer");
  });

  it("verifies a device-signed robot-day against the posted Merkle root", async function () {
    const f = await loadFixture(fundedFixture);
    const day = 20270115;
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const reg = await f.registry.getAddress();
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const rows = f.devices.map((d, i) => ({
      robotId: i + 1,
      uptime: 9400 + (i % 6) * 100,
      logHash: ethers.id(`robot-${i + 1}-log-${day}`),
    }));
    const leaves = rows.map((x) =>
      ethers.keccak256(
        ethers.keccak256(
          coder.encode(
            ["uint256", "address", "uint256", "uint32", "uint16", "bytes32"],
            [chainId, reg, x.robotId, day, x.uptime, x.logHash]
          )
        )
      )
    );
    expect(await f.log.robotDayLeaf(1, day, rows[0].uptime, rows[0].logHash)).to.equal(leaves[0]);
    const sigs = await Promise.all(f.devices.map((d, i) => d.signMessage(ethers.getBytes(leaves[i]))));
    const layers = buildTree(leaves);
    const root = layers[layers.length - 1][0];

    await expect(f.log.connect(f.outsider).postDailyRoot(1, day, root)).to.be.revertedWithCustomError(f.log, "NotOperator");
    await expect(f.log.connect(f.operator).postDailyRoot(1, 20271332, root)).to.be.revertedWithCustomError(f.log, "InvalidDay");
    await f.log.connect(f.operator).postDailyRoot(1, day, root);
    await expect(f.log.connect(f.operator).postDailyRoot(1, day, root)).to.be.revertedWithCustomError(
      f.log,
      "RootAlreadyPosted"
    );

    for (let i = 0; i < rows.length; i++) {
      const x = rows[i];
      expect(await f.log.verifyRobotDay(x.robotId, day, x.uptime, x.logHash, proofFor(layers, i), sigs[i])).to.equal(true);
    }
    const x = rows[3];
    const proof = proofFor(layers, 3);
    // Tampered uptime, wrong device signature, and a day with no root all fail.
    expect(await f.log.verifyRobotDay(x.robotId, day, x.uptime + 100, x.logHash, proof, sigs[3])).to.equal(false);
    expect(await f.log.verifyRobotDay(x.robotId, day, x.uptime, x.logHash, proof, sigs[4])).to.equal(false);
    expect(await f.log.verifyRobotDay(x.robotId, day + 1, x.uptime, x.logHash, proof, sigs[3])).to.equal(false);
    expect(await f.log.verifyRobotDay(999, day, x.uptime, x.logHash, proof, sigs[3])).to.equal(false);
  });
});

describe("Registry, vault access control and governance", function () {
  it("one passport per serial; pledged robots are locked to one vault", async function () {
    const f = await loadFixture(baseFixture);
    await expect(
      f.registry.connect(f.operator).registerRobot(ethers.id("AMR-1"), f.devices[0].address, "dup")
    ).to.be.revertedWithCustomError(f.registry, "SerialAlreadyRegistered");
    await expect(
      f.registry.connect(f.operator).registerRobot(ethers.id("AMR-X"), ethers.ZeroAddress, "x")
    ).to.be.revertedWithCustomError(f.registry, "ZeroDeviceKey");
    await expect(
      f.registry.connect(f.operator).transferFrom(f.operator.address, f.outsider.address, 1)
    ).to.be.revertedWithCustomError(f.registry, "PledgedRobotLocked");
    await expect(f.registry.connect(f.operator).pledge(1, f.outsider.address)).to.be.revertedWithCustomError(
      f.registry,
      "AlreadyPledged"
    );
    await expect(f.registry.connect(f.outsider).release(1)).to.be.revertedWithCustomError(f.registry, "NotPledgedVault");
    expect(await f.registry.deviceKeyOf(1)).to.equal(f.devices[0].address);
    expect(await f.registry.tokenURI(2)).to.equal("ipfs://uptime/robot/2");

    // A robot cannot join a second fleet, and only its owner can put it in one.
    await expect(f.log.connect(f.operator).createFleet(f.customer.address, [1])).to.be.revertedWithCustomError(
      f.log,
      "RobotInAnotherFleet"
    );
    await f.registry.connect(f.operator).registerRobot(ethers.id("AMR-21"), f.devices[0].address, "x");
    await expect(f.log.connect(f.outsider).createFleet(f.customer.address, [21])).to.be.revertedWithCustomError(
      f.log,
      "NotRobotOwner"
    );
  });

  it("senior shares are allowlisted; deposits are capped at the senior target and close at drawdown", async function () {
    const f = await loadFixture(baseFixture);
    await expect(f.vault.connect(f.outsider).deposit(U(1), f.outsider.address)).to.be.revertedWithCustomError(
      f.vault,
      "ERC4626ExceededMaxDeposit"
    );
    await expect(f.vault.connect(f.investor).deposit(U(850_001), f.investor.address)).to.be.revertedWithCustomError(
      f.vault,
      "ERC4626ExceededMaxDeposit"
    );
    await f.vault.connect(f.investor).deposit(U(850_000), f.investor.address);
    await expect(f.vault.connect(f.investor).transfer(f.outsider.address, U(1))).to.be.revertedWithCustomError(
      f.vault,
      "NotAllowlisted"
    );
    await f.vault.connect(f.operator).postFirstLoss(U(150_000));
    await f.vault.connect(f.operator).drawCapital(U(1_000_000));
    expect(await f.vault.maxDeposit(f.investor.address)).to.equal(0n);
    await expect(f.vault.connect(f.investor).deposit(U(1), f.investor.address)).to.be.revertedWithCustomError(
      f.vault,
      "ERC4626ExceededMaxDeposit"
    );
  });

  it("drawdown needs full senior funding, enough first loss, the exact amount and every robot pledged", async function () {
    const f = await loadFixture(baseFixture);
    await expect(f.vault.connect(f.investor).drawCapital(0)).to.be.revertedWithCustomError(f.vault, "NotOperator");
    await f.vault.connect(f.operator).postFirstLoss(U(100_000));
    await expect(f.vault.connect(f.operator).drawCapital(U(100_000))).to.be.revertedWithCustomError(
      f.vault,
      "FirstLossTooSmall"
    );
    await f.vault.connect(f.operator).postFirstLoss(U(50_000));
    await expect(f.vault.connect(f.operator).drawCapital(U(150_000))).to.be.revertedWithCustomError(
      f.vault,
      "SeniorNotFullyFunded"
    );
    await f.vault.connect(f.investor).deposit(U(850_000), f.investor.address);
    await expect(f.vault.connect(f.operator).drawCapital(U(999_999))).to.be.revertedWithCustomError(
      f.vault,
      "WrongDrawAmount"
    );
    await expect(f.vault.distribute(202701)).to.be.revertedWithCustomError(f.vault, "NotDrawn");

    const g = await deployFleet(3, BASE, { pledgeAll: false });
    await g.vault.connect(g.investor).deposit(U(850_000), g.investor.address);
    await g.vault.connect(g.operator).postFirstLoss(U(150_000));
    await expect(g.vault.connect(g.operator).drawCapital(U(1_000_000)))
      .to.be.revertedWithCustomError(g.vault, "RobotNotPledged")
      .withArgs(3);
  });

  it("investors can withdraw idle cash only, and only after it is paid in", async function () {
    const f = await loadFixture(fundedFixture);
    expect(await f.vault.maxWithdraw(f.investor.address)).to.equal(0n);
    await expect(
      f.vault.connect(f.investor).withdraw(U(1), f.investor.address, f.investor.address)
    ).to.be.revertedWithCustomError(f.vault, "ERC4626ExceededMaxWithdraw");
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    await f.vault.distribute(202701);
    const idle = await f.vault.seniorCash();
    expect(await f.vault.maxWithdraw(f.investor.address)).to.equal(idle);
    const priceBefore = await f.vault.convertToAssets(U(1));
    await f.vault.connect(f.investor).withdraw(idle, f.investor.address, f.investor.address);
    expect(await f.vault.seniorCash()).to.equal(0n);
    expect(await f.vault.convertToAssets(U(1))).to.be.closeTo(priceBefore, 1n);
  });

  it("audit flag holds a month; slashing first loss redirects operator cash to senior investors", async function () {
    const f = await loadFixture(fundedFixture);
    await expect(f.vault.slashJunior(U(200_000), await f.vault.getAddress())).to.be.revertedWithCustomError(
      f.vault,
      "SlashTooLarge"
    );
    await expect(
      f.vault.connect(f.outsider).setAuditFlag(202701, true, "x")
    ).to.be.revertedWithCustomError(f.vault, "OwnableUnauthorizedAccount");

    await f.vault.setAuditFlag(202701, true, "sampled for audit");
    await f.vault.connect(f.customer).payRent(202701, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    await expect(f.vault.distribute(202701)).to.be.revertedWithCustomError(f.vault, "MonthUnderAudit");

    // Audit finds fraud: $20,000 of first loss is forfeited to senior investors.
    await f.vault.slashJunior(U(20_000), await f.vault.getAddress());
    await f.vault.setAuditFlag(202701, false, "audit closed: logs did not match");
    const ev1 = await distributed(f.vault, 202701);
    expect(ev1.operatorResidual).to.equal(0n);
    expect(usd(ev1.forfeited)).to.be.closeTo(14_014.38, CENT);
    expect(usd(await f.vault.seniorCash())).to.be.closeTo(PMT + 14_014.38, CENT);

    await f.vault.connect(f.customer).payRent(202702, U(36_000));
    await f.log.connect(f.customer).confirmPeriod(1, 202702, 9700);
    const ev2 = await distributed(f.vault, 202702);
    expect(ev1.forfeited + ev2.forfeited).to.equal(U(20_000));
    expect(ev2.operatorResidual).to.be.greaterThan(0n);
    expect(await f.vault.juniorBalance()).to.equal(U(130_000));
  });
});

describe("Class demo: 3 robots, base-case unit economics", function () {
  // $50,000 per robot, $1,800 per robot per month: $150,000 fleet, $5,400 a month.
  const DEMO = { ...BASE, fleetCost: U(150_000), seniorTarget: U(127_500), monthlyFee: U(5_400) };
  async function demoFixture() {
    const f = await deployFleet(3, DEMO);
    await f.vault.connect(f.investor).deposit(U(127_500), f.investor.address);
    await f.vault.connect(f.operator).postFirstLoss(U(22_500));
    await f.vault.connect(f.operator).drawCapital(U(150_000));
    return f;
  }

  it("reproduces months 1 to 3 at demo scale", async function () {
    const f = await loadFixture(demoFixture);
    const pmt = PMT * 0.15;
    expect(usd(await f.vault.seniorPayment())).to.be.closeTo(pmt, CENT); // 3,172.84

    await f.vault.connect(f.customer).payRent(202701, U(5_400));
    await f.log.connect(f.customer).confirmPeriod(1, 202701, 9700);
    const m1 = await distributed(f.vault, 202701);
    expect(usd(m1.servicingFee)).to.be.closeTo(125, CENT);
    expect(usd(m1.operatorResidual)).to.be.closeTo(5_400 - 125 - pmt, CENT); // 2,102.16

    await f.vault.connect(f.customer).payRent(202702, U(5_400));
    await f.log.connect(f.customer).confirmPeriod(1, 202702, 9000);
    const m2 = await distributed(f.vault, 202702);
    expect(m2.slaRebate).to.equal(U(540));
    expect(usd(m2.seniorInterest + m2.seniorPrincipal)).to.be.closeTo(pmt, CENT);

    await f.vault.connect(f.customer).payRent(202703, U(5_400));
    await expect(f.vault.distribute(202703)).to.be.revertedWithCustomError(f.vault, "PeriodNotConfirmed");
  });
});
