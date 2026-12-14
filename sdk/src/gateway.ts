import { isAddressEqual, isHash, parseEventLogs, type Account, type Chain, type Hex, type Transport, type WalletClient } from "viem";
import { STATUS, foreignGatewayAbi, klerosGatewayCaptureAuthorizerAbi } from "./contractTypes.ts";
import { verifiedAgreementFolderUri, verifiedAgreementUri, type DeliveryDisputeArgs, type DisputeArgs } from "./dispute.ts";
import { klerosX402GatewayReader, type KlerosX402GatewayReaderConfig } from "./gatewayReader.ts";

// The client of `KlerosGatewayCaptureAuthorizer`: the reader's calls, plus the ones that send transactions. The flow is
// `klerosX402Client`'s; what differs is where the case is and how a ruling, or a failure to create the case, comes back.

export interface KlerosX402GatewayConfig extends KlerosX402GatewayReaderConfig {
  /** Needed for the calls that send transactions; its account is the caller. */
  walletClient?: WalletClient<Transport, Chain, Account>;
}

export type KlerosX402GatewayClient = ReturnType<typeof klerosX402GatewayClient>;

/**
 * The agreement of a gateway dispute: with the delivered file, pinned together in one folder (`pinFolder`), which the
 * Arc template tells jurors to open; or as for `klerosX402Client`, the agreement alone or its URI.
 */
export type GatewayDisputeArgs = DisputeArgs | DeliveryDisputeArgs;

export function klerosX402GatewayClient(config: KlerosX402GatewayConfig) {
  const { publicClient, walletClient } = config;
  // Reads and transactions on different chains would send value to a dead address.
  if (walletClient && walletClient.chain.id !== publicClient.chain.id) {
    throw new Error(`walletClient is on chain ${walletClient.chain.id}, publicClient on ${publicClient.chain.id}`);
  }
  const reader = klerosX402GatewayReader(config);
  const { operator, foreignGateway, homeChainId } = reader.deployment;
  const contract = { address: operator, abi: klerosGatewayCaptureAuthorizerAbi } as const;
  const gateway = { address: foreignGateway, abi: foreignGatewayAbi } as const;
  const wallet = () => {
    if (!walletClient) throw new Error("walletClient is required to send transactions");
    return walletClient;
  };
  const mined = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status === "reverted") throw new Error(`Transaction ${hash} reverted`);
    return receipt;
  };

  return {
    ...reader,

    /**
     * Payer only. Pins the agreement, with the delivered file when given `deliveredFile` and `pinFolder`, pays the
     * ForeignGateway's arbitration cost in the chain's native coin (USDC on Arc), opens the dispute and relays it to the
     * home chain in one transaction. Returns the local dispute ID: the Court case comes later, from `courtCase` or
     * `status`.
     */
    async dispute(args: GatewayDisputeArgs) {
      const signer = wallet();
      // The hash is also the name of the folder the buyer client stores the payment in.
      if (!isHash(args.paymentHash)) throw new Error(`Not a payment hash: ${args.paymentHash}`);
      const readSalt = async () => {
        const info = await publicClient.readContract({ ...contract, functionName: "getPaymentInfo", args: [args.paymentHash] });
        return info.salt;
      };
      const agreementURI = "pinFolder" in args ? await verifiedAgreementFolderUri(args, readSalt) : await verifiedAgreementUri(args, readSalt);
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

    /** Anyone. Pays a failed dispute's juror fees to the payer; reverts while the gateway's unwithdrawn juror-fee balance is below the refund. */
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
  };
}
