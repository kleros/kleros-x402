import { parseAbi } from "viem";

// Facts about our contract: its ABI, the arbitrator's, and its Status enum. The tests check all of them against the contract.

/** The `KlerosCaptureAuthorizer` surface the client uses. */
export const klerosCaptureAuthorizerAbi = parseAbi([
  "struct PaymentInfo { address operator; address payer; address receiver; address token; uint120 maxAmount; uint48 preApprovalExpiry; uint48 authorizationExpiry; uint48 refundExpiry; uint16 minFeeBps; uint16 maxFeeBps; address feeReceiver; uint256 salt; }",
  "struct CaseData { bytes32 paymentHash; address payer; address receiver; address token; uint120 authorizedAmount; uint120 disputedAmount; uint120 lockedRefundAmount; uint48 disputeWindowEnd; uint8 status; uint256 ruling; string agreementURI; bytes32 salt; }",
  "function arbitrator() view returns (address)",
  "function arbitratorExtraData() view returns (bytes)",
  "function payments(bytes32 paymentHash) view returns (uint8 status, uint48 disputeWindowEnd, uint120 authorizedAmount, uint120 disputedAmount, uint120 lockedRefundAmount, uint256 disputeID, uint256 ruling, string agreementURI)",
  "function getPaymentInfo(bytes32 _paymentHash) view returns (PaymentInfo)",
  "function getCaseData(uint256 _disputeID) view returns (CaseData data)",
  "function dispute(bytes32 _paymentHash, uint120 _disputedAmount, string _agreementURI) payable returns (uint256 disputeID)",
  "function payerAccept(bytes32 _paymentHash)",
  "function merchantRefund(bytes32 _paymentHash, uint120 _newTotal)",
  "function captureIfUnchallenged(bytes32 _paymentHash)",
  "function executeRuling(bytes32 _paymentHash)",
  "event DisputeOpened(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint120 _disputedAmount)",
]);

/** The one arbitrator call the client makes. */
export const arbitratorAbi = parseAbi(["function arbitrationCost(bytes _extraData) view returns (uint256 cost)"]);

/** `Status`, in the contract's enum order. */
export const STATUS = ["None", "Authorized", "Disputed", "Resolved", "Captured", "Voided"] as const;

// The gateway path: our operator arbitrated through a Veashi ForeignGateway, the Court on the home chain.

/**
 * `KlerosGatewayCaptureAuthorizer`: the frozen `IKlerosGatewayCaptureAuthorizer`, every entry, plus the `payments`
 * getter (`KlerosCaptureAuthorizer`'s plus `capturedAmount`) and `getCaseData` (as there). Its `Status` enum is `STATUS`.
 */
export const klerosGatewayCaptureAuthorizerAbi = parseAbi([
  "struct PaymentInfo { address operator; address payer; address receiver; address token; uint120 maxAmount; uint48 preApprovalExpiry; uint48 authorizationExpiry; uint48 refundExpiry; uint16 minFeeBps; uint16 maxFeeBps; address feeReceiver; uint256 salt; }",
  "struct CaseData { bytes32 paymentHash; address payer; address receiver; address token; uint120 authorizedAmount; uint120 disputedAmount; uint120 lockedRefundAmount; uint48 disputeWindowEnd; uint8 status; uint256 ruling; string agreementURI; bytes32 salt; }",
  "function arbitrator() view returns (address)",
  "function arbitratorExtraData() view returns (bytes)",
  "function arbitrationBuffer() view returns (uint256)",
  "function disputeWindow() view returns (uint256)",
  "function governor() view returns (address)",
  "function templateId() view returns (uint256)",
  "function templateUri() view returns (string)",
  "function maxDisputable(bytes32 _paymentHash) view returns (uint120)",
  "function disputeToPayment(uint256 _disputeID) view returns (bytes32)",
  "function payments(bytes32 paymentHash) view returns (uint8 status, uint48 disputeWindowEnd, uint120 authorizedAmount, uint120 disputedAmount, uint120 lockedRefundAmount, uint256 disputeID, uint256 ruling, string agreementURI, uint120 capturedAmount)",
  "function getPaymentInfo(bytes32 _paymentHash) view returns (PaymentInfo)",
  "function getCaseData(uint256 _disputeID) view returns (CaseData data)",
  "function authorize(PaymentInfo _paymentInfo, uint256 _amount, address _tokenCollector, bytes _collectorData)",
  "function captureIfUnchallenged(bytes32 _paymentHash)",
  "function payerAccept(bytes32 _paymentHash)",
  "function dispute(bytes32 _paymentHash, uint120 _disputedAmount, string _agreementURI) payable returns (uint256 disputeID)",
  "function claimRefund(uint256 _disputeID)",
  "function executeRuling(bytes32 _paymentHash)",
  "function merchantRefund(bytes32 _paymentHash, uint120 _newTotal)",
  "function rule(uint256 _disputeID, uint256 _ruling)",
  "function onDisputeCreationFailed(uint256 _disputeID)",
  "function changeGovernor(address _governor)",
  "function changeDisputeWindow(uint256 _disputeWindow)",
  "function changeTemplate(uint256 _templateId, string _templateUri)",
  "event PaymentAuthorized(bytes32 indexed _paymentHash, address indexed _payer, address indexed _receiver, uint120 _amount, uint48 _disputeWindowEnd)",
  "event CapturedUnchallenged(bytes32 indexed _paymentHash, uint120 _amount)",
  "event PayerAccepted(bytes32 indexed _paymentHash, uint120 _amount)",
  "event DisputeOpened(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint120 _disputedAmount)",
  "event DisputeCreationFailed(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint48 _newDisputeWindowEnd)",
  "event FeeRefundClaimed(bytes32 indexed _paymentHash, uint256 indexed _disputeID, address _payer)",
  "event SettlementDeferred(bytes32 indexed _paymentHash, uint256 _ruling)",
  "event RulingExecuted(bytes32 indexed _paymentHash, uint256 _ruling)",
  "event MerchantRefunded(bytes32 indexed _paymentHash, uint120 _newTotal)",
  "event GovernorChanged(address _governor)",
  "event DisputeWindowChanged(uint256 _disputeWindow)",
  "event TemplateChanged(uint256 _templateId, string _templateUri)",
  "event DisputeRequest(address indexed _arbitrator, uint256 indexed _arbitratorDisputeID, uint256 _externalDisputeID, uint256 _templateId, string _templateUri)",
  "event Ruling(address indexed _arbitrator, uint256 indexed _disputeID, uint256 _ruling)",
]);

/**
 * The ForeignGateway calls the client makes. `arbitrationCost`, `executeRuling`, `claimRefund`, `homeChainID` and
 * `homeGateway` are the frozen `IForeignGateway`'s; the four getters are the d361a298 source's public storage,
 * read on the live proxy on 30 Nov 2026.
 */
export const foreignGatewayAbi = parseAbi([
  "function arbitrationCost(bytes _extraData) view returns (uint256 cost)",
  "function executeRuling(uint256 _disputeID)",
  "function claimRefund(uint256 _disputeID, address _beneficiary)",
  "function homeChainID() view returns (uint256)",
  "function homeGateway() view returns (address)",
  "function disputeIDtoHash(uint256 disputeID) view returns (bytes32 disputeHash)",
  "function disputeHashtoDisputeData(bytes32 disputeHash) view returns (uint248 id, bool ruled, address arbitrable, bool relayed, address feeToken, uint256 feesForJurors, uint256 feesForBridging)",
  "function receivedRulings(uint256 disputeID) view returns (uint256 ruling, bool creationFailed, bool executed)",
  "function pendingRefunds(uint256 disputeID) view returns (bytes32 disputeHash)",
]);

/**
 * The HomeGateway on the home chain, as the live proxy answers (version 0.9.2, read 30 Nov 2026). Its
 * `CrossChainDisputeIncoming` has six fields, not the eight of the d361a298 source: the topic is pinned by a test.
 */
export const homeGatewayAbi = parseAbi([
  "event CrossChainDisputeIncoming(address _arbitrator, uint256 _arbitrableChainId, address indexed _arbitrable, uint256 indexed _arbitrableDisputeID, uint256 indexed _arbitratorDisputeID, uint256 _templateId)",
  "struct ReceivedDispute { bool created; uint256 threshold; uint256[] oracleIDs; bool creationFailed; uint64 receivedAt; bytes32 messageHash; }",
  "function getReceivedDispute(bytes32 _disputeHash) view returns (ReceivedDispute)",
]);

/** The Court on the home chain: whether a case is ruled, and its ruling. Read on the live KlerosCore on 30 Nov 2026. */
export const klerosCoreAbi = parseAbi([
  "function disputes(uint256) view returns (uint96 courtID, address arbitrated, uint8 period, bool ruled, uint256 lastPeriodChange)",
  "function currentRuling(uint256 _disputeID) view returns (uint256 ruling, bool tied, bool overridden)",
]);
