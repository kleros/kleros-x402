import { test } from "node:test";
import assert from "node:assert/strict";
import type { BlockTag } from "viem";
import { logPager } from "../src/logs.ts";

type Log = { blockNumber: bigint; id: number; address: string };

/** A node that refuses eth_getLogs over more than `cap` blocks, as Arc's RPCs do, and records every call. */
function node(cap: bigint, logs: Log[], latest: bigint) {
  const state = {
    latest,
    finalized: latest - 100n,
    safe: latest - 50n,
    logs,
    reads: [] as [bigint, bigint][],
    blockTags: [] as BlockTag[],
    hidden: new Set<Log>(),
    down: false,
  };
  const client = {
    async getBlock({ blockTag }: { blockTag: BlockTag }) {
      state.blockTags.push(blockTag);
      const number = blockTag === "finalized" ? state.finalized : blockTag === "safe" ? state.safe : blockTag === "latest" ? state.latest : null;
      if (number === null) throw new Error(`no ${blockTag} here`);
      return { number };
    },
  };
  /** One eth_getLogs, filtered by address. */
  const read = (address: string) => async (from: bigint, to: bigint) => {
    state.reads.push([from, to]);
    if (state.down) throw Object.assign(new Error("internal error"), { code: -32603 });
    if (to - from + 1n > cap) throw Object.assign(new Error("requested range too large"), { code: -32012 });
    return state.logs
      .filter((log) => !state.hidden.has(log) && log.address === address && log.blockNumber >= from && log.blockNumber <= to)
      .sort((a, b) => Number(a.blockNumber - b.blockNumber));
  };
  return { client, state, read };
}
const at = (blockNumber: bigint, id: number, address = "operator"): Log => ({ blockNumber, id, address });
const ids = (logs: Log[]) => logs.map((log) => log.id);

test("a range over the RPC's cap is read in chunks, halved until the RPC answers, each block once", async () => {
  const { client, state, read } = node(100n, [at(1_000n, 1), at(1_055n, 2), at(1_056n, 3), at(1_449n, 4), at(1_450n, 5, "other")], 1_450n);
  const getLogs = logPager(client, { maxRange: 1_000n });
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 1_000n })), [1, 2, 3, 4]);
  // 451 blocks: refused at 451, 225 and 112, answered at 56, then 56 at a time.
  assert.deepEqual(state.reads.slice(0, 4), [[1_000n, 1_450n], [1_000n, 1_224n], [1_000n, 1_111n], [1_000n, 1_055n]]);
  const answered = state.reads.slice(3);
  assert.ok(answered.every(([from, to]) => to - from + 1n <= 56n));
  assert.equal(answered[0][0], 1_000n);
  assert.equal(answered.at(-1)![1], 1_450n);
  answered.slice(1).forEach(([from], i) => assert.equal(from, answered[i][1] + 1n, "contiguous, no block read twice"));
  // The next read starts at the size the RPC answered.
  state.reads.length = 0;
  await getLogs(read("other"), { fromBlock: 1_400n });
  assert.deepEqual(state.reads, [[1_400n, 1_450n]]);
});

test("a keyed read reads only the blocks after what it kept, the last few again", async () => {
  const { client, state, read } = node(10_000n, [at(1_000n, 1)], 2_000n);
  const getLogs = logPager(client, { maxRange: 1_000n, recheck: 5n });
  const query = { fromBlock: 1_000n, key: "payment events" };
  assert.deepEqual(ids(await getLogs(read("operator"), query)), [1]);
  state.reads.length = 0;
  state.latest = 2_060n;
  state.logs.push(at(2_050n, 2));
  assert.deepEqual(ids(await getLogs(read("operator"), query)), [1, 2]);
  // Kept up to 2,000 - 5; read again from there.
  assert.deepEqual(state.reads, [[1_996n, 2_060n]]);
  // A later start within what is kept needs no more than the new blocks either.
  state.reads.length = 0;
  assert.deepEqual(ids(await getLogs(read("operator"), { ...query, fromBlock: 1_500n })), [2]);
  assert.deepEqual(state.reads, [[2_056n, 2_060n]]);
});

test("a log the answering node had not seen yet near the end is found on the next read, and never twice", async () => {
  const late = at(1_998n, 2);
  const { client, state, read } = node(10_000n, [at(1_000n, 1), late], 2_000n);
  const getLogs = logPager(client, { recheck: 5n });
  const query = { fromBlock: 1_000n, key: "k" };
  state.hidden.add(late);
  assert.deepEqual(ids(await getLogs(read("operator"), query)), [1]);
  state.hidden.delete(late);
  assert.deepEqual(ids(await getLogs(read("operator"), query)), [1, 2]);
  state.latest = 2_100n;
  assert.deepEqual(ids(await getLogs(read("operator"), query)), [1, 2]);
});

test("a refusal at a range the RPC answered before is an error, not a limit: it is thrown and the chunk stays", async () => {
  const { client, state, read } = node(10_000n, [at(1_000n, 1)], 1_500n);
  const getLogs = logPager(client, { maxRange: 10_000n });
  await getLogs(read("operator"), { fromBlock: 1_000n }); // Answered at 501 blocks.
  state.down = true;
  state.reads.length = 0;
  await assert.rejects(getLogs(read("operator"), { fromBlock: 1_000n }), /internal error/);
  assert.equal(state.reads.length, 1, "no halving on a range already answered");
  state.down = false;
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 1_000n })), [1]);
});

test("keys are not mixed up, an earlier start reads it all again, and a range ends where it is told", async () => {
  const { client, state, read } = node(10_000n, [at(1_000n, 1), at(1_100n, 2, "other")], 1_200n);
  const getLogs = logPager(client, { recheck: 5n });
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 1_000n, key: "a" })), [1]);
  assert.deepEqual(ids(await getLogs(read("other"), { fromBlock: 1_000n, key: "b" })), [2]);
  state.logs.push(at(900n, 3));
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 800n, key: "a" })), [3, 1]);
  assert.deepEqual(await getLogs(read("operator"), { fromBlock: 1_100n, toBlock: 1_050n, key: "a" }), []);
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 800n, toBlock: 950n, key: "a" })), [3]);
  // Without a key, nothing is kept: the whole range is read every time.
  state.reads.length = 0;
  await getLogs(read("operator"), { fromBlock: 1_000n });
  await getLogs(read("operator"), { fromBlock: 1_000n });
  assert.deepEqual(state.reads, [[1_000n, 1_200n], [1_000n, 1_200n]]);
});

test("safe and finalized are read from the chain, never replaced by the latest block", async () => {
  const { client, state, read } = node(10_000n, [at(850n, 1), at(905n, 2), at(960n, 3)], 1_000n);
  const getLogs = logPager(client);
  // Latest 1,000, finalized 900, safe 950.
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 800n, toBlock: "finalized" })), [1]);
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: 800n, toBlock: "safe" })), [1, 2]);
  assert.deepEqual(state.reads, [[800n, 900n], [800n, 950n]], "nothing read past the tag's block");
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: "earliest", toBlock: "pending" })), [1, 2, 3]);
  assert.deepEqual(state.reads.at(-1), [0n, 1_000n], "earliest is block 0, pending the latest");
  assert.deepEqual(ids(await getLogs(read("operator"), { fromBlock: "finalized" })), [2, 3]);
  assert.deepEqual(state.blockTags, ["finalized", "safe", "latest", "finalized", "latest"], "pending is asked as latest");
});

test("two reads of one key at once keep each log once", async () => {
  const { client, state, read } = node(10_000n, [at(1_000n, 1)], 2_000n);
  const getLogs = logPager(client, { recheck: 5n });
  const query = { fromBlock: 1_000n, key: "k" };
  await getLogs(read("operator"), query);
  state.latest = 2_100n;
  state.logs.push(at(2_050n, 2));
  // A page polling twice: the second read starts once the chain is further on, and both read from what was kept.
  const first = getLogs(read("operator"), query);
  state.latest = 2_200n;
  state.logs.push(at(2_150n, 3));
  const second = getLogs(read("operator"), query);
  assert.deepEqual(ids(await first), [1, 2]);
  assert.deepEqual(ids(await second), [1, 2, 3]);
  state.latest = 2_300n;
  assert.deepEqual(ids(await getLogs(read("operator"), query)), [1, 2, 3], "kept once");
});

test("a pager refuses a range under one block", () => {
  const { client } = node(1n, [], 1n);
  assert.throws(() => logPager(client, { maxRange: 0n }), /maxRange must be at least 1 block/);
  assert.throws(() => logPager(client, { recheck: -1n }), /recheck must not be negative/);
});
