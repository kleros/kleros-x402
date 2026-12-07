import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, isAddressEqual, keccak256, toBytes, zeroAddress, type Account, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, EIP3009_TOKEN_COLLECTOR_ADDRESS, type AuthCaptureEip3009Payload } from "@x402/evm";
import type { PaymentRequired } from "@x402/core/types";
import { deploymentFor, findDeployment, withOperator, type KlerosX402Deployments, type KlerosX402GatewayDeployment } from "../src/deployments.ts";
import { klerosX402PaymentOption } from "../src/merchant.ts";
import { createPayment, selectRequirements, type KlerosX402BuyerConfig } from "../src/buyer.ts";
import { klerosX402Client } from "../src/dispute.ts";
import { klerosX402GatewayClient } from "../src/gateway.ts";

const ARC = "eip155:5042002";
const arcEntry = findDeployment(ARC) as KlerosX402GatewayDeployment;
const recorded = "0x9b724cb029F098a62f64F0163c35D708F0fb2aC4";
/** Another Arc operator, e.g. the app's own deployment, which an app passes in. */
const operator = "0x7777777777777777777777777777777777777777";
const overridden: KlerosX402Deployments = { [ARC]: { ...arcEntry, operator } };
/** The entry with its operator not deployed: a zero placeholder. */
const placeholder: KlerosX402Deployments = { [ARC]: { ...arcEntry, operator: zeroAddress } };
const arcUsdc = "0x3600000000000000000000000000000000000000"; // ERC-20 interface of Arc's native USDC, 6 decimals.
const merchant = "0x3333333333333333333333333333333333333333";

const clientOn = (id: number) => ({ chain: { id } }) as unknown as PublicClient<Transport, Chain>;
const walletOn = (id: number) => ({ chain: { id } }) as unknown as WalletClient<Transport, Chain, Account>;

test("the Arc entry is a gateway deployment against the canonical escrow, with the deployed operator and its deploy block", () => {
  assert.equal(arcEntry.kind, "gateway");
  assert.equal(arcEntry.operator, recorded);
  assert.equal(deploymentFor(ARC), arcEntry);
  // The canonical addresses, as x402 knows them: no address patch for Arc (settling there needs the gas patch).
  assert.equal(arcEntry.authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS);
  assert.equal(arcEntry.tokenCollector, EIP3009_TOKEN_COLLECTOR_ADDRESS);
  for (const address of [arcEntry.operator, arcEntry.authCaptureEscrow, arcEntry.tokenCollector, arcEntry.foreignGateway, arcEntry.homeGateway]) {
    assert.equal(address, getAddress(address), "checksummed");
  }
  assert.equal(arcEntry.foreignGateway, "0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37");
  assert.equal(arcEntry.homeGateway, "0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5");
  assert.equal(arcEntry.homeChainId, 421614);
  assert.equal(arcEntry.homeFromBlock, 332549495n);
  assert.equal(arcEntry.fromBlock, 74933790n, "the operator's deploy block");
  assert.match(arcEntry.courtUrl, /^https:\/\/[^/]+$/, "a base URL without a path");
  assert.equal(deploymentFor("eip155:421614").kind, "court");
});

test("overrides come before the SDK's entries, and a placeholder operator still fails loudly", () => {
  assert.equal(deploymentFor(ARC, overridden).operator, operator);
  assert.equal(deploymentFor("eip155:421614", overridden), findDeployment("eip155:421614"), "other networks keep the SDK's entry");
  assert.throws(() => deploymentFor(ARC, placeholder), /not deployed on eip155:5042002 yet/);
  assert.throws(() => deploymentFor("eip155:8453", overridden), /no deployment on eip155:8453/);
});

test("withOperator puts a deployed operator, and a gateway operator's deploy block, into the SDK's entry", () => {
  assert.deepEqual(withOperator(ARC, operator, 74900000n), { [ARC]: { ...arcEntry, operator, fromBlock: 74900000n } });
  assert.deepEqual(withOperator("eip155:421614", operator), { "eip155:421614": { ...findDeployment("eip155:421614"), operator } });
  assert.equal(deploymentFor(ARC, withOperator(ARC, operator)).operator, operator);
  assert.equal((withOperator(ARC, operator)[ARC] as KlerosX402GatewayDeployment).fromBlock, undefined, "another operator keeps no recorded block");
  assert.throws(() => withOperator("eip155:8453", operator), /no deployment on eip155:8453/);
});

test("the merchant's Arc route names the recorded operator, or the overriding one, and the canonical escrow; a placeholder fails", () => {
  const token = { name: "USDC", version: "2" };
  const option = klerosX402PaymentOption({ network: ARC, token, deployments: overridden });
  assert.equal(option.network, ARC);
  assert.equal(option.extra.captureAuthorizer, operator);
  assert.equal(option.extra.authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS);
  assert.equal(klerosX402PaymentOption({ network: ARC, token }).extra.captureAuthorizer, recorded);
  assert.throws(() => klerosX402PaymentOption({ network: ARC, token, deployments: placeholder }), /not deployed on eip155:5042002 yet/);
});

// Anvil's second default key, which is public: never fund it.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

function arcOffer(captureAuthorizer: string) {
  const option = klerosX402PaymentOption({ network: ARC, token: { name: "USDC", version: "2" }, deployments: overridden });
  const offer = { ...option, extra: { ...option.extra, captureAuthorizer }, asset: arcUsdc, amount: "10000", payTo: merchant, maxTimeoutSeconds: 300 };
  const paymentRequired: PaymentRequired = { x402Version: 2, resource: { url: "https://shop.example/bulb.png" }, accepts: [offer] };
  return { offer, paymentRequired };
}

test("the buyer pays an Arc offer into the overriding operator through the canonical collector", async () => {
  const config: KlerosX402BuyerConfig = { account, dir: mkdtempSync(join(tmpdir(), "kleros-x402-")), asset: arcUsdc, maxAmount: 10000n, deployments: overridden };
  const { paymentRequired } = arcOffer(operator);
  const selected = selectRequirements(config, paymentRequired);
  const payment = await createPayment(config, paymentRequired, selected, keccak256(toBytes("agreement")));
  assert.equal(payment.paymentInfo.operator, operator);
  assert.equal((payment.payload.payload as AuthCaptureEip3009Payload).authorization.to, EIP3009_TOKEN_COLLECTOR_ADDRESS);
});

test("without an override, the buyer takes only an Arc offer into the recorded operator, not another or the zero address", () => {
  const config: KlerosX402BuyerConfig = { account, dir: mkdtempSync(join(tmpdir(), "kleros-x402-")), asset: arcUsdc, maxAmount: 10000n };
  assert.equal(selectRequirements(config, arcOffer(recorded).paymentRequired).extra.captureAuthorizer, recorded);
  for (const captureAuthorizer of [operator, zeroAddress]) {
    assert.throws(() => selectRequirements(config, arcOffer(captureAuthorizer).paymentRequired), /offers no auth-capture payment into the Kleros operator/);
  }
});

test("each client takes only its own kind of network", () => {
  assert.throws(() => klerosX402Client({ publicClient: clientOn(5042002) }), /goes through a ForeignGateway: use klerosX402GatewayClient/);
  assert.throws(() => klerosX402GatewayClient({ publicClient: clientOn(421614) }), /arbitrated on the same chain: use klerosX402Client/);
  assert.doesNotThrow(() => klerosX402GatewayClient({ publicClient: clientOn(5042002) }));
  assert.throws(() => klerosX402GatewayClient({ publicClient: clientOn(5042002), deployments: placeholder }), /not deployed on eip155:5042002 yet/);
  assert.doesNotThrow(() => klerosX402GatewayClient({ publicClient: clientOn(5042002), deployments: overridden }));
});

test("the gateway client refuses a wallet on another chain, and a home client off the Court's chain", () => {
  const publicClient = clientOn(5042002);
  assert.throws(
    () => klerosX402GatewayClient({ publicClient, walletClient: walletOn(421614), deployments: overridden }),
    /walletClient is on chain 421614, publicClient on 5042002/,
  );
  assert.throws(
    () => klerosX402GatewayClient({ publicClient, homePublicClient: clientOn(84532), deployments: overridden }),
    /homePublicClient is on chain 84532, the Court of eip155:5042002 on 421614/,
  );
});
