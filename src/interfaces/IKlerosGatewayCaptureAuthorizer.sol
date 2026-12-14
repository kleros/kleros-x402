// SPDX-License-Identifier: MIT

pragma solidity >=0.8.0 <0.9.0;

import {AuthCaptureEscrow} from "commerce-payments/src/AuthCaptureEscrow.sol";
import {IForeignGateway} from "./IForeignGateway.sol";
import {IForeignGatewayArbitrable} from "./IForeignGatewayArbitrable.sol";

/// @title IKlerosGatewayCaptureAuthorizer
/// @notice The API of `KlerosGatewayCaptureAuthorizer`: `KlerosCaptureAuthorizer`'s flow with a Veashi ForeignGateway
///         as the arbitrator. Frozen on 30 Nov 2026 so the contract, the SDK and the demo are built against one ABI.
///         Besides these, the contract keeps `KlerosCaptureAuthorizer`'s `payments` getter with one field appended
///         (`capturedAmount`), `getCaseData`, `charge` (always reverts) and the `Status` enum unchanged.
interface IKlerosGatewayCaptureAuthorizer is IForeignGatewayArbitrable {
    // ************************************* //
    // *              Events               * //
    // ************************************* //

    /// @notice A payment is locked in escrow and its dispute window opens. Payer and merchant are indexed so a page
    ///         can list one wallet's payments from logs alone.
    event PaymentAuthorized(
        bytes32 indexed _paymentHash,
        address indexed _payer,
        address indexed _receiver,
        uint120 _amount,
        uint48 _disputeWindowEnd
    );

    /// @notice An unchallenged payment is captured to the merchant after its window.
    event CapturedUnchallenged(bytes32 indexed _paymentHash, uint120 _amount);

    /// @notice The payer releases the payment to the merchant early.
    event PayerAccepted(bytes32 indexed _paymentHash, uint120 _amount);

    /// @notice The payer opens a dispute. `_disputeID` is the ForeignGateway's local dispute ID.
    event DisputeOpened(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint120 _disputedAmount);

    /// @notice The home chain could not create the dispute: the payment is Authorized again with a new window, and
    ///         the dispute's juror fees can be claimed for the payer with `claimRefund(_disputeID)`.
    event DisputeCreationFailed(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint48 _newDisputeWindowEnd);

    /// @notice A failed dispute's juror fees were paid to the payer.
    event FeeRefundClaimed(bytes32 indexed _paymentHash, uint256 indexed _disputeID, address _payer);

    /// @notice A ruling was recorded but settling it in the same transaction failed; `executeRuling` stays open.
    event SettlementDeferred(bytes32 indexed _paymentHash, uint256 _ruling);

    /// @notice A recorded ruling was executed against the escrow.
    event RulingExecuted(bytes32 indexed _paymentHash, uint256 _ruling);

    /// @notice The merchant raised their irrevocable concession to the payer.
    event MerchantRefunded(bytes32 indexed _paymentHash, uint120 _newTotal);

    /// @notice Governance.
    event GovernorChanged(address _governor);
    event DisputeWindowChanged(uint256 _disputeWindow);
    event TemplateChanged(uint256 _templateId, string _templateUri);

    // ************************************* //
    // *         State Modifiers           * //
    // ************************************* //

    /// @notice Locks the payer's funds in escrow and opens the dispute window (the current `disputeWindow`).
    function authorize(
        AuthCaptureEscrow.PaymentInfo calldata _paymentInfo,
        uint256 _amount,
        address _tokenCollector,
        bytes calldata _collectorData
    ) external;

    /// @notice Captures what is left to the merchant once the window has passed unchallenged. Anyone.
    function captureIfUnchallenged(bytes32 _paymentHash) external;

    /// @notice The payer releases the payment to the merchant before the window ends.
    function payerAccept(bytes32 _paymentHash) external;

    /// @notice Opens a dispute: creates it on the ForeignGateway and relays it in the same transaction. Payer only,
    ///         inside the window; `msg.value` pays `arbitrationCost(arbitratorExtraData)`, any excess is returned.
    /// @return disputeID The ForeignGateway's local dispute ID.
    function dispute(bytes32 _paymentHash, uint120 _disputedAmount, string calldata _agreementURI)
        external
        payable
        returns (uint256 disputeID);

    /// @notice Pays a failed dispute's juror fees to the payer through `ForeignGateway.claimRefund`. Anyone.
    /// @param _disputeID The local dispute ID named in `DisputeCreationFailed`.
    function claimRefund(uint256 _disputeID) external;

    /// @notice Applies a recorded ruling against the escrow. Anyone; the fallback when settling inside `rule` failed.
    function executeRuling(bytes32 _paymentHash) external;

    /// @notice The merchant irrevocably concedes `_newTotal` of the payment to the payer.
    function merchantRefund(bytes32 _paymentHash, uint120 _newTotal) external;

    /// @notice Governor only.
    function changeGovernor(address _governor) external;

    /// @notice Governor only. Applies to payments authorized, or reopened after a failed dispute, from now on.
    function changeDisputeWindow(uint256 _disputeWindow) external;

    /// @notice Governor only. Applies to disputes relayed from now on.
    function changeTemplate(uint256 _templateId, string calldata _templateUri) external;

    // ************************************* //
    // *           Public Views            * //
    // ************************************* //

    function maxDisputable(bytes32 _paymentHash) external view returns (uint120);

    function getPaymentInfo(bytes32 _paymentHash) external view returns (AuthCaptureEscrow.PaymentInfo memory);

    function disputeToPayment(uint256 _disputeID) external view returns (bytes32);

    function arbitrator() external view returns (IForeignGateway);

    function arbitratorExtraData() external view returns (bytes memory);

    function governor() external view returns (address);

    function disputeWindow() external view returns (uint256);

    function arbitrationBuffer() external view returns (uint256);

    function templateId() external view returns (uint256);

    function templateUri() external view returns (string memory);
}
