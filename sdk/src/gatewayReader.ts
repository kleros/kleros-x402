import { getAbiItem, isAddressEqual, zeroHash, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { STATUS, foreignGatewayAbi, homeGatewayAbi, klerosCoreAbi, klerosGatewayCaptureAuthorizerAbi } from "./contractTypes.ts";
import { deploymentFor, type KlerosX402Deployments, type KlerosX402GatewayDeployment } from "./deployments.ts";
import { DEFAULT_HOME_MAX_LOG_RANGE, DEFAULT_MAX_LOG_RANGE, logPager, type KlerosX402LogPaging } from "./logs.ts";

export {
  DEFAULT_HOME_MAX_LOG_RANGE,
  DEFAULT_MAX_LOG_RANGE,
  logPager,
  type KlerosX402BlockSource,
  type KlerosX402LogPager,
  type KlerosX402LogPaging,
  type KlerosX402LogQuery,
  type KlerosX402LogRead,
} from "./logs.ts";

// The read side of `KlerosGatewayCaptureAuthorizer`: the escrow and the operator on one chain (Arc testnet), the Court
// on another (Arbitrum Sepolia), a Veashi ForeignGateway and HomeGateway in between. It imports viem and nothing of
// Node, so a web page can follow a payment with it: `kleros-x402-sdk/gateway-reader`.

export interface KlerosX402GatewayReaderConfig {
  /** On the escrow's chain: the operator and the ForeignGateway. */
  publicClient: PublicClient<Transport, Chain>;
  /** On the Court's chain: needed to follow the case there, by `courtCase` and `status`. */
  homePublicClient?: PublicClient<Transport, Chain>;
  /** Our contracts by network, used before the SDK's own: for an operator deployed after this SDK version. */
  deployments?: KlerosX402Deployments;
  /**
   * How `status` reads the operator's logs on the escrow's chain: at most `maxRange` blocks per eth_getLogs, 10,000 by
   * default (rpc.testnet.arc.io's cap), halved while the RPC refuses. A plain viem client is enough.
   */
  logPaging?: KlerosX402LogPaging;
  /** How `courtCase` reads the HomeGateway's logs on the Court's chain: 10,000,000 blocks per eth_getLogs by default. */
  homeLogPaging?: KlerosX402LogPaging;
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

export type KlerosX402GatewayPayment = Awaited<ReturnType<KlerosX402GatewayReader["payment"]>>;
export type KlerosX402GatewayReader = ReturnType<typeof klerosX402GatewayReader>;

/** The operator's events about one payment that `status` reads; each has the payment hash as first topic. */
const paymentEvents = [
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "DisputeOpened" }),
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "DisputeCreationFailed" }),
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "PayerAccepted" }),
  getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "CapturedUnchallenged" }),
] as const;
const crossChainDisputeIncoming = getAbiItem({ abi: homeGatewayAbi, name: "CrossChainDisputeIncoming" });

export function klerosX402GatewayReader(config: KlerosX402GatewayReaderConfig) {
  const { publicClient, homePublicClient } = config;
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
  const home = () => {
    if (!homePublicClient) throw new Error(`homePublicClient, on chain ${homeChainId}, is required to follow the case`);
    return homePublicClient;
  };
  const courtCaseUrl = (caseNumber: bigint) => `${courtUrl}/#/cases/${caseNumber}/overview`;
  // One pager per chain for the reader's life: it keeps the chunk size the RPC answers, and what it read.
  const operatorLogs = logPager(publicClient, { recheck: config.logPaging?.recheck, maxRange: config.logPaging?.maxRange ?? DEFAULT_MAX_LOG_RANGE });
  const homeLogs =
    homePublicClient &&
    logPager(homePublicClient, { recheck: config.homeLogPaging?.recheck, maxRange: config.homeLogPaging?.maxRange ?? DEFAULT_HOME_MAX_LOG_RANGE });
  /** Cases found, by local dispute ID, with the block of their event: a case, once created, does not change. */
  const cases = new Map<bigint, { caseNumber: bigint; arbitrator: Address; blockNumber: bigint }>();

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
    const client = home();
    const fromBlock = range.homeFromBlock ?? deployment.homeFromBlock;
    const found = cases.get(disputeID);
    if (found && found.blockNumber >= fromBlock) {
      return { caseNumber: found.caseNumber, courtUrl: courtCaseUrl(found.caseNumber), arbitrator: found.arbitrator };
    }
    const logs = await homeLogs!(
      (from, to) =>
        client.getLogs({
          address: homeGateway,
          event: crossChainDisputeIncoming,
          args: { _arbitrable: operator, _arbitrableDisputeID: disputeID },
          fromBlock: from,
          toBlock: to,
          strict: true,
        }),
      { fromBlock, key: `CrossChainDisputeIncoming ${disputeID}` },
    );
    // The arbitrable's address alone does not say which chain it is on.
    const incoming = logs.find((log) => log.args._arbitrableChainId === BigInt(publicClient.chain.id));
    if (!incoming) return undefined;
    const caseNumber = incoming.args._arbitratorDisputeID;
    cases.set(disputeID, { caseNumber, arbitrator: incoming.args._arbitrator, blockNumber: incoming.blockNumber });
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
    /** The deployment this reader follows: the operator, the gateways, the Court. */
    deployment,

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
     * A payment's stage, from both chains' state and the operator's logs: what a page shows and what to call next.
     * Needs `homePublicClient`, and a `fromBlock` until the deployment records the operator's deploy block. The logs
     * are read up to the block whose time is `now`, read after the payment, so they hold every event its state
     * reflects; in chunks the RPC answers (`logPaging`); polling the same reader reads only the new blocks.
     */
    async status(paymentHash: Hex, range: KlerosX402LogRange = {}): Promise<KlerosX402PaymentStatus> {
      home();
      const fromBlock = range.fromBlock ?? deployment.fromBlock;
      if (fromBlock === undefined) throw new Error(`fromBlock is required on ${network}: the payment's authorization block or earlier`);
      // The payment first, then the block: a block read alongside could be older than the state, and the logs would
      // miss an event the state already shows, such as the DisputeCreationFailed that reopened it.
      const read = await payment(paymentHash);
      const { timestamp: now, number: head } = await publicClient.getBlock();
      if (read.status === "None") return { stage: "not-found", now, failedDisputes: [] };

      const allLogs = await operatorLogs(
        (from, to) => publicClient.getLogs({ address: operator, events: paymentEvents, fromBlock: from, toBlock: to, strict: true }),
        { fromBlock, toBlock: head, key: "payment events" },
      );
      const logs = allLogs.filter((log) => log.args._paymentHash.toLowerCase() === paymentHash.toLowerCase());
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
