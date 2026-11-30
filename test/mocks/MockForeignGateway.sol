// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IArbitrableV2} from "../../src/interfaces/IArbitrableV2.sol";
import {IForeignGateway} from "../../src/interfaces/IForeignGateway.sol";
import {IForeignGatewayArbitrable} from "../../src/interfaces/IForeignGatewayArbitrable.sol";

/// @dev A ForeignGateway with the dispute bookkeeping of the live one (kleros-v2 d361a298, ForeignGateway 0.9.0) and
///      no bridge. The test stands in for the home chain with `receiveRuling` and `receiveCreationFailure`; then
///      anyone calls `executeRuling`, which calls the arbitrable back with no try, as the live gateway does. Kept from
///      the live gateway: dispute IDs from 1; native fees split into juror fees (`paid - bridgingFee`, overpayment
///      included) and a bridging fee that is never refunded; `relayDispute` only by the dispute's arbitrable, with
///      the arguments given to `createDispute`, once; one ruling or failure per dispute, executed once; a failure
///      makes the juror fees claimable once by the arbitrable, from the juror fees the keeper has not withdrawn;
///      extra data over 1024 bytes refused by `createDispute`, and a court the gateway does not price refused by
///      `arbitrationCost` and `createDispute`, read from extra data as the live gateway reads it. Unlike the live
///      gateway, the juror fees are one amount per dispute, whatever the court and the number of jurors.
contract MockForeignGateway is IForeignGateway {
    struct DisputeData {
        address arbitrable; // The contract that created the dispute.
        uint256 choices; // The number of choices passed to `createDispute`.
        bytes extraData; // The extra data passed to `createDispute`.
        bool relayed; // Sent to the home chain by `relayDispute`.
        bool ruled; // The ruling, or the creation failure, is received from the home chain.
        bool creationFailed; // The home chain could not create the dispute.
        bool executed; // Given to the arbitrable by `executeRuling`.
        uint256 ruling; // The ruling received.
        uint256 feesForJurors; // The fees paid minus the bridging fee: what a failure refunds.
    }

    /// @dev What the arbitrable relayed, which the live gateway puts in the message to the home chain.
    struct Relay {
        uint256 externalDisputeID;
        uint256 templateId;
        string templateUri;
        uint256 messageId;
    }

    uint256 public constant MAX_TEMPLATE_URI_LENGTH = 1024; // As the live gateway.
    uint256 public constant MAX_EXTRA_DATA_LENGTH = 1024; // As the live gateway.
    uint96 public constant FORKING_COURT = 0; // As KlerosCore: read as the general court.
    uint96 public constant GENERAL_COURT = 1; // As KlerosCore: the court of extra data shorter than two words.
    uint96 public constant AGENTIC_COMMERCE_COURT = 8; // Priced from the start, as on Arc.

    uint256 public jurorFees; // Juror fees per dispute, in native currency.
    uint256 public bridgingFee; // Bridging fee per dispute, in native currency. Never refunded.
    uint256 public nextDisputeID = 1; // The live gateway's localDisputeID starts at 1.
    uint256 public nextMessageId = 1;
    uint256 public availableJurorFees; // The live gateway's totalFeesForJurors - sumJurorFeesWithdrawn: juror fees paid in by disputes, minus those the keeper withdrew or refunds paid.
    address public keeper = address(0xBEEF); // Receives the fees the keeper withdraws.
    uint256 public override homeChainID = 421614; // Arbitrum Sepolia.
    address public override homeGateway =
        0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5; // The Arc route's HomeGateway on Arbitrum Sepolia.

    mapping(uint256 disputeID => DisputeData) public disputes;
    mapping(uint256 disputeID => Relay) internal relays;
    mapping(uint256 disputeID => bool) public pendingRefunds; // Set by `executeRuling` after a failure, cleared by `claimRefund`.
    mapping(uint96 courtID => bool) public pricedCourts; // The live gateway's `feeForJuror[courtID] != 0`.

    event CrossChainDisputeOutgoing(
        address indexed _foreignArbitrable,
        uint256 indexed _foreignDisputeID,
        uint256 _choices,
        bytes _extraData
    );
    event DisputeRelayed(uint256 indexed _disputeID, uint256 indexed _messageId);
    event RulingReceived(uint256 indexed _disputeID, uint256 _ruling);
    event CreationFailureReceived(uint256 indexed _disputeID);
    event DisputeCreationFailed(
        IArbitrableV2 indexed _arbitrable,
        uint256 indexed _disputeID,
        uint256 _amount
    );
    event RefundClaimed(
        uint256 indexed _disputeID,
        address indexed _beneficiary,
        uint256 _amount
    );

    error ArbitrationFeesNotEnough();
    error DisputeDoesNotExist();
    error AlreadyRelayed();
    error TemplateUriTooLong();
    error CannotRuleTwice();
    error RulingNotReceived();
    error RulingAlreadyExecuted();
    error NoRefundPending();
    error ArbitrableOnly();
    error InsufficientFees();
    error TransferFailed();
    error ExtraDataTooLong();
    error CourtNotSupported(uint96 _courtID);

    constructor(uint256 _jurorFees, uint256 _bridgingFee) {
        jurorFees = _jurorFees;
        bridgingFee = _bridgingFee;
        pricedCourts[AGENTIC_COMMERCE_COURT] = true;
    }

    // ************************************* //
    // *         The gateway's API         * //
    // ************************************* //

    function createDispute(
        uint256 _choices,
        bytes calldata _extraData
    ) external payable returns (uint256 disputeID) {
        // As the live gateway: the fee check reads the court first, then the dispute is created.
        if (msg.value < arbitrationCost(_extraData)) {
            revert ArbitrationFeesNotEnough();
        }
        if (_extraData.length > MAX_EXTRA_DATA_LENGTH) {
            revert ExtraDataTooLong();
        }
        disputeID = nextDisputeID++;
        DisputeData storage dispute = disputes[disputeID];
        dispute.arbitrable = msg.sender;
        dispute.choices = _choices;
        dispute.extraData = _extraData;
        dispute.feesForJurors = msg.value - bridgingFee;
        availableJurorFees += dispute.feesForJurors;
        emit CrossChainDisputeOutgoing(
            msg.sender,
            disputeID,
            _choices,
            _extraData
        );
    }

    function createDispute(
        uint256,
        bytes calldata,
        IERC20,
        uint256
    ) external pure returns (uint256) {
        revert("ERC20 fees unsupported");
    }

    function arbitrationCost(
        bytes calldata _extraData
    ) public view returns (uint256) {
        _pricedCourt(_extraData);
        return jurorFees + bridgingFee;
    }

    function arbitrationCost(
        bytes calldata,
        IERC20
    ) external pure returns (uint256) {
        revert("ERC20 fees unsupported");
    }

    function currentRuling(
        uint256
    ) external pure returns (uint256, bool, bool) {
        revert("Not supported");
    }

    function relayDispute(
        uint256 _foreignDisputeID,
        uint256 _choices,
        bytes calldata _extraData,
        uint256 _externalDisputeID,
        uint256 _templateId,
        string calldata _templateUri
    ) external returns (uint256 messageId) {
        if (bytes(_templateUri).length > MAX_TEMPLATE_URI_LENGTH) {
            revert TemplateUriTooLong();
        }
        DisputeData storage dispute = disputes[_foreignDisputeID];
        // The live gateway recomputes the dispute hash with msg.sender: only the creator, with its inputs, finds it.
        if (
            dispute.arbitrable != msg.sender ||
            dispute.choices != _choices ||
            keccak256(dispute.extraData) != keccak256(_extraData)
        ) revert DisputeDoesNotExist();
        if (dispute.relayed) revert AlreadyRelayed();
        dispute.relayed = true;

        messageId = nextMessageId++;
        relays[_foreignDisputeID] = Relay({
            externalDisputeID: _externalDisputeID,
            templateId: _templateId,
            templateUri: _templateUri,
            messageId: messageId
        });
        emit DisputeRelayed(_foreignDisputeID, messageId);
    }

    function executeRuling(uint256 _disputeID) external {
        DisputeData storage dispute = disputes[_disputeID];
        if (!dispute.ruled) revert RulingNotReceived();
        if (dispute.executed) revert RulingAlreadyExecuted();
        dispute.executed = true;

        if (dispute.creationFailed) {
            pendingRefunds[_disputeID] = true;
            emit DisputeCreationFailed(
                IArbitrableV2(dispute.arbitrable),
                _disputeID,
                dispute.feesForJurors
            );
            IForeignGatewayArbitrable(dispute.arbitrable)
                .onDisputeCreationFailed(_disputeID);
            return;
        }
        emit Ruling(
            IArbitrableV2(dispute.arbitrable),
            _disputeID,
            dispute.ruling
        );
        IArbitrableV2(dispute.arbitrable).rule(_disputeID, dispute.ruling);
    }

    function claimRefund(uint256 _disputeID, address _beneficiary) external {
        if (!pendingRefunds[_disputeID]) revert NoRefundPending();
        DisputeData storage dispute = disputes[_disputeID];
        if (dispute.arbitrable != msg.sender) revert ArbitrableOnly();
        uint256 refund = dispute.feesForJurors;
        if (refund > availableJurorFees) revert InsufficientFees();

        delete pendingRefunds[_disputeID];
        availableJurorFees -= refund;
        (bool success, ) = _beneficiary.call{value: refund}("");
        if (!success) revert TransferFailed();
        emit RefundClaimed(_disputeID, _beneficiary, refund);
    }

    // ************************************* //
    // *     The home chain and keeper     * //
    // ************************************* //

    /// @dev The home chain's ruling reaches the gateway, as `onMessage` does with a ruling.
    function receiveRuling(uint256 _disputeID, uint256 _ruling) public {
        DisputeData storage dispute = disputes[_disputeID];
        if (dispute.arbitrable == address(0)) revert DisputeDoesNotExist();
        if (dispute.ruled) revert CannotRuleTwice();
        dispute.ruled = true;
        dispute.ruling = _ruling;
        emit RulingReceived(_disputeID, _ruling);
    }

    /// @dev The home chain could not create the dispute, as `onMessage` does with a failure.
    function receiveCreationFailure(uint256 _disputeID) public {
        DisputeData storage dispute = disputes[_disputeID];
        if (dispute.arbitrable == address(0)) revert DisputeDoesNotExist();
        if (dispute.ruled) revert CannotRuleTwice();
        dispute.ruled = true;
        dispute.creationFailed = true;
        emit CreationFailureReceived(_disputeID);
    }

    /// @dev A ruling received and executed in one call.
    function giveRuling(uint256 _disputeID, uint256 _ruling) external {
        receiveRuling(_disputeID, _ruling);
        this.executeRuling(_disputeID);
    }

    /// @dev A creation failure received and executed in one call.
    function failCreation(uint256 _disputeID) external {
        receiveCreationFailure(_disputeID);
        this.executeRuling(_disputeID);
    }

    /// @dev The keeper withdraws every juror fee: refunds then revert with `InsufficientFees`.
    function sweepJurorFees() external {
        uint256 amount = availableJurorFees;
        availableJurorFees = 0;
        (bool success, ) = keeper.call{value: amount}("");
        if (!success) revert TransferFailed();
    }

    /// @dev Prices a court, or stops pricing it, as the keeper's `changeCourtJurorFee` to a value or to 0.
    function setCourtPriced(uint96 _courtID, bool _priced) external {
        pricedCourts[_courtID] = _priced;
    }

    /// @dev Sets the fees of disputes created from now on.
    function setFees(uint256 _jurorFees, uint256 _bridgingFee) external {
        jurorFees = _jurorFees;
        bridgingFee = _bridgingFee;
    }

    /// @dev What the arbitrable relayed for a dispute.
    function getRelay(
        uint256 _disputeID
    ) external view returns (Relay memory) {
        return relays[_disputeID];
    }

    /// @dev The court of `_extraData`, as the live gateway's `extraDataToCourtIDMinJurors` reads it, which must be
    ///      priced: the first word, if there are two, the forking court read as the general court; else the general
    ///      court. A first word past uint96 is refused with `type(uint96).max`.
    function _pricedCourt(
        bytes memory _extraData
    ) internal view returns (uint96 courtID) {
        if (_extraData.length >= 64) {
            uint256 courtWord;
            assembly ("memory-safe") {
                courtWord := mload(add(_extraData, 0x20))
            }
            if (courtWord > type(uint96).max) {
                revert CourtNotSupported(type(uint96).max);
            }
            courtID = uint96(courtWord);
            if (courtID == FORKING_COURT) courtID = GENERAL_COURT;
        } else {
            courtID = GENERAL_COURT;
        }
        if (!pricedCourts[courtID]) revert CourtNotSupported(courtID);
    }
}
