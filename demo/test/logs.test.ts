import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom, encodeEventTopics, hexToBigInt, numberToHex, parseAbiItem, type Address, type Hex } from "viem";
import { arcTestnet } from "viem/chains";
import { longLogs } from "../logs.ts";

const operator: Address = "0x7777777777777777777777777777777777777777";
const other: Address = "0x8888888888888888888888888888888888888888";
const disputeOpened = parseAbiItem("event DisputeOpened(bytes32 indexed _paymentHash, uint256 indexed _disputeID, uint120 _disputedAmount)");
const payerAccepted = parseAbiItem("event PayerAccepted(bytes32 indexed _paymentHash, uint120 _amount)");
const paymentHash = `0x${"ab".repeat(32)}` as Hex;

type RpcLog = { address: Address; topics: Hex[]; data: Hex; blockNumber: Hex; blockHash: Hex; transactionHash: Hex; transactionIndex: Hex; logIndex: Hex; removed: boolean };
const opened = (block: bigint, disputeID: bigint, address = operator): RpcLog => ({
  address,
  topics: encodeEventTopics({ abi: [disputeOpened], eventName: "DisputeOpened", args: { _paymentHash: paymentHash, _disputeID: disputeID } }) as Hex[],
  data: numberToHex(10000n, { size: 32 }),
  blockNumber: numberToHex(block),
  blockHash: numberToHex(block, { size: 32 }),
  transactionHash: numberToHex(block * 1000n + disputeID, { size: 32 }),
  transactionIndex: "0x0",
  logIndex: numberToHex(disputeID),
  removed: false,
});

/** A node that refuses eth_getLogs over more than `cap` blocks, as Arc's RPCs do, and records every call. */
function node(cap: bigint, logs: RpcLog[], latest: bigint) {
  const state = { latest, logs, calls: [] as { method: string; from?: bigint; to?: bigint }[], hidden: new Set<RpcLog>(), down: false };
  const provider = {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_chainId") return numberToHex(arcTestnet.id);
      if (method === "eth_blockNumber") {
        state.calls.push({ method });
        return numberToHex(state.latest);
      }
      if (method === "eth_getLogs") {
        const [filter] = params as [{ address?: Address; topics?: (Hex | Hex[] | null)[]; fromBlock: Hex; toBlock?: Hex }];
        const from = hexToBigInt(filter.fromBlock);
        const to = filter.toBlock ? hexToBigInt(filter.toBlock) : state.latest;
        state.calls.push({ method, from, to });
        if (state.down) throw { code: -32603, message: "internal error" };
        if (to - from + 1n > cap) throw { code: 35, message: `ranges over ${cap} blocks are not supported on free plan` };
        const topic0 = filter.topics?.[0];
        const inOrder = [...state.logs].sort((a, b) => Number(hexToBigInt(a.blockNumber) - hexToBigInt(b.blockNumber)));
        return inOrder.filter((log) => {
          const block = hexToBigInt(log.blockNumber);
          return (
            !state.hidden.has(log) &&
            block >= from &&
            block <= to &&
            (!filter.address || log.address.toLowerCase() === filter.address.toLowerCase()) &&
            (!topic0 || (Array.isArray(topic0) ? topic0.includes(log.topics[0]) : topic0 === log.topics[0]))
          );
        });
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const client = createPublicClient({ chain: arcTestnet, transport: longLogs(custom(provider, { retryCount: 0 }), { maxRange: 1000n, recheck: 5n }) });
  const getLogsCalls = () => state.calls.filter((call) => call.method === "eth_getLogs");
  return { client, state, getLogsCalls };
}

const idOf = (log: { args: object }) => (log.args as { _disputeID?: bigint })._disputeID;

// The SDK's `status` asks for the operator's events about a payment from a block on, to the latest.
const statusQuery = (fromBlock: bigint) => ({ address: operator, events: [disputeOpened, payerAccepted], fromBlock, strict: true }) as const;

test("a range over the RPC's cap is read in chunks, halved until the RPC answers", async () => {
  const logs = [opened(1_000n, 1n), opened(1_200n, 2n), opened(1_449n, 3n), opened(1_450n, 4n, other)];
  const { client, getLogsCalls } = node(100n, logs, 1_450n);
  const found = await client.getLogs(statusQuery(1_000n));
  assert.deepEqual(found.map(idOf), [1n, 2n, 3n]);
  const calls = getLogsCalls();
  // 451 blocks: refused at 451, 225 and 112, answered at 56, then 56 at a time.
  assert.deepEqual(calls.slice(0, 4).map(({ from, to }) => [from, to]), [[1_000n, 1_450n], [1_000n, 1_224n], [1_000n, 1_111n], [1_000n, 1_055n]]);
  const answered = calls.slice(3);
  assert.ok(answered.every(({ from, to }) => to! - from! + 1n <= 56n));
  assert.equal(answered[0].from, 1_000n);
  assert.equal(answered.at(-1)!.to, 1_450n);
  answered.slice(1).forEach((call, i) => assert.equal(call.from, answered[i].to! + 1n, "contiguous, no block read twice"));
});

test("the next poll reads only the blocks after what was kept, the last few again", async () => {
  const { client, state, getLogsCalls } = node(10_000n, [opened(1_000n, 1n)], 2_000n);
  assert.equal((await client.getLogs(statusQuery(1_000n))).length, 1);
  state.calls.length = 0;
  state.latest = 2_060n;
  state.logs.push(opened(2_050n, 2n));
  const found = await client.getLogs(statusQuery(1_000n));
  assert.deepEqual(found.map(idOf), [1n, 2n]);
  // Kept up to 2,000 - 5; read again from there.
  assert.deepEqual(getLogsCalls().map(({ from, to }) => [from, to]), [[1_996n, 2_060n]]);
});

test("a log the answering node had not seen yet near the latest block is found on the next poll", async () => {
  const late = opened(1_998n, 2n);
  const { client, state } = node(10_000n, [opened(1_000n, 1n), late], 2_000n);
  state.hidden.add(late);
  assert.deepEqual((await client.getLogs(statusQuery(1_000n))).map(idOf), [1n]);
  state.hidden.delete(late);
  assert.deepEqual((await client.getLogs(statusQuery(1_000n))).map(idOf), [1n, 2n]);
  // And never twice once it is kept.
  state.latest = 2_100n;
  assert.deepEqual((await client.getLogs(statusQuery(1_000n))).map(idOf), [1n, 2n]);
});

test("a refusal at a range the RPC answered before is an error, not a limit: it is thrown and the chunk stays", async () => {
  const { client, state, getLogsCalls } = node(10_000n, [opened(1_000n, 1n)], 1_500n);
  await client.getLogs(statusQuery(1_000n)); // Answered at 501 blocks.
  state.down = true;
  state.latest = 1_600n;
  state.calls.length = 0;
  await assert.rejects(client.getLogs(statusQuery(1_000n)), /internal error/i);
  assert.equal(getLogsCalls().length, 1, "no halving on a range already answered");
  state.down = false;
  assert.equal((await client.getLogs(statusQuery(1_000n))).length, 1);
});

test("other filters and other calls are not mixed up", async () => {
  const { client, state } = node(10_000n, [opened(1_000n, 1n), opened(1_100n, 2n, other)], 1_200n);
  assert.equal((await client.getLogs(statusQuery(1_000n))).length, 1);
  assert.deepEqual((await client.getLogs({ ...statusQuery(1_000n), address: other })).map(idOf), [2n]);
  // An earlier start than what was kept reads it all again.
  state.logs.push(opened(900n, 3n));
  assert.deepEqual((await client.getLogs(statusQuery(800n))).map(idOf), [3n, 1n]);
  // A range that ends before it starts has no logs; a range that ends early stops there.
  assert.deepEqual(await client.getLogs({ ...statusQuery(1_100n), toBlock: 1_050n }), []);
  assert.deepEqual((await client.getLogs({ ...statusQuery(800n), toBlock: 950n })).map(idOf), [3n]);
  assert.equal(await client.getBlockNumber({ cacheTime: 0 }), 1_200n);
});

test("the options viem passes with a request reach the RPC, for logs and for every other call", async () => {
  const seen: unknown[] = [];
  const inner = (() => ({
    config: { key: "fake", name: "fake", request: undefined, retryCount: 0, retryDelay: 0, timeout: 0, type: "fake" },
    value: undefined,
    async request({ method }: { method: string }, options?: unknown) {
      seen.push([method, options]);
      return method === "eth_blockNumber" ? "0x10" : method === "eth_getLogs" ? [] : "0x1";
    },
  })) as unknown as Parameters<typeof longLogs>[0];
  const { request } = longLogs(inner, { maxRange: 100n })({});
  await request({ method: "eth_chainId" }, { retryCount: 0 });
  await request({ method: "eth_getLogs", params: [{ address: operator, fromBlock: "0x1" }] }, { dedupe: true });
  assert.deepEqual(seen, [
    ["eth_chainId", { retryCount: 0 }],
    ["eth_blockNumber", { dedupe: true }],
    ["eth_getLogs", { dedupe: true }],
  ]);
});
