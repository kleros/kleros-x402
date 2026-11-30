/**
 * A viem transport for RPCs that cap eth_getLogs by block range, as Arc's do (arc-testnet.drpc.org at 100 blocks,
 * rpc.testnet.arc.io at 10,000, about 85 minutes of Arc blocks). The SDK's `status` reads a payment's logs from its
 * authorization block to the latest in one call, so following a case for hours needs both of what this does:
 * - it splits a range into chunks, halving the chunk while the RPC refuses it;
 * - it keeps what it read, up to `recheck` blocks below the latest, so the next poll of the same filter reads only the
 *   new blocks. The last `recheck` blocks are read again each time, in case the node answering was behind.
 */
import { hexToBigInt, numberToHex, type EIP1193RequestFn, type EIP1193RequestOptions, type Hex, type Transport } from "viem";

type LogFilter = { address?: unknown; topics?: unknown; fromBlock?: string; toBlock?: string; blockHash?: Hex };
type RpcLog = { blockNumber: Hex };

export interface LongLogsOptions {
  /** The largest range tried, in blocks. */
  maxRange: bigint;
  /** Blocks below the latest that are read again on every call instead of kept. Default 64. */
  recheck?: bigint;
}

export function longLogs(transport: Transport, { maxRange, recheck = 64n }: LongLogsOptions): Transport {
  return (params) => {
    const base = transport(params);
    const request = base.request as (args: { method: string; params?: unknown }, options?: EIP1193RequestOptions) => Promise<unknown>;
    let range = maxRange; // The chunk the RPC last answered.
    let answered = 0n; // The largest chunk it ever answered: a refusal at or under it is not about the range.
    const kept = new Map<string, { from: bigint; to: bigint; logs: RpcLog[] }>();

    async function scan(filter: LogFilter, from: bigint, to: bigint, options?: EIP1193RequestOptions): Promise<RpcLog[]> {
      const logs: RpcLog[] = [];
      let chunk = range;
      for (let start = from; start <= to; ) {
        const end = start + chunk - 1n < to ? start + chunk - 1n : to;
        const span = end - start + 1n;
        try {
          const page = (await request({
            method: "eth_getLogs",
            params: [{ ...filter, fromBlock: numberToHex(start), toBlock: numberToHex(end) }],
          }, options)) as RpcLog[];
          logs.push(...page);
          if (span > answered) answered = span;
          start = end + 1n;
        } catch (error) {
          if (span <= answered || span === 1n) throw error;
          chunk = span / 2n;
        }
      }
      range = chunk;
      return logs;
    }

    const blockOf = (log: RpcLog) => hexToBigInt(log.blockNumber);
    async function getLogs(filter: LogFilter, options?: EIP1193RequestOptions): Promise<RpcLog[]> {
      const latest = hexToBigInt((await request({ method: "eth_blockNumber" }, options)) as Hex);
      const tag = (block: string | undefined) =>
        block === undefined || ["latest", "safe", "finalized", "pending"].includes(block) ? latest : block === "earliest" ? 0n : hexToBigInt(block as Hex);
      const from = tag(filter.fromBlock);
      const to = tag(filter.toBlock);
      if (to < from) return [];
      const stable = latest - recheck < to ? latest - recheck : to; // Kept up to here.
      const key = JSON.stringify([filter.address, filter.topics]).toLowerCase();
      const known = kept.get(key);
      if (known && known.from <= from && from <= known.to + 1n) {
        const fresh = to > known.to ? await scan(filter, known.to + 1n, to, options) : [];
        if (stable > known.to) {
          known.logs.push(...fresh.filter((log) => blockOf(log) <= stable));
          known.to = stable;
        }
        return [...known.logs, ...fresh.filter((log) => blockOf(log) > known.to)].filter((log) => blockOf(log) >= from && blockOf(log) <= to);
      }
      const fresh = await scan(filter, from, to, options);
      if (stable >= from) kept.set(key, { from, to: stable, logs: fresh.filter((log) => blockOf(log) <= stable) });
      return fresh;
    }

    return {
      ...base,
      request: (async (args: { method: string; params?: unknown }, options?: EIP1193RequestOptions) => {
        const [filter] = (args.params ?? []) as [LogFilter?];
        if (args.method !== "eth_getLogs" || !filter || filter.blockHash) return request(args, options);
        return getLogs(filter, options);
      }) as EIP1193RequestFn,
    };
  };
}
