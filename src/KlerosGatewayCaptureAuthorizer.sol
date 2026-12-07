// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/src/AuthCaptureEscrow.sol";
import {IForeignGateway} from "./interfaces/IForeignGateway.sol";
import {IKlerosGatewayCaptureAuthorizer} from "./interfaces/IKlerosGatewayCaptureAuthorizer.sol";

/// @title KlerosGatewayCaptureAuthorizer
/// @notice `KlerosCaptureAuthorizer` with a Veashi ForeignGateway as its arbitrator: the escrow is on this chain and
///         the Kleros Court on the gateway's home chain. A dispute is created on the gateway and relayed to the home
///         chain in the same transaction; the ruling comes back through the gateway's permissionless `executeRuling`.
///         If the home chain cannot create the dispute, the gateway calls `onDisputeCreationFailed` instead: the
///         payment is Authorized again with a new dispute window, and the dispute's juror fees can be claimed for the
///         payer with `claimRefund`. Disputes are resolved pre-capture, so the contract never holds funds of its own
///         and never touches the post-capture `refund` path.
contract KlerosGatewayCaptureAuthorizer is IKlerosGatewayCaptureAuthorizer {
    // ************************************* //
    // *         Enums / Structs           * //
    // ************************************* //

    enum Status {
        None, // The payment does not exist.
        Authorized, // Funds are locked in escrow and the dispute window is open.
        Disputed, // The payer opened a Kleros dispute.
        Resolved, // The arbitrator ruled, execution pending.
        Captured, // The unlocked amount was captured to the merchant.
        Voided // The disputed/refunded amount was voided back to the payer, any remainder captured.
    }

    struct Payment {
        Status status; // The current status of the payment.
        uint48 disputeWindowEnd; // Authorization time + disputeWindow, or failure time + disputeWindow after a failed dispute.
        uint120 authorizedAmount; // The amount locked in escrow at authorization.
        uint120 disputedAmount; // The amount the payer disputes; 0 again after a failed dispute.
        uint120 lockedRefundAmount; // The cumulative amount the merchant locked for refund to the payer: can only grow, paid out at settlement.
        uint256 disputeID; // The ForeignGateway's local dispute ID of the last dispute.
        uint256 ruling; // The ruling given by the arbitrator.
        string agreementURI; // The IPFS URI of the agreement the payer pinned at dispute time; empty if none.
        uint120 capturedAmount; // The cumulative amount captured to the merchant. authorizedAmount - capturedAmount is still in escrow.
    }

    /// @dev Everything a juror needs about a dispute, keyed by the gateway's local dispute ID. Returned as a
    ///      named struct so a script can read it with a single call.
    struct CaseData {
        bytes32 paymentHash; // The escrow hash of the payment.
        address payer; // The buyer.
        address receiver; // The merchant.
        address token; // The payment token.
        uint120 authorizedAmount; // The amount locked in escrow.
        uint120 disputedAmount; // The amount the payer disputes.
        uint120 lockedRefundAmount; // The amount the merchant conceded before the dispute.
        uint48 disputeWindowEnd; // The timestamp at which the dispute window closed.
        Status status; // The current status of the payment.
        uint256 ruling; // The ruling given by the arbitrator, if any.
        string agreementURI; // The IPFS URI of the agreement the payer pinned at dispute time; empty if none.
        bytes32 salt; // `PaymentInfo.salt`, as bytes32 so it renders as hex. With our SDK: the keccak256 of the agreement.
    }

    // ************************************* //
    // *             Storage               * //
    // ************************************* //

    uint256 private constant RULING_PAYER = 1; // Ruling in favor of the payer. Ruling 0 is reserved by Kleros for "refuse to arbitrate" / tie.
    uint256 private constant RULING_MERCHANT = 2; // Ruling in favor of the merchant.
    uint256 private constant RULING_OPTIONS = 2; // The number of ruling options.
    uint256 private constant MAX_DISPUTE_WINDOW = type(uint32).max; // About 136 years: keeps `block.timestamp + disputeWindow` far inside uint48.
    uint256 private constant MAX_TEMPLATE_URI_LENGTH = 1024; // The ForeignGateway's limit: a longer URI would make every relay, so every dispute, revert.
    uint256 private constant MAX_EXTRA_DATA_LENGTH = 1024; // The ForeignGateway's limit: longer extra data would make every createDispute, so every dispute, revert.

    AuthCaptureEscrow public immutable escrow; // The commerce-payments escrow holding the funds.
    IForeignGateway public immutable arbitrator; // The Veashi ForeignGateway on this chain, relaying disputes to the Kleros Court on its home chain.
    uint256 public immutable arbitrationBuffer; // Minimum time reserved after the dispute window for arbitration to conclude and the ruling to be executed, before the escrow authorization expires. Enforced in authorize().
    bool public immutable refuseToArbitrateCapturesToMerchant; // If Kleros refuses to arbitrate (ruling 0): true -> treated as a merchant win, false -> as a payer win.
    bytes public arbitratorExtraData; // Extra data for the arbitrator: court, number of jurors, dispute kit on the home chain.
    address public governor; // Changes the dispute window, the template and the governor.
    uint256 public disputeWindow; // How long the payer may dispute after authorization, or after a failed dispute.
    uint256 public templateId; // The dispute template, registered on the home chain.
    string public templateUri; // A template URI, relayed with each dispute; empty when the template is given by ID.

    mapping(bytes32 paymentHash => Payment) public payments; // Payments by escrow payment hash.
    mapping(bytes32 paymentHash => AuthCaptureEscrow.PaymentInfo)
        private paymentInfos; // The payment as defined by the escrow, kept so every later call needs only the hash.
    mapping(uint256 disputeID => bytes32 paymentHash) public disputeToPayment; // Maps the gateway's local dispute IDs to payment hashes, failed disputes included.

    // ************************************* //
    // *            Constructor            * //
    // ************************************* //

    /// @notice Constructor
    /// @param _escrow The commerce-payments escrow.
    /// @param _arbitrator The Veashi ForeignGateway on this chain.
    /// @param _arbitratorExtraData Extra data for the arbitrator: court, number of jurors, dispute kit on the home chain.
    ///        At most 1024 bytes, as the ForeignGateway accepts.
    /// @param _disputeWindow How long the payer may dispute after authorization. Changeable by the governor.
    /// @param _arbitrationBuffer Minimum time reserved after the dispute window for arbitration and ruling execution.
    /// @param _refuseToArbitrateCapturesToMerchant Whether ruling 0 is treated as a merchant win (true) or a payer win (false).
    /// @param _governor The governor. Not zero: the template is set through it.
    /// @param _templateId The dispute template ID, registered on the home chain. Changeable by the governor.
    /// @param _templateUri The dispute template URI, at most 1024 bytes; usually empty. Changeable by the governor.
    constructor(
        AuthCaptureEscrow _escrow,
        IForeignGateway _arbitrator,
        bytes memory _arbitratorExtraData,
        uint256 _disputeWindow,
        uint256 _arbitrationBuffer,
        bool _refuseToArbitrateCapturesToMerchant,
        address _governor,
        uint256 _templateId,
        string memory _templateUri
    ) {
        require(
            _disputeWindow > 0 && _disputeWindow <= MAX_DISPUTE_WINDOW,
            InvalidDisputeWindow(_disputeWindow)
        );
        require(
            bytes(_templateUri).length <= MAX_TEMPLATE_URI_LENGTH,
            TemplateUriTooLong()
        );
        require(
            _arbitratorExtraData.length <= MAX_EXTRA_DATA_LENGTH,
            ExtraDataTooLong()
        );
        require(_governor != address(0), InvalidGovernor());
        escrow = _escrow;
        arbitrator = _arbitrator;
        arbitratorExtraData = _arbitratorExtraData;
        disputeWindow = _disputeWindow;
        arbitrationBuffer = _arbitrationBuffer;
        refuseToArbitrateCapturesToMerchant = _refuseToArbitrateCapturesToMerchant;
        governor = _governor;
        templateId = _templateId;
        templateUri = _templateUri;
    }

    // ************************************* //
    // *           Governance              * //
    // ************************************* //

    /// @notice Changes the governor.
    /// @param _governor The new governor. Not zero: no one could change the window or the template again.
    function changeGovernor(address _governor) external {
        require(msg.sender == governor, GovernorOnly());
        require(_governor != address(0), InvalidGovernor());
        governor = _governor;
        emit GovernorChanged(_governor);
    }

    /// @notice Changes the dispute window of payments authorized, or reopened after a failed dispute, from now on.
    ///         Never moves the window end of an existing payment.
    /// @param _disputeWindow The new dispute window, in seconds. Not zero.
    function changeDisputeWindow(uint256 _disputeWindow) external {
        require(msg.sender == governor, GovernorOnly());
        require(
            _disputeWindow > 0 && _disputeWindow <= MAX_DISPUTE_WINDOW,
            InvalidDisputeWindow(_disputeWindow)
        );
        disputeWindow = _disputeWindow;
        emit DisputeWindowChanged(_disputeWindow);
    }

    /// @notice Changes the dispute template of disputes relayed from now on.
    /// @param _templateId The dispute template ID, registered on the home chain.
    /// @param _templateUri The dispute template URI, at most 1024 bytes; usually empty.
    function changeTemplate(
        uint256 _templateId,
        string calldata _templateUri
    ) external {
        require(msg.sender == governor, GovernorOnly());
        require(
            bytes(_templateUri).length <= MAX_TEMPLATE_URI_LENGTH,
            TemplateUriTooLong()
        );
        templateId = _templateId;
        templateUri = _templateUri;
        emit TemplateChanged(_templateId, _templateUri);
    }

    // ************************************* //
    // *         State Modifiers           * //
    // ************************************* //

    /// @notice Locks the payer's funds in escrow and opens the dispute window.
    /// @dev Permissionless: the signed PaymentInfo + payer signature in `_collectorData` is the gate.
    /// @param _paymentInfo The payment as defined by the escrow. Its `operator` must be this contract.
    /// @param _amount The amount to lock in escrow, up to `_paymentInfo.maxAmount`.
    /// @param _tokenCollector The escrow collector pulling the funds, e.g. the ERC-3009 collector.
    /// @param _collectorData Collector-specific data, e.g. the payer's ERC-3009 signature.
    function authorize(
        AuthCaptureEscrow.PaymentInfo calldata _paymentInfo,
        uint256 _amount,
        address _tokenCollector,
        bytes calldata _collectorData
    ) external {
        require(_paymentInfo.operator == address(this), OperatorMismatch());
        // Via our SDK, authorizationExpiry will have the max value, basically meaning no expiry exists.
        // However, anyone can put our contract address as the operator, so as a defense mechanism, we reject short authorization windows.
        // The buffer is best-effort, not a hard guarantee. If arbitration still outlasts the authorization,
        // capture becomes impossible and the payer can reclaim the escrowed funds after expiry.
        require(
            _paymentInfo.authorizationExpiry >=
                block.timestamp + disputeWindow + arbitrationBuffer,
            AuthorizationWindowTooShort()
        );

        bytes32 paymentHash = escrow.getHash(_paymentInfo);
        Payment storage payment = payments[paymentHash];
        require(
            payment.status == Status.None,
            PaymentNotInState(Status.None, payment.status)
        );

        paymentInfos[paymentHash] = _paymentInfo;
        payment.status = Status.Authorized;
        payment.disputeWindowEnd = uint48(block.timestamp + disputeWindow);
        payment.authorizedAmount = uint120(_amount);
        emit PaymentAuthorized(
            paymentHash,
            _paymentInfo.payer,
            _paymentInfo.receiver,
            uint120(_amount),
            payment.disputeWindowEnd
        );

        escrow.authorize(
            _paymentInfo,
            _amount,
            _tokenCollector,
            _collectorData
        );
    }

    /// @notice Captures the unconceded amount still in escrow to the merchant once the dispute window has passed
    ///         unchallenged, paying out any merchant concession to the payer.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    function captureIfUnchallenged(bytes32 _paymentHash) external {
        Payment storage payment = payments[_paymentHash];
        require(
            payment.status == Status.Authorized,
            PaymentNotInState(Status.Authorized, payment.status)
        );
        require(
            block.timestamp >= payment.disputeWindowEnd,
            DisputeWindowOpen()
        );

        uint120 amount = _captureFunds(_paymentHash);
        emit CapturedUnchallenged(_paymentHash, amount);
    }

    /// @notice Lets the payer release the payment to the merchant before the dispute window ends,
    ///         e.g. once the work was delivered. Waives the right to dispute.
    /// @dev Same settlement as `captureIfUnchallenged`, which anyone can call once the window has closed.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    function payerAccept(bytes32 _paymentHash) external {
        require(msg.sender == paymentInfos[_paymentHash].payer, PayerOnly());

        Payment storage payment = payments[_paymentHash];
        require(
            payment.status == Status.Authorized,
            PaymentNotInState(Status.Authorized, payment.status)
        );

        uint120 amount = _captureFunds(_paymentHash);
        emit PayerAccepted(_paymentHash, amount);
    }

    /// @notice Opens a dispute over the specified amount: creates it on the ForeignGateway and relays it to the home
    ///         chain in the same transaction. Payer-only and only while the dispute window is open.
    /// @dev The payer funds the arbitration cost via msg.value; any overpayment is refunded.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    /// @param _disputedAmount The amount the payer claims back; anything above `maxDisputable()` is clamped to it.
    /// @param _agreementURI The IPFS URI of the agreement the payer pins for the jurors: the seller's 402 response,
    ///        whose hash our SDK puts in `PaymentInfo.salt`. May be empty; the jurors then rely on evidence only.
    /// @return disputeID The ForeignGateway's local dispute ID.
    function dispute(
        bytes32 _paymentHash,
        uint120 _disputedAmount,
        string calldata _agreementURI
    ) external payable returns (uint256 disputeID) {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _loadPaymentInfo(
            _paymentHash
        );
        require(msg.sender == paymentInfo.payer, PayerOnly());

        Payment storage payment = payments[_paymentHash];
        require(
            payment.status == Status.Authorized,
            PaymentNotInState(Status.Authorized, payment.status)
        );
        require(
            block.timestamp < payment.disputeWindowEnd,
            DisputeWindowClosed()
        );
        uint120 maxDisputableAmount = _maxDisputable(payment);
        require(
            _disputedAmount > 0,
            InvalidAmount(_disputedAmount, maxDisputableAmount)
        );
        // Clamp instead of reverting: the excess is already locked for the payer, so a merchant raising
        // the concession can never invalidate an in-flight dispute by front-running it.
        uint120 disputedAmount = _disputedAmount > maxDisputableAmount
            ? maxDisputableAmount
            : _disputedAmount;

        bytes memory extraData = arbitratorExtraData;
        uint256 cost = arbitrator.arbitrationCost(extraData);
        require(msg.value >= cost, InsufficientArbitrationFee(msg.value, cost));

        payment.status = Status.Disputed;
        payment.disputedAmount = disputedAmount;
        payment.agreementURI = _agreementURI;

        disputeID = arbitrator.createDispute{value: cost}(
            RULING_OPTIONS,
            extraData
        );
        payment.disputeID = disputeID;
        disputeToPayment[disputeID] = _paymentHash;

        emit DisputeOpened(_paymentHash, disputeID, disputedAmount);
        _relay(disputeID, extraData);

        // The remainder is not contested: no ruling can send it anywhere but the merchant, so
        // capture it right away instead of making the merchant wait out the arbitration.
        uint120 remainder = maxDisputableAmount - disputedAmount;
        if (remainder > 0) {
            payment.capturedAmount += remainder;
            _capture(paymentInfo, remainder);
        }

        if (msg.value > cost) {
            (bool success, ) = msg.sender.call{value: msg.value - cost}("");
            require(success, ArbitrationFeeRefundFailed());
        }
    }

    /// @notice Give a ruling for a dispute. Only callable by the ForeignGateway, from its `executeRuling`.
    /// @dev Records the ruling, then tries to settle it in the same transaction. Only the payment's current dispute,
    ///      while Disputed, can be ruled; past these checks this function never reverts. The gateway calls it with no
    ///      try/catch: a revert would revert the gateway's `executeRuling`, and a settlement that keeps failing would
    ///      leave the ruling unrecorded. So a failed settlement is emitted and left to the permissionless
    ///      `executeRuling` here.
    /// @param _disputeID The ForeignGateway's local dispute ID.
    /// @param _ruling Ruling given by the arbitrator.
    function rule(uint256 _disputeID, uint256 _ruling) external {
        require(msg.sender == address(arbitrator), ArbitratorOnly());
        bytes32 paymentHash = _currentDispute(_disputeID);

        Payment storage payment = payments[paymentHash];
        payment.status = Status.Resolved;
        payment.ruling = _ruling;
        emit Ruling(arbitrator, _disputeID, _ruling);

        try this.executeRuling(paymentHash) {} catch {
            emit SettlementDeferred(paymentHash, _ruling);
        }
    }

    /// @notice Called by the ForeignGateway, from its `executeRuling`, when the home chain could not create the
    ///         dispute. The payment is Authorized again with a new dispute window from now, at the current
    ///         `disputeWindow`: the payer may dispute again, or the merchant is paid as normal once it passes.
    /// @dev Only the payment's current dispute, while Disputed, can fail; past these checks this function never
    ///      reverts and makes no external call. It does not claim the juror fees: the gateway's refund reverts while
    ///      its unwithdrawn juror-fee balance is below the refund (for example after the keeper withdrew fees),
    ///      which would revert the gateway's call. `claimRefund` does it, any time later.
    ///      Whatever was captured at dispute time stays captured: `capturedAmount` keeps it out of later captures.
    /// @param _disputeID The ForeignGateway's local dispute ID.
    function onDisputeCreationFailed(uint256 _disputeID) external {
        require(msg.sender == address(arbitrator), ArbitratorOnly());
        bytes32 paymentHash = _currentDispute(_disputeID);

        Payment storage payment = payments[paymentHash];
        payment.status = Status.Authorized;
        payment.disputedAmount = 0;
        uint48 newDisputeWindowEnd = uint48(block.timestamp + disputeWindow);
        payment.disputeWindowEnd = newDisputeWindowEnd;
        emit DisputeCreationFailed(paymentHash, _disputeID, newDisputeWindowEnd);
    }

    /// @notice Pays the juror fees of a dispute the home chain could not create to the payer, who paid them.
    ///         Permissionless. The bridging part of the fee is not refunded.
    /// @dev Reverts while the gateway's unwithdrawn juror-fee balance is below the refund (for example after the
    ///      keeper withdrew fees), or if the refund was already claimed; it never changes the payment. Each failed
    ///      dispute of a payment is claimed on its own.
    /// @param _disputeID The ForeignGateway's local dispute ID named in `DisputeCreationFailed`.
    function claimRefund(uint256 _disputeID) external {
        bytes32 paymentHash = disputeToPayment[_disputeID];
        require(paymentHash != bytes32(0), UnknownDispute(_disputeID));
        address payer = paymentInfos[paymentHash].payer;

        emit FeeRefundClaimed(paymentHash, _disputeID, payer);
        arbitrator.claimRefund(_disputeID, payer);
    }

    /// @notice Applies a recorded ruling against the escrow. Permissionless; the fallback for a ruling
    ///         whose settlement inside `rule` failed.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    function executeRuling(bytes32 _paymentHash) external {
        Payment storage payment = payments[_paymentHash];
        require(
            payment.status == Status.Resolved,
            PaymentNotInState(Status.Resolved, payment.status)
        );

        uint256 ruling = payment.ruling;
        emit RulingExecuted(_paymentHash, ruling);
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _loadPaymentInfo(
            _paymentHash
        );

        bool merchantTakesAll = ruling == RULING_MERCHANT ||
            (ruling != RULING_PAYER && refuseToArbitrateCapturesToMerchant);

        if (merchantTakesAll) {
            // Merchant wins, or refuse-to-arbitrate configured to the merchant: capture the disputed amount.
            // Any locked refund still returns to the payer, win or lose.
            payment.status = Status.Captured;
            payment.capturedAmount += payment.disputedAmount;
            _capture(paymentInfo, payment.disputedAmount);
            if (payment.lockedRefundAmount > 0) {
                _void(paymentInfo);
            }
        } else {
            // Payer wins, or refuse-to-arbitrate configured to the payer: void the disputed amount
            // plus any locked refund back to the payer. Marked Voided to denote the payer's
            // dispute prevailed.
            payment.status = Status.Voided;
            _void(paymentInfo);
        }
    }

    /// @notice Lets the merchant irrevocably concede `_newTotal` of the payment back to the payer.
    /// @dev Accounting only: funds stay in escrow and the concession is paid out at settlement, so the
    ///      payer's right to dispute the remainder is unaffected. The concession can be raised but never
    ///      lowered: the payer must be able to rely on it when deciding not to dispute. Conceding everything
    ///      still in escrow leaves nothing contested and settles immediately. After a failed dispute, what was
    ///      captured at dispute time is no longer in escrow and cannot be conceded.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    /// @param _newTotal The new cumulative amount conceded to the payer. Must exceed the current one.
    function merchantRefund(bytes32 _paymentHash, uint120 _newTotal) external {
        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _loadPaymentInfo(
            _paymentHash
        );
        require(msg.sender == paymentInfo.receiver, ReceiverOnly());

        Payment storage payment = payments[_paymentHash];
        require(
            payment.status == Status.Authorized,
            PaymentNotInState(Status.Authorized, payment.status)
        );
        uint120 escrowed = _escrowed(payment);
        require(_newTotal <= escrowed, InvalidAmount(_newTotal, escrowed));
        require(
            _newTotal > payment.lockedRefundAmount,
            RefundNotIncreased(payment.lockedRefundAmount, _newTotal)
        );

        payment.lockedRefundAmount = _newTotal;
        emit MerchantRefunded(_paymentHash, _newTotal);

        // Everything still in escrow conceded: nothing left to contest, settle immediately.
        if (_newTotal == escrowed) {
            payment.status = Status.Voided;
            _void(paymentInfo);
        }
    }

    /// @notice Instant settlement is disabled: every payment must go authorize -> (capture | dispute).
    function charge(
        AuthCaptureEscrow.PaymentInfo calldata,
        uint256,
        address,
        bytes calldata,
        uint256,
        address
    ) external pure {
        revert ChargeDisabled();
    }

    // ************************************* //
    // *           Public Views            * //
    // ************************************* //

    /// @notice Returns the maximum amount the payer can still dispute: what is still in escrow minus
    ///         the merchant's concession.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    /// @return The amount a dispute can still claim; larger requests are clamped to it.
    function maxDisputable(
        bytes32 _paymentHash
    ) external view returns (uint120) {
        return _maxDisputable(payments[_paymentHash]);
    }

    /// @notice Returns the payment as defined by the escrow, as stored at authorization.
    /// @param _paymentHash The escrow hash of the payment, as returned by `escrow.getHash`.
    /// @return The stored `PaymentInfo`; all-zero if the payment does not exist.
    function getPaymentInfo(
        bytes32 _paymentHash
    ) external view returns (AuthCaptureEscrow.PaymentInfo memory) {
        return _loadPaymentInfo(_paymentHash);
    }

    /// @notice Returns the facts of a dispute, keyed by the gateway's local dispute ID. Jurors do not use it: the
    ///         Court reads the home chain only. For scripts and pages.
    /// @param _disputeID The ForeignGateway's local dispute ID.
    /// @return data The case facts, those of the payment's current state.
    function getCaseData(
        uint256 _disputeID
    ) external view returns (CaseData memory data) {
        bytes32 paymentHash = disputeToPayment[_disputeID];
        Payment storage payment = payments[paymentHash];
        require(payment.status != Status.None, UnknownDispute(_disputeID));
        AuthCaptureEscrow.PaymentInfo storage paymentInfo = paymentInfos[
            paymentHash
        ];
        data = CaseData({
            paymentHash: paymentHash,
            payer: paymentInfo.payer,
            receiver: paymentInfo.receiver,
            token: paymentInfo.token,
            authorizedAmount: payment.authorizedAmount,
            disputedAmount: payment.disputedAmount,
            lockedRefundAmount: payment.lockedRefundAmount,
            disputeWindowEnd: payment.disputeWindowEnd,
            status: payment.status,
            ruling: payment.ruling,
            agreementURI: payment.agreementURI,
            salt: bytes32(paymentInfo.salt)
        });
    }

    // ************************************* //
    // *            Internal               * //
    // ************************************* //

    /// @dev Emits `DisputeRequest` and relays the dispute to the home chain. The local dispute ID doubles as the
    ///      external ID: this contract uses one gateway.
    /// @param _disputeID The ForeignGateway's local dispute ID.
    /// @param _extraData The extra data the dispute was created with.
    function _relay(uint256 _disputeID, bytes memory _extraData) internal {
        uint256 currentTemplateId = templateId;
        string memory currentTemplateUri = templateUri;
        emit DisputeRequest(
            arbitrator,
            _disputeID,
            _disputeID,
            currentTemplateId,
            currentTemplateUri
        );
        arbitrator.relayDispute(
            _disputeID,
            RULING_OPTIONS,
            _extraData,
            _disputeID,
            currentTemplateId,
            currentTemplateUri
        );
    }

    /// @dev Returns the payment of the gateway's dispute `_disputeID`, which must be that payment's current dispute
    ///      and still open: a failed or superseded dispute can be neither ruled nor failed again.
    /// @param _disputeID The ForeignGateway's local dispute ID.
    /// @return paymentHash The escrow hash of the payment.
    function _currentDispute(
        uint256 _disputeID
    ) internal view returns (bytes32 paymentHash) {
        paymentHash = disputeToPayment[_disputeID];
        require(paymentHash != bytes32(0), UnknownDispute(_disputeID));
        Payment storage payment = payments[paymentHash];
        require(
            payment.status == Status.Disputed,
            PaymentNotInState(Status.Disputed, payment.status)
        );
        require(
            payment.disputeID == _disputeID,
            NotCurrentDispute(_disputeID, payment.disputeID)
        );
    }

    /// @dev Captures everything still in escrow that the merchant did not concede to the merchant and voids the
    ///      concession, if any, back to the payer. Used when nobody disputed the payment, or its dispute failed.
    /// @param _paymentHash The escrow hash of the payment.
    /// @return amount The amount captured to the merchant.
    function _captureFunds(
        bytes32 _paymentHash
    ) internal returns (uint120 amount) {
        Payment storage payment = payments[_paymentHash];
        payment.status = Status.Captured;
        // Never zero for an Authorized payment: conceding everything in escrow settles it at once, and a failed
        // dispute leaves at least its disputed amount above the concession.
        amount = _maxDisputable(payment);
        payment.capturedAmount += amount;

        AuthCaptureEscrow.PaymentInfo memory paymentInfo = _loadPaymentInfo(
            _paymentHash
        );
        _capture(paymentInfo, amount);
        // Pay out any concession the merchant recorded during the window.
        if (payment.lockedRefundAmount > 0) {
            _void(paymentInfo);
        }
    }

    /// @dev Copies a stored `PaymentInfo` to memory. This, `_capture` and `_void` each keep one copy of their
    ///      code: inlined at every call site, the contract would exceed the 24 KiB code size limit (no optimizer).
    /// @param _paymentHash The escrow hash of the payment.
    /// @return The stored `PaymentInfo`; all-zero if the payment does not exist.
    function _loadPaymentInfo(
        bytes32 _paymentHash
    ) internal view returns (AuthCaptureEscrow.PaymentInfo memory) {
        return paymentInfos[_paymentHash];
    }

    /// @dev Captures `_amount` to the merchant, with the payment's fee.
    /// @param _paymentInfo The payment as defined by the escrow.
    /// @param _amount The amount to capture.
    function _capture(
        AuthCaptureEscrow.PaymentInfo memory _paymentInfo,
        uint120 _amount
    ) internal {
        escrow.capture(
            _paymentInfo,
            _amount,
            _feeAmount(_paymentInfo, _amount),
            _feeReceiver(_paymentInfo)
        );
    }

    /// @dev Voids everything still in escrow back to the payer.
    /// @param _paymentInfo The payment as defined by the escrow.
    function _void(
        AuthCaptureEscrow.PaymentInfo memory _paymentInfo
    ) internal {
        escrow.void(_paymentInfo);
    }

    /// @dev The amount still in escrow: authorized and not captured yet. Accurate while the payment is not settled.
    /// @param _payment The payment.
    /// @return The amount still in escrow.
    function _escrowed(
        Payment storage _payment
    ) internal view returns (uint120) {
        return _payment.authorizedAmount - _payment.capturedAmount;
    }

    /// @dev The amount still in escrow that the merchant did not concede: what a dispute can claim, and what an
    ///      unchallenged capture pays the merchant.
    /// @param _payment The payment.
    /// @return The amount still in escrow minus the concession.
    function _maxDisputable(
        Payment storage _payment
    ) internal view returns (uint120) {
        return _escrowed(_payment) - _payment.lockedRefundAmount;
    }

    /// @dev Computes the fee submitted with a capture: the payment's `minFeeBps` applied to the captured
    ///      amount, rounded down as the escrow does. The contract takes no fee of its own.
    /// @param _paymentInfo The payment as defined by the escrow.
    /// @param _amount The amount being captured.
    /// @return The absolute fee amount, in token units.
    function _feeAmount(
        AuthCaptureEscrow.PaymentInfo memory _paymentInfo,
        uint256 _amount
    ) internal pure returns (uint256) {
        return (_amount * _paymentInfo.minFeeBps) / 10_000;
    }

    /// @dev Resolves the fee receiver. A payment may leave `feeReceiver` unset (0), meaning the operator
    ///      picks one at capture; we always pick the merchant. The escrow ignores the receiver when the
    ///      fee is zero, so this is safe for fee-free payments too.
    function _feeReceiver(
        AuthCaptureEscrow.PaymentInfo memory _paymentInfo
    ) internal pure returns (address) {
        return
            _paymentInfo.feeReceiver == address(0)
                ? _paymentInfo.receiver
                : _paymentInfo.feeReceiver;
    }

    // ************************************* //
    // *              Errors               * //
    // ************************************* //

    error OperatorMismatch();
    error AuthorizationWindowTooShort();
    error PaymentNotInState(Status _expected, Status _actual);
    error DisputeWindowOpen();
    error DisputeWindowClosed();
    error PayerOnly();
    error ReceiverOnly();
    error ArbitratorOnly();
    error GovernorOnly();
    error InvalidAmount(uint120 _requested, uint120 _max);
    error RefundNotIncreased(uint120 _current, uint120 _requested);
    error InsufficientArbitrationFee(uint256 _sent, uint256 _required);
    error ArbitrationFeeRefundFailed();
    error UnknownDispute(uint256 _disputeID);
    error NotCurrentDispute(uint256 _disputeID, uint256 _currentDisputeID);
    error InvalidDisputeWindow(uint256 _disputeWindow);
    error TemplateUriTooLong();
    error ExtraDataTooLong();
    error InvalidGovernor();
    error ChargeDisabled();
}
