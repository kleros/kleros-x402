// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";

import {AuthCaptureEscrow} from "commerce-payments/src/AuthCaptureEscrow.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IForeignGateway} from "../../src/interfaces/IForeignGateway.sol";
import {KlerosGatewayCaptureAuthorizer} from "../../src/KlerosGatewayCaptureAuthorizer.sol";

/// @dev The live ForeignGateway's getters and Yaru entry point the fork test reads or drives (kleros-v2 d361a298).
interface IArcForeignGateway is IForeignGateway {
    struct OracleSelection {
        uint256[] oracleIDs;
        uint256 threshold;
    }

    function yaru() external view returns (address);

    function disputeIDtoHash(uint256 _disputeID) external view returns (bytes32);

    function disputeHashtoDisputeData(
        bytes32 _disputeHash
    )
        external
        view
        returns (
            uint248 id,
            bool ruled,
            address arbitrable,
            bool relayed,
            IERC20 feeToken,
            uint256 feesForJurors,
            uint256 feesForBridging
        );

    function getDisputeOracles(
        bytes32 _disputeHash
    ) external view returns (OracleSelection memory);

    function oracles(
        uint256 _oracleID
    )
        external
        view
        returns (
            address outboundReporter,
            address outboundAdapter,
            address inboundAdapter,
            bool enabled
        );

    function pendingRefunds(uint256 _disputeID) external view returns (bytes32);

    function governor() external view returns (address);

    function getDefaultOracles() external view returns (OracleSelection memory);

    function setDefaultOracles(uint256[] calldata _oracleIDs, uint256 _threshold) external;

    function arbitrationCost(bytes calldata _extraData, uint256[] calldata _oracleIDs) external view returns (uint256);

    function oracleBridgingCost(uint256 _oracleID) external view returns (uint256);

    function onMessage(
        uint256 _messageId,
        uint256 _sourceChainId,
        address _sender,
        uint256 _threshold,
        address[] calldata _adapters,
        bytes calldata _data
    ) external returns (bytes memory);

    event CrossChainDisputeOutgoing(
        address indexed _foreignArbitrable,
        uint256 indexed _foreignDisputeID,
        uint256 _choices,
        bytes _extraData
    );
    event DisputeRelayed(bytes32 indexed _disputeHash, uint256 indexed _messageId);
}

interface IFiatToken is IERC20 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);

    function decimals() external view returns (uint8);
}

/// @dev Stand-in for Arc's native-coin precompile at 0x1800000000000000000000000000000000000000, which Foundry's
///      EVM does not have. Arc's USDC (ERC-20, 6 decimals) keeps no balances of its own: `balanceOf` reads the
///      native balance (18 decimals), and every transfer calls this precompile's `transfer(from, to, amount)`
///      with the amount in 18 decimals. The stand-in moves the native balances with `vm.deal`, which keeps USDC's
///      ERC-20 view and the native balance one and the same, as on Arc. Any other call reverts, so a USDC path
///      the test does not expect fails loudly instead of passing on a guess.
contract ArcNativeCoinStandIn {
    Vm private constant VM =
        Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    fallback(bytes calldata _data) external payable returns (bytes memory) {
        require(
            bytes4(_data[:4]) == bytes4(keccak256("transfer(address,address,uint256)")),
            "ArcNativeCoinStandIn: unexpected call"
        );
        (address from, address to, uint256 amount) = abi.decode(
            _data[4:],
            (address, address, uint256)
        );
        require(from.balance >= amount, "ArcNativeCoinStandIn: balance");
        VM.deal(from, from.balance - amount);
        VM.deal(to, to.balance + amount);
        return abi.encode(true);
    }
}

/// @notice Runs the operator on an Arc testnet fork against the real AuthCaptureEscrow, ERC-3009 collector, USDC and
///         Veashi ForeignGateway. Skipped unless ARC_RPC_URL is set:
///         ARC_RPC_URL=https://rpc.testnet.arc.io forge test --match-path test/fork/ArcGatewayFork.t.sol -vvv
///         Optional ARC_FORK_BLOCK pins the block. No transaction is sent: everything runs in the local fork.
contract ArcGatewayForkTest is Test {
    // Arc testnet (chain 5042002), read on chain 28-30 Nov 2026.
    AuthCaptureEscrow constant ESCROW =
        AuthCaptureEscrow(0xf96815976523E00e65Be8f34cA5e64b4f41EB19c); // Canonical AuthCaptureEscrow v1.1.
    address constant COLLECTOR = 0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88; // Canonical ERC3009PaymentCollector.
    IFiatToken constant USDC =
        IFiatToken(0x3600000000000000000000000000000000000000); // ERC-20 view of native USDC, 6 decimals.
    IArcForeignGateway constant GATEWAY =
        IArcForeignGateway(0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37); // ForeignGateway, UUPS proxy.
    address constant NATIVE_COIN_PRECOMPILE =
        0x1800000000000000000000000000000000000000;
    uint256 constant ARC_CHAIN_ID = 5042002;
    uint256 constant ARBITRUM_SEPOLIA = 421614;
    address constant HOME_GATEWAY = 0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5;
    // Oracles on the gateway (read on chain 2 Dec 2026): 0 Axelar, 1 CCTP v2, 2 LayerZero (disabled).
    // The default is CCTP v2 since 2 Dec 2026, Axelar before.
    uint256 constant AXELAR_ORACLE = 0;
    uint256 constant CCTP_ORACLE = 1;
    address constant CCTP_REPORTER_ARC = 0x9b9cA362e4083B9B026c5e7bEa08bE7eF98b0ed9;
    address constant CCTP_ADAPTER_ARB = 0xbba523D13159CB5C019e94b0114E8f66094aB0aF;
    address constant CCTP_ADAPTER_ARC = 0x03C865fF4349e302EBb896a2c0619edA329eb551;
    address constant CCTP_TRANSMITTER = 0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275; // MessageTransmitterV2.

    uint256 constant DISPUTE_WINDOW = 10 minutes;
    uint256 constant ARBITRATION_BUFFER = 7 days;
    uint256 constant TEMPLATE_ID = 0; // 0 on purpose: the fork never reaches the home chain. The live operator uses 204.
    uint120 constant AMOUNT = 10_000; // 0.01 USDC, the demo's price.
    uint256 constant USDC_TO_NATIVE = 1e12; // 6 -> 18 decimals.
    uint256 constant RULING_PAYER = 1;
    uint256 constant RULING_MERCHANT = 2;

    bytes32 constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH =
        keccak256(
            "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
        );

    KlerosGatewayCaptureAuthorizer ca;
    bytes extraData;
    uint256 payerPk;
    address payer;
    address merchant;

    function setUp() public {
        string memory rpcUrl = vm.envOr("ARC_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
            return;
        }
        uint256 forkBlock = vm.envOr("ARC_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpcUrl);
        else vm.createSelectFork(rpcUrl, forkBlock);
        assertEq(block.chainid, ARC_CHAIN_ID, "not Arc testnet");

        ArcNativeCoinStandIn standIn = new ArcNativeCoinStandIn();
        vm.etch(NATIVE_COIN_PRECOMPILE, address(standIn).code);
        vm.allowCheatcodes(NATIVE_COIN_PRECOMPILE);

        extraData = abi.encode(8, 3, 1); // Court 8, 3 jurors, classic dispute kit.
        ca = new KlerosGatewayCaptureAuthorizer({
            _escrow: ESCROW,
            _arbitrator: GATEWAY,
            _arbitratorExtraData: extraData,
            _disputeWindow: DISPUTE_WINDOW,
            _arbitrationBuffer: ARBITRATION_BUFFER,
            _refuseToArbitrateCapturesToMerchant: true,
            _governor: address(this),
            _templateId: TEMPLATE_ID,
            _templateUri: ""
        });

        // A fresh payer, funded on the fork only: on Arc the native balance is the USDC balance.
        (payer, payerPk) = makeAddrAndKey("arc-fork-payer");
        merchant = makeAddr("arc-fork-merchant");
        vm.deal(payer, 10 ether);
    }

    // ************************************* //
    // *              Helpers              * //
    // ************************************* //

    function _paymentInfo()
        internal
        view
        returns (AuthCaptureEscrow.PaymentInfo memory)
    {
        return
            AuthCaptureEscrow.PaymentInfo({
                operator: address(ca),
                payer: payer,
                receiver: merchant,
                token: address(USDC),
                maxAmount: AMOUNT,
                preApprovalExpiry: uint48(block.timestamp + 1 hours),
                authorizationExpiry: type(uint48).max, // As our SDK: no expiry.
                refundExpiry: type(uint48).max,
                minFeeBps: 0,
                maxFeeBps: 0,
                feeReceiver: address(0),
                salt: uint256(keccak256("arc fork agreement"))
            });
    }

    /// @dev ERC-3009 signature over the payer-agnostic PaymentInfo hash, against the real USDC's domain.
    function _sign(
        AuthCaptureEscrow.PaymentInfo memory paymentInfo
    ) internal view returns (bytes memory) {
        address originalPayer = paymentInfo.payer;
        paymentInfo.payer = address(0);
        bytes32 nonce = ESCROW.getHash(paymentInfo);
        paymentInfo.payer = originalPayer;

        bytes32 structHash = keccak256(
            abi.encode(
                RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
                paymentInfo.payer,
                COLLECTOR,
                uint256(paymentInfo.maxAmount),
                uint256(0),
                uint256(paymentInfo.preApprovalExpiry),
                nonce
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", USDC.DOMAIN_SEPARATOR(), structHash)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Authorizes the demo payment through the real collector and escrow.
    function _authorize()
        internal
        returns (AuthCaptureEscrow.PaymentInfo memory paymentInfo)
    {
        paymentInfo = _paymentInfo();
        ca.authorize(paymentInfo, AMOUNT, COLLECTOR, _sign(paymentInfo));
    }

    /// @dev Disputes `_amount` as the payer, paying the gateway's real cost, and checks that the gateway created
    ///      the dispute for this operator and relayed it.
    function _dispute(
        bytes32 _paymentHash,
        uint120 _amount
    ) internal returns (uint256 disputeID, bytes32 disputeHash) {
        uint256 cost = GATEWAY.arbitrationCost(extraData);
        vm.prank(payer);
        disputeID = ca.dispute{value: cost}(_paymentHash, _amount, "");

        disputeHash = GATEWAY.disputeIDtoHash(disputeID);
        assertTrue(disputeHash != bytes32(0), "dispute created on the gateway");
        (
            uint248 id,
            bool ruled,
            address arbitrable,
            bool relayed,
            IERC20 feeToken,
            uint256 feesForJurors,
            uint256 feesForBridging
        ) = GATEWAY.disputeHashtoDisputeData(disputeHash);
        assertEq(uint256(id), disputeID);
        assertFalse(ruled);
        assertEq(arbitrable, address(ca), "the operator is the arbitrable");
        assertTrue(relayed, "relayed in the same transaction");
        assertEq(address(feeToken), address(0), "native fee");
        assertEq(feesForJurors + feesForBridging, cost, "the exact cost paid");
        assertEq(ca.disputeToPayment(disputeID), _paymentHash);
    }

    /// @dev Delivers what the home chain sends for a dispute through the gateway's own entry point, as Yaru
    ///      does once the bridge has verified the message: `abi.encode(disputeHash, ruling)` for a ruling,
    ///      `abi.encode(disputeHash)` for a creation failure. Then anyone executes it on the gateway.
    function _deliverAndExecute(
        uint256 _disputeID,
        bytes memory _data
    ) internal {
        bytes32 disputeHash = GATEWAY.disputeIDtoHash(_disputeID);
        IArcForeignGateway.OracleSelection memory selection = GATEWAY
            .getDisputeOracles(disputeHash);
        address[] memory adapters = new address[](
            selection.oracleIDs.length
        );
        for (uint256 i = 0; i < adapters.length; i++) {
            (, , adapters[i], ) = GATEWAY.oracles(selection.oracleIDs[i]);
        }
        vm.prank(GATEWAY.yaru());
        GATEWAY.onMessage(
            0,
            ARBITRUM_SEPOLIA,
            HOME_GATEWAY,
            selection.threshold,
            adapters,
            _data
        );
        GATEWAY.executeRuling(_disputeID);
    }

    function _status(
        bytes32 _paymentHash
    ) internal view returns (KlerosGatewayCaptureAuthorizer.Status status) {
        (status, , , , , , , , ) = ca.payments(_paymentHash);
    }

    function _windowEnd(bytes32 _paymentHash) internal view returns (uint48 end) {
        (, end, , , , , , , ) = ca.payments(_paymentHash);
    }

    // ************************************* //
    // *               Tests               * //
    // ************************************* //

    /// @dev The facts the operator and the deploy script rely on.
    function test_fork_gatewayFacts() public view {
        assertEq(GATEWAY.homeChainID(), ARBITRUM_SEPOLIA);
        assertEq(GATEWAY.homeGateway(), HOME_GATEWAY);
        assertGt(GATEWAY.arbitrationCost(extraData), 0, "court 8 supported");
        assertEq(USDC.decimals(), 6);
        assertGt(address(ESCROW).code.length, 0);
        assertGt(COLLECTOR.code.length, 0);
    }

    /// @dev Authorize through the real collector, then the window passes and the merchant is paid.
    function test_fork_authorizeAndCaptureUnchallenged() public {
        uint256 payerBefore = USDC.balanceOf(payer);
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);

        (, uint120 capturable, ) = ESCROW.paymentState(paymentHash);
        assertEq(capturable, AMOUNT, "locked in the real escrow");
        assertEq(USDC.balanceOf(payer), payerBefore - AMOUNT);
        assertEq(payer.balance, (payerBefore - AMOUNT) * USDC_TO_NATIVE);

        vm.warp(_windowEnd(paymentHash));
        ca.captureIfUnchallenged(paymentHash);
        assertEq(USDC.balanceOf(merchant), AMOUNT, "merchant paid");
    }

    /// @dev Dispute with the real cost (create + relay through the real gateway, Yaho and reporters), then the
    ///      gateway calls `rule` (pranked) and the payment settles for the payer.
    function test_fork_disputeRelayed_thenRuledForPayer() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);
        uint256 nativeBefore = payer.balance;
        uint256 cost = GATEWAY.arbitrationCost(extraData);

        vm.expectEmit(true, false, false, true, address(GATEWAY));
        emit IArcForeignGateway.CrossChainDisputeOutgoing(
            address(ca),
            0, // Not checked: the gateway's next local ID.
            2,
            extraData
        );
        vm.expectEmit(false, false, false, false, address(GATEWAY)); // The event only: hash and message ID are new.
        emit IArcForeignGateway.DisputeRelayed(bytes32(0), 0);
        vm.prank(payer);
        uint256 disputeID = ca.dispute{value: cost}(paymentHash, AMOUNT, "");
        bytes32 disputeHash = GATEWAY.disputeIDtoHash(disputeID);
        (, , address arbitrable, bool relayed, , , ) = GATEWAY
            .disputeHashtoDisputeData(disputeHash);
        assertEq(arbitrable, address(ca), "the operator is the arbitrable");
        assertTrue(relayed, "relayed in the same transaction");
        assertEq(payer.balance, nativeBefore - cost, "paid the exact cost");
        assertEq(
            uint256(_status(paymentHash)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );

        uint256 payerBefore = USDC.balanceOf(payer);
        vm.prank(address(GATEWAY));
        ca.rule(disputeID, RULING_PAYER);

        assertEq(USDC.balanceOf(payer), payerBefore + AMOUNT, "refunded");
        assertEq(
            uint256(_status(paymentHash)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
    }

    /// @dev Partial dispute: the remainder is captured to the merchant through the real escrow at dispute time;
    ///      the gateway (pranked) rules for the merchant, who then has everything.
    function test_fork_partialDispute_thenRuledForMerchant() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);

        (uint256 disputeID, ) = _dispute(paymentHash, 4_000);
        assertEq(USDC.balanceOf(merchant), 6_000, "remainder captured");

        vm.prank(address(GATEWAY));
        ca.rule(disputeID, RULING_MERCHANT);
        assertEq(USDC.balanceOf(merchant), AMOUNT, "merchant paid in full");
        (, uint120 capturable, uint120 refundable) = ESCROW.paymentState(
            paymentHash
        );
        assertEq(capturable, 0);
        assertEq(refundable, AMOUNT);
    }

    /// @dev Partial dispute, then the gateway (pranked) reports the failure: the payment reopens, and the
    ///      capture after the new window takes only what is still in the real escrow.
    function test_fork_partialDispute_failure_thenCapture() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);
        (uint256 disputeID, ) = _dispute(paymentHash, 4_000);

        vm.prank(address(GATEWAY));
        ca.onDisputeCreationFailed(disputeID);
        assertEq(
            uint256(_status(paymentHash)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        assertEq(ca.maxDisputable(paymentHash), 4_000);

        vm.warp(_windowEnd(paymentHash));
        ca.captureIfUnchallenged(paymentHash);
        assertEq(USDC.balanceOf(merchant), AMOUNT, "merchant paid once");
        (, uint120 capturable, ) = ESCROW.paymentState(paymentHash);
        assertEq(capturable, 0);
    }

    /// @dev The whole return leg through the real gateway: the ruling is delivered to `onMessage` (pranking
    ///      Yaru, with the dispute's own adapters and threshold), then `executeRuling` on the gateway calls `rule`.
    function test_fork_rulingThroughGatewayExecuteRuling() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);
        (uint256 disputeID, bytes32 disputeHash) = _dispute(
            paymentHash,
            AMOUNT
        );

        uint256 payerBefore = USDC.balanceOf(payer);
        _deliverAndExecute(disputeID, abi.encode(disputeHash, RULING_PAYER));

        assertEq(USDC.balanceOf(payer), payerBefore + AMOUNT, "refunded");
        assertEq(
            uint256(_status(paymentHash)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
    }

    /// @dev The whole failure path through the real gateway: the failure is delivered to `onMessage`,
    ///      `executeRuling` calls `onDisputeCreationFailed` with no try, and the real `claimRefund` pays the
    ///      juror fees to the payer. Then the payer disputes again.
    function test_fork_failureThroughGateway_refundClaimed_disputeAgain()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);
        (uint256 disputeID, bytes32 disputeHash) = _dispute(
            paymentHash,
            AMOUNT
        );
        (, , , , , uint256 feesForJurors, ) = GATEWAY.disputeHashtoDisputeData(
            disputeHash
        );

        _deliverAndExecute(disputeID, abi.encode(disputeHash));
        assertEq(
            uint256(_status(paymentHash)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        assertEq(GATEWAY.pendingRefunds(disputeID), disputeHash);

        uint256 nativeBefore = payer.balance;
        address stranger = makeAddr("arc-fork-stranger");
        vm.prank(stranger);
        ca.claimRefund(disputeID);
        assertEq(
            payer.balance,
            nativeBefore + feesForJurors,
            "juror fees back to the payer"
        );
        assertEq(GATEWAY.pendingRefunds(disputeID), bytes32(0));

        (uint256 secondID, ) = _dispute(paymentHash, AMOUNT);
        assertGt(secondID, disputeID);
        vm.prank(address(GATEWAY));
        ca.rule(secondID, RULING_MERCHANT);
        assertEq(USDC.balanceOf(merchant), AMOUNT);
    }

    /// @dev Once the gateway's governor sends setDefaultOracles([1], 1), the operator's plain createDispute goes
    ///      over CCTP v2 (oracle 1) with no change to the operator: it pays the lower cost (no Axelar fee), the
    ///      CCTP reporter hands Circle's MessageTransmitterV2 one message for the CCTP adapter on Arbitrum Sepolia,
    ///      and the ruling is accepted from the CCTP adapter on Arc. The switch is pranked in the fork only.
    function test_fork_cctpDefault_disputeRelayedOverCctp_thenRuled() public {
        uint256 defaultCost = GATEWAY.arbitrationCost(extraData);
        bool wasAxelar = _defaultIsAxelar();
        uint256[] memory cctp = new uint256[](1);
        cctp[0] = CCTP_ORACLE;
        (address reporter, address arbAdapter, address arcAdapter, bool enabled) = GATEWAY.oracles(CCTP_ORACLE);
        assertTrue(enabled, "CCTP oracle enabled");
        assertEq(reporter, CCTP_REPORTER_ARC);
        assertEq(arbAdapter, CCTP_ADAPTER_ARB);
        assertEq(arcAdapter, CCTP_ADAPTER_ARC);

        vm.prank(GATEWAY.governor());
        GATEWAY.setDefaultOracles(cctp, 1);

        uint256 cost = GATEWAY.arbitrationCost(extraData);
        assertEq(cost, GATEWAY.arbitrationCost(extraData, cctp), "default cost = CCTP cost");
        if (wasAxelar) {
            assertEq(
                defaultCost - cost,
                GATEWAY.oracleBridgingCost(AXELAR_ORACLE) - GATEWAY.oracleBridgingCost(CCTP_ORACLE),
                "cheaper by the Axelar fee"
            );
        }

        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = ESCROW.getHash(paymentInfo);
        uint256 nativeBefore = payer.balance;
        vm.recordLogs();
        vm.prank(payer);
        uint256 disputeID = ca.dispute{value: cost}(paymentHash, AMOUNT, "");
        assertEq(payer.balance, nativeBefore - cost, "paid the exact cost");

        bytes32 disputeHash = GATEWAY.disputeIDtoHash(disputeID);
        (, , , bool relayed, , , ) = GATEWAY.disputeHashtoDisputeData(disputeHash);
        assertTrue(relayed, "relayed in the same transaction");
        IArcForeignGateway.OracleSelection memory selection = GATEWAY.getDisputeOracles(disputeHash);
        assertEq(selection.oracleIDs.length, 1);
        assertEq(selection.oracleIDs[0], CCTP_ORACLE, "the dispute rides CCTP");
        assertEq(selection.threshold, 1);

        // Exactly one CCTP message, Arc (26) -> Arbitrum Sepolia (3), to the CCTP adapter, relayable by anyone.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 sent;
        bytes memory message;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == CCTP_TRANSMITTER && logs[i].topics[0] == keccak256("MessageSent(bytes)")) {
                sent++;
                message = abi.decode(logs[i].data, (bytes));
            }
        }
        assertEq(sent, 1, "one CCTP message");
        assertEq(uint32(bytes4(_slice(message, 4, 4))), 26, "source domain Arc");
        assertEq(uint32(bytes4(_slice(message, 8, 4))), 3, "destination domain Arbitrum Sepolia");
        assertEq(bytes32(_slice(message, 44, 32)), bytes32(uint256(uint160(CCTP_REPORTER_ARC))), "sender");
        assertEq(bytes32(_slice(message, 76, 32)), bytes32(uint256(uint160(CCTP_ADAPTER_ARB))), "recipient");
        assertEq(bytes32(_slice(message, 108, 32)), bytes32(0), "any relayer may deliver");
        assertEq(uint32(bytes4(_slice(message, 140, 4))), 2000, "finalized only");

        uint256 payerBefore = USDC.balanceOf(payer);
        _deliverAndExecute(disputeID, abi.encode(disputeHash, RULING_PAYER));
        assertEq(USDC.balanceOf(payer), payerBefore + AMOUNT, "refunded");
        assertEq(uint256(_status(paymentHash)), uint256(KlerosGatewayCaptureAuthorizer.Status.Voided));
    }

    function _defaultIsAxelar() internal view returns (bool) {
        IArcForeignGateway.OracleSelection memory d = GATEWAY.getDefaultOracles();
        return d.oracleIDs.length == 1 && d.oracleIDs[0] == AXELAR_ORACLE;
    }

    function _slice(bytes memory _b, uint256 _start, uint256 _len) internal pure returns (bytes memory out) {
        out = new bytes(_len);
        for (uint256 i = 0; i < _len; i++) out[i] = _b[_start + i];
    }
}
