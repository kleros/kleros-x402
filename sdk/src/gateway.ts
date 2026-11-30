import {
  getAbiItem,
  isAddressEqual,
  isHash,
  parseEventLogs,
  zeroHash,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { STATUS, foreignGatewayAbi, homeGatewayAbi, klerosCoreAbi, klerosGatewayCaptureAuthorizerAbi } from "./contractTypes.ts";
import { deploymentFor, type KlerosX402Deployments, type KlerosX402GatewayDeployment } from "./deployments.ts";
import { verifiedAgreementUri, type DisputeArgs } from "./dispute.ts";

// The client of `KlerosGatewayCaptureAuthorizer`: the escrow and the operator on one chain (Arc testnet), the Court on
// another (Arbitrum Sepolia), a Veashi ForeignGateway and HomeGateway in between. The flow is the same as
// `klerosX402Client`'s; what differs is where the case is and how a ruling, or a failure to create the case, comes back.

export interface KlerosX402GatewayConfig {
  /** On the escrow's chain: the operator and the ForeignGateway. */
  publicClient: PublicClient<Transport, Chain>;
  /** Needed for the calls that send transactions; its account is the caller. */
  walletClient?: WalletClient<Transport, Chain, Account>;
  /** On the Court's chain: needed to follow the case there, by `courtCase` and `status`. */
  homePublicClient?: PublicClient<Transport, Chain>;
  /** Our contracts by network, used before the SDK's own: for an operator deployed after this SDK version. */
  deployments?: KlerosX402Deployments;
}

/** Where the log reads start. */
export interface KlerosX402LogRange {
  /** On the escrow's chain: the payment's authorization block or earlier. Defaults to the deployment's `fromBlock`. */
  fromBlock?: bigint;
  /** On the Court's chain: where the case lookup starts. Defaults to the deployment's `homeFromBlock`. */
  homeFromBlock?: bigint;
}

/** Where a dispute is, in order. `delivered` is "on Arbitrum" for Arc; the last three are the failure path. */
export type KlerosX402DisputeStep =
  | "sent" // Created and relayed by the operator, crossing to the home chain.
  | "delivered" // On the home chain; the Court case is not created yet.
  | "case-open" // The Court case exists: `caseNumber`, `courtUrl`.
  | "ruled" // The Court ruled; the ruling is crossing back.
  | "ruling-received" // The ruling is on the escrow's chain: `settle(disputeID)` applies it.
  | "settlement-deferred" // The operator recorded the ruling but could not settle it: `settle(disputeID)` retries.
  | "executed" // The ruling was applied.
  | "creation-failed" // The home chain could not create the case; the failure is crossing back.
  | "failure-received" // The failure is on the escrow's chain: `settle(disputeID)` reopens the payment's window.
  | "reopened"; // The failure was applied: the payment is Authorized again, its juror fees refundable.

export interface KlerosX402DisputeProgress {
  /** The ForeignGateway's local dispute ID, which the operator keys disputes by. Not the Court case number. */
  disputeID: bigint;
  /** The hash both gateways know the dispute by. */
  disputeHash: Hex;
  step: KlerosX402DisputeStep;
  /** The Court case, once created on the home chain. */
  caseNumber?: bigint;
  courtUrl?: string;
  /** Once ruled: 0 refuse to arbitrate, 1 refund the payer, 2 pay the merchant. */
  ruling?: bigint;
}

/**
 * - `window-open`: the payer can dispute until `payment.disputeWindowEnd`, or release early.
 * - `window-closed`: unchallenged; `captureIfUnchallenged` pays the merchant.
 * - `in-court`: the latest dispute is on its way to the Court, there, or its ruling on its way back.
 * - `case-not-opened`: the home chain could not create the latest dispute's case; the payment is open to dispute again
 *    once the failure is applied (`dispute.step` is `reopened`), the juror fees refundable (`failedDisputes`).
 * - `settled`: `outcome` says how.
 */
export type KlerosX402PaymentStage = "not-found" | "window-open" | "window-closed" | "in-court" | "case-not-opened" | "settled";

export interface KlerosX402FailedDispute {
  disputeID: bigint;
  /** `claimable`: `claimRefund(disputeID)` pays the juror fees to the payer; `claimed`: paid. The bridging fee is lost. */
  refund: "claimable" | "claimed";
}

export interface KlerosX402PaymentStatus {
  stage: KlerosX402PaymentStage;
  /** The latest block's time on the escrow's chain, which the dispute window is compared with. */
  now: bigint;
  /** As `payment()` reads it; absent when not found. */
  payment?: KlerosX402GatewayPayment;
  /** The payment's latest dispute. */
  dispute?: KlerosX402DisputeProgress;
  /** How a settled payment ended. Absent while not settled, or when the logs read do not say. */
  outcome?: "captured" | "released-early" | "refunded" | "ruled";
  /** Every dispute the home chain could not create, oldest first. */
  failedDisputes: KlerosX402FailedDispute[];
}

export type KlerosX402GatewayPayment = Awaited<ReturnType<KlerosX402GatewayClient["payment"]>>;
export type KlerosX402GatewayClient = ReturnType<typeof klerosX402GatewayClient>;

/** The operator's events about one payment that `status` reads; each has the payment hash as first topic. */
const paymentEvents = [
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "DisputeOpened" }),
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "DisputeCreationFailed" }),
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "PayerAccepted" }),
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "CapturedUnchallenged" }),
] as const;
const crossChainDisputeIncoming = getAbiItem({ abi: homeGatewayAbi, name: "CrossChainDisputeIncoming" });

export function klerosX402GatewayClient(config: KlerosX402GatewayConfig) {
  const { publicClient, walletClient, homePublicClient } = config;
  // Reads and transactions on different chains would send value to a dead address.
  if (walletClient && walletClient.chain.id !== publicClient.chain.id) {
    throw new Error(`walletClient is on chain ${walletClient.chain.id}, publicClient on ${publicClient.chain.id}`);
  }
  const network = `eip155:${publicClient.chain.id}`;
  const found = deploymentFor(network, config.deployments);
  if (found.kind !== "gateway") throw new Error(`Kleros x402 on ${network} is arbitrated on the same chain: use klerosX402Client`);
  const deployment: KlerosX402GatewayDeployment = found;
  const { operator, foreignGateway, homeChainId, homeGateway, courtUrl } = deployment;
  if (homePublicClient && homePublicClient.chain.id !== homeChainId) {
    throw new Error(`homePublicClient is on chain ${homePublicClient.chain.id}, the Court of ${network} on ${homeChainId}`);
  }
  const contract = { address: operator, abi: klerosGatewayCaptureAuthorizerAbi } as const;
  const gateway = { address: foreignGateway, abi: foreignGatewayAbi } as const;
  const wallet = () => {
    if (!walletClient) throw new Error("walletClient is required to send transactions");
    return walletClient;
  };
  const home = () => {
    if (!homePublicClient) throw new Error(`homePublicClient, on chain ${homeChainId}, is required to follow the case`);
    return homePublicClient;
  };
  const mined = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status === "reverted") throw new Error(`Transaction ${hash} reverted`);
    return receipt;
  };
  const courtCaseUrl = (caseNumber: bigint) => `${courtUrl}/#/cases/${caseNumber}/overview`;

  async function payment(paymentHash: Hex) {
    const [
      [status, disputeWindowEnd, authorizedAmount, disputedAmount, lockedRefundAmount, disputeID, ruling, agreementURI, capturedAmount],
      paymentInfo,
    ] = await Promise.all([
      publicClient.readContract({ ...contract, functionName: "payments", args: [paymentHash] }),
      publicClient.readContract({ ...contract, functionName: "getPaymentInfo", args: [paymentHash] }),
    ]);
    return {
      status: STATUS[status],
      disputeWindowEnd,
      authorizedAmount,
      disputedAmount,
      lockedRefundAmount,
      disputeID,
      ruling,
      agreementURI,
      capturedAmount,
      paymentInfo,
    };
  }

  /**
   * The Court case of a dispute, from the HomeGateway's `CrossChainDisputeIncoming` for our operator and that local ID.
   * Undefined until the home chain has created it.
   */
  async function courtCase(disputeID: bigint, range: KlerosX402LogRange = {}) {
    const logs = await home().getLogs({
      address: homeGateway,
      event: crossChainDisputeIncoming,
      args: { _arbitrable: operator, _arbitrableDisputeID: disputeID },
      fromBlock: range.homeFromBlock ?? deployment.homeFromBlock,
      strict: true,
    });
    // The arbitrable's address alone does not say which chain it is on.
    const incoming = logs.find((log) => log.args._arbitrableChainId === BigInt(publicClient.chain.id));
    if (!incoming) return undefined;
    const caseNumber = incoming.args._arbitratorDisputeID;
    return { caseNumber, courtUrl: courtCaseUrl(caseNumber), arbitrator: incoming.args._arbitrator };
  }

  /** Where one of our disputes is. Ruling 0 and case 0 are real, so each step is read from a flag, never from a zero. */
  async function progress(disputeID: bigint, paymentStatus: string, range: KlerosX402LogRange): Promise<KlerosX402DisputeProgress> {
    const disputeHash = await publicClient.readContract({ ...gateway, functionName: "disputeIDtoHash", args: [disputeID] });
    const [[, ruledOrFailed, arbitrable], [ruling, creationFailed, executed]] = await Promise.all([
      publicClient.readContract({ ...gateway, functionName: "disputeHashtoDisputeData", args: [disputeHash] }),
      publicClient.readContract({ ...gateway, functionName: "receivedRulings", args: [disputeID] }),
    ]);
    if (!isAddressEqual(arbitrable, operator)) throw new Error(`Dispute ${disputeID} on the ForeignGateway is not this operator's`);
    const known = { disputeID, disputeHash };
    // Back on this chain.
    if (ruledOrFailed && creationFailed) return { ...known, step: executed ? "reopened" : "failure-received" };
    if (ruledOrFailed) {
      const step = !executed ? "ruling-received" : paymentStatus === "Resolved" ? "settlement-deferred" : "executed";
      const found = await courtCase(disputeID, range); // The case link stays useful after the ruling.
      return { ...known, step, ruling, ...(found && { caseNumber: found.caseNumber, courtUrl: found.courtUrl }) };
    }
    // Still on its way, or on the home chain.
    const received = await home().readContract({ address: homeGateway, abi: homeGatewayAbi, functionName: "getReceivedDispute", args: [disputeHash] });
    if (received.receivedAt === 0n) return { ...known, step: "sent" };
    if (received.creationFailed) return { ...known, step: "creation-failed" };
    if (!received.created) return { ...known, step: "delivered" };
    const found = await courtCase(disputeID, range);
    if (!found) {
      throw new Error(
        `The case of dispute ${disputeID} exists on chain ${homeChainId} but no CrossChainDisputeIncoming was found from block ${range.homeFromBlock ?? deployment.homeFromBlock}`,
      );
    }
    const { caseNumber, courtUrl: caseUrl, arbitrator } = found;
    const [, , , ruled] = await home().readContract({ address: arbitrator, abi: klerosCoreAbi, functionName: "disputes", args: [caseNumber] });
    if (!ruled) return { ...known, step: "case-open", caseNumber, courtUrl: caseUrl };
    const [courtRuling] = await home().readContract({ address: arbitrator, abi: klerosCoreAbi, functionName: "currentRuling", args: [caseNumber] });
    return { ...known, step: "ruled", caseNumber, courtUrl: caseUrl, ruling: courtRuling };
  }

  return {
    /** The Court's page for a case number, which `courtCase` gives; a local dispute ID is not one. */
    courtCaseUrl,

    /** Get payment information, `capturedAmount` included: what the merchant was paid so far. */
    payment,

    /** Get a payment dispute case data, by local dispute ID. Convenience only: jurors read the home chain. */
    async caseData(disputeID: bigint) {
      const data = await publicClient.readContract({ ...contract, functionName: "getCaseData", args: [disputeID] });
      return { ...data, status: STATUS[data.status] };
    },

    courtCase,

    /**
     * Payer only. Pins the agreement, pays the ForeignGateway's arbitration cost in the chain's native coin (USDC on Arc),
     * opens the dispute and relays it to the home chain in one transaction. Returns the local dispute ID: the Court
     * case comes later, from `courtCase` or `status`.
     */
    async dispute(args: DisputeArgs) {
      const signer = wallet();
      // The hash is also the name of the folder the buyer client stores the payment in.
      if (!isHash(args.paymentHash)) throw new Error(`Not a payment hash: ${args.paymentHash}`);
      const agreementURI = await verifiedAgreementUri(args, async () => {
        const info = await publicClient.readContract({ ...contract, functionName: "getPaymentInfo", args: [args.paymentHash] });
        return info.salt;
      });
      const arbitrator = await publicClient.readContract({ ...contract, functionName: "arbitrator" });
      // The fee goes to the arbitrator: only to the one this deployment names.
      if (!isAddressEqual(arbitrator, foreignGateway)) throw new Error(`The operator's arbitrator ${arbitrator} is not the ForeignGateway ${foreignGateway}`);
      const extraData = await publicClient.readContract({ ...contract, functionName: "arbitratorExtraData" });
      const value = await publicClient.readContract({ ...gateway, functionName: "arbitrationCost", args: [extraData] });
      const hash = await signer.writeContract({
        ...contract,
        functionName: "dispute",
        args: [args.paymentHash, args.disputedAmount, agreementURI],
        value,
      });
      // Only the mined event says which dispute ID is ours, and carries the amount after the contract's clamp.
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status === "reverted") throw new Error(`Dispute transaction ${hash} reverted`);
      const logs = receipt.logs.filter((log) => log.address.toLowerCase() === operator.toLowerCase());
      const [opened] = parseEventLogs({ abi: klerosGatewayCaptureAuthorizerAbi, eventName: "DisputeOpened", logs });
      if (!opened) throw new Error(`Transaction ${hash} did not open a dispute`);
      return { hash, disputeID: opened.args._disputeID, disputedAmount: opened.args._disputedAmount, agreementURI, arbitrationCost: value };
    },

    /**
     * Anyone. Applies what came back for a dispute: `ForeignGateway.executeRuling`, which calls the operator's `rule`,
     * or its `onDisputeCreationFailed` and the payment is open to dispute again; then the operator's `executeRuling`
     * if it deferred the settlement. Skips a step already done; fails while nothing has come back.
     */
    async settle(disputeID: bigint) {
      const signer = wallet();
      const disputeHash = await publicClient.readContract({ ...gateway, functionName: "disputeIDtoHash", args: [disputeID] });
      const [[, ruledOrFailed, arbitrable], [, creationFailed, executed]] = await Promise.all([
        publicClient.readContract({ ...gateway, functionName: "disputeHashtoDisputeData", args: [disputeHash] }),
        publicClient.readContract({ ...gateway, functionName: "receivedRulings", args: [disputeID] }),
      ]);
      if (!isAddressEqual(arbitrable, operator)) throw new Error(`Dispute ${disputeID} on the ForeignGateway is not this operator's`);
      if (!ruledOrFailed) throw new Error(`Nothing has come back from chain ${homeChainId} for dispute ${disputeID} yet`);
      const result: { gatewayHash?: Hex; operatorHash?: Hex } = {};
      if (!executed) {
        result.gatewayHash = await signer.writeContract({ ...gateway, functionName: "executeRuling", args: [disputeID] });
        await mined(result.gatewayHash);
      }
      if (!creationFailed) {
        const paymentHash = await publicClient.readContract({ ...contract, functionName: "disputeToPayment", args: [disputeID] });
        const [status] = await publicClient.readContract({ ...contract, functionName: "payments", args: [paymentHash] });
        if (STATUS[status] === "Resolved") {
          result.operatorHash = await signer.writeContract({ ...contract, functionName: "executeRuling", args: [paymentHash] });
          await mined(result.operatorHash);
        }
      }
      return result;
    },

    /** Anyone. Pays a failed dispute's juror fees to the payer; reverts while the gateway's keeper holds the fees. */
    claimRefund: async (disputeID: bigint) => wallet().writeContract({ ...contract, functionName: "claimRefund", args: [disputeID] }),

    /** Payer only. Releases the payment to the merchant before the dispute window ends. */
    payerAccept: async (paymentHash: Hex) =>
      wallet().writeContract({ ...contract, functionName: "payerAccept", args: [paymentHash] }),

    /** Merchant only. Raises the total refunded to the payer; refunding all settles the payment. */
    merchantRefund: async (paymentHash: Hex, newTotal: bigint) =>
      wallet().writeContract({ ...contract, functionName: "merchantRefund", args: [paymentHash, newTotal] }),

    /** Anyone, once the dispute window closed without a dispute. */
    captureIfUnchallenged: async (paymentHash: Hex) =>
      wallet().writeContract({ ...contract, functionName: "captureIfUnchallenged", args: [paymentHash] }),

    /** Anyone, for a ruling the operator could not settle in `rule`. `settle(disputeID)` calls it when needed. */
    executeRuling: async (paymentHash: Hex) =>
      wallet().writeContract({ ...contract, functionName: "executeRuling", args: [paymentHash] }),

    /**
     * A payment's stage, from both chains' state and the operator's logs: what a page shows and what to call next.
     * Needs `homePublicClient`, and a `fromBlock` until the deployment records the operator's deploy block.
     */
    async status(paymentHash: Hex, range: KlerosX402LogRange = {}): Promise<KlerosX402PaymentStatus> {
      home();
      const fromBlock = range.fromBlock ?? deployment.fromBlock;
      if (fromBlock === undefined) throw new Error(`fromBlock is required on ${network}: the payment's authorization block or earlier`);
      const [read, { timestamp: now }] = await Promise.all([payment(paymentHash), publicClient.getBlock()]);
      if (read.status === "None") return { stage: "not-found", now, failedDisputes: [] };

      const logs = (await publicClient.getLogs({ address: operator, events: paymentEvents, fromBlock, strict: true })).filter(
        (log) => log.args._paymentHash.toLowerCase() === paymentHash.toLowerCase(),
      );
      const idsOf = (eventName: string) =>
        logs.flatMap((log) => (log.eventName === eventName && "_disputeID" in log.args ? [log.args._disputeID] : []));
      const failedDisputes = await Promise.all(
        idsOf("DisputeCreationFailed").map(async (disputeID): Promise<KlerosX402FailedDispute> => {
          const pending = await publicClient.readContract({ ...gateway, functionName: "pendingRefunds", args: [disputeID] });
          return { disputeID, refund: pending === zeroHash ? "claimed" : "claimable" };
        }),
      );
      const inDispute = read.status === "Disputed" || read.status === "Resolved";
      const latest = inDispute ? read.disputeID : idsOf("DisputeOpened").at(-1);
      const dispute = latest === undefined ? undefined : await progress(latest, read.status, range);
      const base = { now, payment: read, failedDisputes, ...(dispute && { dispute }) };

      if (read.status === "Authorized") {
        if (now >= BigInt(read.disputeWindowEnd)) return { ...base, stage: "window-closed" };
        return { ...base, stage: dispute?.step === "reopened" ? "case-not-opened" : "window-open" };
      }
      if (inDispute) {
        const failing = dispute?.step === "creation-failed" || dispute?.step === "failure-received";
        return { ...base, stage: failing ? "case-not-opened" : "in-court" };
      }
      // Captured or Voided. A ruling is read from the dispute's state, the two captures without a dispute from the logs.
      const has = (eventName: string) => logs.some((log) => log.eventName === eventName);
      const outcome =
        dispute?.step === "executed"
          ? "ruled"
          : read.status === "Voided"
            ? "refunded"
            : has("PayerAccepted")
              ? "released-early"
              : has("CapturedUnchallenged")
                ? "captured"
                : undefined;
      return { ...base, stage: "settled", ...(outcome && { outcome }) };
    },
  };
}
