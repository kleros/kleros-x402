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
const arcPlaceholder = findDeployment(ARC) as KlerosX402GatewayDeployment;
const operator = "0x7777777777777777777777777777777777777777";
/** The Arc entry once deployed, as a script passes it before the SDK records the address. */
const deployed: KlerosX402Deployments = { [ARC]: { ...arcPlaceholder, operator } };
const arcUsdc = "0x3600000000000000000000000000000000000000"; // ERC-20 interface of Arc's native USDC, 6 decimals.
const merchant = "0x3333333333333333333333333333333333333333";

const clientOn = (id: number) => ({ chain: { id } }) as unknown as PublicClient<Transport, Chain>;
const walletOn = (id: number) => ({ chain: { id } }) as unknown as WalletClient<Transport, Chain, Account>;

test("the Arc entry is a gateway deployment against the canonical escrow, its operator a placeholder until deployed", () => {
  assert.equal(arcPlaceholder.kind, "gateway");
  assert.ok(isAddressEqual(arcPlaceholder.operator, zeroAddress));
  assert.throws(() => deploymentFor(ARC), /not deployed on eip155:5042002 yet/);
  // The canonical addresses, as x402 knows them: no address patch for Arc (settling there needs the gas patch).
  assert.equal(arcPlaceholder.authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS);
  assert.equal(arcPlaceholder.tokenCollector, EIP3009_TOKEN_COLLECTOR_ADDRESS);
  for (const address of [arcPlaceholder.authCaptureEscrow, arcPlaceholder.tokenCollector, arcPlaceholder.foreignGateway, arcPlaceholder.homeGateway]) {
    assert.equal(address, getAddress(address), "checksummed");
  }
  assert.equal(arcPlaceholder.foreignGateway, "0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37");
  assert.equal(arcPlaceholder.homeGateway, "0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5");
  assert.equal(arcPlaceholder.homeChainId, 421614);
  assert.equal(arcPlaceholder.homeFromBlock, 332549495n);
  assert.equal(arcPlaceholder.fromBlock, undefined, "known once the operator is deployed");
  assert.match(arcPlaceholder.courtUrl, /^https:\/\/[^/]+$/, "a base URL without a path");
  assert.equal(deploymentFor("eip155:421614").kind, "court");
});

test("overrides come before the SDK's entries, and a placeholder operator still fails loudly", () => {
  assert.equal(deploymentFor(ARC, deployed).operator, operator);
  assert.equal(deploymentFor("eip155:421614", deployed), findDeployment("eip155:421614"), "other networks keep the SDK's entry");
  assert.throws(() => deploymentFor(ARC, { [ARC]: arcPlaceholder }), /not deployed on eip155:5042002 yet/);
  assert.throws(() => deploymentFor("eip155:8453", deployed), /no deployment on eip155:8453/);
});

test("withOperator puts a deployed operator, and a gateway operator's deploy block, into the SDK's entry", () => {
  assert.deepEqual(withOperator(ARC, operator, 74900000n), { [ARC]: { ...arcPlaceholder, operator, fromBlock: 74900000n } });
  assert.deepEqual(withOperator("eip155:421614", operator), { "eip155:421614": { ...findDeployment("eip155:421614"), operator } });
  assert.equal(deploymentFor(ARC, withOperator(ARC, operator)).operator, operator);
  assert.throws(() => withOperator("eip155:8453", operator), /no deployment on eip155:8453/);
});

test("the merchant's Arc route names the overriding operator and the canonical escrow, and fails without one", () => {
  const token = { name: "USDC", version: "2" };
  const option = klerosX402PaymentOption({ network: ARC, token, deployments: deployed });
  assert.equal(option.network, ARC);
  assert.equal(option.extra.captureAuthorizer, operator);
  assert.equal(option.extra.authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS);
  assert.throws(() => klerosX402PaymentOption({ network: ARC, token }), /not deployed on eip155:5042002 yet/);
});

// Anvil's second default key, which is public: never fund it.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

function arcOffer(captureAuthorizer: string) {
  const option = klerosX402PaymentOption({ network: ARC, token: { name: "USDC", version: "2" }, deployments: deployed });
  const offer = { ...option, extra: { ...option.extra, captureAuthorizer }, asset: arcUsdc, amount: "10000", payTo: merchant, maxTimeoutSeconds: 300 };
  const paymentRequired: PaymentRequired = { x402Version: 2, resource: { url: "https://shop.example/bulb.png" }, accepts: [offer] };
  return { offer, paymentRequired };
}

test("the buyer pays an Arc offer into the overriding operator through the canonical collector", async () => {
  const config: KlerosX402BuyerConfig = { account, dir: mkdtempSync(join(tmpdir(), "kleros-x402-")), asset: arcUsdc, maxAmount: 10000n, deployments: deployed };
  const { paymentRequired } = arcOffer(operator);
  const selected = selectRequirements(config, paymentRequired);
  const payment = await createPayment(config, paymentRequired, selected, keccak256(toBytes("agreement")));
  assert.equal(payment.paymentInfo.operator, operator);
  assert.equal((payment.payload.payload as AuthCaptureEip3009Payload).authorization.to, EIP3009_TOKEN_COLLECTOR_ADDRESS);
});

test("without an override, the buyer refuses every Arc offer, even one naming the zero placeholder as operator", () => {
  const config: KlerosX402BuyerConfig = { account, dir: mkdtempSync(join(tmpdir(), "kleros-x402-")), asset: arcUsdc, maxAmount: 10000n };
  for (const captureAuthorizer of [operator, zeroAddress]) {
    assert.throws(() => selectRequirements(config, arcOffer(captureAuthorizer).paymentRequired), /offers no auth-capture payment into the Kleros operator/);
  }
});

test("each client takes only its own kind of network", () => {
  assert.throws(() => klerosX402Client({ publicClient: clientOn(5042002) }), /goes through a ForeignGateway: use klerosX402GatewayClient/);
  assert.throws(() => klerosX402GatewayClient({ publicClient: clientOn(421614) }), /arbitrated on the same chain: use klerosX402Client/);
  assert.throws(() => klerosX402GatewayClient({ publicClient: clientOn(5042002) }), /not deployed on eip155:5042002 yet/);
  assert.doesNotThrow(() => klerosX402GatewayClient({ publicClient: clientOn(5042002), deployments: deployed }));
});

test("the gateway client refuses a wallet on another chain, and a home client off the Court's chain", () => {
  const publicClient = clientOn(5042002);
  assert.throws(
    () => klerosX402GatewayClient({ publicClient, walletClient: walletOn(421614), deployments: deployed }),
    /walletClient is on chain 421614, publicClient on 5042002/,
  );
  assert.throws(
    () => klerosX402GatewayClient({ publicClient, homePublicClient: clientOn(84532), deployments: deployed }),
    /homePublicClient is on chain 84532, the Court of eip155:5042002 on 421614/,
  );
});
