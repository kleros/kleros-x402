/**
 * Buys the resource through the SDK. The receipt and the agreement land in ./payments/<paymentHash>/. On Arc the resource
 * is the image shop's picture: the delivered file is kept there too and checked against the SHA-256 the offer states.
 */
import { buy, DIR } from "./clients.ts";
import { onArc } from "./network.ts";
import { keepDelivery } from "./shop.ts";

async function main(): Promise<void> {
  const { response, receipt, body } = await buy();
  if (!onArc) {
    console.log({ status: response.status, body: new TextDecoder().decode(body), paymentHash: receipt.paymentHash });
    return;
  }
  console.log({ status: response.status, paymentHash: receipt.paymentHash, authorizeTx: receipt.settlement?.transaction });
  if (response.status !== 200) throw new Error(`Payment refused: ${response.status} ${new TextDecoder().decode(body)}`);
  console.log(keepDelivery(DIR, receipt.paymentHash, body));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
