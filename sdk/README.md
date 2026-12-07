# kleros-x402-sdk

Kleros dispute resolution for x402 auth-capture payments. The merchant's 402 names `KlerosCaptureAuthorizer` as the escrow's operator; the buyer pays with the hash of that 402 as the payment's salt; the payer can dispute at Kleros while the funds sit in escrow, and the operator settles according to the ruling. Design, contracts and deployed addresses are in the [repository README](../README.md).

## What the SDK provides

- For the merchant: `klerosX402PaymentOption`, the payment option of a route sold under Kleros arbitration.
- For the buyer: `klerosX402Fetch`, a `fetch` that pays such 402s and keeps the records a dispute needs.
- For either party: `klerosX402Client`, the dispute, release, refund and capture calls on the operator contract.
- On a gateway network, Arc testnet: `klerosX402GatewayClient`, the same calls on `KlerosGatewayCaptureAuthorizer`, plus following the case on the Court's chain, settling what comes back, refunds of a case that could not be opened, and a payment's stage.

The merchant server, the facilitator and the escrow are x402's and run unchanged; the facilitator must have the operator on its custom-operator allowlist. Supported network contract addresses are in `src/deployments.ts`.

**Note:** The auth-capture server and facilitator ship from `@x402/evm` 2.29.0.

## Build and test

```bash
npm install && npm test && npm run build
```

## Merchant

Called once per route, where the server defines its routes; nothing runs per request. The merchant chooses the network, the payment token (`token` is its EIP-712 domain name and version), `payTo` and `price`, and may set `maxTimeoutSeconds` on the route, which buyers refuse above their own limit, 300 by default.

The SDK fills in the rest of the offer: scheme, our operator and the escrow it was deployed against, escrow flow with deferred capture, EIP-3009, no expiry, no fees, no salt binding. The scheme server must be registered with `collectOnlyRoutes: true`.

```ts
import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/server";
import { klerosX402PaymentOption } from "kleros-x402-sdk";

const server = new x402ResourceServer(facilitatorClient).register("eip155:421614", new AuthCaptureEvmScheme({ collectOnlyRoutes: true }));

const routes = {
  "GET /report": {
    accepts: {
      ...klerosX402PaymentOption({ network: "eip155:421614", token: { name: "USD Coin", version: "2" } }),
      payTo: merchant,
      price: { amount: "1500000", asset: usdc },
    },
  },
};
```

## Buyer

Created once, when the program starts, and used as `fetch` for every request from then on. The buyer chooses the signer, the folder for the payment records, the only token it pays with, the most it authorizes per payment, and optionally the longest an authorization may stay collectable, 300 seconds by default.

On a 402 the SDK pays the first offer into our operator that fits those limits and refuses anything else, binds the payment to the 402 by signing with the agreement's hash as salt, and writes `agreement.json` and `receipt.json` under `dir/<paymentHash>/`. Keep the directory: the agreement is what the payer pins when disputing.

The SDK also runs in a browser, where it reads and writes no files. There, pass `store` instead of `dir`: an object with `saveAgreement(paymentHash, agreement)` and `saveReceipt(paymentHash, receipt)`, which the SDK calls where it would write the two files. Keep the agreement bytes as they are: a dispute pins them unchanged. `klerosX402Fetch` throws without `dir` or `store`, and uses `store` when given both.

```ts
import { privateKeyToAccount } from "viem/accounts";
import { klerosX402Fetch } from "kleros-x402-sdk";

const fetch = klerosX402Fetch({
  account: privateKeyToAccount(privateKey),
  dir: "./payments",
  asset: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", // the only token this buyer pays with
  maxAmount: 10_000_000n, // the most it authorizes per payment, in base units: 10 USDC
  // maxTimeoutSeconds: 300, // the longest an authorization may stay collectable; 300 when omitted
});

const response = await fetch("https://api.example/report");
```

## While the payment is in escrow

Created once from viem clients on the same chain, the wallet client only for the calls that send transactions, and kept for as long as the program runs. The client's calls, and who makes them:

- `payment(paymentHash)`, anyone: the payment's status, amounts, dispute window and stored `PaymentInfo`.
- `payerAccept(paymentHash)`, payer: releases the payment to the merchant before the window ends.
- `merchantRefund(paymentHash, newTotal)`, merchant: raises the total refunded to the payer; refunding everything settles the payment.
- `dispute({ paymentHash, disputedAmount, ...agreement })`, payer, while the window is open: pins the agreement, pays the arbitration cost, opens the Kleros dispute and returns the Court case. The agreement is checked against the payment's salt before pinning and again after reading it back through `cdn.kleros.link`.
  - `paymentHash`: the payment's key, from the buyer's `receipt.json`.
  - `disputedAmount`: what the payer claims back, clamped to what is still disputable.
  - The agreement, one of three forms:
    - `{ agreementDir, pin }` to pin it now: `agreementDir` is the buyer's payment folder, where `klerosX402Fetch` wrote it; `pin` is any `(file, name) => Promise<string>` that pins the file and returns `/ipfs/<cid>`, `<cid>` or `ipfs://<cid>`, from a party's own IPFS node, any pinning service, or `pinataPinner`, the one the SDK currently ships.
    - `{ agreement, pin }` to pin it now in a browser: `agreement` is the bytes the buyer's `store` was given, pinned as they are.
    - `{ agreementURI }` when it is already pinned. Or `""` for disputes without an agreement, and jurors then establish the offer from the evidence the payer submits through the Court.
- `captureIfUnchallenged(paymentHash)`, anyone: pays the merchant once the window closed without a dispute.
- `executeRuling(paymentHash)`, anyone: settles a ruling the arbitrator could not settle in its own transaction.
- `caseData(disputeID)`, anyone: what the Court shows for the case.
- `courtCaseUrl(disputeID)`: the case page.

```ts
import { klerosX402Client, pinataPinner } from "kleros-x402-sdk";

const kleros = klerosX402Client({ publicClient, walletClient });

await kleros.payment(paymentHash); // status, amounts, dispute window, stored PaymentInfo

// Payer, while the dispute window is open. Pins the agreement, pays the arbitration cost, returns the Court case.
const { disputeID, disputedAmount, agreementURI, courtUrl } = await kleros.dispute({
  paymentHash,
  disputedAmount: 1500000n,
  agreementDir: "./payments",
  pin: pinataPinner(process.env.PINATA_JWT!),
});

await kleros.payerAccept(paymentHash); // payer: release the payment to the merchant early
await kleros.merchantRefund(paymentHash, 500000n); // merchant: raise the total refunded to the payer; refunding everything settles
await kleros.captureIfUnchallenged(paymentHash); // anyone: dispute window closed without a dispute
await kleros.executeRuling(paymentHash); // anyone: settle a ruling the arbitrator could not settle in its own transaction
await kleros.caseData(disputeID); // what the Court shows for the case
```

## Arc testnet: the gateway path

On Arc the operator is `KlerosGatewayCaptureAuthorizer`, arbitrated through a Veashi ForeignGateway; the Court is on Arbitrum Sepolia, reached over CCTP v2 by default since 2 Dec 2026 (Axelar before). Merchant and buyer code is the same, with `network: "eip155:5042002"`, the USDC token `0x3600000000000000000000000000000000000000` (6 decimals, `token: { name: "USDC", version: "2" }`), and the canonical escrow, which x402 knows without a patch. The arbitration cost is paid in Arc's native coin, which is also USDC, with 18 decimals: 2.545 USDC on 30 Nov 2026, 2.025 over CCTP v2.

The SDK records the Arc operator, `0x9b724cb029F098a62f64F0163c35D708F0fb2aC4`, and its deploy block, 74933790. For another operator on Arc, such as your own deployment, pass it in, to `klerosX402PaymentOption`, `klerosX402Fetch` and `klerosX402GatewayClient` alike: `deployments: withOperator("eip155:5042002", operator, deployBlock)`.

The client takes a second public client, on Arbitrum Sepolia, to follow the case there. Besides `payment` (which adds `capturedAmount`, what the merchant was paid so far), `caseData`, `payerAccept`, `merchantRefund`, `captureIfUnchallenged` and `executeRuling`, as above:

- `dispute(args)`, payer: as above, but returns the ForeignGateway's local dispute ID, which is not the Court case number; there is no case until the dispute reaches Arbitrum. It also takes the agreement together with the file the payer received, which the Arc template expects, in two forms:
  - `{ agreementDir, deliveredFile, pinFolder }` pins the agreement and the file the payer received as one IPFS folder: `agreement.json`, unchanged, and the delivered file, named `delivered` plus its own extension (e.g. `delivered.png`) whatever its local name, as the juror text expects (`deliveredFileName`). The agreement URI on chain is the folder's, `/ipfs/<cid>`, so jurors find both from the payment. The agreement is checked against the payment's salt before pinning and, read back from the folder through `cdn.kleros.link`, after; the delivered file is read back too. `pinFolder` is any `(files) => Promise<string>` that pins the files as one folder and returns its `/ipfs/<cid>`, `<cid>` or `ipfs://<cid>`; `pinataFolderPinner(jwt)` uses Pinata's `pinFileToIPFS`. The delivered file is the payer's claim: the SDK pins whatever file it is given. The Arc template and policy tell jurors to open `delivered.png`, so on Arc keep the file under that name, as the demo does.
  - `{ agreement, delivered, pinFolder }` in a browser: the same with bytes, `agreement` as the buyer's `store` was given it and `delivered` as `{ name, file }`. Only the extension of `name` is used.
- `courtCase(disputeID)`, anyone: the case number and its Court link, from the HomeGateway's `CrossChainDisputeIncoming`; `undefined` while the case is not created yet.
- `settle(disputeID)`, anyone: once the ruling, or the failure to create the case, is back on Arc, runs `ForeignGateway.executeRuling` and then the operator's `executeRuling` if it deferred the settlement.
- `claimRefund(disputeID)`, anyone: pays the juror fees of a dispute the Court could not open to the payer. The bridging fee is lost, and the call reverts while the gateway's unwithdrawn juror-fee balance is below the refund, for example after the keeper withdrew fees.
- `status(paymentHash, { fromBlock })`, anyone: the payment's stage, for scripts and pages. `fromBlock` is the payment's authorization block or earlier; it defaults to the operator's deploy block.

Arc's RPCs cap `eth_getLogs` by block range: rpc.testnet.arc.io at 10,000 blocks, about 85 minutes, and arc-testnet.drpc.org at 100, while a case takes hours. `status` and `courtCase` read their logs in ranges the RPC answers, so plain viem clients are enough. They ask for 10,000 blocks at a time on the escrow's chain and 10,000,000 on the Court's, halve the range while the RPC refuses it, and keep what they read, so polling the same client reads only the new blocks. `logPaging: { maxRange }` and `homeLogPaging: { maxRange }` in the config set the ranges. `logPager`, exported here and from `kleros-x402-sdk/gateway-reader`, reads any other logs the same way.

```ts
import { klerosX402GatewayClient, pinataFolderPinner } from "kleros-x402-sdk";

const kleros = klerosX402GatewayClient({ publicClient, walletClient, homePublicClient, deployments });

const { disputeID } = await kleros.dispute({
  paymentHash,
  disputedAmount: 10000n,
  agreementDir: "./payments",
  deliveredFile: `./payments/${paymentHash}/delivered.png`, // the file received for the payment
  pinFolder: pinataFolderPinner(process.env.PINATA_JWT!),
});
const { stage, dispute, failedDisputes } = await kleros.status(paymentHash, { fromBlock });
await kleros.settle(disputeID); // once dispute.step is "ruling-received" or "failure-received"
await kleros.claimRefund(failedDisputes[0].disputeID); // a case that could not be opened
```

| `stage` | The payment | `dispute.step`, in order |
| ------- | ----------- | ------------------------ |
| `window-open` | Authorized, the payer can dispute until `payment.disputeWindowEnd` | |
| `window-closed` | Unchallenged, `captureIfUnchallenged` pays the merchant | |
| `in-court` | Disputed | `sent`, `delivered` (on Arbitrum), `case-open` (`caseNumber`, `courtUrl`), `ruled` (`ruling`), `ruling-received` (back on Arc), `settlement-deferred` |
| `case-not-opened` | Arbitrum could not create the case; once settled, Authorized again with a new window | `creation-failed`, `failure-received`, `reopened` |
| `settled` | `outcome`: `captured`, `released-early`, `refunded` or `ruled` | `executed` |

`failedDisputes` lists every dispute that could not be opened, with its refund `claimable` or `claimed`.

A web page follows payments without the Node parts (agreement files, pinning): `klerosX402GatewayReader` from `kleros-x402-sdk/gateway-reader` has `payment`, `caseData`, `courtCase` and `status`, and takes the same clients minus the wallet.
