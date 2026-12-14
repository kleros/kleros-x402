/**
 * The gateway path's flows that run.ts and settle.ts share on Arc: open a dispute, follow it to its end (sent, on
 * Arbitrum, the case, ruled, back on Arc, settled), and claim the juror fees of a case Arbitrum could not open.
 * Everything here goes through the SDK's `klerosX402GatewayClient`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  DeliveryDisputeArgs,
  FolderPinner,
  GatewayDisputeArgs,
  KlerosX402GatewayClient,
  KlerosX402LogRange,
  KlerosX402PaymentStatus,
} from "kleros-x402-sdk";
import { formatUnits, type Hex } from "viem";
import { DELIVERED_FILE } from "./shop.ts";

/** The client calls the flows make. */
export type ArcClient = Pick<KlerosX402GatewayClient, "dispute" | "status" | "settle" | "claimRefund">;
type Log = (line: string) => void;

const RULINGS: Record<string, string> = {
  "0": "refused to arbitrate, which pays the merchant",
  "1": "refund the buyer",
  "2": "pay the merchant",
};
const ruling = (value?: bigint) => (value === undefined ? "unknown" : (RULINGS[String(value)] ?? `ruling ${value}`));
const date = (seconds: number | bigint) => new Date(Number(seconds) * 1000).toISOString();
/** A viem error's first line, without the request dump. */
const reason = (error: unknown) =>
  ((error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error))).split("\n")[0];

/**
 * The dispute on Arc: the agreement and the file the buyer kept, `<dir>/<paymentHash>/delivered.png`, pinned together as
 * one folder, whose URI the payment records for jurors.
 */
export function deliveryDispute(dir: string, paymentHash: Hex, disputedAmount: bigint, pinFolder: FolderPinner): DeliveryDisputeArgs {
  const deliveredFile = join(dir, paymentHash, DELIVERED_FILE);
  if (!existsSync(deliveredFile)) {
    throw new Error(`No delivered file at ${deliveredFile}: on Arc, npm run buy and npm run demo keep the file received`);
  }
  return { paymentHash, disputedAmount, agreementDir: dir, deliveredFile, pinFolder };
}

/**
 * Payer only. Pins the agreement, with the delivered file when given, pays the arbitration cost in native USDC and
 * sends the dispute to Arbitrum.
 */
export async function openDispute(client: Pick<ArcClient, "dispute">, args: GatewayDisputeArgs, log: Log) {
  const opened = await client.dispute(args);
  const pinned = "pinFolder" in args ? `agreement and delivered file ${opened.agreementURI}` : `agreement ${opened.agreementURI || "none"}`;
  log(
    `dispute ${opened.disputeID} opened in ${opened.hash}: ${opened.disputedAmount} disputed, ` +
      `arbitration cost ${formatUnits(opened.arbitrationCost, 18)} USDC, ${pinned}`,
  );
  log("waiting for the case on Arbitrum");
  return opened;
}

/** One line for where a payment is. */
export function describe(status: KlerosX402PaymentStatus): string {
  const { payment, dispute } = status;
  if (status.stage === "not-found") return "payment not found on Arc";
  if (status.stage === "window-open") return `dispute window open until ${date(payment!.disputeWindowEnd)}`;
  if (status.stage === "window-closed") return "dispute window closed without a dispute: captureIfUnchallenged pays the merchant";
  if (status.stage === "settled") {
    const paid = `${payment!.capturedAmount} of ${payment!.authorizedAmount} paid to the merchant`;
    switch (status.outcome) {
      case "captured":
        return `settled, the window closed unchallenged: ${paid}`;
      case "released-early":
        return `settled, the buyer released the payment early: ${paid}`;
      case "refunded":
        return `settled, refunded to the buyer: ${paid}`;
      case "ruled":
        return `settled by the ruling, ${ruling(dispute?.ruling)}: ${paid}`;
      default:
        return `settled: ${paid}`;
    }
  }
  const id = `dispute ${dispute!.disputeID}`;
  switch (dispute!.step) {
    case "sent":
      return `${id}: sent, on its way to Arbitrum`;
    case "delivered":
      return `${id}: on Arbitrum, waiting for the case on Arbitrum`;
    case "case-open":
      return `${id}: on Arbitrum, case ${dispute!.caseNumber}: ${dispute!.courtUrl}`;
    case "ruled":
      return `${id}: case ${dispute!.caseNumber} ruled, ${ruling(dispute!.ruling)}; the ruling is on its way back to Arc`;
    case "ruling-received":
      return `${id}: the ruling is back on Arc, ${ruling(dispute!.ruling)}`;
    case "settlement-deferred":
      return `${id}: the operator recorded the ruling, ${ruling(dispute!.ruling)}, and deferred the settlement`;
    case "executed":
      return `${id}: the ruling was applied, ${ruling(dispute!.ruling)}`;
    case "creation-failed":
      return `${id}: Arbitrum could not create the case; the failure is on its way back to Arc`;
    case "failure-received":
      return `${id}: the failure to create the case is back on Arc`;
    case "reopened":
      return `${id}: the case was not opened; the payment is open to dispute again until ${date(payment!.disputeWindowEnd)}`;
  }
}

/** Steps that wait for `settle(disputeID)`. */
const TO_SETTLE = new Set(["ruling-received", "settlement-deferred", "failure-received"]);
/** Where following stops: nothing more will happen without a party's call. */
const finished = (status: KlerosX402PaymentStatus) =>
  status.stage === "not-found" ||
  status.stage === "window-open" ||
  status.stage === "window-closed" ||
  status.stage === "settled" ||
  status.dispute?.step === "reopened";

export interface FollowOptions {
  /** Where the log reads start: the payment's authorization block, or the operator's deploy block. */
  range: KlerosX402LogRange;
  /** Waits for a transaction; throws when it reverted. */
  mined: (hash: Hex) => Promise<unknown>;
  log: Log;
  sleep?: (ms: number) => Promise<unknown>;
  /** Between two reads of the payment. Default 30 s. */
  intervalMs?: number;
  /** Errors in a row before giving up. Default 5. */
  maxErrors?: number;
}

/**
 * Anyone. Pays the payer the juror fees of every dispute Arbitrum could not create. The gateway's refund reverts while
 * its unwithdrawn juror-fee balance is below the refund: that is reported, and the claim can be made again later.
 */
export async function claimRefunds(client: Pick<ArcClient, "claimRefund">, paymentHash: Hex, status: KlerosX402PaymentStatus, { mined, log }: Pick<FollowOptions, "mined" | "log">) {
  for (const { disputeID, refund } of status.failedDisputes) {
    if (refund === "claimed") {
      log(`dispute ${disputeID}: juror fees already refunded to the buyer`);
      continue;
    }
    try {
      const hash = await client.claimRefund(disputeID);
      await mined(hash);
      log(`dispute ${disputeID}: juror fees refunded to the buyer in ${hash}`);
    } catch (error) {
      log(
        `dispute ${disputeID}: juror fees not refunded yet (${reason(error)}); the gateway's juror-fee balance may be short, ` +
          `claim again with: npm run settle -- claimRefund ${paymentHash}`,
      );
    }
  }
}

/**
 * Follows a payment until nothing more happens without a party: prints each new step, settles what comes back to Arc,
 * then claims the juror fees of cases that could not be opened. Returns the last status read.
 */
export async function follow(client: ArcClient, paymentHash: Hex, options: FollowOptions): Promise<KlerosX402PaymentStatus> {
  const { range, log, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), intervalMs = 30_000, maxErrors = 5 } = options;
  let last = "";
  let errors = 0;
  for (;;) {
    try {
      const status = await client.status(paymentHash, range);
      const line = describe(status);
      if (line !== last) log((last = line));
      if (finished(status)) {
        if (status.failedDisputes.length > 0) await claimRefunds(client, paymentHash, status, options);
        return status;
      }
      if (status.dispute && TO_SETTLE.has(status.dispute.step)) {
        const { gatewayHash, operatorHash } = await client.settle(status.dispute.disputeID);
        if (gatewayHash || operatorHash) {
          const calls = [gatewayHash && `ForeignGateway.executeRuling in ${gatewayHash}`, operatorHash && `the operator's executeRuling in ${operatorHash}`];
          log(`dispute ${status.dispute.disputeID}: applied on Arc, ${calls.filter(Boolean).join(", then ")}`);
          errors = 0;
          continue; // Read the result at once.
        }
      }
      errors = 0;
    } catch (error) {
      if (++errors >= maxErrors) throw error;
      log(`${reason(error)}; trying again`);
    }
    await sleep(intervalMs);
  }
}
