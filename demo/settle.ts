/** The calls on the operator while a payment is in escrow, from the command line. */
import { pinataFolderPinner, pinataPinner } from "kleros-x402-sdk";
import type { Hex } from "viem";
import { claimRefunds, deliveryDispute, describe, follow, openDispute } from "./arc.ts";
import { buyerKey, DIR, gateway, kleros, merchantKey } from "./clients.ts";
import { onArc } from "./network.ts";

const USAGE = `usage: npm run settle -- <action> <paymentHash> [amount]   amounts in the token's base units, 10000 = 0.01 USDC
  payment                   read the payment
  payerAccept               payer: release the payment to the merchant
  merchantRefund <amount>   merchant: raise the total refunded to <amount>
  dispute <amount>          payer: dispute <amount>, pinning the agreement from ./payments; on Arc, with the delivered file
  captureIfUnchallenged     anyone, once the window closed without a dispute
  executeRuling             anyone, for a ruling the arbitrator could not settle itself
On Arc, also:
  status                    anyone: the payment's stage, and where its latest dispute is
  follow                    anyone: follow the payment until nothing happens without a party, settling what comes back
  settle                    anyone: apply what came back to Arc for the latest dispute, a ruling or a failure to open the case
  claimRefund               anyone: refund the buyer the juror fees of every case Arbitrum could not open`;

const [action, paymentHash, amount] = process.argv.slice(2);
const hash = paymentHash as Hex;
const disputeArgs = () => ({ paymentHash: hash, disputedAmount: BigInt(amount), agreementDir: DIR, pin: pinataPinner(process.env.PINATA_JWT!) });
const log = (line: string) => console.log(line);

type CourtClient = ReturnType<typeof kleros>["client"];
type Arc = ReturnType<typeof gateway>;
// The calls both operators have.
const actions: Record<string, (client: CourtClient | Arc["client"]) => Promise<unknown>> = {
  payment: (client) => client.payment(hash),
  payerAccept: (client) => client.payerAccept(hash),
  merchantRefund: (client) => client.merchantRefund(hash, BigInt(amount)),
  captureIfUnchallenged: (client) => client.captureIfUnchallenged(hash),
  executeRuling: (client) => client.executeRuling(hash),
};
// Arbitrum Sepolia: the dispute returns the Court case.
const courtActions: Record<string, (client: CourtClient) => Promise<unknown>> = {
  dispute: (client) => client.dispute(disputeArgs()),
};
// Arc: the dispute returns the local dispute ID, the Court case comes later; the rest follows it there and back.
const arcActions: Record<string, (arc: Arc) => Promise<unknown>> = {
  dispute: (arc) => openDispute(arc.client, deliveryDispute(DIR, hash, BigInt(amount), pinataFolderPinner(process.env.PINATA_JWT!)), log),
  status: async (arc) => {
    const status = await arc.client.status(hash, await arc.range(hash));
    log(describe(status));
    return status;
  },
  follow: async (arc) => {
    await follow(arc.client, hash, { range: await arc.range(hash), mined: arc.mined, log });
  },
  settle: async (arc) => {
    const { dispute } = await arc.client.status(hash, await arc.range(hash));
    if (!dispute) throw new Error(`Payment ${hash} has no dispute`);
    return arc.client.settle(dispute.disputeID);
  },
  claimRefund: async (arc) => {
    const status = await arc.client.status(hash, await arc.range(hash));
    if (status.failedDisputes.length === 0) log("every dispute of this payment had its case opened: no refund to claim");
    await claimRefunds(arc.client, hash, status, { mined: arc.mined, log });
  },
};

const own = (table: object) => Object.prototype.hasOwnProperty.call(table, action);
const known = own(actions) || own(onArc ? arcActions : courtActions);
const needsAmount = action === "merchantRefund" || action === "dispute";
if (!known || !paymentHash || (needsAmount && !amount)) {
  console.error(USAGE);
  process.exit(1);
}

async function main(): Promise<void> {
  const key = action === "merchantRefund" ? merchantKey() : buyerKey();
  let result: unknown;
  let wait: (tx: Hex) => Promise<{ status: string }>;
  if (onArc) {
    const arc = gateway(key);
    result = await (own(actions) ? actions[action](arc.client) : arcActions[action](arc));
    wait = (tx) => arc.publicClient.waitForTransactionReceipt({ hash: tx });
  } else {
    const { publicClient, client } = kleros(key);
    result = await (own(actions) ? actions[action](client) : courtActions[action](client));
    wait = (tx) => publicClient.waitForTransactionReceipt({ hash: tx });
  }
  // The one-call writes return the transaction hash; wait for it and report its status.
  if (typeof result === "string") {
    const receipt = await wait(result as Hex);
    console.log(receipt.status, result);
  } else if (result !== undefined) {
    console.log(result);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
