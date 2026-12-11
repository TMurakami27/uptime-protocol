# Uptime Protocol

Robot-fleet financing on Arbitrum. Each robot gets an on-chain passport and signs its daily uptime, the customer confirms each month's uptime, and an ERC-4626 vault pays a monthly USDC waterfall only for months the customer has confirmed.

Final project, Blockchain and Cryptocurrencies, Columbia Business School, Fall 2026 (Team 6).

## Deployed on Arbitrum One (verified on Arbiscan)

| Contract | Role | Address |
| --- | --- | --- |
| RobotRegistry | ERC-721 robot passports with device keys; a robot backs one vault at a time | [0x9dEDaF50400c2039D9c1EaF16122BE3ca98d4667](https://arbiscan.io/address/0x9dEDaF50400c2039D9c1EaF16122BE3ca98d4667) |
| UptimeLog | Daily Merkle roots of device-signed robot-days; monthly customer sign-off; 7-day dispute window | [0x953f1cD92D202d8CEb86477d67605D536Ae3b922](https://arbiscan.io/address/0x953f1cD92D202d8CEb86477d67605D536Ae3b922) |
| FleetVault | ERC-4626 senior vault, operator first loss, monthly waterfall | [0x830914B330b753b208D3b082964A6E6730D7c2e8](https://arbiscan.io/address/0x830914B330b753b208D3b082964A6E6730D7c2e8) |
| MockUSDC | Demo stablecoin with no value | [0xF13A100E5d180b36E3C2536D48D7889cA17D8CA7](https://arbiscan.io/address/0xF13A100E5d180b36E3C2536D48D7889cA17D8CA7) |

## What the on-chain demo shows

Three robots, $50,000 each, financed 85% senior at 9% over 48 months, with a $1,800 monthly fee per robot (the paper's unit economics at a 3-robot scale).

| Month | Uptime | Result | Transaction |
| --- | --- | --- | --- |
| 202701 | 97.00%, confirmed | Paid in full: servicing 125.00, senior 3,172.84, operator 2,102.16 | [distribute](https://arbiscan.io/tx/0xd565bc682d0d446efca579db08579e9ad9770f636a0a8abf8552b8ab2191db5b) |
| 202702 | 90.00%, confirmed | 540.00 SLA rebate to the customer from the operator's share; senior still paid in full | [distribute](https://arbiscan.io/tx/0xb8a83a2792f5417ac6c3907f1c6f70ad2596d5dc32423e63171862b224ea86f9) |
| 202703 | not confirmed | Rent is in the vault but cannot be distributed (`distribute` reverts with `PeriodNotConfirmed`) | [rent paid](https://arbiscan.io/tx/0x1e1800e3fdce7b19b5a8b5ba8f3e668be42060bee389e61fc52b1cf7e9b59c1d) |

On FleetVault's Read Contract tab, `rentPaid(202703)` is 5,400 mUSDC and `distributed(202703)` is false. Robot passports were minted in [this transaction](https://arbiscan.io/tx/0xd8aa579de8d1bbf4540109fc64658e5649674f4c4ed08cdf5f4ca219e024b132), and each robot's device-signed day of uptime was checked on-chain with `verifyRobotDay`.

## Repository layout

```
contracts/Uptime.sol        MockUSDC, RobotRegistry, UptimeLog, FleetVault (Solidity 0.8.28, OpenZeppelin 5.6.1)
test/Uptime.test.js         20 Hardhat tests
scripts/remix-template.js   source of the one-click Remix deploy and demo script
scripts/build-remix.js      builds dist/ from the compiled contracts
scripts/dryrun.js           runs the Remix script against a local chain, including interrupted runs
dist/uptime-deploy.js       the Remix script used for the Arbitrum deployment (bytecode embedded)
dist/uptime-standard-input.json   Standard JSON input used for Arbiscan verification
```

## Run the tests

```
npm install
npm test
```

The tests reproduce the paper's base case (20 robots, $1,000,000, senior payment of $21,152.29 a month, a $3,600 rebate at 90% uptime, full repayment over 48 months) and cover arrears, disputes, EIP-712 sign-off, Merkle proofs, access control, the audit flag and first-loss slashing.

## Design notes

- Waterfall each month, only once the month is final: 1 servicing fee, 2 senior interest and principal, 3 SLA rebate (2 × shortfall × monthly fee below 95% uptime), 4 operator.
- A month is final when the customer confirms it, or when the operator's proposed figure goes undisputed for 7 days.
- Senior vault shares move only between allowlisted holders (ERC-3643 style).

Simplifications for the class build: a mock USDC token, one customer per fleet, an owner-controlled audit flag instead of a commit-reveal audit draw, and one wallet playing every role in the demo.

## License

MIT
