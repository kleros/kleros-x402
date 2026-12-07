// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {AuthCaptureEscrow} from "commerce-payments/src/AuthCaptureEscrow.sol";
import {ERC3009PaymentCollector} from "commerce-payments/src/collectors/ERC3009PaymentCollector.sol";
import {MockERC3009Token} from "commerce-payments/test/mocks/MockERC3009Token.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IArbitrableV2} from "../src/interfaces/IArbitrableV2.sol";
import {IForeignGateway} from "../src/interfaces/IForeignGateway.sol";
import {IKlerosGatewayCaptureAuthorizer} from "../src/interfaces/IKlerosGatewayCaptureAuthorizer.sol";

import {KlerosGatewayCaptureAuthorizer} from "../src/KlerosGatewayCaptureAuthorizer.sol";
import {MockForeignGateway} from "./mocks/MockForeignGateway.sol";

/// @dev Contract payer accepting any signature (ERC-1271) but rejecting native currency: reaches the
///      ArbitrationFeeRefundFailed branch of dispute(), and cannot receive a fee refund.
contract GatewayRejectingPayer {
    function isValidSignature(
        bytes32,
        bytes calldata
    ) external pure returns (bytes4) {
        return 0x1626ba7e; // ERC-1271 magic value.
    }

    function openDispute(
        KlerosGatewayCaptureAuthorizer _ca,
        bytes32 _paymentHash,
        uint120 _amount
    ) external payable returns (uint256) {
        return _ca.dispute{value: msg.value}(_paymentHash, _amount, "");
    }
}

/// @dev Contract payer that re-enters the operator from the arbitration-fee refund hook and swallows
///      the failures, so the outer call proceeds and the state after it can be inspected.
contract GatewayReentrantPayer {
    KlerosGatewayCaptureAuthorizer public ca;
    bytes32 public paymentHash;
    uint256 public failures;

    function isValidSignature(
        bytes32,
        bytes calldata
    ) external pure returns (bytes4) {
        return 0x1626ba7e; // ERC-1271 magic value.
    }

    function openDispute(
        KlerosGatewayCaptureAuthorizer _ca,
        bytes32 _paymentHash,
        uint120 _amount
    ) external payable returns (uint256) {
        ca = _ca;
        paymentHash = _paymentHash;
        return _ca.dispute{value: msg.value}(_paymentHash, _amount, "");
    }

    receive() external payable {
        try ca.dispute(paymentHash, 1, "") {} catch {
            failures++;
        }
        try ca.payerAccept(paymentHash) {} catch {
            failures++;
        }
        try ca.captureIfUnchallenged(paymentHash) {} catch {
            failures++;
        }
        try ca.executeRuling(paymentHash) {} catch {
            failures++;
        }
    }
}

contract KlerosGatewayCaptureAuthorizerTest is Test {
    uint256 constant DISPUTE_WINDOW = 3 days;
    uint256 constant ARBITRATION_BUFFER = 7 days;
    uint256 constant JUROR_FEES = 0.025 ether;
    uint256 constant BRIDGING_FEE = 0.005 ether;
    uint256 constant ARBITRATION_COST = JUROR_FEES + BRIDGING_FEE;
    uint120 constant AMOUNT = 100e6;
    uint256 constant PAYER_BALANCE = 1_000e6;
    uint256 constant RULING_REFUSED = 0;
    uint256 constant RULING_PAYER = 1;
    uint256 constant RULING_MERCHANT = 2;
    uint256 constant RULING_OPTIONS = 2;
    uint256 constant TEMPLATE_ID = 42;
    string constant TEMPLATE_URI = "";
    string constant AGREEMENT_URI =
        "/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/agreement.json";

    bytes32 constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH =
        keccak256(
            "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
        );

    AuthCaptureEscrow escrow;
    MockERC3009Token token;
    ERC3009PaymentCollector collector;
    MockForeignGateway gateway;
    KlerosGatewayCaptureAuthorizer ca;
    bytes extraData; // Court 8, 3 jurors, classic dispute kit, as on Arc.

    uint256 payerPk = 0xA11CE;
    address payer;
    address merchant;
    address governor;
    address stranger;

    function setUp() public {
        escrow = new AuthCaptureEscrow();
        token = new MockERC3009Token("Mock USDC", "mUSDC", 6);
        // Multicall3 is only reached for ERC-6492 wrapped signatures; plain EOA sigs never touch it.
        collector = new ERC3009PaymentCollector(
            address(escrow),
            0xcA11bde05977b3631167028862bE2a173976CA11
        );
        gateway = new MockForeignGateway(JUROR_FEES, BRIDGING_FEE);
        extraData = abi.encode(8, 3, 1);
        governor = makeAddr("governor");
        ca = _deploy(true);

        payer = vm.addr(payerPk);
        vm.label(payer, "payer");
        merchant = makeAddr("merchant");
        stranger = makeAddr("stranger");

        token.mint(payer, PAYER_BALANCE);
    }

    // ************************************* //
    // *              Helpers              * //
    // ************************************* //

    function _deploy(
        bool _refuseToArbitrateCapturesToMerchant
    ) internal returns (KlerosGatewayCaptureAuthorizer) {
        return
            new KlerosGatewayCaptureAuthorizer({
                _escrow: escrow,
                _arbitrator: gateway,
                _arbitratorExtraData: extraData,
                _disputeWindow: DISPUTE_WINDOW,
                _arbitrationBuffer: ARBITRATION_BUFFER,
                _refuseToArbitrateCapturesToMerchant: _refuseToArbitrateCapturesToMerchant,
                _governor: governor,
                _templateId: TEMPLATE_ID,
                _templateUri: TEMPLATE_URI
            });
    }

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
                token: address(token),
                maxAmount: AMOUNT,
                preApprovalExpiry: uint48(block.timestamp + 1 hours),
                authorizationExpiry: uint48(
                    block.timestamp +
                        DISPUTE_WINDOW +
                        ARBITRATION_BUFFER +
                        1 days
                ),
                refundExpiry: uint48(
                    block.timestamp +
                        DISPUTE_WINDOW +
                        ARBITRATION_BUFFER +
                        1 days
                ),
                minFeeBps: 0,
                maxFeeBps: 0,
                feeReceiver: address(0),
                salt: 1
            });
    }

    /// @dev ERC-3009 signature over the payer-agnostic PaymentInfo hash, as the collector expects.
    function _sign(
        AuthCaptureEscrow.PaymentInfo memory paymentInfo
    ) internal view returns (bytes memory) {
        address originalPayer = paymentInfo.payer;
        paymentInfo.payer = address(0);
        bytes32 nonce = escrow.getHash(paymentInfo);
        paymentInfo.payer = originalPayer;

        bytes32 structHash = keccak256(
            abi.encode(
                RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
                paymentInfo.payer,
                address(collector),
                uint256(paymentInfo.maxAmount),
                uint256(0),
                uint256(paymentInfo.preApprovalExpiry),
                nonce
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _authorize()
        internal
        returns (AuthCaptureEscrow.PaymentInfo memory paymentInfo)
    {
        paymentInfo = _paymentInfo();
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
    }

    /// @dev Opens a dispute as the payer, funding the exact arbitration cost.
    function _dispute(
        AuthCaptureEscrow.PaymentInfo memory paymentInfo,
        uint120 disputedAmount
    ) internal returns (uint256 disputeID) {
        bytes32 paymentHash = _hash(paymentInfo);
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        disputeID = ca.dispute{value: ARBITRATION_COST}(
            paymentHash,
            disputedAmount,
            AGREEMENT_URI
        );
    }

    /// @dev The escrow's key for a payment. Fetch it on its own line before any `vm.prank` or
    ///      `vm.expectRevert`: those attach to the next external call, and this is one.
    function _hash(
        AuthCaptureEscrow.PaymentInfo memory paymentInfo
    ) internal view returns (bytes32) {
        return escrow.getHash(paymentInfo);
    }

    function _status(
        AuthCaptureEscrow.PaymentInfo memory paymentInfo
    ) internal view returns (KlerosGatewayCaptureAuthorizer.Status status) {
        (status, , , , , , , , ) = ca.payments(escrow.getHash(paymentInfo));
    }

    /// @dev The `payments` getter, `KlerosCaptureAuthorizer`'s eight fields in order plus `capturedAmount` last. Decoded as one
    ///      struct (a leading offset word turns the getter's tuple into one dynamic value) to stay off the stack.
    function _payment(
        bytes32 paymentHash
    ) internal view returns (KlerosGatewayCaptureAuthorizer.Payment memory) {
        (bool success, bytes memory data) = address(ca).staticcall(
            abi.encodeCall(ca.payments, (paymentHash))
        );
        require(success, "payments getter failed");
        return
            abi.decode(
                bytes.concat(abi.encode(uint256(32)), data),
                (KlerosGatewayCaptureAuthorizer.Payment)
            );
    }

    /// @dev Checks the operator's accounting against the escrow's own: the escrow has captured exactly
    ///      `capturedAmount`, and still holds `authorizedAmount - capturedAmount`, concession included, until the
    ///      payment is settled, then nothing.
    function _assertEscrowAccounting(
        AuthCaptureEscrow.PaymentInfo memory paymentInfo
    ) internal view {
        bytes32 paymentHash = escrow.getHash(paymentInfo);
        KlerosGatewayCaptureAuthorizer.Payment memory payment = _payment(
            paymentHash
        );
        (, uint120 capturable, uint120 refundable) = escrow.paymentState(
            paymentHash
        );
        assertEq(
            refundable,
            payment.capturedAmount,
            "the escrow's captures should add up to capturedAmount"
        );
        if (
            payment.status == KlerosGatewayCaptureAuthorizer.Status.Authorized ||
            payment.status == KlerosGatewayCaptureAuthorizer.Status.Disputed ||
            payment.status == KlerosGatewayCaptureAuthorizer.Status.Resolved
        ) {
            assertEq(
                capturable,
                payment.authorizedAmount - payment.capturedAmount,
                "the escrow should hold everything not captured yet"
            );
            assertLe(
                payment.lockedRefundAmount,
                capturable,
                "the concession should still be in escrow"
            );
        } else {
            assertEq(
                capturable,
                0,
                "a settled payment should leave nothing in escrow"
            );
        }
    }

    // ************************************* //
    // *            constructor            * //
    // ************************************* //

    /// @dev The template is registered on the home chain, so the constructor only stores its ID and URI.
    function test_constructor_setsGatewayAndGovernance() public view {
        assertEq(address(ca.escrow()), address(escrow));
        assertEq(address(ca.arbitrator()), address(gateway));
        assertEq(ca.arbitratorExtraData(), extraData);
        assertEq(ca.disputeWindow(), DISPUTE_WINDOW);
        assertEq(ca.arbitrationBuffer(), ARBITRATION_BUFFER);
        assertTrue(ca.refuseToArbitrateCapturesToMerchant());
        assertEq(ca.governor(), governor);
        assertEq(ca.templateId(), TEMPLATE_ID);
        assertEq(ca.templateUri(), TEMPLATE_URI);
    }

    /// @dev The repo builds without the optimizer; the contract must stay deployable (EIP-170, 24 KiB).
    function test_constructor_codeSizeUnderLimit() public view {
        assertLe(address(ca).code.length, 24_576);
    }

    function test_constructor_revert_invalidDisputeWindow() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.InvalidDisputeWindow.selector,
                0
            )
        );
        new KlerosGatewayCaptureAuthorizer({
            _escrow: escrow,
            _arbitrator: gateway,
            _arbitratorExtraData: extraData,
            _disputeWindow: 0,
            _arbitrationBuffer: ARBITRATION_BUFFER,
            _refuseToArbitrateCapturesToMerchant: true,
            _governor: governor,
            _templateId: TEMPLATE_ID,
            _templateUri: TEMPLATE_URI
        });
    }

    function test_constructor_revert_templateUriTooLong() public {
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.TemplateUriTooLong.selector
        );
        new KlerosGatewayCaptureAuthorizer({
            _escrow: escrow,
            _arbitrator: gateway,
            _arbitratorExtraData: extraData,
            _disputeWindow: DISPUTE_WINDOW,
            _arbitrationBuffer: ARBITRATION_BUFFER,
            _refuseToArbitrateCapturesToMerchant: true,
            _governor: governor,
            _templateId: TEMPLATE_ID,
            _templateUri: string(new bytes(1025))
        });
    }

    /// @dev The live ForeignGateway reverts `ExtraDataTooLong` in `createDispute` past 1024 bytes: an operator with
    ///      longer extra data could never open a dispute, so it is not deployed.
    function test_constructor_revert_extraDataTooLong() public {
        bytes memory tooLong = bytes.concat(extraData, new bytes(1025 - extraData.length));
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.ExtraDataTooLong.selector
        );
        new KlerosGatewayCaptureAuthorizer({
            _escrow: escrow,
            _arbitrator: gateway,
            _arbitratorExtraData: tooLong,
            _disputeWindow: DISPUTE_WINDOW,
            _arbitrationBuffer: ARBITRATION_BUFFER,
            _refuseToArbitrateCapturesToMerchant: true,
            _governor: governor,
            _templateId: TEMPLATE_ID,
            _templateUri: TEMPLATE_URI
        });
    }

    /// @dev 1024 bytes is the gateway's limit, and accepted: a dispute opens and relays with them.
    function test_constructor_acceptsExtraDataAtLimit() public {
        extraData = bytes.concat(extraData, new bytes(1024 - extraData.length));
        ca = _deploy(true);
        assertEq(ca.arbitratorExtraData().length, 1024);
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        (, , bytes memory disputeExtraData, bool relayed, , , , , ) = gateway.disputes(disputeID);
        assertEq(disputeExtraData, extraData);
        assertTrue(relayed);
    }

    /// @dev A zero governor could never set the template, still the placeholder at deploy, nor the window.
    function test_constructor_revert_zeroGovernor() public {
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.InvalidGovernor.selector
        );
        new KlerosGatewayCaptureAuthorizer({
            _escrow: escrow,
            _arbitrator: gateway,
            _arbitratorExtraData: extraData,
            _disputeWindow: DISPUTE_WINDOW,
            _arbitrationBuffer: ARBITRATION_BUFFER,
            _refuseToArbitrateCapturesToMerchant: true,
            _governor: address(0),
            _templateId: 0,
            _templateUri: ""
        });
    }

    // ************************************* //
    // *            authorize              * //
    // ************************************* //

    /// @dev An authorizationExpiry of exactly disputeWindow + arbitrationBuffer must be accepted.
    function test_authorize_acceptsExactFitExpiry() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.authorizationExpiry = uint48(
            block.timestamp + DISPUTE_WINDOW + ARBITRATION_BUFFER
        );

        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
    }

    /// @dev The contract must account with the actually-authorized amount, not the payment's maxAmount cap.
    function test_authorize_partialAmount_accountsWithAuthorizedAmount()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        uint120 authorizedAmount = 60e6;
        ca.authorize(
            paymentInfo,
            authorizedAmount,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - authorizedAmount,
            "only the authorized amount should be escrowed"
        );
        assertEq(
            ca.maxDisputable(paymentHash),
            authorizedAmount,
            "accounting should track the authorized amount"
        );

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);
        assertEq(
            token.balanceOf(merchant),
            authorizedAmount,
            "capture should pay exactly the authorized amount"
        );
    }

    /// @dev The struct is stored at authorization so every later call, and any keeper, needs only the hash.
    function test_authorize_storesPaymentInfo() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        AuthCaptureEscrow.PaymentInfo memory stored = ca.getPaymentInfo(
            paymentHash
        );
        assertEq(
            keccak256(abi.encode(stored)),
            keccak256(abi.encode(paymentInfo)),
            "stored PaymentInfo should match"
        );
        assertEq(
            escrow.getHash(stored),
            paymentHash,
            "stored PaymentInfo should re-hash to the same key"
        );
    }

    function test_authorize_revert_operatorMismatch() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.operator = makeAddr("someoneElse");

        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.OperatorMismatch.selector
        );
        ca.authorize(paymentInfo, AMOUNT, address(collector), "");
    }

    function test_authorize_revert_authorizationWindowTooShort() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.authorizationExpiry = uint48(
            block.timestamp + DISPUTE_WINDOW + ARBITRATION_BUFFER - 1
        );

        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.AuthorizationWindowTooShort.selector
        );
        ca.authorize(paymentInfo, AMOUNT, address(collector), "");
    }

    function test_authorize_revert_alreadyAuthorized() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        // Precomputed: _sign makes external calls, which would disarm vm.expectRevert.
        bytes memory signature = _sign(paymentInfo);

        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.None,
                KlerosGatewayCaptureAuthorizer.Status.Authorized
            )
        );
        ca.authorize(paymentInfo, AMOUNT, address(collector), signature);
    }

    /// @dev The keeper takes the hash and the window end from this event, and a page lists one wallet's
    ///      payments by the indexed payer and receiver: assert every topic and field.
    function test_authorize_emitsPaymentAuthorized() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        bytes32 paymentHash = _hash(paymentInfo);
        bytes memory signature = _sign(paymentInfo);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.PaymentAuthorized(
            paymentHash,
            payer,
            merchant,
            AMOUNT,
            uint48(block.timestamp + DISPUTE_WINDOW)
        );
        ca.authorize(paymentInfo, AMOUNT, address(collector), signature);
    }

    // ************************************* //
    // *      captureIfUnchallenged        * //
    // ************************************* //

    function test_happyPath_captureIfUnchallenged() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT,
            "funds not pulled into escrow"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant not paid");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        assertEq(_payment(paymentHash).capturedAmount, AMOUNT);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The dispute window is [authorize, end): capture must succeed exactly at the end.
    function test_captureIfUnchallenged_exactlyAtWindowEnd() public {
        uint256 windowEnd = block.timestamp + DISPUTE_WINDOW;
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(windowEnd);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant not paid");
    }

    /// @dev With a non-zero fee and no configured feeReceiver, the fee defaults to the merchant.
    function test_captureIfUnchallenged_feeDefaultsToMerchant() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(merchant),
            AMOUNT,
            "fee should default to the merchant"
        );
    }

    function test_captureIfUnchallenged_feePaidToFeeReceiver() public {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        paymentInfo.feeReceiver = feeRecipient;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(feeRecipient),
            1e6,
            "fee receiver should get 1%"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - 1e6,
            "merchant should get the rest"
        );
    }

    /// @dev Pins the always-capture-at-minFeeBps policy against an asymmetric fee range.
    function test_captureIfUnchallenged_asymmetricFeeRange_usesMinFeeBps()
        public
    {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 500;
        paymentInfo.feeReceiver = feeRecipient;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(feeRecipient),
            1e6,
            "fee should be exactly minFeeBps"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - 1e6,
            "merchant should get the rest"
        );
    }

    /// @dev With a concession recorded, the fee applies only to the unlocked share captured to the
    ///      merchant; the concession is voided back to the payer fee-free.
    function test_captureIfUnchallenged_feeAppliesOnlyToUnlockedShare() public {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        paymentInfo.feeReceiver = feeRecipient;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 40e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(feeRecipient),
            0.6e6,
            "fee should be 1% of the unlocked share only"
        );
        assertEq(
            token.balanceOf(merchant),
            60e6 - 0.6e6,
            "merchant should get the unlocked share minus fee"
        );
        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + conceded,
            "concession should return fee-free"
        );
    }

    /// @dev v1.1 escrow: the submitted fee is an absolute amount, minFeeBps applied to the captured
    ///      amount and rounded down, so a 1% fee on an odd amount must not revert on the escrow's range check.
    function test_captureIfUnchallenged_feeAmountRoundsDown() public {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        paymentInfo.feeReceiver = feeRecipient;
        uint120 oddAmount = 12_345;
        ca.authorize(
            paymentInfo,
            oddAmount,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(feeRecipient),
            123,
            "fee should be 1% rounded down"
        );
        assertEq(
            token.balanceOf(merchant),
            oddAmount - 123,
            "merchant should get the rest"
        );
    }

    function test_captureIfUnchallenged_revert_windowStillOpen() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(block.timestamp + DISPUTE_WINDOW - 1);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.DisputeWindowOpen.selector
        );
        ca.captureIfUnchallenged(paymentHash);
    }

    function test_captureIfUnchallenged_revert_notAuthorized() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Authorized,
                KlerosGatewayCaptureAuthorizer.Status.None
            )
        );
        ca.captureIfUnchallenged(paymentHash);
    }

    /// @dev The event carries the merchant's share, net of any concession.
    function test_captureIfUnchallenged_emitsCapturedUnchallenged() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 conceded = 40e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);
        vm.warp(block.timestamp + DISPUTE_WINDOW);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.CapturedUnchallenged(
            paymentHash,
            AMOUNT - conceded
        );
        ca.captureIfUnchallenged(paymentHash);
    }

    // ************************************* //
    // *           payerAccept             * //
    // ************************************* //

    function test_payerAccept_capturesInsideWindow() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(payer);
        ca.payerAccept(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant not paid");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );

        // Accepting waives the right to dispute.
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Authorized,
                KlerosGatewayCaptureAuthorizer.Status.Captured
            )
        );
        ca.dispute{value: ARBITRATION_COST}(paymentHash, AMOUNT, AGREEMENT_URI);
    }

    function test_payerAccept_paysOutConcession() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 conceded = 40e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        vm.prank(payer);
        ca.payerAccept(paymentHash);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + conceded,
            "payer should get the concession"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - conceded,
            "merchant should keep the remainder"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev No time check: after the window anyone can capture anyway, so the payer may as well.
    function test_payerAccept_worksAfterWindow() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);

        vm.prank(payer);
        ca.payerAccept(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant not paid");
    }

    function test_payerAccept_emitsPayerAccepted() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 conceded = 40e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        vm.prank(payer);
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.PayerAccepted(
            paymentHash,
            AMOUNT - conceded
        );
        ca.payerAccept(paymentHash);
    }

    function test_payerAccept_revert_payerOnly() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(merchant);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.PayerOnly.selector);
        ca.payerAccept(paymentHash);
    }

    function test_payerAccept_revert_unknownPayment() public {
        vm.prank(payer);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.PayerOnly.selector);
        ca.payerAccept(keccak256("unknown"));
    }

    function test_payerAccept_revert_notAuthorized() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        _dispute(paymentInfo, AMOUNT);

        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Authorized,
                KlerosGatewayCaptureAuthorizer.Status.Disputed
            )
        );
        ca.payerAccept(paymentHash);
    }

    // ************************************* //
    // *             dispute               * //
    // ************************************* //

    function test_dispute_fullRefund_payerWins() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );

        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE,
            "payer not fully refunded"
        );
        assertEq(token.balanceOf(merchant), 0, "merchant should get nothing");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev A partial dispute concedes the remainder (captured to the merchant at dispute time):
    ///      on a payer win only the disputed amount is voided back.
    function test_dispute_partialRefund_payerWins() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);

        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + disputedAmount,
            "payer should recover the disputed amount"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "merchant should keep the conceded remainder"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    function test_dispute_merchantWins() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        uint256 disputeID = _dispute(paymentInfo, 30e6);

        gateway.giveRuling(disputeID, RULING_MERCHANT);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT,
            "payer should recover nothing"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT,
            "merchant should capture everything"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    function test_dispute_refundsOverpayment() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        ca.dispute{value: ARBITRATION_COST + 0.5 ether}(
            paymentHash,
            AMOUNT,
            AGREEMENT_URI
        );

        assertEq(
            payer.balance,
            1 ether - ARBITRATION_COST,
            "overpayment should be refunded"
        );
        assertEq(
            address(gateway).balance,
            ARBITRATION_COST,
            "the gateway should get exactly the cost"
        );
        assertEq(address(ca).balance, 0, "authorizer should hold no ETH");
    }

    /// @dev The undisputed remainder is captured to the merchant the moment the dispute opens —
    ///      no ruling can award it elsewhere, so it does not wait for the arbitration.
    function test_dispute_capturesRemainderImmediately() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);

        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "remainder should be captured at dispute time"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
        assertEq(
            _payment(_hash(paymentInfo)).capturedAmount,
            AMOUNT - disputedAmount,
            "the remainder should be counted as captured"
        );
        _assertEscrowAccounting(paymentInfo);

        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + disputedAmount,
            "payer should recover the disputed amount"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "the ruling should not move the remainder again"
        );
    }

    /// @dev A full-amount dispute has no remainder: nothing is captured when it opens.
    function test_dispute_fullClaim_capturesNothingImmediately() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        _dispute(paymentInfo, AMOUNT);

        assertEq(
            token.balanceOf(merchant),
            0,
            "nothing should be captured for a full-amount dispute"
        );
        assertEq(_payment(_hash(paymentInfo)).capturedAmount, 0);
    }

    /// @dev With a concession in place, only the truly undisputed part is captured early;
    ///      the locked refund stays in escrow for the payer.
    function test_dispute_remainderCaptureRespectsConcession() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 20e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        uint120 disputedAmount = 30e6;
        _dispute(paymentInfo, disputedAmount);

        assertEq(
            token.balanceOf(merchant),
            AMOUNT - conceded - disputedAmount,
            "only the remainder should be captured"
        );
        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT,
            "locked refund must stay in escrow until settlement"
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The remainder capture takes the payment's fee like any other capture.
    function test_dispute_remainderCaptureAppliesFee() public {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        paymentInfo.feeReceiver = feeRecipient;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );

        _dispute(paymentInfo, 40e6);

        assertEq(
            token.balanceOf(feeRecipient),
            0.6e6,
            "fee should be 1% of the captured remainder"
        );
        assertEq(
            token.balanceOf(merchant),
            60e6 - 0.6e6,
            "merchant should get the remainder minus fee"
        );
    }

    function test_dispute_forwardsArbitrationFee() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        _dispute(paymentInfo, AMOUNT);

        assertEq(
            address(gateway).balance,
            ARBITRATION_COST,
            "arbitration fee should reach the gateway"
        );
        assertEq(address(ca).balance, 0, "authorizer should hold no ETH");
    }

    /// @dev A dispute sent with an oversized claim and excess ETH, after a lock is already in place,
    ///      must succeed: the claim is clamped and the overpayment refunded. This is the state a
    ///      payer lands in when the merchant's lock front-runs their dispute.
    function test_dispute_clampAndOverpaymentRefund_withConcession() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 30e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        ca.dispute{value: ARBITRATION_COST + 0.5 ether}(
            paymentHash,
            AMOUNT,
            AGREEMENT_URI
        );

        assertEq(
            _payment(paymentHash).disputedAmount,
            AMOUNT - conceded,
            "claim should be clamped to the disputable amount"
        );
        assertEq(
            payer.balance,
            1 ether - ARBITRATION_COST,
            "overpayment should be refunded"
        );
        assertEq(address(ca).balance, 0, "authorizer should hold no ETH");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
    }

    /// @dev The IArbitrableV2 events are the contract's link to the Kleros Court: pin them. The dispute ID is the
    ///      gateway's local one, which doubles as the external ID, and the template is the contract's.
    function test_dispute_emitsDisputeEvents() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.DisputeOpened(
            paymentHash,
            1,
            AMOUNT
        );
        vm.expectEmit(true, true, true, true, address(ca));
        emit IArbitrableV2.DisputeRequest(
            gateway,
            1,
            1,
            TEMPLATE_ID,
            TEMPLATE_URI
        );
        ca.dispute{value: ARBITRATION_COST}(paymentHash, AMOUNT, AGREEMENT_URI);
    }

    function test_dispute_revert_payerOnly() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.expectRevert(KlerosGatewayCaptureAuthorizer.PayerOnly.selector);
        ca.dispute(paymentHash, AMOUNT, AGREEMENT_URI);
    }

    /// @dev The dispute window is [authorize, end): disputing exactly at the end must fail.
    function test_dispute_revert_windowClosed() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.warp(block.timestamp + DISPUTE_WINDOW);
        vm.prank(payer);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.DisputeWindowClosed.selector
        );
        ca.dispute(paymentHash, AMOUNT, AGREEMENT_URI);
    }

    function test_dispute_revert_zeroDisputedAmount() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.InvalidAmount.selector,
                0,
                AMOUNT
            )
        );
        ca.dispute(paymentHash, 0, AGREEMENT_URI);
    }

    /// @dev Claims above the authorized amount are clamped, not rejected: a too-large claim
    ///      must never cost the payer their dispute.
    function test_dispute_clampsDisputedAmountAboveMax() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        ca.dispute{value: ARBITRATION_COST}(
            paymentHash,
            AMOUNT + 1,
            AGREEMENT_URI
        );

        assertEq(
            _payment(paymentHash).disputedAmount,
            AMOUNT,
            "claim should be clamped to the authorized amount"
        );
    }

    /// @dev The front-run defense: a concession raise can never invalidate a payer's in-flight
    ///      dispute. Disputing the full amount after a concession clamps to the disputable
    ///      remainder, and the payer still recovers everything on a win.
    function test_dispute_fullClaimAfterConcession_clampsAndRecoversAll()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 30e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        assertEq(
            _payment(paymentHash).disputedAmount,
            AMOUNT - conceded,
            "claim should be clamped to the disputable amount"
        );

        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE,
            "payer should recover everything"
        );
        assertEq(token.balanceOf(merchant), 0, "merchant should get nothing");
    }

    function test_dispute_revert_insufficientFee() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer
                    .InsufficientArbitrationFee
                    .selector,
                ARBITRATION_COST - 1,
                ARBITRATION_COST
            )
        );
        ca.dispute{value: ARBITRATION_COST - 1}(
            paymentHash,
            AMOUNT,
            AGREEMENT_URI
        );
    }

    function test_dispute_revert_alreadyDisputed() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        _dispute(paymentInfo, AMOUNT);

        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Authorized,
                KlerosGatewayCaptureAuthorizer.Status.Disputed
            )
        );
        ca.dispute(paymentHash, AMOUNT, AGREEMENT_URI);
    }

    /// @dev A hash nobody authorized has no stored payer, so nobody can dispute it.
    function test_dispute_revert_unknownPayment() public {
        vm.prank(payer);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.PayerOnly.selector);
        ca.dispute(keccak256("unknown"), AMOUNT, AGREEMENT_URI);
    }

    function test_dispute_revert_refundTransferFailed() public {
        GatewayRejectingPayer rejectingPayer = new GatewayRejectingPayer();
        token.mint(address(rejectingPayer), AMOUNT);

        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.payer = address(rejectingPayer);
        // The mock token accepts ERC-1271 signatures and GatewayRejectingPayer approves anything.
        ca.authorize(paymentInfo, AMOUNT, address(collector), "");
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(address(this), 1 ether);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.ArbitrationFeeRefundFailed.selector
        );
        rejectingPayer.openDispute{value: ARBITRATION_COST + 0.1 ether}(
            ca,
            paymentHash,
            AMOUNT
        );
    }

    function test_dispute_storesAgreementURI() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        _dispute(paymentInfo, AMOUNT);

        assertEq(_payment(paymentHash).agreementURI, AGREEMENT_URI);
    }

    /// @dev A payer without our SDK may have nothing to pin: the dispute still opens, the jurors then
    ///      rely on the template only.
    function test_dispute_acceptsEmptyAgreementURI() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        uint256 disputeID = ca.dispute{value: ARBITRATION_COST}(
            paymentHash,
            AMOUNT,
            ""
        );

        assertEq(ca.getCaseData(disputeID).agreementURI, "");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
    }

    /// @dev The fee refund is the only external call to an untrusted address. State is final before it,
    ///      so a payer re-entering from the refund hook can neither open a second dispute nor settle.
    function test_dispute_reentrancyFromFeeRefundIsHarmless() public {
        GatewayReentrantPayer reentrantPayer = new GatewayReentrantPayer();
        token.mint(address(reentrantPayer), AMOUNT);

        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.payer = address(reentrantPayer);
        ca.authorize(paymentInfo, AMOUNT, address(collector), "");
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(address(this), 1 ether);
        uint256 disputeID = reentrantPayer.openDispute{
            value: ARBITRATION_COST + 0.1 ether
        }(ca, paymentHash, AMOUNT);

        assertEq(reentrantPayer.failures(), 4, "every re-entry must revert");
        assertEq(
            address(reentrantPayer).balance,
            0.1 ether,
            "the overpayment must be refunded exactly once"
        );
        assertEq(disputeID, 1);
        assertEq(gateway.nextDisputeID(), 2, "exactly one dispute created");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
        assertEq(ca.getCaseData(disputeID).paymentHash, paymentHash);
    }

    // ************************************* //
    // *     dispute: create and relay     * //
    // ************************************* //

    /// @dev One transaction creates the dispute on the gateway with the fee and relays it to the home chain with
    ///      the same choices and extra data, the local ID as external ID, and the contract's template.
    function test_dispute_createsAndRelaysInOneTransaction() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(payer, 1 ether);
        vm.expectCall(
            address(gateway),
            ARBITRATION_COST,
            abi.encodeWithSignature(
                "createDispute(uint256,bytes)",
                RULING_OPTIONS,
                extraData
            )
        );
        vm.expectCall(
            address(gateway),
            abi.encodeCall(
                IForeignGateway.relayDispute,
                (1, RULING_OPTIONS, extraData, 1, TEMPLATE_ID, TEMPLATE_URI)
            )
        );
        vm.expectEmit(true, true, true, true, address(gateway));
        emit MockForeignGateway.CrossChainDisputeOutgoing(
            address(ca),
            1,
            RULING_OPTIONS,
            extraData
        );
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.DisputeOpened(
            paymentHash,
            1,
            AMOUNT
        );
        vm.expectEmit(true, true, true, true, address(gateway));
        emit MockForeignGateway.DisputeRelayed(1, 1);
        vm.prank(payer);
        uint256 disputeID = ca.dispute{value: ARBITRATION_COST}(
            paymentHash,
            AMOUNT,
            AGREEMENT_URI
        );

        (
            address arbitrable,
            uint256 choices,
            bytes memory disputeExtraData,
            bool relayed,
            ,
            ,
            ,
            ,
            uint256 feesForJurors
        ) = gateway.disputes(disputeID);
        assertEq(arbitrable, address(ca), "the operator is the arbitrable");
        assertEq(choices, RULING_OPTIONS);
        assertEq(disputeExtraData, extraData);
        assertTrue(relayed, "the dispute should be relayed in the same call");
        assertEq(feesForJurors, JUROR_FEES);

        MockForeignGateway.Relay memory relay = gateway.getRelay(disputeID);
        assertEq(relay.externalDisputeID, disputeID, "external ID = local ID");
        assertEq(relay.templateId, TEMPLATE_ID);
        assertEq(relay.templateUri, TEMPLATE_URI);
        assertEq(ca.disputeToPayment(disputeID), paymentHash);
        assertEq(_payment(paymentHash).disputeID, disputeID);
    }

    /// @dev Create and relay are one transaction: if the relay fails, nothing happened, the fee included.
    function test_dispute_revert_relayFails_nothingChanges() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.mockCallRevert(
            address(gateway),
            abi.encodeWithSelector(IForeignGateway.relayDispute.selector),
            "relay down"
        );
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        vm.expectRevert("relay down");
        ca.dispute{value: ARBITRATION_COST}(paymentHash, 30e6, AGREEMENT_URI);

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        assertEq(payer.balance, 1 ether, "the fee should stay with the payer");
        assertEq(token.balanceOf(merchant), 0, "no remainder captured");
        assertEq(gateway.nextDisputeID(), 1, "no dispute left on the gateway");
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The cost is read from the gateway at dispute time, so a fee change applies at once; any excess is
    ///      returned to the payer and the gateway gets exactly its cost.
    function test_dispute_paysCurrentGatewayCost_returnsExcess() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        gateway.setFees(0.04 ether, 0.01 ether);

        vm.deal(payer, 1 ether);
        vm.prank(payer);
        ca.dispute{value: 0.2 ether}(paymentHash, AMOUNT, AGREEMENT_URI);

        assertEq(payer.balance, 1 ether - 0.05 ether, "excess returned");
        assertEq(address(gateway).balance, 0.05 ether);
        assertEq(address(ca).balance, 0, "authorizer should hold no ETH");
    }

    // ************************************* //
    // *               rule                * //
    // ************************************* //

    function test_rule_emitsRuling() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IArbitrableV2.Ruling(gateway, disputeID, RULING_PAYER);
        gateway.giveRuling(disputeID, RULING_PAYER);
    }

    function test_rule_revert_arbitratorOnly() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ArbitratorOnly.selector);
        ca.rule(disputeID, RULING_PAYER);

        vm.prank(payer);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ArbitratorOnly.selector);
        ca.rule(disputeID, RULING_PAYER);

        vm.prank(governor);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ArbitratorOnly.selector);
        ca.rule(disputeID, RULING_PAYER);
    }

    /// @dev The common case settles inside the gateway's transaction: no second call needed, and the
    ///      permissionless fallback then has nothing left to do.
    function test_rule_settlesInSameTransaction() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.RulingExecuted(
            paymentHash,
            RULING_PAYER
        );
        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE,
            "payer should be refunded in the ruling transaction"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Resolved,
                KlerosGatewayCaptureAuthorizer.Status.Voided
            )
        );
        ca.executeRuling(paymentHash);
    }

    /// @dev When settlement cannot go through in the ruling transaction, here because the authorization
    ///      expired and the escrow refuses the capture, the ruling is still recorded, the gateway's
    ///      transaction still succeeds, and the payment is left for the permissionless fallback.
    function test_rule_defersSettlementWhenItFails() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.warp(paymentInfo.authorizationExpiry);
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.SettlementDeferred(
            paymentHash,
            RULING_MERCHANT
        );
        gateway.giveRuling(disputeID, RULING_MERCHANT);

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Resolved),
            "ruling must be recorded"
        );
        assertEq(token.balanceOf(merchant), 0, "nothing should have moved");
        _assertEscrowAccounting(paymentInfo);

        // The fallback stays open; here it still fails for the same reason, which is the escrow's call.
        vm.expectRevert();
        ca.executeRuling(paymentHash);
    }

    /// @dev A settlement that fails inside `rule` for a transient reason must still complete later
    ///      through the permissionless fallback, with the ruling recorded in between.
    function test_rule_deferredSettlementSucceedsLater() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "remainder captured at dispute time"
        );

        // Make every token transfer revert, as a paused or blacklisting token would.
        vm.mockCallRevert(
            address(token),
            abi.encodeWithSelector(IERC20.transfer.selector),
            "token paused"
        );
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.SettlementDeferred(
            paymentHash,
            RULING_MERCHANT
        );
        gateway.giveRuling(disputeID, RULING_MERCHANT);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Resolved),
            "ruling recorded, not settled"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "nothing moved while paused"
        );
        _assertEscrowAccounting(paymentInfo);

        vm.clearMockedCalls();
        ca.executeRuling(paymentHash);

        assertEq(
            token.balanceOf(merchant),
            AMOUNT,
            "fallback should complete the merchant win"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The gateway sends one ruling per dispute, but the contract does not rely on it: a dispute
    ///      nobody opened cannot be ruled.
    function test_rule_revert_unknownDispute() public {
        vm.prank(address(gateway));
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.UnknownDispute.selector,
                999
            )
        );
        ca.rule(999, RULING_PAYER);
    }

    /// @dev A settled payment cannot be ruled again: no second settlement.
    function test_rule_revert_secondRuling() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        gateway.giveRuling(disputeID, RULING_MERCHANT);

        vm.prank(address(gateway));
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Disputed,
                KlerosGatewayCaptureAuthorizer.Status.Captured
            )
        );
        ca.rule(disputeID, RULING_PAYER);
        assertEq(token.balanceOf(merchant), AMOUNT, "merchant keeps the win");
    }

    // ************************************* //
    // *          executeRuling            * //
    // ************************************* //

    /// @dev Default policy: refuse-to-arbitrate is treated as a merchant win, everything captured.
    function test_refuseToArbitrate_merchantPolicy_capturesAll() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, 30e6);

        gateway.giveRuling(disputeID, RULING_REFUSED);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT,
            "payer should recover nothing"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT,
            "merchant should capture everything"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
    }

    /// @dev Refuse-to-arbitrate with the policy flag favoring the payer must mirror a payer win:
    ///      only the disputed amount returns, the conceded remainder is captured to the merchant.
    function test_refuseToArbitrate_payerPolicy_splitsLikePayerWin() public {
        ca = _deploy(false);

        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();

        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);

        gateway.giveRuling(disputeID, RULING_REFUSED);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + disputedAmount,
            "payer should recover only the disputed amount"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "merchant should keep the conceded remainder"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
    }

    /// @dev Conceded + max disputable = the full payment: a payer win over the remainder recovers everything.
    function test_concessionPlusDispute_payerWins_recoversAll() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 30e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        uint256 disputeID = _dispute(paymentInfo, AMOUNT - conceded);
        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE,
            "payer should recover everything"
        );
        assertEq(token.balanceOf(merchant), 0, "merchant should get nothing");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
    }

    /// @dev Even winning the dispute does not claw back the concession.
    function test_concession_survivesMerchantWin() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 30e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        uint256 disputeID = _dispute(paymentInfo, AMOUNT - conceded);
        gateway.giveRuling(disputeID, RULING_MERCHANT);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + conceded,
            "payer should still get the concession"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - conceded,
            "merchant should capture only the unlocked amount"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev Three-way split: concession to the payer, disputed amount won by the payer,
    ///      undisputed remainder captured to the merchant.
    function test_concession_partialDispute_payerWins_threeWaySplit() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 20e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);
        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + conceded + disputedAmount,
            "payer should get the concession plus the disputed amount"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - conceded - disputedAmount,
            "merchant should keep the remainder"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The ruling-time capture takes the payment's fee, same as every other capture.
    function test_executeRuling_merchantWinCaptureAppliesFee() public {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        paymentInfo.feeReceiver = feeRecipient;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );

        uint120 disputedAmount = 40e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);
        gateway.giveRuling(disputeID, RULING_MERCHANT);

        assertEq(
            token.balanceOf(feeRecipient),
            1e6,
            "fee should be 1% of both captures combined"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - 1e6,
            "merchant should get everything minus the fee"
        );
    }

    function test_executeRuling_revert_notResolved() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Resolved,
                KlerosGatewayCaptureAuthorizer.Status.Authorized
            )
        );
        ca.executeRuling(paymentHash);
    }

    // ************************************* //
    // *          merchantRefund           * //
    // ************************************* //

    function test_merchantRefund_full_settlesImmediately() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, AMOUNT);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE,
            "payer should be fully refunded"
        );
        assertEq(token.balanceOf(merchant), 0, "merchant should keep nothing");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev A partial concession moves no funds and keeps the payment disputable; it is paid out
    ///      when the unchallenged capture settles the payment.
    function test_merchantRefund_partial_paysOutAtCapture() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded = 40e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT,
            "no funds should move yet"
        );
        assertEq(token.balanceOf(merchant), 0, "no funds should move yet");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + conceded,
            "payer should get the concession"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - conceded,
            "merchant should keep the remainder"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
    }

    function test_merchantRefund_raisableUpToFull() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 25e6);
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 30e6);
        assertEq(
            ca.maxDisputable(paymentHash),
            AMOUNT - 30e6,
            "the raise should replace the concession, not add"
        );

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, AMOUNT);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE,
            "reaching a full concession should settle immediately"
        );
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
    }

    /// @dev The concession is a ratchet: the payer may rely on it when deciding not to dispute,
    ///      so the merchant can never lower it.
    function test_merchantRefund_revert_cannotLower() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 30e6);

        vm.prank(merchant);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.RefundNotIncreased.selector,
                30e6,
                10e6
            )
        );
        ca.merchantRefund(paymentHash, 10e6);

        vm.prank(merchant);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.RefundNotIncreased.selector,
                30e6,
                30e6
            )
        );
        ca.merchantRefund(paymentHash, 30e6);
    }

    function test_merchantRefund_revert_receiverOnly() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(payer);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ReceiverOnly.selector);
        ca.merchantRefund(paymentHash, AMOUNT);
    }

    /// @dev A hash nobody authorized has no stored receiver, so nobody can concede on it.
    function test_merchantRefund_revert_unknownPayment() public {
        vm.prank(merchant);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ReceiverOnly.selector);
        ca.merchantRefund(keccak256("unknown"), AMOUNT);
    }

    function test_merchantRefund_revert_invalidAmounts() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.prank(merchant);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.RefundNotIncreased.selector,
                0,
                0
            )
        );
        ca.merchantRefund(paymentHash, 0);

        vm.prank(merchant);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.InvalidAmount.selector,
                AMOUNT + 1,
                AMOUNT
            )
        );
        ca.merchantRefund(paymentHash, AMOUNT + 1);
    }

    function test_merchantRefund_revert_afterDispute() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        _dispute(paymentInfo, 30e6);

        vm.prank(merchant);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Authorized,
                KlerosGatewayCaptureAuthorizer.Status.Disputed
            )
        );
        ca.merchantRefund(paymentHash, 30e6);
    }

    function test_maxDisputable_tracksConcession() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        assertEq(
            ca.maxDisputable(paymentHash),
            AMOUNT,
            "initially the full authorized amount is disputable"
        );

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 30e6);
        assertEq(
            ca.maxDisputable(paymentHash),
            AMOUNT - 30e6,
            "the concession should shrink the disputable amount"
        );
    }

    function test_merchantRefund_emitsMerchantRefunded() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.MerchantRefunded(
            paymentHash,
            40e6
        );
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 40e6);
    }

    // ************************************* //
    // *            getCaseData            * //
    // ************************************* //

    /// @dev What a script reads about a case: one call, all the facts.
    function test_getCaseData_returnsCaseFacts() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 conceded = 20e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);
        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);

        KlerosGatewayCaptureAuthorizer.CaseData memory data = ca.getCaseData(
            disputeID
        );
        assertEq(data.paymentHash, paymentHash);
        assertEq(data.payer, payer);
        assertEq(data.receiver, merchant);
        assertEq(data.token, address(token));
        assertEq(data.authorizedAmount, AMOUNT);
        assertEq(data.disputedAmount, disputedAmount);
        assertEq(data.lockedRefundAmount, conceded);
        assertEq(
            uint256(data.status),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
        assertEq(data.ruling, 0);
        assertEq(data.agreementURI, AGREEMENT_URI);
        assertEq(data.salt, bytes32(paymentInfo.salt));

        gateway.giveRuling(disputeID, RULING_PAYER);
        data = ca.getCaseData(disputeID);
        assertEq(
            uint256(data.status),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        assertEq(data.ruling, RULING_PAYER);
        assertEq(
            data.agreementURI,
            AGREEMENT_URI,
            "URI must outlive the ruling"
        );
    }

    /// @dev With our SDK the salt is the keccak256 of the agreement, returned as bytes32, the same form a
    ///      juror obtains by hashing the linked file.
    function test_getCaseData_returnsAgreementHashAsSalt() public {
        bytes32 agreementHash = keccak256(
            '{"resource":{"url":"https://api.example/report"},"accepts":[]}'
        );
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.salt = uint256(agreementHash);
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        KlerosGatewayCaptureAuthorizer.CaseData memory data = ca.getCaseData(
            disputeID
        );
        assertEq(data.salt, agreementHash);
        assertEq(
            uint256(data.salt),
            ca.getPaymentInfo(data.paymentHash).salt,
            "case salt must be the stored PaymentInfo.salt"
        );
        assertTrue(
            data.salt != data.paymentHash,
            "salt is not the payment hash"
        );
    }

    function test_getCaseData_revert_unknownDispute() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.UnknownDispute.selector,
                999
            )
        );
        ca.getCaseData(999);
    }

    /// @dev A failed dispute's ID still leads to its payment, whose current state it returns.
    function test_getCaseData_afterFailure_returnsCurrentPayment() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(disputeID);

        KlerosGatewayCaptureAuthorizer.CaseData memory data = ca.getCaseData(
            disputeID
        );
        assertEq(data.paymentHash, paymentHash);
        assertEq(
            uint256(data.status),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        assertEq(data.disputedAmount, 0);
    }

    // ************************************* //
    // *              charge               * //
    // ************************************* //

    function test_charge_reverts() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();

        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ChargeDisabled.selector);
        ca.charge(paymentInfo, AMOUNT, address(collector), "", 0, address(0));
    }

    // ************************************* //
    // *        Concurrent Payments        * //
    // ************************************* //

    /// @dev Rulings must route to their own payment when two disputes are live at once.
    function test_concurrentPayments_rulingsRouteIndependently() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfoA = _paymentInfo();
        AuthCaptureEscrow.PaymentInfo memory paymentInfoB = _paymentInfo();
        paymentInfoB.salt = 2;
        ca.authorize(
            paymentInfoA,
            AMOUNT,
            address(collector),
            _sign(paymentInfoA)
        );
        ca.authorize(
            paymentInfoB,
            AMOUNT,
            address(collector),
            _sign(paymentInfoB)
        );

        uint256 disputeA = _dispute(paymentInfoA, AMOUNT);
        uint256 disputeB = _dispute(paymentInfoB, 30e6);

        gateway.giveRuling(disputeA, RULING_PAYER);
        gateway.giveRuling(disputeB, RULING_MERCHANT);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT,
            "payer should recover A in full and lose B"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT,
            "merchant should capture only B"
        );
        assertEq(
            uint256(_status(paymentInfoA)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        assertEq(
            uint256(_status(paymentInfoB)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
    }

    /// @dev Mixed lifecycles must stay isolated: a concession and dispute on payment A must not
    ///      leak into sibling payment B, which settles by plain unchallenged capture.
    function test_concurrentPayments_mixedLifecyclesStayIsolated() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfoA = _paymentInfo();
        AuthCaptureEscrow.PaymentInfo memory paymentInfoB = _paymentInfo();
        paymentInfoB.salt = 2;
        ca.authorize(
            paymentInfoA,
            AMOUNT,
            address(collector),
            _sign(paymentInfoA)
        );
        bytes32 paymentHashA = _hash(paymentInfoA);
        ca.authorize(
            paymentInfoB,
            AMOUNT,
            address(collector),
            _sign(paymentInfoB)
        );
        bytes32 paymentHashB = _hash(paymentInfoB);

        uint120 conceded = 20e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHashA, conceded);
        assertEq(
            ca.maxDisputable(paymentHashA),
            AMOUNT - conceded,
            "concession should apply to A"
        );
        assertEq(
            ca.maxDisputable(paymentHashB),
            AMOUNT,
            "concession on A should not leak into B"
        );

        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfoA, disputedAmount);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1);
        ca.captureIfUnchallenged(paymentHashB);
        assertEq(
            token.balanceOf(merchant),
            AMOUNT + AMOUNT - conceded - disputedAmount,
            "all of B plus A's remainder, captured when A's dispute opened"
        );
        assertEq(
            uint256(_status(paymentInfoA)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
        assertEq(
            uint256(_status(paymentInfoB)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );

        gateway.giveRuling(disputeID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - 2 * AMOUNT + conceded + disputedAmount,
            "payer should recover A's concession plus disputed amount, nothing from B"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT + AMOUNT - conceded - disputedAmount,
            "merchant should get all of B plus A's remainder"
        );
        assertEq(
            uint256(_status(paymentInfoA)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
    }

    /// @dev A failed dispute on A must not touch B's dispute, and each ruling or failure routes by local ID.
    function test_concurrentPayments_failureOnOneDoesNotTouchTheOther()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfoA = _paymentInfo();
        AuthCaptureEscrow.PaymentInfo memory paymentInfoB = _paymentInfo();
        paymentInfoB.salt = 2;
        ca.authorize(
            paymentInfoA,
            AMOUNT,
            address(collector),
            _sign(paymentInfoA)
        );
        ca.authorize(
            paymentInfoB,
            AMOUNT,
            address(collector),
            _sign(paymentInfoB)
        );

        uint256 disputeA = _dispute(paymentInfoA, 30e6);
        uint256 disputeB = _dispute(paymentInfoB, 40e6);
        gateway.failCreation(disputeA);

        assertEq(
            uint256(_status(paymentInfoA)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        assertEq(
            uint256(_status(paymentInfoB)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );

        gateway.giveRuling(disputeB, RULING_PAYER);
        vm.warp(block.timestamp + DISPUTE_WINDOW);
        ca.captureIfUnchallenged(_hash(paymentInfoA));

        assertEq(
            token.balanceOf(merchant),
            AMOUNT + 60e6,
            "all of A, and B's remainder"
        );
        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - 2 * AMOUNT + 40e6,
            "B's disputed amount back"
        );
        _assertEscrowAccounting(paymentInfoA);
        _assertEscrowAccounting(paymentInfoB);
    }

    // ************************************* //
    // *    onDisputeCreationFailed        * //
    // ************************************* //

    /// @dev A failed dispute puts the payment back to Authorized, nothing disputed, with a new window from the
    ///      failure at the current `disputeWindow`; nothing moves, and the gateway's call succeeds.
    function test_onDisputeCreationFailed_reopensWithNewWindow() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.warp(block.timestamp + 2 days);
        uint48 newWindowEnd = uint48(block.timestamp + DISPUTE_WINDOW);
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.DisputeCreationFailed(
            paymentHash,
            disputeID,
            newWindowEnd
        );
        gateway.failCreation(disputeID);

        KlerosGatewayCaptureAuthorizer.Payment memory payment = _payment(
            paymentHash
        );
        assertEq(
            uint256(payment.status),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        assertEq(payment.disputedAmount, 0, "nothing disputed any more");
        assertEq(payment.disputeWindowEnd, newWindowEnd);
        assertEq(payment.disputeID, disputeID, "the failed ID is kept");
        assertEq(payment.capturedAmount, 0);
        assertEq(ca.maxDisputable(paymentHash), AMOUNT);
        assertEq(ca.disputeToPayment(disputeID), paymentHash);
        assertEq(token.balanceOf(merchant), 0, "nothing should move");
        assertEq(token.balanceOf(payer), PAYER_BALANCE - AMOUNT);
        assertTrue(gateway.pendingRefunds(disputeID), "refund claimable");
        _assertEscrowAccounting(paymentInfo);
    }

    function test_onDisputeCreationFailed_revert_arbitratorOnly() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ArbitratorOnly.selector);
        ca.onDisputeCreationFailed(disputeID);

        vm.prank(payer);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ArbitratorOnly.selector);
        ca.onDisputeCreationFailed(disputeID);

        // Another gateway is not the arbitrator either.
        MockForeignGateway otherGateway = new MockForeignGateway(0, 0);
        vm.prank(address(otherGateway));
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.ArbitratorOnly.selector);
        ca.onDisputeCreationFailed(disputeID);

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
    }

    function test_onDisputeCreationFailed_revert_unknownDispute() public {
        vm.prank(address(gateway));
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.UnknownDispute.selector,
                999
            )
        );
        ca.onDisputeCreationFailed(999);
    }

    /// @dev A ruled payment cannot fail afterwards: the settlement stands.
    function test_onDisputeCreationFailed_revert_afterRuling() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        gateway.giveRuling(disputeID, RULING_PAYER);

        vm.prank(address(gateway));
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
                KlerosGatewayCaptureAuthorizer.Status.Disputed,
                KlerosGatewayCaptureAuthorizer.Status.Voided
            )
        );
        ca.onDisputeCreationFailed(disputeID);
    }

    /// @dev A failed dispute cannot be ruled or failed again, even by the gateway: only the current dispute,
    ///      while Disputed, moves the payment.
    function test_failedDispute_revert_ruleOrFailAgain() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        gateway.failCreation(disputeID);

        bytes memory notDisputed = abi.encodeWithSelector(
            KlerosGatewayCaptureAuthorizer.PaymentNotInState.selector,
            KlerosGatewayCaptureAuthorizer.Status.Disputed,
            KlerosGatewayCaptureAuthorizer.Status.Authorized
        );
        vm.prank(address(gateway));
        vm.expectRevert(notDisputed);
        ca.rule(disputeID, RULING_PAYER);

        vm.prank(address(gateway));
        vm.expectRevert(notDisputed);
        ca.onDisputeCreationFailed(disputeID);
    }

    /// @dev Once a second dispute is open, the first, failed one can neither rule nor fail it.
    function test_supersededDispute_revert_ruleOrFail() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 firstID = _dispute(paymentInfo, AMOUNT);
        gateway.failCreation(firstID);
        uint256 secondID = _dispute(paymentInfo, AMOUNT);

        bytes memory notCurrent = abi.encodeWithSelector(
            KlerosGatewayCaptureAuthorizer.NotCurrentDispute.selector,
            firstID,
            secondID
        );
        vm.prank(address(gateway));
        vm.expectRevert(notCurrent);
        ca.rule(firstID, RULING_PAYER);

        vm.prank(address(gateway));
        vm.expectRevert(notCurrent);
        ca.onDisputeCreationFailed(firstID);

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
        assertEq(_payment(_hash(paymentInfo)).disputeID, secondID);
    }

    /// @dev Failure, then nobody disputes: the merchant is paid as normal once the new window passes, and
    ///      not before.
    function test_failure_thenCaptureAfterNewWindow() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        vm.warp(block.timestamp + 1 days);
        gateway.failCreation(disputeID);
        uint48 newWindowEnd = _payment(paymentHash).disputeWindowEnd;

        vm.warp(newWindowEnd - 1);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.DisputeWindowOpen.selector
        );
        ca.captureIfUnchallenged(paymentHash);

        vm.warp(newWindowEnd);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant paid in full");
        assertEq(token.balanceOf(payer), PAYER_BALANCE - AMOUNT);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The new window counts from the failure: even after the original window has closed, the payer can
    ///      dispute again, and the second dispute is ruled normally.
    function test_failure_afterOriginalWindowClosed_payerDisputesAgain()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 firstID = _dispute(paymentInfo, AMOUNT);

        vm.warp(block.timestamp + DISPUTE_WINDOW + 1 days);
        gateway.failCreation(firstID);
        uint256 secondID = _dispute(paymentInfo, AMOUNT);
        assertEq(secondID, firstID + 1);
        assertEq(ca.disputeToPayment(secondID), paymentHash);

        gateway.giveRuling(secondID, RULING_PAYER);
        assertEq(token.balanceOf(payer), PAYER_BALANCE, "payer refunded");
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev After a failure the payer may also release the payment: only what is still in escrow is captured.
    function test_failure_thenPayerAccept() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(disputeID);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.PayerAccepted(paymentHash, 30e6);
        vm.prank(payer);
        ca.payerAccept(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The bug `capturedAmount` fixes: a partial dispute captures the remainder at dispute time; after a
    ///      failure, the capture must take only what is still in escrow, not ask for the remainder again (which
    ///      the escrow refuses with InsufficientAuthorization, locking the funds until the authorization expires).
    function test_failure_partialDispute_thenCapture_remainderNotCapturedTwice()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);
        assertEq(token.balanceOf(merchant), AMOUNT - disputedAmount);

        gateway.failCreation(disputeID);
        assertEq(
            ca.maxDisputable(paymentHash),
            disputedAmount,
            "only the formerly disputed amount is still in escrow"
        );
        _assertEscrowAccounting(paymentInfo);

        vm.warp(_payment(paymentHash).disputeWindowEnd);
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.CapturedUnchallenged(
            paymentHash,
            disputedAmount
        );
        ca.captureIfUnchallenged(paymentHash);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant paid once");
        assertEq(token.balanceOf(payer), PAYER_BALANCE - AMOUNT);
        assertEq(_payment(paymentHash).capturedAmount, AMOUNT);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev Same with a concession before the dispute: the concession still returns to the payer at capture.
    function test_failure_partialDisputeWithConcession_thenCapture() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 conceded = 20e6;
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, conceded);
        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);

        gateway.failCreation(disputeID);
        assertEq(ca.maxDisputable(paymentHash), disputedAmount);
        _assertEscrowAccounting(paymentInfo);

        vm.warp(_payment(paymentHash).disputeWindowEnd);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(
            token.balanceOf(merchant),
            AMOUNT - conceded,
            "merchant gets all but the concession"
        );
        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + conceded,
            "payer gets the concession"
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev Partial dispute, failure, second dispute ruled for the payer: the second dispute can claim only what
    ///      is still in escrow, and the payer recovers exactly that; the first remainder stays with the merchant.
    function test_failure_partialDispute_secondDisputeRuledForPayer() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 disputedAmount = 30e6;
        uint256 firstID = _dispute(paymentInfo, disputedAmount);
        gateway.failCreation(firstID);

        uint256 secondID = _dispute(paymentInfo, AMOUNT);
        assertEq(
            _payment(paymentHash).disputedAmount,
            disputedAmount,
            "the second claim is clamped to what is still in escrow"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "no second remainder capture"
        );
        _assertEscrowAccounting(paymentInfo);

        gateway.giveRuling(secondID, RULING_PAYER);

        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + disputedAmount,
            "payer recovers the disputed amount"
        );
        assertEq(token.balanceOf(merchant), AMOUNT - disputedAmount);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    function test_failure_partialDispute_secondDisputeRuledForMerchant()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 disputedAmount = 30e6;
        uint256 firstID = _dispute(paymentInfo, disputedAmount);
        gateway.failCreation(firstID);

        uint256 secondID = _dispute(paymentInfo, disputedAmount);
        gateway.giveRuling(secondID, RULING_MERCHANT);

        assertEq(token.balanceOf(merchant), AMOUNT, "merchant paid once");
        assertEq(token.balanceOf(payer), PAYER_BALANCE - AMOUNT);
        assertEq(_payment(paymentHash).capturedAmount, AMOUNT);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Captured)
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev A smaller second dispute captures its own remainder, on top of the first one, exactly once each.
    function test_failure_smallerSecondDispute_capturesSecondRemainder()
        public
    {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 firstID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(firstID);

        uint256 secondID = _dispute(paymentInfo, 10e6);
        assertEq(token.balanceOf(merchant), 90e6, "70 then 20 captured");
        assertEq(_payment(paymentHash).capturedAmount, 90e6);
        _assertEscrowAccounting(paymentInfo);

        gateway.giveRuling(secondID, RULING_PAYER);
        assertEq(token.balanceOf(payer), PAYER_BALANCE - AMOUNT + 10e6);
        assertEq(token.balanceOf(merchant), 90e6);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev Refuse to arbitrate on a second dispute follows the policy like a first one.
    function test_failure_secondDisputeRefused_paysMerchant() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 firstID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(firstID);
        uint256 secondID = _dispute(paymentInfo, 30e6);

        gateway.giveRuling(secondID, RULING_REFUSED);

        assertEq(token.balanceOf(merchant), AMOUNT);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev Fees apply per capture: the remainder captured at the failed dispute and the rest captured later
    ///      together pay the payment's fee once, not twice.
    function test_failure_feesChargedOncePerCapturedAmount() public {
        address feeRecipient = makeAddr("feeRecipient");
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.minFeeBps = 100; // 1%
        paymentInfo.maxFeeBps = 100;
        paymentInfo.feeReceiver = feeRecipient;
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);

        uint256 disputeID = _dispute(paymentInfo, 40e6);
        gateway.failCreation(disputeID);
        vm.warp(_payment(paymentHash).disputeWindowEnd);
        ca.captureIfUnchallenged(paymentHash);

        assertEq(token.balanceOf(feeRecipient), 1e6, "1% of 60 + 1% of 40");
        assertEq(token.balanceOf(merchant), AMOUNT - 1e6);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev The new window is taken from the current `disputeWindow`, not the one at authorization.
    function test_failure_newWindowUsesCurrentDisputeWindow() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.prank(governor);
        ca.changeDisputeWindow(10 minutes);
        gateway.failCreation(disputeID);

        assertEq(
            _payment(paymentHash).disputeWindowEnd,
            block.timestamp + 10 minutes
        );
    }

    /// @dev Known limit, kept as in the PoC: the new window is not checked against the authorization expiry. When
    ///      a payment with a short expiry fails late, the merchant can no longer capture after the new window,
    ///      and the escrow lets the payer reclaim what is left. Nothing is stuck. Our SDK sets no expiry.
    function test_failure_nearAuthorizationExpiry_payerCanReclaim() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.authorizationExpiry = uint48(
            block.timestamp + DISPUTE_WINDOW + ARBITRATION_BUFFER
        );
        ca.authorize(
            paymentInfo,
            AMOUNT,
            address(collector),
            _sign(paymentInfo)
        );
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, 30e6);

        vm.warp(paymentInfo.authorizationExpiry - 1 days);
        gateway.failCreation(disputeID);
        vm.warp(_payment(paymentHash).disputeWindowEnd);
        vm.expectRevert(
            abi.encodeWithSelector(
                AuthCaptureEscrow.AfterAuthorizationExpiry.selector,
                uint48(block.timestamp),
                paymentInfo.authorizationExpiry
            )
        );
        ca.captureIfUnchallenged(paymentHash);

        vm.prank(payer);
        escrow.reclaim(paymentInfo);
        assertEq(token.balanceOf(payer), PAYER_BALANCE - 70e6);
        assertEq(token.balanceOf(merchant), 70e6, "the remainder stays paid");
    }

    // ************************************* //
    // *   merchantRefund after failure    * //
    // ************************************* //

    /// @dev After a failure with a captured remainder, the merchant can concede only what is still in escrow,
    ///      and conceding all of it settles at once.
    function test_merchantRefund_afterFailure_withCapturedRemainder() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint120 disputedAmount = 30e6;
        uint256 disputeID = _dispute(paymentInfo, disputedAmount);
        gateway.failCreation(disputeID);

        vm.prank(merchant);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.InvalidAmount.selector,
                AMOUNT,
                disputedAmount
            )
        );
        ca.merchantRefund(paymentHash, AMOUNT);

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 10e6);
        assertEq(ca.maxDisputable(paymentHash), 20e6);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );
        _assertEscrowAccounting(paymentInfo);

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, disputedAmount);

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + disputedAmount,
            "payer gets back everything still in escrow"
        );
        assertEq(
            token.balanceOf(merchant),
            AMOUNT - disputedAmount,
            "merchant keeps the remainder"
        );
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev With a concession from before the dispute, what is still in escrow is the concession plus the
    ///      formerly disputed amount; conceding all of it returns both.
    function test_merchantRefund_afterFailure_withEarlierConcession() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 20e6);
        uint256 disputeID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(disputeID);

        vm.prank(merchant);
        ca.merchantRefund(paymentHash, 50e6);

        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
        );
        assertEq(token.balanceOf(payer), PAYER_BALANCE - AMOUNT + 50e6);
        assertEq(token.balanceOf(merchant), 50e6);
        _assertEscrowAccounting(paymentInfo);
    }

    // ************************************* //
    // *            claimRefund            * //
    // ************************************* //

    /// @dev Anyone may claim, and the refund always goes to the payer, who paid the fee: the juror fees,
    ///      without the bridging fee.
    function test_claimRefund_forwardsPayerAsBeneficiary() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        gateway.failCreation(disputeID);
        uint256 payerBefore = payer.balance;

        vm.expectCall(
            address(gateway),
            abi.encodeCall(IForeignGateway.claimRefund, (disputeID, payer))
        );
        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.FeeRefundClaimed(
            paymentHash,
            disputeID,
            payer
        );
        vm.prank(stranger);
        ca.claimRefund(disputeID);

        assertEq(payer.balance, payerBefore + JUROR_FEES, "juror fees back");
        assertEq(stranger.balance, 0, "the caller gets nothing");
        assertEq(address(ca).balance, 0, "authorizer should hold no ETH");
        assertFalse(gateway.pendingRefunds(disputeID));
    }

    /// @dev A payment can fail twice; each failed dispute's refund is claimed on its own, in any order, and each
    ///      only once.
    function test_failureTwice_bothRefundsClaimable() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 firstID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(firstID);
        uint256 secondID = _dispute(paymentInfo, AMOUNT);
        gateway.failCreation(secondID);
        assertEq(ca.disputeToPayment(firstID), paymentHash);
        assertEq(ca.disputeToPayment(secondID), paymentHash);
        uint256 payerBefore = payer.balance;

        ca.claimRefund(secondID);
        ca.claimRefund(firstID);
        assertEq(payer.balance, payerBefore + 2 * JUROR_FEES);

        vm.expectRevert(MockForeignGateway.NoRefundPending.selector);
        ca.claimRefund(firstID);

        // The payment itself is still open and pays the merchant as normal.
        vm.warp(_payment(paymentHash).disputeWindowEnd);
        ca.captureIfUnchallenged(paymentHash);
        assertEq(token.balanceOf(merchant), AMOUNT);
        _assertEscrowAccounting(paymentInfo);
    }

    /// @dev A refund claimed while a second dispute is open does not touch it.
    function test_claimRefund_whileSecondDisputeOpen() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 firstID = _dispute(paymentInfo, AMOUNT);
        gateway.failCreation(firstID);
        uint256 secondID = _dispute(paymentInfo, AMOUNT);

        ca.claimRefund(firstID);

        KlerosGatewayCaptureAuthorizer.Payment memory payment = _payment(
            paymentHash
        );
        assertEq(
            uint256(payment.status),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Disputed)
        );
        assertEq(payment.disputeID, secondID);
        gateway.giveRuling(secondID, RULING_PAYER);
        assertEq(token.balanceOf(payer), PAYER_BALANCE);
    }

    /// @dev The gateway's refund reverts while its juror-fee balance is short: the claim reverts and the payment is
    ///      untouched. The live gateway pays refunds from its juror-fee ledger, juror fees paid in minus those
    ///      withdrawn, which only new disputes refill: the claim works once another dispute has paid juror fees in.
    function test_claimRefund_gatewayRevert_doesNotTouchPayment() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        uint256 disputeID = _dispute(paymentInfo, 30e6);
        gateway.failCreation(disputeID);
        gateway.sweepJurorFees();
        bytes memory paymentBefore = abi.encode(_payment(paymentHash));
        uint256 payerBefore = payer.balance;

        vm.expectRevert(MockForeignGateway.InsufficientFees.selector);
        ca.claimRefund(disputeID);

        assertEq(
            keccak256(abi.encode(_payment(paymentHash))),
            keccak256(paymentBefore),
            "the payment must not change"
        );
        assertEq(payer.balance, payerBefore);
        _assertEscrowAccounting(paymentInfo);

        // The payment goes on meanwhile, and the refund can still be claimed later.
        vm.warp(_payment(paymentHash).disputeWindowEnd);
        ca.captureIfUnchallenged(paymentHash);
        // Native sent to the gateway is not juror fees: the ledger is unchanged and the claim still reverts.
        vm.deal(address(gateway), address(gateway).balance + JUROR_FEES);
        vm.expectRevert(MockForeignGateway.InsufficientFees.selector);
        ca.claimRefund(disputeID);
        // Another payment's dispute pays its juror fees in.
        AuthCaptureEscrow.PaymentInfo memory other = _paymentInfo();
        other.salt = 2;
        ca.authorize(other, AMOUNT, address(collector), _sign(other));
        uint256 otherID = _dispute(other, AMOUNT);
        assertEq(gateway.availableJurorFees(), JUROR_FEES);
        uint256 payerBeforeClaim = payer.balance;
        ca.claimRefund(disputeID);
        assertEq(payer.balance, payerBeforeClaim + JUROR_FEES);
        assertEq(token.balanceOf(merchant), AMOUNT);
        assertEq(gateway.availableJurorFees(), 0);
        // Its own refund, were it to fail too, would wait for the next dispute.
        gateway.failCreation(otherID);
        vm.expectRevert(MockForeignGateway.InsufficientFees.selector);
        ca.claimRefund(otherID);
    }

    function test_claimRefund_revert_unknownDispute() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.UnknownDispute.selector,
                999
            )
        );
        ca.claimRefund(999);
    }

    /// @dev Nothing to claim for a dispute that did not fail, open or ruled: the gateway refuses.
    function test_claimRefund_revert_notFailed() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);

        vm.expectRevert(MockForeignGateway.NoRefundPending.selector);
        ca.claimRefund(disputeID);

        gateway.giveRuling(disputeID, RULING_MERCHANT);
        vm.expectRevert(MockForeignGateway.NoRefundPending.selector);
        ca.claimRefund(disputeID);
    }

    /// @dev Known limit: a payer that cannot receive native currency cannot get the refund, since it always goes
    ///      to the payer. The claim reverts, the payment is untouched and settles as normal.
    function test_claimRefund_payerRejectingNative_revertsPaymentUntouched()
        public
    {
        GatewayRejectingPayer rejectingPayer = new GatewayRejectingPayer();
        token.mint(address(rejectingPayer), AMOUNT);
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        paymentInfo.payer = address(rejectingPayer);
        ca.authorize(paymentInfo, AMOUNT, address(collector), "");
        bytes32 paymentHash = _hash(paymentInfo);

        vm.deal(address(this), 1 ether);
        uint256 disputeID = rejectingPayer.openDispute{
            value: ARBITRATION_COST
        }(ca, paymentHash, AMOUNT);
        gateway.failCreation(disputeID);

        vm.expectRevert(MockForeignGateway.TransferFailed.selector);
        ca.claimRefund(disputeID);
        assertTrue(gateway.pendingRefunds(disputeID), "still claimable");

        vm.warp(_payment(paymentHash).disputeWindowEnd);
        ca.captureIfUnchallenged(paymentHash);
        assertEq(token.balanceOf(merchant), AMOUNT);
    }

    // ************************************* //
    // *   The mock, as the live gateway   * //
    // ************************************* //

    /// @dev An operator whose court the gateway does not price cannot open a dispute: `arbitrationCost` reverts
    ///      `CourtNotSupported` as on the live gateway, and the payment stays open.
    function test_dispute_revert_courtNotPriced() public {
        extraData = abi.encode(99, 3, 1);
        ca = _deploy(true);
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                MockForeignGateway.CourtNotSupported.selector,
                uint96(99)
            )
        );
        ca.dispute{value: ARBITRATION_COST}(paymentHash, AMOUNT, AGREEMENT_URI);
        assertEq(
            uint256(_status(paymentInfo)),
            uint256(KlerosGatewayCaptureAuthorizer.Status.Authorized)
        );

        gateway.setCourtPriced(99, true);
        uint256 disputeID = _dispute(paymentInfo, AMOUNT);
        assertEq(_payment(paymentHash).disputeID, disputeID);
    }

    /// @dev The mock reads the court as the live `extraDataToCourtIDMinJurors` does, and refuses extra data
    ///      over 1024 bytes in `createDispute` only, as `_createDispute` does.
    function test_mockGateway_refusesWhatTheLiveGatewayRefuses() public {
        vm.deal(address(this), 1 ether);
        bytes memory court8 = abi.encode(8, 3, 1);
        assertEq(gateway.arbitrationCost(court8), ARBITRATION_COST);

        bytes memory tooLong = bytes.concat(court8, new bytes(1025 - court8.length));
        assertEq(gateway.arbitrationCost(tooLong), ARBITRATION_COST, "arbitrationCost reads the first words only");
        vm.expectRevert(MockForeignGateway.ExtraDataTooLong.selector);
        gateway.createDispute{value: ARBITRATION_COST}(2, tooLong);
        bytes memory atLimit = bytes.concat(court8, new bytes(1024 - court8.length));
        gateway.createDispute{value: ARBITRATION_COST}(2, atLimit);

        // Shorter than two words, or the forking court: the general court, not priced here.
        bytes memory short = abi.encode(8);
        bytes memory forking = abi.encode(0, 3, 1);
        bytes memory huge = abi.encode(uint256(type(uint96).max) + 1, 3, 1);
        bytes[3] memory unpriced = [short, forking, huge];
        uint96[3] memory courts = [uint96(1), uint96(1), type(uint96).max];
        for (uint256 i = 0; i < unpriced.length; i++) {
            bytes memory revertData = abi.encodeWithSelector(
                MockForeignGateway.CourtNotSupported.selector,
                courts[i]
            );
            vm.expectRevert(revertData);
            gateway.arbitrationCost(unpriced[i]);
            vm.expectRevert(revertData);
            gateway.createDispute{value: ARBITRATION_COST}(2, unpriced[i]);
        }
        gateway.setCourtPriced(1, true);
        assertEq(gateway.arbitrationCost(forking), ARBITRATION_COST);
    }

    // ************************************* //
    // *            Governance             * //
    // ************************************* //

    function test_changeGovernor() public {
        address newGovernor = makeAddr("newGovernor");

        vm.prank(stranger);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.GovernorOnly.selector);
        ca.changeGovernor(stranger);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.GovernorChanged(newGovernor);
        vm.prank(governor);
        ca.changeGovernor(newGovernor);
        assertEq(ca.governor(), newGovernor);

        vm.prank(governor);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.GovernorOnly.selector);
        ca.changeDisputeWindow(1 hours);

        vm.prank(newGovernor);
        ca.changeDisputeWindow(1 hours);
        assertEq(ca.disputeWindow(), 1 hours);
    }

    /// @dev Handing the contract to the zero address would freeze the template and the window for good.
    function test_changeGovernor_revert_zeroAddress() public {
        vm.prank(governor);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.InvalidGovernor.selector
        );
        ca.changeGovernor(address(0));
        assertEq(ca.governor(), governor);

        vm.prank(governor);
        ca.changeTemplate(TEMPLATE_ID + 1, "");
        assertEq(ca.templateId(), TEMPLATE_ID + 1);
    }

    function test_changeDisputeWindow_governorOnly() public {
        vm.prank(stranger);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.GovernorOnly.selector);
        ca.changeDisputeWindow(1 hours);

        vm.prank(merchant);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.GovernorOnly.selector);
        ca.changeDisputeWindow(1 hours);

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.DisputeWindowChanged(1 hours);
        vm.prank(governor);
        ca.changeDisputeWindow(1 hours);
        assertEq(ca.disputeWindow(), 1 hours);
    }

    /// @dev Zero would let the merchant capture at once; a window too long to fit `uint48` after
    ///      `block.timestamp` would truncate the window end, and could make the gateway's failure call revert.
    function test_changeDisputeWindow_revert_invalid() public {
        vm.startPrank(governor);
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.InvalidDisputeWindow.selector,
                0
            )
        );
        ca.changeDisputeWindow(0);

        uint256 tooLong = uint256(type(uint32).max) + 1;
        vm.expectRevert(
            abi.encodeWithSelector(
                KlerosGatewayCaptureAuthorizer.InvalidDisputeWindow.selector,
                tooLong
            )
        );
        ca.changeDisputeWindow(tooLong);

        ca.changeDisputeWindow(type(uint32).max);
        vm.stopPrank();
    }

    /// @dev A window change never moves an existing payment's window, shorter or longer; payments authorized
    ///      from then on get the new one.
    function test_changeDisputeWindow_existingPaymentsUnchanged() public {
        uint256 start = block.timestamp;
        AuthCaptureEscrow.PaymentInfo memory paymentInfoA = _authorize();
        bytes32 paymentHashA = _hash(paymentInfoA);

        vm.prank(governor);
        ca.changeDisputeWindow(10 minutes);
        assertEq(
            _payment(paymentHashA).disputeWindowEnd,
            start + DISPUTE_WINDOW,
            "shorter window: existing payment unchanged"
        );

        AuthCaptureEscrow.PaymentInfo memory paymentInfoB = _paymentInfo();
        paymentInfoB.salt = 2;
        ca.authorize(
            paymentInfoB,
            AMOUNT,
            address(collector),
            _sign(paymentInfoB)
        );
        bytes32 paymentHashB = _hash(paymentInfoB);
        assertEq(_payment(paymentHashB).disputeWindowEnd, start + 10 minutes);

        vm.prank(governor);
        ca.changeDisputeWindow(30 days);
        assertEq(
            _payment(paymentHashA).disputeWindowEnd,
            start + DISPUTE_WINDOW,
            "longer window: existing payment unchanged"
        );
        assertEq(_payment(paymentHashB).disputeWindowEnd, start + 10 minutes);

        // B can still be captured at its own end, A is still in its own window.
        vm.warp(start + 10 minutes);
        ca.captureIfUnchallenged(paymentHashB);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.DisputeWindowOpen.selector
        );
        ca.captureIfUnchallenged(paymentHashA);
        _dispute(paymentInfoA, AMOUNT);
    }

    /// @dev `authorize` checks the expiry against the current window.
    function test_changeDisputeWindow_authorizeChecksCurrentWindow() public {
        vm.prank(governor);
        ca.changeDisputeWindow(DISPUTE_WINDOW + 2 days);

        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _paymentInfo();
        // Long enough for the old window, too short for the new one.
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.AuthorizationWindowTooShort.selector
        );
        ca.authorize(paymentInfo, AMOUNT, address(collector), "");
    }

    function test_changeTemplate_governorOnly() public {
        vm.prank(stranger);
        vm.expectRevert(KlerosGatewayCaptureAuthorizer.GovernorOnly.selector);
        ca.changeTemplate(7, "/ipfs/QmTemplate");

        vm.expectEmit(true, true, true, true, address(ca));
        emit IKlerosGatewayCaptureAuthorizer.TemplateChanged(
            7,
            "/ipfs/QmTemplate"
        );
        vm.prank(governor);
        ca.changeTemplate(7, "/ipfs/QmTemplate");
        assertEq(ca.templateId(), 7);
        assertEq(ca.templateUri(), "/ipfs/QmTemplate");
    }

    /// @dev The gateway refuses a template URI over 1024 bytes, which would make every dispute revert.
    function test_changeTemplate_revert_uriTooLong() public {
        vm.prank(governor);
        vm.expectRevert(
            KlerosGatewayCaptureAuthorizer.TemplateUriTooLong.selector
        );
        ca.changeTemplate(7, string(new bytes(1025)));

        vm.prank(governor);
        ca.changeTemplate(7, string(new bytes(1024)));
    }

    /// @dev A template change applies to disputes relayed from then on; a dispute already relayed keeps its own.
    function test_changeTemplate_appliesToLaterDisputes() public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfoA = _authorize();
        AuthCaptureEscrow.PaymentInfo memory paymentInfoB = _paymentInfo();
        paymentInfoB.salt = 2;
        ca.authorize(
            paymentInfoB,
            AMOUNT,
            address(collector),
            _sign(paymentInfoB)
        );
        uint256 disputeA = _dispute(paymentInfoA, AMOUNT);

        vm.prank(governor);
        ca.changeTemplate(7, "/ipfs/QmTemplate");

        vm.expectEmit(true, true, true, true, address(ca));
        emit IArbitrableV2.DisputeRequest(gateway, 2, 2, 7, "/ipfs/QmTemplate");
        uint256 disputeB = _dispute(paymentInfoB, AMOUNT);

        assertEq(gateway.getRelay(disputeA).templateId, TEMPLATE_ID);
        assertEq(gateway.getRelay(disputeA).templateUri, TEMPLATE_URI);
        assertEq(gateway.getRelay(disputeB).templateId, 7);
        assertEq(gateway.getRelay(disputeB).templateUri, "/ipfs/QmTemplate");
    }

    // ************************************* //
    // *               Fuzz                * //
    // ************************************* //

    /// @dev Concession, partial dispute, failure, a higher concession, then one of: the window passes, a second
    ///      dispute ruled for the payer, ruled for the merchant, or failing again. After each step the escrow holds
    ///      exactly what the operator thinks; at the end every token is with the payer or the merchant, as expected.
    function testFuzz_failedDispute_accountingHolds(
        uint120 _conceded1,
        uint120 _disputed1,
        uint120 _conceded2,
        uint120 _disputed2,
        uint8 _ending
    ) public {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _authorize();
        bytes32 paymentHash = _hash(paymentInfo);

        uint120 conceded1 = uint120(bound(_conceded1, 0, AMOUNT - 1));
        if (conceded1 > 0) {
            vm.prank(merchant);
            ca.merchantRefund(paymentHash, conceded1);
        }
        uint120 disputed1 = uint120(bound(_disputed1, 1, AMOUNT - conceded1));
        uint256 firstID = _dispute(paymentInfo, disputed1);
        uint120 merchantTotal = AMOUNT - conceded1 - disputed1;
        assertEq(token.balanceOf(merchant), merchantTotal);
        _assertEscrowAccounting(paymentInfo);

        gateway.failCreation(firstID);
        _assertEscrowAccounting(paymentInfo);
        uint120 escrowed = conceded1 + disputed1;
        assertEq(ca.maxDisputable(paymentHash), disputed1);

        uint120 conceded2 = uint120(bound(_conceded2, conceded1, escrowed));
        if (conceded2 > conceded1) {
            vm.prank(merchant);
            ca.merchantRefund(paymentHash, conceded2);
            _assertEscrowAccounting(paymentInfo);
        }

        uint120 payerTotal = conceded2;
        if (conceded2 == escrowed) {
            // Everything still in escrow conceded: settled at once.
            assertEq(
                uint256(_status(paymentInfo)),
                uint256(KlerosGatewayCaptureAuthorizer.Status.Voided)
            );
        } else {
            uint120 disputable = escrowed - conceded2;
            uint8 ending = _ending % 4;
            if (ending == 0) {
                vm.warp(_payment(paymentHash).disputeWindowEnd);
                ca.captureIfUnchallenged(paymentHash);
                merchantTotal += disputable;
            } else {
                uint120 disputed2 = uint120(bound(_disputed2, 1, disputable));
                uint256 secondID = _dispute(paymentInfo, disputed2);
                merchantTotal += disputable - disputed2;
                assertEq(token.balanceOf(merchant), merchantTotal);
                _assertEscrowAccounting(paymentInfo);
                if (ending == 1) {
                    gateway.giveRuling(secondID, RULING_PAYER);
                    payerTotal += disputed2;
                } else if (ending == 2) {
                    gateway.giveRuling(secondID, RULING_MERCHANT);
                    merchantTotal += disputed2;
                } else {
                    gateway.failCreation(secondID);
                    _assertEscrowAccounting(paymentInfo);
                    vm.warp(_payment(paymentHash).disputeWindowEnd);
                    ca.captureIfUnchallenged(paymentHash);
                    merchantTotal += disputed2;
                }
            }
        }

        _assertEscrowAccounting(paymentInfo);
        (, uint120 capturable, ) = escrow.paymentState(paymentHash);
        assertEq(capturable, 0, "nothing left in escrow");
        assertEq(token.balanceOf(merchant), merchantTotal, "merchant total");
        assertEq(
            token.balanceOf(payer),
            PAYER_BALANCE - AMOUNT + payerTotal,
            "payer total"
        );
        assertEq(merchantTotal + payerTotal, AMOUNT, "every token accounted");
    }
}
