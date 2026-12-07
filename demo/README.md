# Demo

The rails of the demo: x402's merchant server and facilitator, the SDK's buyer, and scripts for what happens while a payment is in escrow. They run on one of two networks, set by `NETWORK` in `.env`:

- **Arbitrum Sepolia** (`eip155:421614`, the default): the operator `KlerosCaptureAuthorizer` with the Court on the same chain. The merchant sells `/weather`. This is the run in the [repository README](../README.md#demo).
- **Arc testnet** (`eip155:5042002`): the operator `KlerosGatewayCaptureAuthorizer`, arbitrated through a Veashi ForeignGateway. The Court is on Arbitrum Sepolia, reached over CCTP v2 by default since 2 Dec 2026 (Axelar before). The merchant is an image shop that sometimes cheats.

This page covers Arc. The Arbitrum Sepolia commands are the same and are described in the repository README.

## The image shop

The merchant sells one picture, a lit light bulb ([images/bulb-lit.png](images/bulb-lit.png)), for 0.01 USDC. Its offer, the 402's `PAYMENT-REQUIRED` header, states the file's SHA-256 in `resource.description`:

```
bulb-lit.png: a PNG picture of a lit light bulb, 128 x 128 pixels. SHA-256 of the file: 0b7653d20aadbf53c8a464fa9014c12f56ff2c393733334eb3ef7fb7d184f49e
```

The buyer's agreement file wraps that header verbatim, so the hash is part of what the payment is bound to. Anyone holding the agreement can check a delivered file against it with `sha256sum`.

The merchant cheats at random: one sale in three delivers a cracked bulb instead ([images/bulb-cracked.png](images/bulb-cracked.png)). `npm run merchant -- --cheat always` cheats every time, `--cheat never` never does, and the default is `--cheat random`.

The buyer keeps the delivered file as `payments/<paymentHash>/delivered.png`, next to the SDK's `agreement.json` and `receipt.json`. It then says `right file` or `wrong file`.

When the buyer disputes on Arc, the SDK pins `agreement.json` and `delivered.png` together, as one IPFS folder, and the payment records the folder's path. Jurors open the folder, run `sha256sum delivered.png` and compare the result with the SHA-256 in `agreement.json` (see [template/arc/](../template/arc/README.md)). The delivered file is the buyer's claim: the buyer could pin any file.

Both pictures are drawn in code with Node's zlib, no image tool: [images/bulbs.ts](images/bulbs.ts). `npm run images` writes them again.

## Running it on Arc

Copy `.env.example` to `.env`, set `NETWORK=eip155:5042002`, and fill in the following:

- **Keys and the merchant:** the facilitator's key, the merchant's address and key, the buyer's key, and a Pinata JWT for disputes. On Arc the folder goes through Pinata's `pinFileToIPFS`, so the JWT needs that scope.
- **The operator:** the SDK records it, `0x9b724cb029F098a62f64F0163c35D708F0fb2aC4`; put it in `CUSTOM_OPERATOR_ALLOWLIST`. For another one, such as your own deployment, set `ARC_OPERATOR` and its deploy block `ARC_OPERATOR_BLOCK`, and allowlist that one instead.

On Arc, gas and the arbitration cost are paid in USDC, the chain's native coin:

- **Facilitator:** pays the gas for `authorize`.
- **Buyer:** pays the price, plus 2.025 USDC per dispute (the ForeignGateway's `arbitrationCost` since 2 Dec 2026, juror fees only over CCTP v2; 2.545 over Axelar before), plus gas.
- **Merchant:** pays gas for refunds.

Circle's faucet gives test USDC.

Then, from `demo/`, each in its own terminal and in this order:

```bash
npm run facilitator
```

```bash
npm run merchant -- --cheat random
```

Then one scenario per call:

```bash
npm run demo -- <scenario>
```

Every Arc scenario starts by buying the picture and checking the file.

| Scenario | After the purchase |
| --- | --- |
| `shop` | Disputes the full amount if the file is wrong, otherwise releases the payment with `payerAccept`. |
| `capture` | Waits for the dispute window to close, then `captureIfUnchallenged`. |
| `release` | `payerAccept`. |
| `refund` | `merchantRefund` of the full amount. |
| `dispute` | Disputes the full amount. |
| `partial` | Disputes half the amount. |

A dispute on Arc returns the ForeignGateway's local dispute ID, not a Court case number: the case exists only once the dispute reaches Arbitrum. The scenario then follows the dispute to its end, printing each step once:

```
dispute 5 opened in 0x…: 10000 disputed, arbitration cost 2.025 USDC, agreement and delivered file /ipfs/bafy…
waiting for the case on Arbitrum
dispute 5: sent, on its way to Arbitrum
dispute 5: on Arbitrum, waiting for the case on Arbitrum
dispute 5: on Arbitrum, case 224: https://v2-testnet.kleros.builders/#/cases/224/overview
dispute 5: case 224 ruled, refund the buyer; the ruling is on its way back to Arc
dispute 5: the ruling is back on Arc, refund the buyer
dispute 5: applied on Arc, ForeignGateway.executeRuling in 0x…
settled by the ruling, refund the buyer: 0 of 10000 paid to the merchant
```

It reads the payment every 30 seconds through the SDK's `status`. Once the ruling is back on Arc it calls the SDK's `settle`, which sends `ForeignGateway.executeRuling`, and the operator's `executeRuling` if the settlement was deferred. Ctrl-C stops following; `npm run settle -- follow <paymentHash>` picks it up again.

### When Arbitrum cannot open the case

If the HomeGateway cannot create the case, the failure comes back over the bridge instead of a ruling. Following then shows `Arbitrum could not create the case` and applies the failure on Arc. The payment is open to dispute again, with a new dispute window. It then claims the juror fees for the buyer with the operator's `claimRefund`; the bridging fee is lost. The gateway's refund reverts while its unwithdrawn juror-fee balance is below the refund (for example after keeper withdrawals); the script says so, and `npm run settle -- claimRefund <paymentHash>` claims again later. If the buyer does not dispute again, the merchant is paid when the window closes, as usual.

### One call at a time

```bash
npm run buy
npm run settle -- <action> <paymentHash> [amount]
```

`buy` prints the payment hash and the file check. Besides `payment`, `payerAccept`, `merchantRefund <amount>`, `dispute <amount>`, `captureIfUnchallenged` and `executeRuling`, Arc has:

| Action | What it does |
| --- | --- |
| `status` | The payment's stage and where its latest dispute is. |
| `follow` | As above, until nothing happens without a party. |
| `settle` | Applies what came back to Arc for the latest dispute. |
| `claimRefund` | Claims the juror fees of every case that could not be opened. |

On Arc, `dispute` pins the agreement with `delivered.png`, as the scenarios do, prints the local dispute ID and stops; `follow` takes over from there.

### RPCs

viem's default Arc RPC, `rpc.testnet.arc.network`, does not resolve. The two that answer on 30 Nov 2026 differ:

- **`https://rpc.testnet.arc.io`:** the scripts' default (`ARC_RPC_URL`). It serves `eth_getLogs` over up to 10,000 blocks, but it has no `eth_simulateV1`.
- **`https://arc-testnet.drpc.org`:** the facilitator's default (`EVM_RPC_URL`). It has the `eth_simulateV1` that x402's custom-operator check needs, but serves `eth_getLogs` over 100 blocks only.

The SDK's `status` reads a payment's logs from its authorization block to the latest block, and Arc makes about two blocks a second. On rpc.testnet.arc.io, 10,000 blocks is about 85 minutes, less than a case takes. The SDK reads them in ranges the RPC answers, so the scripts use plain viem clients:

- **Splitting:** it splits a range into chunks of 10,000 blocks, halving them while the RPC refuses: on arc-testnet.drpc.org it settles at 78. `logPaging: { maxRange }` on the client sets the size.
- **Remembering:** it keeps what it read, so each poll reads only the new blocks.

It does the same for the case lookup on Arbitrum Sepolia, which reads from the HomeGateway's first block, 10,000,000 blocks at a time (`homeLogPaging`), and keeps a case once found.

## Files

- [facilitator.ts](facilitator.ts), [merchant.ts](merchant.ts): x402's example apps, with the network from [network.ts](network.ts). On Arc, the merchant serves [shop.ts](shop.ts).
- [buy.ts](buy.ts), [run.ts](run.ts), [settle.ts](settle.ts): the buyer and the calls while the payment is in escrow, on the SDK.
- [clients.ts](clients.ts): what they share, the purchase and the operator clients. [arc.ts](arc.ts): the dispute, following it, and the refund claims on Arc.
- [images/](images/): the two pictures and their generator.

## Build and test

The demo links the SDK's build, so build the SDK first:

```bash
cd ../sdk && npm install && npm run build && cd ../demo
```

```bash
npm run build:x402 && npm install && npm test && npm run typecheck
```

`build:x402` builds the x402 packages from the submodule ([build-x402.sh](build-x402.sh)). It also applies [x402-arbitrum-sepolia-escrow.patch](x402-arbitrum-sepolia-escrow.patch) and reverts it afterwards: the patch adds the PoC's own escrow on Arbitrum Sepolia to x402's table. Arc needs no address patch, because it has Coinbase's canonical escrow and collector, which x402 knows already; [test/x402-build.test.ts](test/x402-build.test.ts) checks both. The build also applies [x402-arc-gas-token.patch](x402-arc-gas-token.patch) the same way: on Arc the facilitator pays gas in USDC, the payment token, and unpatched x402 reports every settle there as failed after the payment is in escrow (x402-foundation/x402#4554).

The tests are offline:

- **The shop:** a real purchase through x402's own server and middleware against a fake facilitator, with the SDK's buyer and a fresh key. It checks the 402's bytes, the cheat modes and the file check.
- **The dispute:** goes through the SDK's gateway client over mocked chain clients, with a mocked pinner and IPFS gateway: the folder holds the agreement and the cracked bulb received.
- **Following:** runs over a scripted `status`.

The SDK's log reads over capped RPCs are tested in the SDK, against fake RPCs that cap ranges.
