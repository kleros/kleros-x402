// SPDX-License-Identifier: MIT

pragma solidity >=0.8.0 <0.9.0;

import {IArbitrableV2} from "./IArbitrableV2.sol";

/// @title IForeignGatewayArbitrable
/// @notice An arbitrable whose disputes go to the home chain through a Veashi ForeignGateway. Copied from
///         kleros/kleros-v2 at d361a298.
interface IForeignGatewayArbitrable is IArbitrableV2 {
    /// @dev Called by the ForeignGateway's `executeRuling` instead of `rule` when the home chain could not create the
    ///      dispute, which closes it. Its juror fees are then claimable with `ForeignGateway.claimRefund`. A revert here
    ///      reverts `executeRuling`, so do not claim from here: the fees may already be swept.
    /// @param _disputeID The dispute ID on the ForeignGateway.
    function onDisputeCreationFailed(uint256 _disputeID) external;
}
