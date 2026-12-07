import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  hexToBigInt,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  stringToBytes,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type Abi,
  type AbiEvent,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { homeGatewayAbi, klerosGatewayCaptureAuthorizerAbi } from "../src/contractTypes.ts";
import { findDeployment, type KlerosX402GatewayDeployment } from "../src/deployments.ts";
import { DELIVERED_FILE_STEM, deliveredFileName } from "../src/dispute.ts";
import { klerosX402GatewayClient, type KlerosX402GatewayConfig } from "../src/gateway.ts";

const ARC = "eip155:5042002";
const arc = findDeployment(ARC) as KlerosX402GatewayDeployment;
const { foreignGateway, homeGateway } = arc;
const operator: Address = "0x7777777777777777777777777777777777777777";
const deployments = { [ARC]: { ...arc, operator, fromBlock: 100n } };
const klerosCore = "0xE8442307d36e9bf6aB27F1A009F95CE8E11C3479";
const lightbulb = "0xB431C5907B76811164034fAaB763064364f9d4CD";
const payer = "0x1111111111111111111111111111111111111111";
const merchant = "0x3333333333333333333333333333333333333333";
const usdc = "0x3600000000000000000000000000000000000000";
const extraData = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [8n, 3n, 1n]);
const arbitrationCost = 2545000000000000000n; // 2.545 USDC, native, 18 decimals: the live cost on 30 Nov.
const paymentHash = `0x${"ab".repeat(32)}` as Hex;
const otherPayment = `0x${"ef".repeat(32)}` as Hex;
const txHash = `0x${"cd".repeat(32)}` as Hex;
const agreement = '{"nonce":"0x01","paymentRequired":{"x402Version":2}}';
const paymentInfo = {
  operator,
  payer,
  receiver: merchant,
  token: usdc,
  maxAmount: 10000n,
  preApprovalExpiry: 1790000000,
  authorizationExpiry: 281474976710655,
  refundExpiry: 281474976710655,
  minFeeBps: 0,
  maxFeeBps: 0,
  feeReceiver: zeroAddress,
  salt: hexToBigInt(keccak256(stringToBytes(agreement))),
};
const WINDOW_END = 1_800_000_600;
const REOPENED_END = 1_800_009_000;
const dh = (id: bigint) => keccak256(stringToBytes(`dispute ${id}`)); // A dispute hash.

// The live HomeGateway's log for the lightbulb's case 216 (Arbitrum Sepolia, block 332578049): same gateway, another arbitrable.
const case216 = {
  address: "0x4c36ffa35ce17cbdeeeb3582288828b933facba5",
  blockNumber: 332578049n,
  topics: [
    "0x7bdd942870e6528d890ac6842fbf96871f26779b13c2cba3fe25bd2fdfecce02",
    "0x000000000000000000000000b431c5907b76811164034faab763064364f9d4cd",
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    "0x00000000000000000000000000000000000000000000000000000000000000d8",
  ],
  data: "0x000000000000000000000000e8442307d36e9bf6ab27f1a009f95ce8e11c347900000000000000000000000000000000000000000000000000000000004cef5200000000000000000000000000000000000000000000000000000000000000c7",
} as RawLog;

type RawLog = { address: Address; blockNumber: bigint; topics: [Hex, ...Hex[]]; data: Hex };
type Call = { address: Address; functionName: string; args?: readonly unknown[]; value?: bigint };
type LogQuery = { address: Address; event?: AbiEvent; events?: readonly AbiEvent[]; args?: Record<string, unknown>; fromBlock: bigint; toBlock?: bigint; strict?: boolean };

/** A log as the contract would emit it: indexed arguments as topics, the others as data. */
function emitted(abi: Abi, address: Address, eventName: string, args: Record<string, unknown>, blockNumber = 200n): RawLog {
  const event = getAbiItem({ abi, name: eventName }) as AbiEvent;
  const unindexed = event.inputs.filter((input) => !input.indexed);
  return {
    address,
    blockNumber,
    topics: encodeEventTopics({ abi: [event], eventName, args } as never) as [Hex, ...Hex[]],
    data: encodeAbiParameters(unindexed, unindexed.map((input) => args[input.name!])),
  };
}
const ours = (eventName: string, args: Record<string, unknown>) => emitted(klerosGatewayCaptureAuthorizerAbi, operator, eventName, args);

/**
 * Answers `getLogs` as a node does: address, block range, topic 0 and, for a single event, its indexed arguments. Like
 * Arc's RPCs, it refuses a range over `cap` blocks, a range to the latest block included.
 */
function serveLogs(logs: RawLog[], query: LogQuery, head: bigint, cap: bigint) {
  const toBlock = query.toBlock ?? head;
  if (toBlock - query.fromBlock + 1n > cap) throw Object.assign(new Error("RPC Request failed. requested range too large"), { code: -32012 });
  const events = query.events ?? [query.event!];
  const wanted: (Hex | Hex[] | null)[] = query.event
    ? (encodeEventTopics({ abi: [query.event], eventName: query.event.name, args: query.args } as never) as (Hex | Hex[] | null)[])
    : [events.map((event) => toEventSelector(event))];
  const matches = (log: RawLog) =>
    isAddressEqual(log.address, query.address) &&
    log.blockNumber >= query.fromBlock &&
    log.blockNumber <= toBlock &&
    wanted.every((topic, i) => topic === null || (Array.isArray(topic) ? topic.includes(log.topics[i]) : topic === log.topics[i]));
  return parseEventLogs({ abi: events, logs: logs.filter(matches) as never, strict: query.strict });
}

/** Both chains' state, which each test moves through a payment's life. */
function world() {
  return {
    now: 1_800_000_000n,
    // The latest blocks, and the eth_getLogs range caps: rpc.testnet.arc.io's on Arc, a capped RPC on Arbitrum Sepolia.
    head: 40_000n,
    homeHead: 332_700_000n,
    logCap: 10_000n,
    homeLogCap: 50_000n,
    // status, disputeWindowEnd, authorized, disputed, lockedRefund, disputeID, ruling, agreementURI, captured
    payment: [1, WINDOW_END, 10000n, 0n, 0n, 0n, 0n, "", 0n] as [number, number, bigint, bigint, bigint, bigint, bigint, string, bigint],
    arbitrator: foreignGateway as Address,
    operatorLogs: [] as RawLog[],
    // ForeignGateway, on Arc.
    disputeHashes: new Map<bigint, Hex>(),
    disputeData: new Map<Hex, readonly [bigint, boolean, Address, boolean, Address, bigint, bigint]>(),
    receivedRulings: new Map<bigint, readonly [bigint, boolean, boolean]>(),
    pendingRefunds: new Map<bigint, Hex>(),
    // HomeGateway and KlerosCore, on Arbitrum Sepolia.
    received: new Map<Hex, { created: boolean; threshold: bigint; oracleIDs: bigint[]; creationFailed: boolean; receivedAt: bigint; messageHash: Hex }>(),
    homeLogs: [case216] as RawLog[],
    courtDisputes: new Map<bigint, readonly [bigint, Address, number, boolean, bigint]>(),
    courtRulings: new Map<bigint, readonly [bigint, boolean, boolean]>(),
    receipts: new Map<Hex, { status: string; logs: unknown[] }>(),
  };
}
type World = ReturnType<typeof world>;

/** Clients that answer from `w` like the deployed contracts would, and record what was asked of them. */
function fakeClients(w: World) {
  const reads: Call[] = [];
  const writes: Call[] = [];
  const logQueries: LogQuery[] = [];
  const homeReads: Call[] = [];
  const homeLogQueries: LogQuery[] = [];
  const id = (call: Call) => call.args?.[0] as bigint;
  const publicClient = {
    chain: { id: 5042002 },
    async readContract(call: Call) {
      reads.push(call);
      const at = (address: Address) => isAddressEqual(call.address, address);
      if (at(operator)) {
        switch (call.functionName) {
          case "payments":
            return call.args?.[0] === paymentHash ? w.payment : [0, 0, 0n, 0n, 0n, 0n, 0n, "", 0n];
          case "getPaymentInfo":
            return paymentInfo;
          case "arbitrator":
            return w.arbitrator;
          case "arbitratorExtraData":
            return extraData;
          case "disputeToPayment":
            return w.disputeHashes.has(id(call)) ? paymentHash : zeroHash;
        }
      }
      if (at(foreignGateway)) {
        switch (call.functionName) {
          case "arbitrationCost":
            return arbitrationCost;
          case "disputeIDtoHash":
            return w.disputeHashes.get(id(call)) ?? zeroHash;
          case "disputeHashtoDisputeData":
            return w.disputeData.get(call.args?.[0] as Hex) ?? [0n, false, zeroAddress, false, zeroAddress, 0n, 0n];
          case "receivedRulings":
            return w.receivedRulings.get(id(call)) ?? [0n, false, false];
          case "pendingRefunds":
            return w.pendingRefunds.get(id(call)) ?? zeroHash;
        }
      }
      throw new Error(`Unexpected read of ${call.functionName} at ${call.address}`);
    },
    async getLogs(query: LogQuery) {
      logQueries.push(query);
      return serveLogs(w.operatorLogs, query, w.head, w.logCap);
    },
    async getBlock() {
      return { timestamp: w.now, number: w.head };
    },
    async waitForTransactionReceipt({ hash }: { hash: Hex }) {
      return w.receipts.get(hash) ?? { status: "success", logs: [] };
    },
  };
  const homePublicClient = {
    chain: { id: 421614 },
    async readContract(call: Call) {
      homeReads.push(call);
      if (isAddressEqual(call.address, homeGateway) && call.functionName === "getReceivedDispute") {
        const hash = call.args?.[0] as Hex;
        return w.received.get(hash) ?? { created: false, threshold: 0n, oracleIDs: [], creationFailed: false, receivedAt: 0n, messageHash: zeroHash };
      }
      if (isAddressEqual(call.address, klerosCore) && call.functionName === "disputes") return w.courtDisputes.get(id(call));
      if (isAddressEqual(call.address, klerosCore) && call.functionName === "currentRuling") return w.courtRulings.get(id(call));
      throw new Error(`Unexpected home read of ${call.functionName} at ${call.address}`);
    },
    async getLogs(query: LogQuery) {
      homeLogQueries.push(query);
      return serveLogs(w.homeLogs, query, w.homeHead, w.homeLogCap);
    },
    async getBlock({ blockTag }: { blockTag: string }) {
      assert.equal(blockTag, "latest");
      return { number: w.homeHead };
    },
  };
  const walletClient = {
    chain: { id: 5042002 },
    async writeContract(call: Call) {
      writes.push(call);
      return txHash;
    },
  };
  return {
    reads,
    writes,
    logQueries,
    homeReads,
    homeLogQueries,
    publicClient: publicClient as unknown as PublicClient<Transport, Chain>,
    homePublicClient: homePublicClient as unknown as PublicClient<Transport, Chain>,
    walletClient: walletClient as unknown as WalletClient<Transport, Chain, Account>,
  };
}

const clientFor = (w: World, config: Pick<KlerosX402GatewayConfig, "logPaging" | "homeLogPaging"> = {}) => {
  const fakes = fakeClients(w);
  const { publicClient, homePublicClient, walletClient } = fakes;
  return { ...fakes, kleros: klerosX402GatewayClient({ publicClient, homePublicClient, walletClient, deployments, ...config }) };
};

/** The operator emits an event in a new block on Arc. */
function emit(w: World, eventName: string, args: Record<string, unknown>) {
  w.head += 50n;
  w.operatorLogs.push(emitted(klerosGatewayCaptureAuthorizerAbi, operator, eventName, args, w.head));
}

// The steps of one dispute, as the contracts on both chains record them.
function disputed(w: World, disputeID: bigint, amount = 10000n) {
  w.payment = [2, WINDOW_END, 10000n, amount, 0n, disputeID, 0n, "/ipfs/QmTest/agreement.json", 10000n - amount];
  emit(w, "DisputeOpened", { _paymentHash: paymentHash, _disputeID: disputeID, _disputedAmount: amount });
  w.disputeHashes.set(disputeID, dh(disputeID));
  w.disputeData.set(dh(disputeID), [disputeID, false, operator, true, zeroAddress, 2025000000000000000n, 520000000000000000n]);
}
function delivered(w: World, disputeID: bigint) {
  w.received.set(dh(disputeID), { created: false, threshold: 1n, oracleIDs: [0n], creationFailed: false, receivedAt: 1795604501n, messageHash: zeroHash });
}
function caseCreated(w: World, disputeID: bigint, caseNumber: bigint) {
  w.received.set(dh(disputeID), { ...w.received.get(dh(disputeID))!, created: true });
  w.homeHead += 1000n;
  w.homeLogs.push(
    emitted(homeGatewayAbi, homeGateway, "CrossChainDisputeIncoming", {
      _arbitrator: klerosCore,
      _arbitrableChainId: 5042002n,
      _arbitrable: operator,
      _arbitrableDisputeID: disputeID,
      _arbitratorDisputeID: caseNumber,
      _templateId: 199n,
    }, w.homeHead),
  );
  w.courtDisputes.set(caseNumber, [8n, homeGateway, 1, false, 0n]);
}
function courtRuled(w: World, caseNumber: bigint, ruling: bigint) {
  w.courtDisputes.set(caseNumber, [8n, homeGateway, 4, true, 0n]);
  w.courtRulings.set(caseNumber, [ruling, false, false]);
}
function backOnArc(w: World, disputeID: bigint, ruling: bigint, creationFailed = false) {
  const data = w.disputeData.get(dh(disputeID))!;
  w.disputeData.set(dh(disputeID), [data[0], true, data[2], data[3], data[4], data[5], data[6]]);
  w.receivedRulings.set(disputeID, [ruling, creationFailed, false]);
}
function executedOnArc(w: World, disputeID: bigint) {
  const [ruling, creationFailed] = w.receivedRulings.get(disputeID)!;
  w.receivedRulings.set(disputeID, [ruling, creationFailed, true]);
}
/** The gateway applied a creation failure: the payment is Authorized again with a new window, its fees claimable. */
function reopened(w: World, disputeID: bigint) {
  executedOnArc(w, disputeID);
  w.pendingRefunds.set(disputeID, dh(disputeID));
  w.payment = [1, REOPENED_END, 10000n, 0n, 0n, disputeID, 0n, w.payment[7], w.payment[8]];
  emit(w, "DisputeCreationFailed", { _paymentHash: paymentHash, _disputeID: disputeID, _newDisputeWindowEnd: REOPENED_END });
}

/** Serves `bytes` as cdn.kleros.link would, for any `/ipfs/` path. */
function gatewayServing(t: { after: (fn: () => void) => void }, bytes: string) {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const seen: string[] = [];
  globalThis.fetch = async (input) => {
    seen.push(String(input));
    return new Response(bytes);
  };
  return seen;
}

test("dispute checks the agreement, pays the ForeignGateway's cost in native USDC, and reports the local dispute ID, no Court link yet", async (t) => {
  const w = world();
  const { kleros, reads, writes } = clientFor(w);
  const seen = gatewayServing(t, agreement);
  w.receipts.set(txHash, {
    status: "success",
    logs: [
      { ...ours("DisputeOpened", { _paymentHash: paymentHash, _disputeID: 3n, _disputedAmount: 4000n }), address: operator },
      { ...emitted(klerosGatewayCaptureAuthorizerAbi, merchant, "DisputeOpened", { _paymentHash: paymentHash, _disputeID: 99n, _disputedAmount: 1n }) },
    ],
  });

  const result = await kleros.dispute({ paymentHash, disputedAmount: 5000n, agreementURI: "/ipfs/QmTest/agreement.json" });

  assert.deepEqual(seen, ["https://cdn.kleros.link/ipfs/QmTest/agreement.json"], "read back the way jurors will");
  assert.deepEqual(
    reads.map((r) => [r.address, r.functionName, r.args]),
    [
      [operator, "getPaymentInfo", [paymentHash]],
      [operator, "arbitrator", undefined],
      [operator, "arbitratorExtraData", undefined],
      [foreignGateway, "arbitrationCost", [extraData]],
    ],
  );
  assert.deepEqual(writes, [{ ...writes[0], address: operator, functionName: "dispute", args: [paymentHash, 5000n, "/ipfs/QmTest/agreement.json"], value: arbitrationCost }]);
  assert.deepEqual(result, { hash: txHash, disputeID: 3n, disputedAmount: 4000n, agreementURI: "/ipfs/QmTest/agreement.json", arbitrationCost });
  assert.equal("courtUrl" in result, false, "a local dispute ID is not a Court case number");
});

/** Serves files by path as cdn.kleros.link would; anything else is a 404. */
function gatewayServingFiles(t: { after: (fn: () => void) => void }, files: Record<string, Uint8Array | string>) {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const seen: string[] = [];
  globalThis.fetch = async (input) => {
    seen.push(String(input));
    const file = files[String(input).replace("https://cdn.kleros.link", "")];
    return file === undefined ? new Response("not found", { status: 404 }) : new Response(Buffer.from(file));
  };
  return seen;
}

/** The dispute transaction's receipt: the operator's DisputeOpened. */
function disputeMined(w: World, disputeID: bigint, amount: bigint) {
  w.receipts.set(txHash, { status: "success", logs: [{ ...ours("DisputeOpened", { _paymentHash: paymentHash, _disputeID: disputeID, _disputedAmount: amount }), address: operator }] });
}

/**
 * The buyer's folder as klerosX402Fetch leaves it: the agreement, and the file received, here under a local name of
 * the buyer's own that the SDK pins as `delivered.png`.
 */
function buyerFolder(delivered = Buffer.from("the delivered picture")) {
  const dir = mkdtempSync(join(tmpdir(), "kleros-x402-gateway-"));
  mkdirSync(join(dir, paymentHash));
  writeFileSync(join(dir, paymentHash, "agreement.json"), agreement);
  writeFileSync(join(dir, paymentHash, "bulb from the shop.png"), delivered);
  return { dir, deliveredFile: join(dir, paymentHash, "bulb from the shop.png"), delivered };
}

test("the delivered file is pinned as delivered plus its own extension, whatever its local name", () => {
  assert.equal(DELIVERED_FILE_STEM, "delivered");
  assert.equal(deliveredFileName("/payments/0xabc/delivered.png"), "delivered.png");
  assert.equal(deliveredFileName("bulb from the shop.png"), "delivered.png");
  assert.equal(deliveredFileName("photo.PNG"), "delivered.png", "the path the juror text gives");
  assert.equal(deliveredFileName("archive.tar.gz"), "delivered.gz");
  assert.equal(deliveredFileName("agreement.json"), "delivered.json", "never the agreement's name");
  assert.equal(deliveredFileName("README"), "delivered");
  assert.equal(deliveredFileName(".png"), "delivered", "a dot file has no extension");
  assert.equal(deliveredFileName("/payments/0xabc/photo.JPEG/"), "delivered.jpeg", "a trailing slash, as node:path reads it");
  assert.equal(deliveredFileName("..png"), "delivered.png");
  assert.throws(() => deliveredFileName("photo."), /extension "\."/);
  for (const name of ["picture.p ng", "picture.pn%g", "picture.png?x", "picture.é", `picture.${"x".repeat(17)}`]) {
    assert.throws(() => deliveredFileName(name), /cannot be pinned with the extension/, name);
  }
});

test("dispute with the delivered file pins one folder, the agreement and the file, checks both read back, and puts the folder on chain", async (t) => {
  const w = world();
  const { kleros, writes } = clientFor(w);
  const { dir, deliveredFile, delivered } = buyerFolder();
  const pinned: { name: string; file: string }[][] = [];
  const pinFolder = async (files: { name: string; file: Uint8Array }[]) => {
    pinned.push(files.map(({ name, file }) => ({ name, file: Buffer.from(file).toString("utf8") })));
    return "ipfs://QmFolder/";
  };
  const seen = gatewayServingFiles(t, { "/ipfs/QmFolder/agreement.json": agreement, "/ipfs/QmFolder/delivered.png": delivered });
  disputeMined(w, 3n, 10000n);

  const result = await kleros.dispute({ paymentHash, disputedAmount: 10000n, agreementDir: dir, deliveredFile, pinFolder });

  assert.deepEqual(pinned, [[{ name: "agreement.json", file: agreement }, { name: "delivered.png", file: "the delivered picture" }]]);
  assert.deepEqual(seen, ["https://cdn.kleros.link/ipfs/QmFolder/agreement.json", "https://cdn.kleros.link/ipfs/QmFolder/delivered.png"]);
  assert.deepEqual(writes.map((call) => [call.functionName, call.args, call.value]), [["dispute", [paymentHash, 10000n, "/ipfs/QmFolder"], arbitrationCost]]);
  assert.equal(result.agreementURI, "/ipfs/QmFolder", "the folder, which jurors open");
});

test("a browser disputes from bytes: the same folder, the same checks, no file read", async (t) => {
  const w = world();
  const { kleros, writes } = clientFor(w);
  const pinned: string[][] = [];
  const pinFolder = async (files: { name: string; file: Uint8Array }[]) => {
    pinned.push(files.map(({ name }) => name));
    return "/ipfs/QmBytes";
  };
  const picture = new TextEncoder().encode("the delivered picture");
  gatewayServingFiles(t, { "/ipfs/QmBytes/agreement.json": agreement, "/ipfs/QmBytes/delivered.png": "the delivered picture" });
  disputeMined(w, 4n, 10000n);
  const args = {
    paymentHash,
    disputedAmount: 10000n,
    agreement: new TextEncoder().encode(agreement),
    delivered: { name: "Bulb.PNG", file: picture },
    pinFolder,
  };
  const result = await kleros.dispute(args);
  assert.deepEqual(pinned, [["agreement.json", "delivered.png"]]);
  assert.deepEqual(writes.map((call) => call.args), [[paymentHash, 10000n, "/ipfs/QmBytes"]]);
  assert.equal(result.agreementURI, "/ipfs/QmBytes");
  // Bytes that are not the signed agreement are refused before anything is pinned.
  await assert.rejects(kleros.dispute({ ...args, agreement: new TextEncoder().encode(agreement + " ") }), /local agreement does not hash/);
  assert.equal(pinned.length, 1);
});

test("a folder whose agreement or delivered file is not the one given never reaches the chain", async (t) => {
  const w = world();
  const { kleros, writes } = clientFor(w);
  const { dir, deliveredFile, delivered } = buyerFolder();
  let pins = 0;
  const pinFolder = async () => (pins++, "/ipfs/QmFolder");
  const args = { paymentHash, disputedAmount: 1n, agreementDir: dir, deliveredFile, pinFolder };
  gatewayServingFiles(t, { "/ipfs/QmFolder/agreement.json": agreement + "\n", "/ipfs/QmFolder/delivered.png": delivered });
  await assert.rejects(kleros.dispute(args), /QmFolder\/agreement.json does not hash to the payment's salt/);
  gatewayServingFiles(t, { "/ipfs/QmFolder/agreement.json": agreement, "/ipfs/QmFolder/delivered.png": "another picture" });
  await assert.rejects(kleros.dispute(args), /QmFolder\/delivered.png is not the delivered file/);
  assert.equal(pins, 2);

  // Checked before anything is pinned: an extension the folder's URI carries, and the local agreement.
  for (const name of ["picture.p ng", "picture.pn%g"]) {
    const other = join(dir, name);
    writeFileSync(other, delivered);
    await assert.rejects(kleros.dispute({ ...args, deliveredFile: other }), /cannot be pinned with the extension/);
  }
  writeFileSync(join(dir, paymentHash, "agreement.json"), agreement + " ");
  await assert.rejects(kleros.dispute(args), /local agreement does not hash/);
  assert.equal(pins, 2);
  assert.deepEqual(writes, []);
});

test("The Arbitrum Sepolia flow's single-file agreement still works on the gateway client: pinned alone, its URI the file's", async (t) => {
  const w = world();
  const { kleros, writes } = clientFor(w);
  const { dir } = buyerFolder();
  const pin = async (_file: Uint8Array, name: string) => `/ipfs/QmAgreement/${name}`;
  gatewayServingFiles(t, { "/ipfs/QmAgreement/agreement.json": agreement });
  disputeMined(w, 4n, 1n);
  const result = await kleros.dispute({ paymentHash, disputedAmount: 1n, agreementDir: dir, pin });
  assert.equal(result.agreementURI, "/ipfs/QmAgreement/agreement.json");
  assert.deepEqual(writes[0].args, [paymentHash, 1n, "/ipfs/QmAgreement/agreement.json"]);
});

test("dispute pays no arbitrator but the deployment's ForeignGateway", async (t) => {
  const w = world();
  w.arbitrator = merchant;
  const { kleros, writes } = clientFor(w);
  gatewayServing(t, agreement);
  await assert.rejects(kleros.dispute({ paymentHash, disputedAmount: 1n, agreementURI: "" }), /arbitrator 0x3333.* is not the ForeignGateway/);
  await assert.rejects(kleros.dispute({ paymentHash: "0x1234", disputedAmount: 1n, agreementURI: "" }), /Not a payment hash/);
  assert.deepEqual(writes, []);
});

test("courtCase finds our dispute's case by operator, local ID and chain, and is undefined until the case exists", async () => {
  const w = world();
  const { kleros, homeLogQueries } = clientFor(w);
  // Before: only the lightbulb's case, local ID 1 too but another arbitrable.
  assert.equal(await kleros.courtCase(1n), undefined);
  // The same operator address on another chain is another contract.
  w.homeHead += 1000n;
  w.homeLogs.push(
    emitted(homeGatewayAbi, homeGateway, "CrossChainDisputeIncoming", {
      _arbitrator: klerosCore, _arbitrableChainId: 84532n, _arbitrable: operator, _arbitrableDisputeID: 1n, _arbitratorDisputeID: 300n, _templateId: 199n,
    }, w.homeHead),
  );
  assert.equal(await kleros.courtCase(1n), undefined);
  disputed(w, 1n);
  delivered(w, 1n);
  caseCreated(w, 1n, 217n);
  const caseBlock = w.homeHead;
  const case217 = { caseNumber: 217n, courtUrl: "https://v2-testnet.kleros.builders/#/cases/217/overview", arbitrator: klerosCore };
  assert.deepEqual(await kleros.courtCase(1n), case217);
  // Every lookup asks the HomeGateway for our operator and this local ID, from its first block, up to a block.
  assert.equal(homeLogQueries[0].fromBlock, 332549495n);
  for (const q of homeLogQueries) {
    assert.deepEqual([q.address, q.event?.name, q.args], [homeGateway, "CrossChainDisputeIncoming", { _arbitrable: operator, _arbitrableDisputeID: 1n }]);
    assert.ok(q.toBlock !== undefined && q.fromBlock >= 332549495n && q.toBlock <= caseBlock);
  }
  // A case, once found, is not looked up again.
  const asked = homeLogQueries.length;
  w.homeHead += 5000n;
  assert.deepEqual(await kleros.courtCase(1n), case217);
  assert.equal(homeLogQueries.length, asked);
  assert.equal(await kleros.courtCase(1n, { homeFromBlock: caseBlock + 1n }), undefined, "the lookup starts where it is told");
  assert.deepEqual([homeLogQueries.at(-1)!.fromBlock, homeLogQueries.at(-1)!.toBlock], [caseBlock + 1n, w.homeHead]);
});

test("status follows one dispute from Arc to the Court and back, and settles", async () => {
  const w = world();
  const { kleros } = clientFor(w);
  const stageOf = async () => {
    const { stage, dispute, outcome } = await kleros.status(paymentHash);
    return { stage, ...(dispute && { step: dispute.step, caseNumber: dispute.caseNumber, ruling: dispute.ruling }), outcome };
  };
  const at = (stage: string, step?: string, caseNumber?: bigint, ruling?: bigint, outcome?: string) => ({
    stage,
    ...(step && { step, caseNumber, ruling }),
    outcome,
  });

  assert.deepEqual(await stageOf(), at("window-open"));
  disputed(w, 5n, 6000n);
  assert.deepEqual(await stageOf(), at("in-court", "sent"));
  delivered(w, 5n);
  assert.deepEqual(await stageOf(), at("in-court", "delivered"));
  caseCreated(w, 5n, 0n); // Case 0 is a case.
  assert.deepEqual(await stageOf(), at("in-court", "case-open", 0n));
  courtRuled(w, 0n, 0n); // Ruling 0, refuse to arbitrate, is a ruling.
  assert.deepEqual(await stageOf(), at("in-court", "ruled", 0n, 0n));
  backOnArc(w, 5n, 0n);
  assert.deepEqual(await stageOf(), at("in-court", "ruling-received", 0n, 0n));
  executedOnArc(w, 5n);
  w.payment = [3, WINDOW_END, 10000n, 6000n, 0n, 5n, 0n, w.payment[7], 4000n]; // Resolved: settling inside rule failed.
  assert.deepEqual(await stageOf(), at("in-court", "settlement-deferred", 0n, 0n));
  w.payment = [4, WINDOW_END, 10000n, 6000n, 0n, 5n, 0n, w.payment[7], 10000n]; // Captured: refuse to arbitrate pays the merchant.
  assert.deepEqual(await stageOf(), at("settled", "executed", 0n, 0n, "ruled"));

  const settled = await kleros.status(paymentHash);
  assert.equal(settled.dispute?.courtUrl, "https://v2-testnet.kleros.builders/#/cases/0/overview");
  assert.equal(settled.payment?.capturedAmount, 10000n);
  assert.deepEqual(settled.failedDisputes, []);
});

test("status reads the Court's ruling only once the case is ruled, from KlerosCore", async () => {
  const w = world();
  const { kleros, homeReads } = clientFor(w);
  disputed(w, 2n);
  delivered(w, 2n);
  caseCreated(w, 2n, 218n);
  w.courtRulings.set(218n, [1n, false, false]); // A current ruling while voting is not a ruling.
  const open = await kleros.status(paymentHash);
  assert.equal(open.dispute?.step, "case-open");
  assert.equal(open.dispute?.ruling, undefined);
  assert.deepEqual(homeReads.map((r) => r.functionName), ["getReceivedDispute", "disputes"]);
  courtRuled(w, 218n, 1n);
  assert.deepEqual((await kleros.status(paymentHash)).dispute, {
    disputeID: 2n,
    disputeHash: dh(2n),
    step: "ruled",
    caseNumber: 218n,
    courtUrl: "https://v2-testnet.kleros.builders/#/cases/218/overview",
    ruling: 1n,
  });
});

test("a case that could not be opened: the failure comes back, the payment reopens, the refund is claimable, then claimed", async () => {
  const w = world();
  const { kleros } = clientFor(w);
  disputed(w, 7n, 4000n);
  delivered(w, 7n);
  w.received.set(dh(7n), { ...w.received.get(dh(7n))!, creationFailed: true });
  let status = await kleros.status(paymentHash);
  assert.equal(status.stage, "case-not-opened");
  assert.equal(status.dispute?.step, "creation-failed");
  backOnArc(w, 7n, 0n, true);
  status = await kleros.status(paymentHash);
  assert.equal(status.stage, "case-not-opened");
  assert.equal(status.dispute?.step, "failure-received");
  assert.deepEqual(status.failedDisputes, [], "listed once the gateway applied it");

  reopened(w, 7n);
  status = await kleros.status(paymentHash);
  assert.equal(status.stage, "case-not-opened");
  assert.equal(status.dispute?.step, "reopened");
  assert.equal(status.payment?.status, "Authorized");
  assert.equal(status.payment?.disputeWindowEnd, REOPENED_END);
  assert.deepEqual(status.failedDisputes, [{ disputeID: 7n, refund: "claimable" }]);

  w.pendingRefunds.delete(7n);
  assert.deepEqual((await kleros.status(paymentHash)).failedDisputes, [{ disputeID: 7n, refund: "claimed" }]);

  w.now = BigInt(REOPENED_END);
  assert.equal((await kleros.status(paymentHash)).stage, "window-closed");
  w.payment = [4, REOPENED_END, 10000n, 0n, 0n, 7n, 0n, w.payment[7], 10000n];
  emit(w, "CapturedUnchallenged", { _paymentHash: paymentHash, _amount: 6000n });
  status = await kleros.status(paymentHash);
  assert.equal(status.stage, "settled");
  assert.equal(status.outcome, "captured");
  assert.deepEqual(status.failedDisputes, [{ disputeID: 7n, refund: "claimed" }]);
});

test("status reads the logs up to a block the payment's state is in: a failure that reopened the payment is listed", async () => {
  const w = world();
  const { kleros, publicClient } = clientFor(w);
  disputed(w, 7n, 4000n);
  backOnArc(w, 7n, 0n, true);
  // The gateway applies the failure while the payment read is in flight: the state comes from the block after it.
  const fake = publicClient as unknown as { readContract: (call: Call) => Promise<unknown> };
  const readContract = fake.readContract.bind(fake);
  let applied = false;
  fake.readContract = async (call) => {
    if (call.functionName === "payments" && !applied) {
      await new Promise((resolve) => setImmediate(resolve));
      applied = true;
      reopened(w, 7n);
    }
    return readContract(call);
  };
  const status = await kleros.status(paymentHash);
  assert.equal(status.payment?.status, "Authorized");
  assert.equal(status.payment?.disputeWindowEnd, REOPENED_END);
  assert.deepEqual(status.failedDisputes, [{ disputeID: 7n, refund: "claimable" }], "the DisputeCreationFailed the state reflects");
});

test("two failures, then a dispute the Court rules for the payer: both refunds listed, the latest dispute followed", async () => {
  const w = world();
  const { kleros } = clientFor(w);
  for (const id of [8n, 9n]) {
    disputed(w, id, 4000n);
    backOnArc(w, id, 0n, true);
    reopened(w, id);
  }
  w.pendingRefunds.delete(8n);
  disputed(w, 10n, 4000n);
  delivered(w, 10n);
  caseCreated(w, 10n, 219n);
  courtRuled(w, 219n, 1n);
  backOnArc(w, 10n, 1n);
  executedOnArc(w, 10n);
  w.payment = [5, REOPENED_END, 10000n, 4000n, 0n, 10n, 1n, w.payment[7], 6000n]; // Voided: refunded to the payer.
  const status = await kleros.status(paymentHash);
  assert.equal(status.stage, "settled");
  assert.equal(status.outcome, "ruled");
  assert.deepEqual(status.dispute, {
    disputeID: 10n,
    disputeHash: dh(10n),
    step: "executed",
    ruling: 1n,
    caseNumber: 219n,
    courtUrl: "https://v2-testnet.kleros.builders/#/cases/219/overview",
  });
  assert.deepEqual(status.failedDisputes, [
    { disputeID: 8n, refund: "claimed" },
    { disputeID: 9n, refund: "claimable" },
  ]);
});

test("status without a dispute: window open or closed, then released early, captured or refunded; and an unknown payment", async () => {
  const w = world();
  const { kleros, logQueries } = clientFor(w);
  assert.equal((await kleros.status(otherPayment)).stage, "not-found");
  assert.equal((await kleros.status(paymentHash)).stage, "window-open");
  assert.equal(logQueries[0].fromBlock, 100n, "the deployment's fromBlock");
  assert.equal(logQueries.at(-1)!.toBlock, w.head, "up to the block whose time is now");
  w.now = BigInt(WINDOW_END);
  assert.equal((await kleros.status(paymentHash)).stage, "window-closed");

  // Another payment's events are not this one's.
  emit(w, "PayerAccepted", { _paymentHash: otherPayment, _amount: 1n });
  w.payment = [4, WINDOW_END, 10000n, 0n, 0n, 0n, 0n, "", 10000n];
  assert.deepEqual(await kleros.status(paymentHash), { stage: "settled", now: w.now, payment: await kleros.payment(paymentHash), failedDisputes: [] });

  // How it was settled, from the logs: each on its own chain.
  const settled = [
    ["PayerAccepted", [4, WINDOW_END, 10000n, 0n, 0n, 0n, 0n, "", 10000n], "released-early"],
    ["CapturedUnchallenged", [4, WINDOW_END, 10000n, 0n, 0n, 0n, 0n, "", 10000n], "captured"],
    [undefined, [5, WINDOW_END, 10000n, 0n, 10000n, 0n, 0n, "", 0n], "refunded"],
  ] as const;
  for (const [eventName, payment, outcome] of settled) {
    const v = world();
    v.payment = [...payment];
    if (eventName) emit(v, eventName, { _paymentHash: paymentHash, _amount: 10000n });
    assert.equal((await clientFor(v).kleros.status(paymentHash)).outcome, outcome);
  }

  const fresh = clientFor(world());
  await fresh.kleros.status(paymentHash, { fromBlock: 35_000n });
  assert.deepEqual(fresh.logQueries.map((q) => [q.fromBlock, q.toBlock]), [[35_000n, 40_000n]], "the given fromBlock");
});

/** Reads that the fake RPC answered, in order: within its cap and ending at a block. */
const answeredReads = (queries: LogQuery[], cap: bigint) => queries.filter((q) => q.toBlock !== undefined && q.toBlock - q.fromBlock + 1n <= cap);
const assertContiguous = (reads: LogQuery[], from: bigint, to: bigint) => {
  assert.equal(reads[0].fromBlock, from);
  assert.equal(reads.at(-1)!.toBlock, to);
  reads.slice(1).forEach((q, i) => assert.equal(q.fromBlock, reads[i].toBlock! + 1n, "contiguous, no block read twice"));
};

test("status follows a whole court case through an RPC that caps eth_getLogs at 10,000 blocks, with a plain client", async () => {
  // rpc.testnet.arc.io refuses ranges over 10,000 blocks, about 85 minutes; a case takes hours. Two failed disputes and
  // a third one open, their events where the reads meet: the first block, either side of a 10,000-block boundary, the latest.
  const w = world();
  const { kleros, logQueries } = clientFor(w);
  for (const id of [1n, 2n]) {
    disputed(w, id, 4000n);
    backOnArc(w, id, 0n, true);
    reopened(w, id);
  }
  disputed(w, 3n, 4000n);
  w.head = 40_020_000n;
  const from = w.head - 20_000n;
  const blocks = [from, from + 9_999n, from + 10_000n, from + 19_999n, w.head];
  assert.equal(w.operatorLogs.length, blocks.length);
  w.operatorLogs = w.operatorLogs.map((log, i) => ({ ...log, blockNumber: blocks[i] }));

  const status = await kleros.status(paymentHash, { fromBlock: from });
  assert.equal(status.stage, "in-court");
  assert.equal(status.dispute?.disputeID, 3n);
  assert.deepEqual(status.failedDisputes, [
    { disputeID: 1n, refund: "claimable" },
    { disputeID: 2n, refund: "claimable" },
  ]);
  assert.deepEqual(answeredReads(logQueries, w.logCap), logQueries, "no read refused, none to the latest block unbounded");
  assertContiguous(logQueries, from, w.head);

  // Polling: the next read starts after what was kept, the last 64 blocks again.
  logQueries.length = 0;
  const before = w.head;
  w.head += 30n;
  w.pendingRefunds.delete(1n);
  assert.deepEqual((await kleros.status(paymentHash, { fromBlock: from })).failedDisputes, [
    { disputeID: 1n, refund: "claimed" },
    { disputeID: 2n, refund: "claimable" },
  ]);
  assert.deepEqual(logQueries.map((q) => [q.fromBlock, q.toBlock]), [[before - 63n, w.head]]);
});

test("on arc-testnet.drpc.org's 100-block cap the default range halves to what the RPC answers; logPaging sets it", async () => {
  for (const logPaging of [undefined, { maxRange: 100n }]) {
    const w = world();
    w.logCap = 100n;
    const { kleros, logQueries } = clientFor(w, { logPaging });
    disputed(w, 5n);
    const from = w.head - 20_000n;
    w.operatorLogs = w.operatorLogs.map((log) => ({ ...log, blockNumber: from + 10_000n }));
    assert.equal((await kleros.status(paymentHash, { fromBlock: from })).dispute?.disputeID, 5n);
    const answered = answeredReads(logQueries, w.logCap);
    assertContiguous(answered, from, w.head);
    // 10,000 blocks is refused, halved 7 times down to 78; 100 is answered at once.
    assert.equal(logQueries.length - answered.length, logPaging ? 0 : 7);
    assert.ok(answered.every((q) => q.toBlock! - q.fromBlock + 1n <= (logPaging ? 100n : 78n)));
  }
});

test("courtCase finds a case 700,000 blocks into the HomeGateway's logs through an RPC that caps eth_getLogs", async () => {
  // About 1.4 million Arbitrum Sepolia blocks since the HomeGateway's first, read through an RPC capped at 50,000.
  const w = world();
  const { kleros, homeLogQueries } = clientFor(w);
  disputed(w, 6n);
  delivered(w, 6n);
  w.homeHead = 332_549_495n + 699_999n;
  caseCreated(w, 6n, 221n);
  w.homeHead = 332_549_495n + 1_400_000n;
  assert.equal((await kleros.courtCase(6n))?.caseNumber, 221n);
  assertContiguous(answeredReads(homeLogQueries, w.homeLogCap), 332_549_495n, w.homeHead);
  // The same through status, on a reader whose home range is set to the RPC's cap: nothing refused.
  const capped = clientFor(w, { homeLogPaging: { maxRange: 50_000n } });
  assert.equal((await capped.kleros.status(paymentHash)).dispute?.caseNumber, 221n);
  assert.deepEqual(answeredReads(capped.homeLogQueries, w.homeLogCap), capped.homeLogQueries);
});

test("status needs the home client, and a fromBlock when the deployment records none", async () => {
  const w = world();
  const { publicClient, homePublicClient } = fakeClients(w);
  const noHome = klerosX402GatewayClient({ publicClient, deployments });
  await assert.rejects(noHome.status(paymentHash), /homePublicClient, on chain 421614, is required/);
  await assert.rejects(noHome.courtCase(1n), /homePublicClient, on chain 421614, is required/);
  const noFromBlock = klerosX402GatewayClient({ publicClient, homePublicClient, deployments: { [ARC]: { ...arc, operator, fromBlock: undefined } } });
  await assert.rejects(noFromBlock.status(paymentHash), /fromBlock is required on eip155:5042002/);
  assert.equal((await noFromBlock.status(paymentHash, { fromBlock: 1n })).stage, "window-open");
});

test("a case created on Arbitrum whose event is not found from the given block is an error, not a stage", async () => {
  const w = world();
  const { kleros } = clientFor(w);
  disputed(w, 4n);
  delivered(w, 4n);
  caseCreated(w, 4n, 220n);
  const after = w.homeHead + 1n;
  await assert.rejects(kleros.status(paymentHash, { homeFromBlock: after }), new RegExp(`no CrossChainDisputeIncoming was found from block ${after}`));
});

test("settle executes the ruling on the ForeignGateway, then the operator's deferred settlement, skipping what is done", async () => {
  const w = world();
  const { kleros, writes } = clientFor(w);
  disputed(w, 5n);
  await assert.rejects(kleros.settle(5n), /Nothing has come back from chain 421614 for dispute 5 yet/);
  await assert.rejects(kleros.settle(6n), /Dispute 6 on the ForeignGateway is not this operator's/);
  assert.equal(writes.length, 0);

  backOnArc(w, 5n, 2n);
  w.payment = [4, WINDOW_END, 10000n, 10000n, 0n, 5n, 2n, "", 10000n]; // Settled inside rule.
  assert.deepEqual(await kleros.settle(5n), { gatewayHash: txHash });
  executedOnArc(w, 5n);
  w.payment = [3, WINDOW_END, 10000n, 10000n, 0n, 5n, 2n, "", 0n]; // Resolved: deferred.
  assert.deepEqual(await kleros.settle(5n), { operatorHash: txHash });
  w.payment = [4, WINDOW_END, 10000n, 10000n, 0n, 5n, 2n, "", 10000n];
  assert.deepEqual(await kleros.settle(5n), {});
  assert.deepEqual(
    writes.map((call) => [call.address, call.functionName, call.args]),
    [
      [foreignGateway, "executeRuling", [5n]],
      [operator, "executeRuling", [paymentHash]],
    ],
  );
});

test("settle applies a creation failure on the ForeignGateway only, and reports a reverted transaction", async () => {
  const w = world();
  const { kleros, writes } = clientFor(w);
  disputed(w, 7n);
  backOnArc(w, 7n, 0n, true);
  assert.deepEqual(await kleros.settle(7n), { gatewayHash: txHash });
  assert.deepEqual(writes.map((call) => [call.address, call.functionName, call.args]), [[foreignGateway, "executeRuling", [7n]]]);
  w.receipts.set(txHash, { status: "reverted", logs: [] });
  await assert.rejects(kleros.settle(7n), /reverted/);
});

test("the other write calls carry the contract's names and arguments", async () => {
  const { kleros, writes, reads } = clientFor(world());
  assert.equal(await kleros.claimRefund(7n), txHash);
  await kleros.payerAccept(paymentHash);
  await kleros.merchantRefund(paymentHash, 500n);
  await kleros.captureIfUnchallenged(paymentHash);
  await kleros.executeRuling(paymentHash);
  assert.deepEqual(
    writes.map((call) => [call.address, call.functionName, call.args, call.value]),
    [
      [operator, "claimRefund", [7n], undefined],
      [operator, "payerAccept", [paymentHash], undefined],
      [operator, "merchantRefund", [paymentHash, 500n], undefined],
      [operator, "captureIfUnchallenged", [paymentHash], undefined],
      [operator, "executeRuling", [paymentHash], undefined],
    ],
  );
  assert.deepEqual(reads, []);
});

test("sending without a wallet client fails before anything is read", async () => {
  const w = world();
  const { publicClient, homePublicClient, reads } = fakeClients(w);
  const kleros = klerosX402GatewayClient({ publicClient, homePublicClient, deployments });
  await assert.rejects(kleros.claimRefund(1n), /walletClient/);
  await assert.rejects(kleros.settle(1n), /walletClient/);
  await assert.rejects(kleros.dispute({ paymentHash, disputedAmount: 1n, agreementURI: "" }), /walletClient/);
  assert.deepEqual(reads, []);
});

test("payment reads capturedAmount, and the case URL is the Court's page for a case number", async () => {
  const w = world();
  disputed(w, 3n, 4000n);
  const { kleros } = clientFor(w);
  assert.deepEqual(await kleros.payment(paymentHash), {
    status: "Disputed",
    disputeWindowEnd: WINDOW_END,
    authorizedAmount: 10000n,
    disputedAmount: 4000n,
    lockedRefundAmount: 0n,
    disputeID: 3n,
    ruling: 0n,
    agreementURI: "/ipfs/QmTest/agreement.json",
    capturedAmount: 6000n,
    paymentInfo,
  });
  assert.equal(kleros.courtCaseUrl(216n), "https://v2-testnet.kleros.builders/#/cases/216/overview");
});
