// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/*
    Uptime Protocol: class build (CBS Blockchain and Crypto, Fall 2026)

    Robot-fleet financing priced on verified, customer-confirmed uptime.
      RobotRegistry  one ERC-721 passport per robot, holding the robot's device key.
                     A passport can back only one fleet vault at a time.
      UptimeLog      one Merkle root of device-signed robot-days per fleet per day,
                     and the customer's monthly sign-off (7-day dispute window).
      FleetVault     ERC-4626 vault: senior investors hold the shares, the operator posts
                     first loss, and a monthly USDC waterfall runs only for final months.

    Class-build simplifications (paper, section 8): a mock USDC token, one customer per
    fleet, and an owner-controlled audit flag instead of a commit-reveal audit draw.
    Uptime is in basis points (9,700 = 97.00%). Months are YYYYMM; days are YYYYMMDD.
*/

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Demo stablecoin with no value. A production fleet settles in native USDC on Arbitrum.
contract MockUSDC is ERC20 {
    constructor(address initialHolder, uint256 initialSupply)
        ERC20("Mock USD Coin (Uptime demo, no value)", "mUSDC")
    {
        _mint(initialHolder, initialSupply);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Open faucet, for the demo only.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice One ERC-721 passport per physical robot.
contract RobotRegistry is ERC721 {
    struct Robot {
        bytes32 serialHash; // hash of the robot's serial number
        address deviceKey;  // address of the secure element that signs the robot's uptime
        address pledgedTo;  // fleet vault this robot currently backs (zero if none)
        string metadataURI; // model, site and spec sheet
    }

    uint256 public totalRobots;
    mapping(uint256 robotId => Robot) private _robots;
    mapping(bytes32 serialHash => uint256 robotId) public robotIdBySerial;

    event RobotRegistered(uint256 indexed robotId, address indexed operator, bytes32 serialHash, address deviceKey);
    event RobotPledged(uint256 indexed robotId, address indexed fleetVault);
    event RobotReleased(uint256 indexed robotId, address indexed fleetVault);

    error SerialAlreadyRegistered(bytes32 serialHash);
    error ZeroDeviceKey();
    error LengthMismatch();
    error NotRobotOwner(uint256 robotId);
    error AlreadyPledged(uint256 robotId, address fleetVault);
    error NotPledgedVault(uint256 robotId);
    error PledgedRobotLocked(uint256 robotId);

    constructor() ERC721("Uptime Robot Passport", "ROBOT") {}

    function registerRobot(bytes32 serialHash, address deviceKey, string calldata metadataURI)
        public
        returns (uint256 robotId)
    {
        if (robotIdBySerial[serialHash] != 0) revert SerialAlreadyRegistered(serialHash);
        if (deviceKey == address(0)) revert ZeroDeviceKey();
        robotId = ++totalRobots;
        robotIdBySerial[serialHash] = robotId;
        _robots[robotId] = Robot(serialHash, deviceKey, address(0), metadataURI);
        _mint(msg.sender, robotId);
        emit RobotRegistered(robotId, msg.sender, serialHash, deviceKey);
    }

    /// @notice Batch helper: registers several robots in one transaction.
    function registerRobots(bytes32[] calldata serialHashes, address[] calldata deviceKeys, string[] calldata metadataURIs)
        external
        returns (uint256 firstRobotId)
    {
        if (serialHashes.length != deviceKeys.length || serialHashes.length != metadataURIs.length) {
            revert LengthMismatch();
        }
        firstRobotId = totalRobots + 1;
        for (uint256 i = 0; i < serialHashes.length; i++) {
            registerRobot(serialHashes[i], deviceKeys[i], metadataURIs[i]);
        }
    }

    /// @notice Pledges a robot to one fleet vault. A robot can back only one vault at a time.
    function pledge(uint256 robotId, address fleetVault) public {
        if (ownerOf(robotId) != msg.sender) revert NotRobotOwner(robotId);
        address current = _robots[robotId].pledgedTo;
        if (current != address(0)) revert AlreadyPledged(robotId, current);
        _robots[robotId].pledgedTo = fleetVault;
        emit RobotPledged(robotId, fleetVault);
    }

    function pledgeMany(uint256[] calldata robotIds, address fleetVault) external {
        for (uint256 i = 0; i < robotIds.length; i++) {
            pledge(robotIds[i], fleetVault);
        }
    }

    /// @notice Only the vault a robot is pledged to can release it, e.g. once the fleet is repaid.
    function release(uint256 robotId) external {
        if (msg.sender != _robots[robotId].pledgedTo) revert NotPledgedVault(robotId);
        _robots[robotId].pledgedTo = address(0);
        emit RobotReleased(robotId, msg.sender);
    }

    function deviceKeyOf(uint256 robotId) external view returns (address) {
        _requireOwned(robotId);
        return _robots[robotId].deviceKey;
    }

    function pledgedTo(uint256 robotId) external view returns (address) {
        return _robots[robotId].pledgedTo;
    }

    function robot(uint256 robotId) external view returns (Robot memory) {
        _requireOwned(robotId);
        return _robots[robotId];
    }

    function tokenURI(uint256 robotId) public view override returns (string memory) {
        _requireOwned(robotId);
        return _robots[robotId].metadataURI;
    }

    /// @dev A pledged passport cannot be transferred or burned until its vault releases it.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (_ownerOf(tokenId) != address(0) && _robots[tokenId].pledgedTo != address(0)) {
            revert PledgedRobotLocked(tokenId);
        }
        return super._update(to, tokenId, auth);
    }
}

/// @notice Daily device-signed uptime roots and the customer's monthly sign-off.
contract UptimeLog is EIP712, Ownable {
    struct Fleet {
        address operator;
        address customer;
        uint256[] robotIds;
    }

    struct Period {
        uint16 uptimeBps;
        bool proposed;   // operator proposed a figure; final if undisputed for 7 days
        bool disputed;   // customer disputed the proposed figure
        bool confirmed;  // customer signed off, or governance resolved a dispute
        uint64 proposedAt;
        uint64 confirmedAt;
    }

    uint256 public constant DISPUTE_WINDOW = 7 days;
    bytes32 public constant CONFIRM_TYPEHASH =
        keccak256("ConfirmPeriod(uint256 fleetId,uint32 month,uint16 uptimeBps)");

    RobotRegistry public immutable registry;
    uint256 public fleetCount;
    mapping(uint256 fleetId => Fleet) private _fleets;
    mapping(uint256 robotId => uint256 fleetId) public fleetOfRobot;
    mapping(uint256 fleetId => mapping(uint32 day => bytes32 root)) public dailyRoot;
    mapping(uint256 fleetId => mapping(uint32 month => Period)) private _periods;

    event FleetCreated(uint256 indexed fleetId, address indexed operator, address indexed customer, uint256[] robotIds);
    event DailyRootPosted(uint256 indexed fleetId, uint32 indexed day, bytes32 merkleRoot);
    event PeriodProposed(uint256 indexed fleetId, uint32 indexed month, uint16 uptimeBps);
    event PeriodConfirmed(uint256 indexed fleetId, uint32 indexed month, uint16 uptimeBps, address submittedBy);
    event PeriodDisputed(uint256 indexed fleetId, uint32 indexed month, string reason);

    error UnknownFleet(uint256 fleetId);
    error NotOperator(uint256 fleetId);
    error NotCustomer(uint256 fleetId);
    error ZeroAddress();
    error NotRobotOwner(uint256 robotId);
    error RobotInAnotherFleet(uint256 robotId, uint256 fleetId);
    error EmptyRoot();
    error RootAlreadyPosted(uint256 fleetId, uint32 day);
    error InvalidDay(uint32 day);
    error InvalidMonth(uint32 month);
    error InvalidUptime(uint16 uptimeBps);
    error AlreadyConfirmed(uint256 fleetId, uint32 month);
    error AlreadyProposed(uint256 fleetId, uint32 month);
    error NothingToDispute(uint256 fleetId, uint32 month);
    error DisputeWindowClosed(uint256 fleetId, uint32 month);
    error NotDisputed(uint256 fleetId, uint32 month);

    constructor(RobotRegistry registry_) EIP712("Uptime Protocol", "1") Ownable(msg.sender) {
        registry = registry_;
    }

    modifier knownFleet(uint256 fleetId) {
        if (_fleets[fleetId].operator == address(0)) revert UnknownFleet(fleetId);
        _;
    }

    modifier onlyFleetOperator(uint256 fleetId) {
        if (_fleets[fleetId].operator == address(0)) revert UnknownFleet(fleetId);
        if (msg.sender != _fleets[fleetId].operator) revert NotOperator(fleetId);
        _;
    }

    modifier onlyFleetCustomer(uint256 fleetId) {
        if (_fleets[fleetId].operator == address(0)) revert UnknownFleet(fleetId);
        if (msg.sender != _fleets[fleetId].customer) revert NotCustomer(fleetId);
        _;
    }

    // ------------------------------------------------------------------ fleets

    /// @notice The operator groups robots it owns into a fleet serving one customer.
    function createFleet(address customer, uint256[] calldata robotIds) external returns (uint256 fleetId) {
        if (customer == address(0)) revert ZeroAddress();
        fleetId = ++fleetCount;
        Fleet storage f = _fleets[fleetId];
        f.operator = msg.sender;
        f.customer = customer;
        for (uint256 i = 0; i < robotIds.length; i++) {
            uint256 id = robotIds[i];
            if (registry.ownerOf(id) != msg.sender) revert NotRobotOwner(id);
            if (fleetOfRobot[id] != 0) revert RobotInAnotherFleet(id, fleetOfRobot[id]);
            fleetOfRobot[id] = fleetId;
            f.robotIds.push(id);
        }
        emit FleetCreated(fleetId, msg.sender, customer, robotIds);
    }

    function fleet(uint256 fleetId)
        external
        view
        returns (address operator, address customer, uint256[] memory robotIds)
    {
        Fleet storage f = _fleets[fleetId];
        return (f.operator, f.customer, f.robotIds);
    }

    // ------------------------------------------------------------------ daily data

    /// @notice The operator posts one Merkle root of device-signed robot-days per fleet per day.
    function postDailyRoot(uint256 fleetId, uint32 day, bytes32 merkleRoot) external onlyFleetOperator(fleetId) {
        _checkDay(day);
        if (merkleRoot == bytes32(0)) revert EmptyRoot();
        if (dailyRoot[fleetId][day] != bytes32(0)) revert RootAlreadyPosted(fleetId, day);
        dailyRoot[fleetId][day] = merkleRoot;
        emit DailyRootPosted(fleetId, day, merkleRoot);
    }

    /// @notice Merkle leaf for one robot-day. The robot's device key signs this value (EIP-191).
    function robotDayLeaf(uint256 robotId, uint32 day, uint16 uptimeBps, bytes32 logHash)
        public
        view
        returns (bytes32)
    {
        bytes32 inner = keccak256(abi.encode(block.chainid, address(registry), robotId, day, uptimeBps, logHash));
        return keccak256(bytes.concat(inner));
    }

    /// @notice Anyone can check one robot-day against the posted root and the robot's device signature.
    function verifyRobotDay(
        uint256 robotId,
        uint32 day,
        uint16 uptimeBps,
        bytes32 logHash,
        bytes32[] calldata proof,
        bytes calldata deviceSig
    ) external view returns (bool) {
        uint256 fleetId = fleetOfRobot[robotId];
        if (fleetId == 0) return false;
        bytes32 root = dailyRoot[fleetId][day];
        if (root == bytes32(0)) return false;
        bytes32 leaf = robotDayLeaf(robotId, day, uptimeBps, logHash);
        if (!MerkleProof.verifyCalldata(proof, root, leaf)) return false;
        (address signer, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(MessageHashUtils.toEthSignedMessageHash(leaf), deviceSig);
        return err == ECDSA.RecoverError.NoError && signer == registry.deviceKeyOf(robotId);
    }

    // ------------------------------------------------------------------ monthly sign-off

    /// @notice The customer signs off the month's fleet uptime.
    function confirmPeriod(uint256 fleetId, uint32 month, uint16 uptimeBps) external onlyFleetCustomer(fleetId) {
        _confirm(fleetId, month, uptimeBps);
    }

    /// @notice Anyone can submit the customer's EIP-712 sign-off, so the customer needs no gas.
    function confirmPeriodWithSig(uint256 fleetId, uint32 month, uint16 uptimeBps, bytes calldata customerSig)
        external
        knownFleet(fleetId)
    {
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(CONFIRM_TYPEHASH, fleetId, month, uptimeBps)));
        if (ECDSA.recover(digest, customerSig) != _fleets[fleetId].customer) revert NotCustomer(fleetId);
        _confirm(fleetId, month, uptimeBps);
    }

    /// @notice The operator proposes the month's uptime. It is final unless the customer disputes within 7 days.
    function proposePeriod(uint256 fleetId, uint32 month, uint16 uptimeBps) external onlyFleetOperator(fleetId) {
        _checkMonth(month);
        _checkUptime(uptimeBps);
        Period storage p = _periods[fleetId][month];
        if (p.confirmed) revert AlreadyConfirmed(fleetId, month);
        if (p.proposed) revert AlreadyProposed(fleetId, month);
        p.proposed = true;
        p.uptimeBps = uptimeBps;
        p.proposedAt = uint64(block.timestamp);
        emit PeriodProposed(fleetId, month, uptimeBps);
    }

    /// @notice The customer disputes the operator's proposed figure before the window closes.
    function disputePeriod(uint256 fleetId, uint32 month, string calldata reason)
        external
        onlyFleetCustomer(fleetId)
    {
        Period storage p = _periods[fleetId][month];
        if (p.confirmed) revert AlreadyConfirmed(fleetId, month);
        if (!p.proposed || p.disputed) revert NothingToDispute(fleetId, month);
        if (block.timestamp >= p.proposedAt + DISPUTE_WINDOW) revert DisputeWindowClosed(fleetId, month);
        p.disputed = true;
        emit PeriodDisputed(fleetId, month, reason);
    }

    /// @notice Governance settles a disputed month (an arbitration step in production).
    function resolveDispute(uint256 fleetId, uint32 month, uint16 uptimeBps) external onlyOwner {
        if (!_periods[fleetId][month].disputed) revert NotDisputed(fleetId, month);
        _confirm(fleetId, month, uptimeBps);
    }

    /// @notice A month is final once the customer confirms it, or once an undisputed proposal is 7 days old.
    function periodStatus(uint256 fleetId, uint32 month) external view returns (bool isFinal, uint16 uptimeBps) {
        Period storage p = _periods[fleetId][month];
        if (p.confirmed) return (true, p.uptimeBps);
        if (p.proposed && !p.disputed && block.timestamp >= p.proposedAt + DISPUTE_WINDOW) {
            return (true, p.uptimeBps);
        }
        return (false, 0);
    }

    function period(uint256 fleetId, uint32 month) external view returns (Period memory) {
        return _periods[fleetId][month];
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _confirm(uint256 fleetId, uint32 month, uint16 uptimeBps) private {
        _checkMonth(month);
        _checkUptime(uptimeBps);
        Period storage p = _periods[fleetId][month];
        if (p.confirmed) revert AlreadyConfirmed(fleetId, month);
        p.confirmed = true;
        p.uptimeBps = uptimeBps;
        p.confirmedAt = uint64(block.timestamp);
        emit PeriodConfirmed(fleetId, month, uptimeBps, msg.sender);
    }

    function _checkMonth(uint32 month) private pure {
        uint32 mm = month % 100;
        if (month < 200001 || month > 999912 || mm == 0 || mm > 12) revert InvalidMonth(month);
    }

    function _checkDay(uint32 day) private pure {
        uint32 dd = day % 100;
        uint32 mm = (day / 100) % 100;
        if (day < 20000101 || day > 99991231 || dd == 0 || dd > 31 || mm == 0 || mm > 12) revert InvalidDay(day);
    }

    function _checkUptime(uint16 uptimeBps) private pure {
        if (uptimeBps > 10_000) revert InvalidUptime(uptimeBps);
    }
}

/// @notice ERC-4626 vault for one robot fleet. Vault shares are the senior tranche; the operator posts first loss.
contract FleetVault is ERC4626, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Terms {
        uint256 fleetCost;        // robot cost financed, e.g. 1,000,000 USDC for 20 robots
        uint256 seniorTarget;     // senior share of it, e.g. 850,000 USDC; the rest is operator first loss
        uint256 monthlyFee;       // contracted RaaS fee per month; SLA rebates are computed on it
        uint16 seniorRateBps;     // senior target yield per year (900 = 9%)
        uint16 termMonths;        // fully amortizing term (48)
        uint16 servicingFeeBps;   // per year on the outstanding fleet balance (100 = 1%)
        uint16 originationFeeBps; // once, at drawdown (150 = 1.5%)
        uint16 slaBps;            // contracted uptime (9,500 = 95%)
        uint16 rebateMultiplier;  // rebate = multiplier x shortfall x monthly fee (2)
        uint32 firstMonth;        // first month of fees, YYYYMM
    }

    struct Payout {
        uint256 rent;             // USDC the customer paid in for the month
        uint256 servicingFee;     // 1. protocol servicing fee
        uint256 seniorInterest;   // 2a. senior interest, including any arrears
        uint256 seniorPrincipal;  // 2b. senior principal repaid
        uint256 slaRebate;        // 3. SLA rebate to the customer
        uint256 forfeited;        // 4a. operator cash redirected after a slash
        uint256 operatorResidual; // 4b. what is left for the operator
    }

    UptimeLog public immutable uptimeLog;
    RobotRegistry public immutable registry;
    uint256 public immutable fleetId;
    address public immutable operator;
    address public immutable customer;
    address public treasury;
    Terms public terms;

    // Senior tranche (the ERC-4626 shares)
    uint256 public seniorCash;              // idle USDC owned by senior investors
    uint256 public seniorOutstanding;       // senior principal still owed by the fleet
    uint256 public originalSeniorPrincipal; // senior principal at drawdown
    uint256 public seniorPayment;           // level monthly payment: interest plus principal
    uint256 public scheduledBalance;        // senior balance on the original amortization schedule
    uint256 public interestArrears;         // senior interest due but unpaid

    // Operator first loss (junior)
    uint256 public juniorBalance;           // first-loss stake posted by the operator
    uint256 public forfeitRemaining;        // slashed first loss still to be taken from operator cash
    address public forfeitTo;

    uint256 public rebateArrears;           // SLA rebates owed to the customer but unpaid
    bool public drawn;
    uint32 public nextMonth;                // months are distributed strictly in order
    uint16 public monthsDistributed;

    mapping(uint32 month => uint256 amount) public rentPaid;
    mapping(uint32 month => bool) public distributed;
    mapping(uint32 month => bool) public auditHold;
    mapping(address account => bool) public isAllowed; // allowlisted senior holders (ERC-3643 style)

    event InvestorAllowed(address indexed account, bool allowed);
    event FirstLossPosted(address indexed operator, uint256 amount);
    event CapitalDrawn(uint256 amount, uint256 originationFee, uint256 seniorPrincipal, uint256 monthlySeniorPayment);
    event RentPaid(uint32 indexed month, address indexed payer, uint256 amount);
    event Distributed(
        uint32 indexed month,
        uint16 uptimeBps,
        uint256 rent,
        uint256 servicingFee,
        uint256 seniorInterest,
        uint256 seniorPrincipal,
        uint256 slaRebate,
        uint256 forfeited,
        uint256 operatorResidual
    );
    event AuditFlagSet(uint32 indexed month, bool hold, string note);
    event JuniorSlashed(uint256 amount, address indexed to);
    event TreasuryUpdated(address indexed treasury);

    error NotOperator();
    error ZeroAddress();
    error BadTerms();
    error NoRobots();
    error AlreadyDrawn();
    error NotDrawn();
    error ZeroAmount();
    error FirstLossTooSmall(uint256 posted, uint256 required);
    error SeniorNotFullyFunded(uint256 raised, uint256 target);
    error WrongDrawAmount(uint256 expected);
    error RobotNotPledged(uint256 robotId);
    error MonthAlreadyDistributed(uint32 month);
    error WrongMonth(uint32 expected);
    error PeriodNotConfirmed(uint32 month);
    error MonthUnderAudit(uint32 month);
    error NotAllowlisted(address account);
    error InsufficientIdleCash(uint256 requested, uint256 available);
    error SlashTooLarge(uint256 amount, uint256 juniorBalance);
    error NotRepaid();

    constructor(
        IERC20 usdc,
        UptimeLog uptimeLog_,
        uint256 fleetId_,
        address treasury_,
        Terms memory terms_,
        string memory name_,
        string memory symbol_
    ) ERC20(name_, symbol_) ERC4626(usdc) Ownable(msg.sender) {
        (address op, address cust, uint256[] memory robots) = uptimeLog_.fleet(fleetId_);
        if (op == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (robots.length == 0) revert NoRobots();
        uint32 mm = terms_.firstMonth % 100;
        if (
            terms_.seniorTarget == 0 || terms_.seniorTarget >= terms_.fleetCost || terms_.monthlyFee == 0
                || terms_.termMonths == 0 || terms_.termMonths > 600 || terms_.slaBps > 10_000
                || terms_.servicingFeeBps > 10_000 || terms_.originationFeeBps > 10_000 || terms_.firstMonth < 200001
                || terms_.firstMonth > 999912 || mm == 0 || mm > 12
        ) revert BadTerms();

        uptimeLog = uptimeLog_;
        registry = uptimeLog_.registry();
        fleetId = fleetId_;
        operator = op;
        customer = cust;
        treasury = treasury_;
        terms = terms_;
        nextMonth = terms_.firstMonth;
        _setAllowed(msg.sender, true);
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    // ------------------------------------------------------------------ ERC-4626 accounting

    /// @notice Senior assets = idle senior cash + senior principal still owed by the fleet.
    function totalAssets() public view override returns (uint256) {
        return seniorCash + seniorOutstanding;
    }

    /// @notice Deposits are open only to allowlisted investors, only before drawdown, up to the senior target.
    function maxDeposit(address receiver) public view override returns (uint256) {
        if (drawn || !isAllowed[receiver] || seniorCash >= terms.seniorTarget) return 0;
        return terms.seniorTarget - seniorCash;
    }

    function maxMint(address receiver) public view override returns (uint256) {
        return convertToShares(maxDeposit(receiver));
    }

    /// @notice Investors can withdraw idle cash only; principal still owed by the fleet is not liquid.
    function maxWithdraw(address owner_) public view override returns (uint256) {
        return Math.min(_convertToAssets(balanceOf(owner_), Math.Rounding.Floor), seniorCash);
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        return Math.min(balanceOf(owner_), _convertToShares(seniorCash, Math.Rounding.Floor));
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        super._deposit(caller, receiver, assets, shares);
        seniorCash += assets;
    }

    function _withdraw(address caller, address receiver, address owner_, uint256 assets, uint256 shares)
        internal
        override
    {
        if (assets > seniorCash) revert InsufficientIdleCash(assets, seniorCash);
        seniorCash -= assets;
        super._withdraw(caller, receiver, owner_, assets, shares);
    }

    /// @dev Senior shares move only between allowlisted holders.
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && !isAllowed[from]) revert NotAllowlisted(from);
        if (to != address(0) && !isAllowed[to]) revert NotAllowlisted(to);
        super._update(from, to, value);
    }

    // ------------------------------------------------------------------ funding

    function setAllowed(address account, bool allowed) external onlyOwner {
        _setAllowed(account, allowed);
    }

    /// @notice First loss the operator must post before drawdown.
    function juniorRequired() public view returns (uint256) {
        return terms.fleetCost - terms.seniorTarget;
    }

    /// @notice The operator posts its first-loss stake.
    function postFirstLoss(uint256 amount) external onlyOperator nonReentrant {
        if (drawn) revert AlreadyDrawn();
        if (amount == 0) revert ZeroAmount();
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), amount);
        juniorBalance += amount;
        emit FirstLossPosted(msg.sender, amount);
    }

    /// @notice Releases senior and junior capital to the operator to buy the robots, net of the origination fee.
    function drawCapital(uint256 amount) external onlyOperator nonReentrant {
        if (drawn) revert AlreadyDrawn();
        if (juniorBalance < juniorRequired()) revert FirstLossTooSmall(juniorBalance, juniorRequired());
        if (seniorCash < terms.seniorTarget) revert SeniorNotFullyFunded(seniorCash, terms.seniorTarget);
        uint256 available = seniorCash + juniorBalance;
        if (amount != available) revert WrongDrawAmount(available);
        (,, uint256[] memory robots) = uptimeLog.fleet(fleetId);
        for (uint256 i = 0; i < robots.length; i++) {
            if (registry.pledgedTo(robots[i]) != address(this)) revert RobotNotPledged(robots[i]);
        }

        drawn = true;
        originalSeniorPrincipal = seniorCash;
        seniorOutstanding = seniorCash;
        scheduledBalance = seniorCash;
        seniorCash = 0;
        seniorPayment = _levelPayment(originalSeniorPrincipal, terms.seniorRateBps, terms.termMonths);

        uint256 fee = (amount * terms.originationFeeBps) / 10_000;
        IERC20(asset()).safeTransfer(treasury, fee);
        IERC20(asset()).safeTransfer(operator, amount - fee);
        emit CapitalDrawn(amount, fee, originalSeniorPrincipal, seniorPayment);
    }

    // ------------------------------------------------------------------ monthly cash flows

    /// @notice The customer pays the month's RaaS fee in USDC straight into the vault.
    function payRent(uint32 month, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (distributed[month]) revert MonthAlreadyDistributed(month);
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), amount);
        rentPaid[month] += amount;
        emit RentPaid(month, msg.sender, amount);
    }

    /// @notice Runs the month's waterfall; reverts unless the month is final in UptimeLog.
    /// Order: 1 servicing fee, 2 senior investors, 3 SLA rebate to the customer, 4 operator.
    function distribute(uint32 month) external nonReentrant {
        if (!drawn) revert NotDrawn();
        if (month != nextMonth) revert WrongMonth(nextMonth);
        if (auditHold[month]) revert MonthUnderAudit(month);
        (bool isFinal, uint16 uptimeBps) = uptimeLog.periodStatus(fleetId, month);
        if (!isFinal) revert PeriodNotConfirmed(month);

        Payout memory p = _runWaterfall(uptimeBps, rentPaid[month]);
        distributed[month] = true;
        nextMonth = _followingMonth(month);

        IERC20 usdc = IERC20(asset());
        if (p.servicingFee > 0) usdc.safeTransfer(treasury, p.servicingFee);
        if (p.slaRebate > 0) usdc.safeTransfer(customer, p.slaRebate);
        if (p.forfeited > 0) {
            if (forfeitTo == address(this)) seniorCash += p.forfeited; // handed to senior investors
            else usdc.safeTransfer(forfeitTo, p.forfeited);
        }
        if (p.operatorResidual > 0) usdc.safeTransfer(operator, p.operatorResidual);

        emit Distributed(
            month,
            uptimeBps,
            p.rent,
            p.servicingFee,
            p.seniorInterest,
            p.seniorPrincipal,
            p.slaRebate,
            p.forfeited,
            p.operatorResidual
        );
    }

    /// @notice This month's servicing fee: 1% a year on the fleet balance, which amortizes with the senior debt.
    function servicingDue() public view returns (uint256) {
        if (originalSeniorPrincipal == 0) return 0;
        return Math.mulDiv(
            terms.fleetCost * terms.servicingFeeBps, seniorOutstanding, originalSeniorPrincipal * 120_000
        );
    }

    /// @notice SLA rebate owed for a month at the given uptime.
    function rebateFor(uint16 uptimeBps) public view returns (uint256) {
        if (uptimeBps >= terms.slaBps) return 0;
        return (uint256(terms.rebateMultiplier) * (terms.slaBps - uptimeBps) * terms.monthlyFee) / 10_000;
    }

    // ------------------------------------------------------------------ governance

    /// @notice Owner-controlled audit flag: a held month cannot be distributed until the flag is cleared.
    function setAuditFlag(uint32 month, bool hold, string calldata note) external onlyOwner {
        auditHold[month] = hold;
        emit AuditFlagSet(month, hold, note);
    }

    /// @notice On proven fraud, forfeits first loss: future operator cash, up to `amount`, goes to `to`.
    /// Pass this vault's address to hand it to senior investors.
    function slashJunior(uint256 amount, address to) external onlyOwner {
        if (!drawn) revert NotDrawn();
        if (to == address(0)) revert ZeroAddress();
        if (amount > juniorBalance) revert SlashTooLarge(amount, juniorBalance);
        juniorBalance -= amount;
        forfeitRemaining += amount;
        forfeitTo = to;
        emit JuniorSlashed(amount, to);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryUpdated(treasury_);
    }

    /// @notice Once the senior tranche is repaid in full, the robots are released from the vault.
    function releaseRobots() external {
        if (!drawn || seniorOutstanding != 0 || interestArrears != 0) revert NotRepaid();
        (,, uint256[] memory robots) = uptimeLog.fleet(fleetId);
        for (uint256 i = 0; i < robots.length; i++) {
            if (registry.pledgedTo(robots[i]) == address(this)) registry.release(robots[i]);
        }
    }

    // ------------------------------------------------------------------ internals

    function _runWaterfall(uint16 uptimeBps, uint256 rent) private returns (Payout memory p) {
        p.rent = rent;
        uint256 cash = rent;

        // 1. Servicing fee on the fleet balance outstanding during the month.
        p.servicingFee = Math.min(cash, servicingDue());
        cash -= p.servicingFee;

        // 2a. Senior interest on the actual balance, plus any interest in arrears.
        uint256 interestDue = interestArrears + (seniorOutstanding * terms.seniorRateBps) / 120_000;
        p.seniorInterest = Math.min(cash, interestDue);
        cash -= p.seniorInterest;
        interestArrears = interestDue - p.seniorInterest;

        // 2b. Senior principal down to the scheduled balance, which also catches up any missed principal.
        _advanceSchedule();
        uint256 principalDue = seniorOutstanding > scheduledBalance ? seniorOutstanding - scheduledBalance : 0;
        p.seniorPrincipal = Math.min(cash, principalDue);
        cash -= p.seniorPrincipal;
        seniorOutstanding -= p.seniorPrincipal;
        seniorCash += p.seniorInterest + p.seniorPrincipal;

        // 3. SLA rebate to the customer, out of what would otherwise go to the operator.
        uint256 rebateDue = rebateArrears + rebateFor(uptimeBps);
        p.slaRebate = Math.min(cash, rebateDue);
        cash -= p.slaRebate;
        rebateArrears = rebateDue - p.slaRebate;

        // 4. Operator residual, after any first loss forfeited for proven fraud.
        p.forfeited = Math.min(cash, forfeitRemaining);
        forfeitRemaining -= p.forfeited;
        p.operatorResidual = cash - p.forfeited;
    }

    function _advanceSchedule() private {
        monthsDistributed += 1;
        if (monthsDistributed >= terms.termMonths) {
            scheduledBalance = 0;
            return;
        }
        uint256 scheduledInterest = (scheduledBalance * terms.seniorRateBps) / 120_000;
        uint256 scheduledPrincipal = seniorPayment > scheduledInterest ? seniorPayment - scheduledInterest : 0;
        scheduledBalance -= Math.min(scheduledBalance, scheduledPrincipal);
    }

    function _setAllowed(address account, bool allowed) private {
        isAllowed[account] = allowed;
        emit InvestorAllowed(account, allowed);
    }

    /// @dev Level (annuity) payment P * r / (1 - (1 + r)^-n), in 1e18 fixed point.
    function _levelPayment(uint256 principal, uint16 rateBps, uint16 months) private pure returns (uint256) {
        if (rateBps == 0) return Math.ceilDiv(principal, months);
        uint256 r = (uint256(rateBps) * 1e18) / 120_000;
        uint256 growth = 1e18;
        for (uint256 i = 0; i < months; i++) {
            growth = Math.mulDiv(growth, 1e18 + r, 1e18);
        }
        return Math.mulDiv(principal, Math.mulDiv(r, growth, 1e18), growth - 1e18);
    }

    function _followingMonth(uint32 month) private pure returns (uint32) {
        return month % 100 == 12 ? (month / 100 + 1) * 100 + 1 : month + 1;
    }
}
