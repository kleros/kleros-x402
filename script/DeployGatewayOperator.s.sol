// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";

import {AuthCaptureEscrow} from "commerce-payments/src/AuthCaptureEscrow.sol";
import {IForeignGateway} from "../src/interfaces/IForeignGateway.sol";
import {KlerosGatewayCaptureAuthorizer} from "../src/KlerosGatewayCaptureAuthorizer.sol";

/// @notice Deploys the gateway operator on Arc testnet against the canonical escrow and the Veashi ForeignGateway,
///         whose disputes go to court 8 of the Kleros Court on Arbitrum Sepolia. Every constructor argument can be
///         set from the environment; the defaults are the Arc testnet values.
/// @dev Simulate: forge script script/DeployGatewayOperator.s.sol --rpc-url $ARC_RPC_URL
///      Deploy:   forge script script/DeployGatewayOperator.s.sol --rpc-url $ARC_RPC_URL --account <name> --broadcast
///      GOVERNOR defaults to the deployer. The dispute template is registered on Arbitrum Sepolia, not here: pass
///      its ID as TEMPLATE_ID, or deploy without it and set it later with `changeTemplate`.
contract DeployGatewayOperator is Script {
    // Deployment inputs, Arc testnet (chain 5042002).
    address constant ESCROW = 0xf96815976523E00e65Be8f34cA5e64b4f41EB19c; // Canonical AuthCaptureEscrow v1.1, same code as on Base.
    address constant FOREIGN_GATEWAY =
        0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37; // Veashi ForeignGateway; home: HomeGateway 0x4c36…cbA5 on Arbitrum Sepolia.
    uint256 constant DISPUTE_WINDOW = 10 minutes; // Test value, so every demo path completes within the hour. The governor sets it longer later.
    uint256 constant ARBITRATION_BUFFER = 7 days;
    bool constant REFUSE_TO_ARBITRATE_TO_MERCHANT = true;

    /// @dev KlerosCore on Arbitrum Sepolia reads (courtID, minJurors, disputeKitID) from the first three words of
    ///      extraData; the ForeignGateway prices the first two.
    uint256 constant AGENTIC_COMMERCE_COURT = 8;
    uint256 constant MIN_JURORS = 3;
    uint256 constant DISPUTE_KIT_CLASSIC = 1;

    function run() public returns (KlerosGatewayCaptureAuthorizer operator) {
        address escrow = vm.envOr("ESCROW", ESCROW);
        address gateway = vm.envOr("FOREIGN_GATEWAY", FOREIGN_GATEWAY);
        uint256 disputeWindow = vm.envOr("DISPUTE_WINDOW", DISPUTE_WINDOW);
        uint256 arbitrationBuffer = vm.envOr(
            "ARBITRATION_BUFFER",
            ARBITRATION_BUFFER
        );
        bool refuseToArbitrateToMerchant = vm.envOr(
            "REFUSE_TO_ARBITRATE_TO_MERCHANT",
            REFUSE_TO_ARBITRATE_TO_MERCHANT
        );
        bytes memory extraData = abi.encode(
            vm.envOr("COURT_ID", AGENTIC_COMMERCE_COURT),
            vm.envOr("MIN_JURORS", MIN_JURORS),
            vm.envOr("DISPUTE_KIT_ID", DISPUTE_KIT_CLASSIC)
        );
        address governor = vm.envOr("GOVERNOR", msg.sender);
        uint256 templateId = vm.envOr("TEMPLATE_ID", uint256(0));
        string memory templateUri = vm.envOr("TEMPLATE_URI", string(""));

        // Fails here, before anything is sent, if the gateway does not price this court.
        uint256 cost = IForeignGateway(gateway).arbitrationCost(extraData);
        if (governor == DEFAULT_SENDER) {
            console2.log(
                "WARNING: governor is Foundry's default sender; set GOVERNOR or --account before broadcasting"
            );
        }

        vm.startBroadcast();
        operator = new KlerosGatewayCaptureAuthorizer({
            _escrow: AuthCaptureEscrow(escrow),
            _arbitrator: IForeignGateway(gateway),
            _arbitratorExtraData: extraData,
            _disputeWindow: disputeWindow,
            _arbitrationBuffer: arbitrationBuffer,
            _refuseToArbitrateCapturesToMerchant: refuseToArbitrateToMerchant,
            _governor: governor,
            _templateId: templateId,
            _templateUri: templateUri
        });
        vm.stopBroadcast();

        console2.log("KlerosGatewayCaptureAuthorizer:", address(operator));
        console2.log("escrow:", escrow);
        console2.log("ForeignGateway:", gateway);
        console2.log("home chain:", IForeignGateway(gateway).homeChainID());
        console2.log("HomeGateway:", IForeignGateway(gateway).homeGateway());
        console2.log("arbitrationCost (native, 18 decimals):", cost);
        console2.log("governor:", governor);
        console2.log("disputeWindow:", disputeWindow);
        console2.log("templateId:", templateId);
    }
}
