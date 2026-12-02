// SPDX-License-Identifier: MIT

pragma solidity >=0.8.0 <0.9.0;

import {IArbitratorV2} from "./IArbitratorV2.sol";

/// @title IForeignGateway
/// @notice The Veashi ForeignGateway calls this repo makes. Signatures copied from kleros/kleros-v2 at d361a298
///         (PR #2604), the source of the live ForeignGateway on Arc testnet, 0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37.
///         `createDispute(uint256,bytes)` and `arbitrationCost(bytes)` come from IArbitratorV2 and use the default
///         oracle selection (Arc: CCTP v2, threshold 1, since 2 Dec 2026; Axelar before).
interface IForeignGateway is IArbitratorV2 {
    /// @dev Sends a created dispute to the home chain. Only the dispute's arbitrable can relay it, once.
    /// @param _foreignDisputeID The local dispute ID returned by `createDispute`.
    /// @param _choices The number of choices passed to `createDispute`.
    /// @param _extraData The extra data passed to `createDispute`.
    /// @param _externalDisputeID An identifier chosen by the arbitrable, relayed in the message only.
    /// @param _templateId The dispute template ID, registered on the home chain.
    /// @param _templateUri A template URI, at most 1024 bytes, relayed in the message only.
    /// @return messageId The Yaho message ID.
    function relayDispute(
        uint256 _foreignDisputeID,
        uint256 _choices,
        bytes calldata _extraData,
        uint256 _externalDisputeID,
        uint256 _templateId,
        string calldata _templateUri
    ) external returns (uint256 messageId);

    /// @dev Calls the arbitrable's `rule`, or its `onDisputeCreationFailed` when the home chain could not create the
    ///      dispute. Anyone, once the ruling or the failure is received; with no try, so a revert can be retried.
    /// @param _disputeID The local dispute ID.
    function executeRuling(uint256 _disputeID) external;

    /// @dev Pays a failed dispute's juror fees to `_beneficiary`. Only the dispute's arbitrable may call it. Reverts
    ///      while the gateway's unwithdrawn juror-fee balance is below the refund.
    /// @param _disputeID The local dispute ID.
    /// @param _beneficiary Who receives the refund.
    function claimRefund(uint256 _disputeID, address _beneficiary) external;

    /// @return The chain ID where the HomeGateway is deployed.
    function homeChainID() external view returns (uint256);

    /// @return The address of the HomeGateway.
    function homeGateway() external view returns (address);
}
