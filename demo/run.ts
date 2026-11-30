/** One demo scenario per call: a purchase, then its settlement path. */
import { pinataFolderPinner, pinataPinner } from "kleros-x402-sdk";
import type { Hex } from "viem";
import { deliveryDispute, follow, openDispute } from "./arc.ts";
import { buy, buyerKey, DIR, gateway, kleros, merchantKey } from "./clients.ts";
import { onArc } from "./network.ts";
import { keepDelivery } from "./shop.ts";

const USAGE = `usage: npm run demo -- <scenario>
  capture   pay, wait for the dispute window to close, captureIfUnchallenged
  release   pay, payerAccept
  refund    pay, merchantRefund of the full amount
  dispute   pay, dispute the full amount
  partial   pay, dispute half the amount
  shop      Arc only: pay for the picture and check it; dispute the full amount if it is the wrong file, else payerAccept
On Arc every purchase checks the delivered file, and a dispute is followed to its end: on Arbitrum, the case, the ruling,
back on Arc, settled. Ctrl-C stops following; npm run settle -- follow <paymentHash> picks it up again.`;

const [scenario] = process.argv.slice(2);
if (!["capture", "release", "refund", "dispute", "partial", ...(onArc ? ["shop"] : [])].includes(scenario)) {
  console.error(USAGE);
  process.exit(1);
}

async function main(): Promise<void> {
  const { response, receipt, body } = await buy();
  if (response.status !== 200) throw new Error(`Payment refused: ${response.status} ${JSON.stringify(receipt.settlement)}`);
  const paymentHash = receipt.paymentHash;
  const amount = BigInt(receipt.paymentInfo.maxAmount);
  console.log({ scenario, paymentHash, authorizeTx: receipt.settlement?.transaction });
  const delivery = onArc ? keepDelivery(DIR, paymentHash, body) : undefined;
  if (delivery) console.log(delivery);

  const key = scenario === "refund" ? merchantKey() : buyerKey();
  const arc = onArc ? gateway(key) : undefined;
  const court = onArc ? undefined : kleros(key);
  const client = arc?.client ?? court!.client;
  const report = async (action: string, tx: Hex) => {
    const { status } = arc ? await arc.mined(tx) : await court!.publicClient.waitForTransactionReceipt({ hash: tx });
    console.log({ action, tx, status });
  };

  /** On Arc: opens the dispute, pinning the agreement with the delivered file kept above, then follows it to its end. */
  const disputeOnArc = async (disputedAmount: bigint) => {
    const args = deliveryDispute(DIR, paymentHash, disputedAmount, pinataFolderPinner(process.env.PINATA_JWT!));
    await openDispute(arc!.client, args, console.log);
    await follow(arc!.client, paymentHash, { range: await arc!.range(paymentHash), mined: arc!.mined, log: console.log });
  };

  switch (scenario) {
    case "release":
      return report("payerAccept", await client.payerAccept(paymentHash));
    case "refund":
      return report("merchantRefund", await client.merchantRefund(paymentHash, amount));
    case "shop":
      if (delivery?.verdict === "right file") return report("payerAccept", await client.payerAccept(paymentHash));
      return disputeOnArc(amount);
    case "dispute":
    case "partial": {
      const disputedAmount = scenario === "dispute" ? amount : amount / 2n;
      if (arc) return disputeOnArc(disputedAmount);
      const opened = await court!.client.dispute({ paymentHash, disputedAmount, agreementDir: DIR, pin: pinataPinner(process.env.PINATA_JWT!) });
      console.log({ action: "dispute", tx: opened.hash, disputeID: opened.disputeID, disputedAmount: opened.disputedAmount, agreementURI: opened.agreementURI, courtUrl: opened.courtUrl });
      return;
    }
    case "capture": {
      const { disputeWindowEnd } = await client.payment(paymentHash);
      const closesAt = new Date(Number(disputeWindowEnd) * 1000);
      console.log(`window closes at ${closesAt.toISOString()}, waiting`);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, closesAt.getTime() + 15_000 - Date.now()))); // 15 s over the block clock
      return report("captureIfUnchallenged", await client.captureIfUnchallenged(paymentHash));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
