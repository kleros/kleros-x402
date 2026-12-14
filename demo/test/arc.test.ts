import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  klerosX402GatewayClient,
  withOperator,
  type KlerosX402DisputeProgress,
  type KlerosX402GatewayPayment,
  type KlerosX402PaymentStatus,
} from "kleros-x402-sdk";
import {
  encodeAbiParameters,
  encodeEventTopics,
  hexToBigInt,
  keccak256,
  parseAbiItem,
  zeroAddress,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { claimRefunds, deliveryDispute, describe, follow, openDispute, type ArcClient } from "../arc.ts";
import { CRACKED_BULB, LIT_BULB, keepDelivery, offerDescription, offeredSha256, sha256 } from "../shop.ts";

const ARC = "eip155:5042002";
const operator: Address = "0x7777777777777777777777777777777777777777";
const foreignGateway: Address = "0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37";
const paymentHash = `0x${"ab".repeat(32)}` as Hex;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const WINDOW_END = 1_800_000_600;
const range = { fromBlock: 40_000_000n };
const courtUrl = "https://v2-testnet.kleros.builders/#/cases/217/overview";

// What `status` returns along a payment's life; the SDK's own tests cover how it reads both chains.
const payment = (status: KlerosX402GatewayPayment["status"], captured = 0n, windowEnd = WINDOW_END) =>
  ({ status, disputeWindowEnd: windowEnd, authorizedAmount: 10000n, capturedAmount: captured }) as KlerosX402GatewayPayment;
const progress = (step: KlerosX402DisputeProgress["step"], more: Partial<KlerosX402DisputeProgress> = {}): KlerosX402DisputeProgress => ({
  disputeID: 3n,
  disputeHash: keccak256("0x03"),
  step,
  ...more,
});
const at = (stage: KlerosX402PaymentStatus["stage"], more: Partial<KlerosX402PaymentStatus> = {}): KlerosX402PaymentStatus => ({
  stage,
  now: 1_800_000_000n,
  failedDisputes: [],
  payment: payment(stage === "settled" ? "Voided" : stage === "in-court" ? "Disputed" : "Authorized"),
  ...more,
});
const inCourt = (step: KlerosX402DisputeProgress["step"], more: Partial<KlerosX402DisputeProgress> = {}) => at("in-court", { dispute: progress(step, more) });

/** A client whose `status` walks through `statuses`, one per read, the last one repeated; it records the calls made. */
function scripted(statuses: (KlerosX402PaymentStatus | Error)[], { claimFails = false } = {}) {
  const calls: string[] = [];
  let read = 0;
  const client: ArcClient = {
    async status(hash, given) {
      assert.equal(hash, paymentHash);
      assert.deepEqual(given, range);
      const next = statuses[Math.min(read++, statuses.length - 1)];
      calls.push("status");
      if (next instanceof Error) throw next;
      return next;
    },
    async settle(disputeID) {
      calls.push(`settle ${disputeID}`);
      return { gatewayHash: tx(1), operatorHash: tx(2) };
    },
    async claimRefund(disputeID) {
      calls.push(`claimRefund ${disputeID}`);
      if (claimFails) throw Object.assign(new Error("long dump"), { shortMessage: 'The contract function "claimRefund" reverted with the following signature: 0x356680b7' });
      return tx(9);
    },
    async dispute() {
      throw new Error("not in these tests");
    },
  };
  const lines: string[] = [];
  const mined: Hex[] = [];
  const sleeps: number[] = [];
  const options = {
    range,
    mined: async (hash: Hex) => mined.push(hash),
    log: (line: string) => lines.push(line),
    sleep: async (ms: number) => sleeps.push(ms),
    intervalMs: 1000,
  };
  return { client, calls, lines, mined, sleeps, options };
}

test("follow prints each step once, settles the ruling when it is back on Arc, and stops once settled", async () => {
  const { client, calls, lines, sleeps, options } = scripted([
    inCourt("sent"),
    inCourt("sent"),
    inCourt("delivered"),
    inCourt("case-open", { caseNumber: 217n, courtUrl }),
    inCourt("case-open", { caseNumber: 217n, courtUrl }),
    inCourt("ruled", { caseNumber: 217n, courtUrl, ruling: 1n }),
    inCourt("ruling-received", { caseNumber: 217n, courtUrl, ruling: 1n }),
    at("settled", { outcome: "ruled", dispute: progress("executed", { ruling: 1n }) }),
  ]);
  const last = await follow(client, paymentHash, options);
  assert.equal(last.stage, "settled");
  assert.deepEqual(lines, [
    "dispute 3: sent, on its way to Arbitrum",
    "dispute 3: on Arbitrum, waiting for the case on Arbitrum",
    `dispute 3: on Arbitrum, case 217: ${courtUrl}`,
    "dispute 3: case 217 ruled, refund the buyer; the ruling is on its way back to Arc",
    "dispute 3: the ruling is back on Arc, refund the buyer",
    `dispute 3: applied on Arc, ForeignGateway.executeRuling in ${tx(1)}, then the operator's executeRuling in ${tx(2)}`,
    "settled by the ruling, refund the buyer: 0 of 10000 paid to the merchant",
  ]);
  assert.deepEqual(calls.filter((call) => call !== "status"), ["settle 3"], "settled once, nothing claimed");
  assert.equal(sleeps.length, 6, "no wait between the settlement and reading its result");
});

test("follow settles a deferred settlement too, and reads it again before settling twice", async () => {
  const { client, calls, options } = scripted([
    inCourt("settlement-deferred", { ruling: 2n }),
    at("settled", { outcome: "ruled", dispute: progress("executed", { ruling: 2n }), payment: payment("Captured", 10000n) }),
  ]);
  await follow(client, paymentHash, options);
  assert.deepEqual(calls, ["status", "settle 3", "status"]);
});

test("follow after a failure: the failure is applied on Arc, the payment reopened and the juror fees claimed", async () => {
  const failed = { failedDisputes: [{ disputeID: 3n, refund: "claimable" as const }] };
  const reopened = at("case-not-opened", { ...failed, dispute: progress("reopened"), payment: payment("Authorized", 0n, 1_800_009_000) });
  const { client, calls, lines, mined, options } = scripted([
    inCourt("sent"),
    at("case-not-opened", { dispute: progress("creation-failed") }),
    at("case-not-opened", { dispute: progress("failure-received") }),
    reopened,
  ]);
  const last = await follow(client, paymentHash, options);
  assert.equal(last, reopened, "stops: the payer can dispute again, or let the window pass");
  assert.deepEqual(calls, ["status", "status", "status", "settle 3", "status", "claimRefund 3"]);
  assert.deepEqual(mined, [tx(9)], "the claim is awaited");
  assert.deepEqual(lines.slice(0, 3), [
    "dispute 3: sent, on its way to Arbitrum",
    "dispute 3: Arbitrum could not create the case; the failure is on its way back to Arc",
    "dispute 3: the failure to create the case is back on Arc",
  ]);
  assert.equal(lines[4], "dispute 3: the case was not opened; the payment is open to dispute again until 2027-01-15T10:30:00.000Z");
  assert.equal(lines[5], `dispute 3: juror fees refunded to the buyer in ${tx(9)}`);
});

test("a refund the gateway cannot pay yet is reported with how to claim it later, and following still ends", async () => {
  const status = at("case-not-opened", {
    failedDisputes: [{ disputeID: 2n, refund: "claimed" }, { disputeID: 3n, refund: "claimable" }],
    dispute: progress("reopened"),
  });
  const { client, calls, lines, mined, options } = scripted([status], { claimFails: true });
  await follow(client, paymentHash, options);
  assert.deepEqual(calls, ["status", "claimRefund 3"], "a claimed refund is not claimed again");
  assert.deepEqual(mined, []);
  assert.deepEqual(lines.slice(1), [
    "dispute 2: juror fees already refunded to the buyer",
    'dispute 3: juror fees not refunded yet (The contract function "claimRefund" reverted with the following signature: 0x356680b7); ' +
      `the gateway's juror-fee balance may be short, claim again with: npm run settle -- claimRefund ${paymentHash}`,
  ]);
});

test("claimRefunds on a settled payment claims what an earlier failure left", async () => {
  const { client, calls, options } = scripted([]);
  await claimRefunds(client, paymentHash, at("settled", { outcome: "ruled", failedDisputes: [{ disputeID: 1n, refund: "claimable" }] }), options);
  assert.deepEqual(calls, ["claimRefund 1"]);
});

test("follow stops at once where nothing happens without a party", async () => {
  for (const [status, line] of [
    [at("window-open"), "dispute window open until 2027-01-15T08:10:00.000Z"],
    [at("window-closed"), "dispute window closed without a dispute: captureIfUnchallenged pays the merchant"],
    [at("not-found", { payment: undefined }), "payment not found on Arc"],
    [at("settled", { outcome: "released-early", payment: payment("Captured", 10000n) }), "settled, the buyer released the payment early: 10000 of 10000 paid to the merchant"],
  ] as const) {
    const { client, calls, lines, options } = scripted([status]);
    await follow(client, paymentHash, options);
    assert.deepEqual(calls, ["status"]);
    assert.deepEqual(lines, [line]);
  }
});

test("follow rides out RPC errors, and gives up after five in a row", async () => {
  const flaky = scripted([new Error("fetch failed"), new Error("fetch failed"), at("window-closed")]);
  await follow(flaky.client, paymentHash, flaky.options);
  assert.deepEqual(flaky.lines, ["fetch failed; trying again", "fetch failed; trying again", "dispute window closed without a dispute: captureIfUnchallenged pays the merchant"]);
  const down = scripted([new Error("fetch failed")]);
  await assert.rejects(follow(down.client, paymentHash, down.options), /fetch failed/);
  assert.equal(down.calls.length, 5);
});

test("follow waits when a settlement sent nothing, instead of asking again at once", async () => {
  const { client, calls, sleeps, options } = scripted([inCourt("ruling-received", { ruling: 0n }), at("settled", { outcome: "ruled", dispute: progress("executed", { ruling: 0n }) })]);
  client.settle = async (disputeID) => (calls.push(`settle ${disputeID}`), {});
  await follow(client, paymentHash, options);
  assert.deepEqual(calls, ["status", "settle 3", "status"]);
  assert.deepEqual(sleeps, [1000]);
});

test("describe says how a settled payment ended, and ruling 0 is the merchant's", () => {
  assert.equal(describe(at("settled", { outcome: "captured", payment: payment("Captured", 10000n) })), "settled, the window closed unchallenged: 10000 of 10000 paid to the merchant");
  assert.equal(describe(at("settled", { outcome: "refunded" })), "settled, refunded to the buyer: 0 of 10000 paid to the merchant");
  assert.equal(
    describe(at("settled", { outcome: "ruled", dispute: progress("executed", { ruling: 0n }), payment: payment("Captured", 10000n) })),
    "settled by the ruling, refused to arbitrate, which pays the merchant: 10000 of 10000 paid to the merchant",
  );
  assert.equal(describe(at("settled", { payment: payment("Captured", 5000n) })), "settled: 5000 of 10000 paid to the merchant");
  assert.equal(describe(inCourt("executed", { ruling: 2n })), "dispute 3: the ruling was applied, pay the merchant");
});

// The dispute through the SDK's gateway client itself, its chain mocked, and the pinner.
const disputeOpenedEvent = parseAbiItem("event DisputeOpened(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint120 _disputedAmount)");

test("openDispute pins the buyer's agreement and the cracked bulb received as one folder, pays the gateway's cost and reports the local ID", async (t) => {
  // The buyer's folder as klerosX402Fetch and the buyer script leave it: the 402 bytes verbatim in the agreement, the file received.
  const dir = mkdtempSync(join(tmpdir(), "kleros-x402-arc-"));
  const offer = JSON.stringify({ x402Version: 2, resource: { url: "http://localhost:4021/bulb.png", description: offerDescription(sha256(readFileSync(LIT_BULB))), mimeType: "image/png" } });
  const agreement = Buffer.from(`{"nonce":"0x${"01".repeat(32)}","paymentRequired":${offer}}`);
  mkdirSync(join(dir, paymentHash));
  writeFileSync(join(dir, paymentHash, "agreement.json"), agreement);
  const cracked = readFileSync(CRACKED_BULB);
  assert.equal(keepDelivery(dir, paymentHash, cracked).verdict, "wrong file");

  const arbitrationCost = 2_545_000_000_000_000_000n;
  const extraData = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [8n, 3n, 1n]);
  const writes: { functionName: string; args: readonly unknown[]; value?: bigint }[] = [];
  const publicClient = {
    chain: { id: 5042002 },
    async readContract({ address, functionName }: { address: Address; functionName: string }) {
      if (address === operator && functionName === "getPaymentInfo") return { salt: hexToBigInt(keccak256(agreement)), payer: zeroAddress };
      if (address === operator && functionName === "arbitrator") return foreignGateway;
      if (address === operator && functionName === "arbitratorExtraData") return extraData;
      if (address === foreignGateway && functionName === "arbitrationCost") return arbitrationCost;
      throw new Error(`unexpected read of ${functionName}`);
    },
    async waitForTransactionReceipt() {
      const topics = encodeEventTopics({ abi: [disputeOpenedEvent], eventName: "DisputeOpened", args: { _paymentHash: paymentHash, _disputeID: 3n } });
      return { status: "success", logs: [{ address: operator, topics, data: encodeAbiParameters([{ type: "uint120" }], [10000n]) }] };
    },
  } as unknown as PublicClient<Transport, Chain>;
  const walletClient = {
    chain: { id: 5042002 },
    async writeContract(call: { functionName: string; args: readonly unknown[]; value?: bigint }) {
      writes.push(call);
      return tx(5);
    },
  } as unknown as WalletClient<Transport, Chain, Account>;
  const client = klerosX402GatewayClient({ publicClient, walletClient, deployments: withOperator(ARC, operator, 40_000_000n) });

  // The pinner and the Court's IPFS gateway, mocked: the folder's files by path.
  const pinned = new Map<string, Uint8Array>();
  const pinFolder = async (files: { name: string; file: Uint8Array }[]) => {
    for (const { name, file } of files) pinned.set(`/ipfs/QmFolder/${name}`, file);
    return "/ipfs/QmFolder";
  };
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  const read: string[] = [];
  globalThis.fetch = async (input) => {
    read.push(String(input));
    const file = pinned.get(String(input).replace("https://cdn.kleros.link", ""));
    return file ? new Response(Buffer.from(file)) : new Response("not found", { status: 404 });
  };

  const lines: string[] = [];
  const opened = await openDispute(client, deliveryDispute(dir, paymentHash, 10000n, pinFolder), (line) => lines.push(line));

  assert.deepEqual([...pinned.keys()], ["/ipfs/QmFolder/agreement.json", "/ipfs/QmFolder/delivered.png"]);
  assert.deepEqual(Buffer.from(pinned.get("/ipfs/QmFolder/agreement.json")!), agreement, "the agreement as the buyer kept it");
  assert.deepEqual(Buffer.from(pinned.get("/ipfs/QmFolder/delivered.png")!), cracked, "the file the buyer received");
  // A juror's check on the folder: the SHA-256 the offer states, against the delivered file's.
  assert.equal(offeredSha256(pinned.get("/ipfs/QmFolder/agreement.json")!), sha256(readFileSync(LIT_BULB)));
  assert.notEqual(sha256(pinned.get("/ipfs/QmFolder/delivered.png")!), sha256(readFileSync(LIT_BULB)));
  assert.deepEqual(read, ["https://cdn.kleros.link/ipfs/QmFolder/agreement.json", "https://cdn.kleros.link/ipfs/QmFolder/delivered.png"]);
  assert.deepEqual(writes.map(({ functionName, args, value }) => ({ functionName, args, value })), [
    { functionName: "dispute", args: [paymentHash, 10000n, "/ipfs/QmFolder"], value: arbitrationCost },
  ]);
  assert.equal(opened.disputeID, 3n);
  assert.deepEqual(lines, [
    `dispute 3 opened in ${tx(5)}: 10000 disputed, arbitration cost 2.545 USDC, agreement and delivered file /ipfs/QmFolder`,
    "waiting for the case on Arbitrum",
  ]);
});

test("a dispute on Arc needs the delivered file the buyer kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "kleros-x402-arc-"));
  const pinFolder = async () => "/ipfs/QmFolder";
  assert.throws(() => deliveryDispute(dir, paymentHash, 1n, pinFolder), /No delivered file at .*delivered\.png/);
  mkdirSync(join(dir, paymentHash));
  writeFileSync(join(dir, paymentHash, "delivered.png"), "png");
  assert.deepEqual(deliveryDispute(dir, paymentHash, 1n, pinFolder), {
    paymentHash,
    disputedAmount: 1n,
    agreementDir: dir,
    deliveredFile: join(dir, paymentHash, "delivered.png"),
    pinFolder,
  });
});
