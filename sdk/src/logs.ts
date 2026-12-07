import type { BlockTag } from "viem";

// Log reads over RPCs that cap eth_getLogs by block range, as Arc's do. viem only, so the gateway reader, which a web
// page imports, can use it.

/** How a log read is split into the ranges an RPC answers. */
export interface KlerosX402LogPaging {
  /** The largest block range one eth_getLogs asks for. Halved while the RPC refuses it, down to what it answers. */
  maxRange?: bigint;
  /**
   * Blocks at the end of a read that the next read of the same logs reads again instead of keeping: the node that
   * answered may have been behind. Default 64.
   */
  recheck?: bigint;
}

/**
 * The escrow chain's default: rpc.testnet.arc.io serves eth_getLogs over up to 10,000 blocks, about 85 minutes of Arc.
 * arc-testnet.drpc.org serves 100: the first read halves down to 78 blocks, and the reader keeps that size.
 */
export const DEFAULT_MAX_LOG_RANGE = 10_000n;
/** The Court's chain's default: Arbitrum Sepolia's public RPC answered 1.4 million blocks in one call on 30 Nov 2026. */
export const DEFAULT_HOME_MAX_LOG_RANGE = 10_000_000n;
const DEFAULT_RECHECK = 64n;

/** What the pager needs of a viem public client: block numbers for tags. */
export interface KlerosX402BlockSource {
  getBlock(args: { blockTag: BlockTag }): Promise<{ number: bigint | null }>;
}

/** Reads one range of logs, e.g. `(fromBlock, toBlock) => client.getLogs({ ...filter, fromBlock, toBlock })`. */
export type KlerosX402LogRead<T> = (fromBlock: bigint, toBlock: bigint) => Promise<T[]>;

export interface KlerosX402LogQuery {
  /** A block number or a tag. `earliest` is block 0. */
  fromBlock: bigint | BlockTag;
  /** A block number or a tag, `latest` by default. `safe` and `finalized` are read from the chain; `pending` is `latest`. */
  toBlock?: bigint | BlockTag;
  /**
   * Names the filter, so a later read of it, from a block the pager has kept, reads only the blocks after what it kept.
   * Without a key, every read reads the whole range.
   */
  key?: string;
}

export type KlerosX402LogPager = ReturnType<typeof logPager>;

/**
 * A log reader for one RPC: it splits a range into chunks of at most `maxRange` blocks, halving the chunk while the RPC
 * refuses it, and, for a keyed read, keeps what it read up to `recheck` blocks before the end, so polling the same
 * filter reads only the new blocks. A refusal at a chunk size the RPC answered before is not about the range: it is
 * thrown. Keep one pager per client for as long as the client: it remembers the chunk size and what it read.
 */
export function logPager(client: KlerosX402BlockSource, { maxRange = DEFAULT_MAX_LOG_RANGE, recheck = DEFAULT_RECHECK }: KlerosX402LogPaging = {}) {
  if (maxRange < 1n) throw new Error(`maxRange must be at least 1 block, not ${maxRange}`);
  if (recheck < 0n) throw new Error(`recheck must not be negative, not ${recheck}`);
  let range = maxRange; // The chunk the RPC last answered.
  let answered = 0n; // The largest chunk it ever answered: a refusal at or under it is not about the range.
  const kept = new Map<string, { from: bigint; to: bigint; logs: { blockNumber: bigint | null }[] }>();

  async function scan<T>(read: KlerosX402LogRead<T>, from: bigint, to: bigint): Promise<T[]> {
    const logs: T[] = [];
    let chunk = range;
    for (let start = from; start <= to; ) {
      const end = start + chunk - 1n < to ? start + chunk - 1n : to;
      const span = end - start + 1n;
      try {
        logs.push(...(await read(start, end)));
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

  async function blockNumber(block: bigint | BlockTag): Promise<bigint> {
    if (typeof block === "bigint") return block;
    if (block === "earliest") return 0n;
    // The pending block's logs are not final, and its number may be unknown.
    const { number } = await client.getBlock({ blockTag: block === "pending" ? "latest" : block });
    if (number === null) throw new Error(`The RPC gave no number for the ${block} block`);
    return number;
  }

  /** The logs `read` returns over the query's range, in block order, each once. */
  return async function getLogs<T extends { blockNumber: bigint | null }>(read: KlerosX402LogRead<T>, query: KlerosX402LogQuery): Promise<T[]> {
    const [from, to] = await Promise.all([blockNumber(query.fromBlock), blockNumber(query.toBlock ?? "latest")]);
    if (to < from) return [];
    if (query.key === undefined) return scan(read, from, to);
    const blockOf = (log: T) => log.blockNumber ?? to;
    const within = (log: T) => blockOf(log) >= from && blockOf(log) <= to;
    const stable = to - recheck; // Kept up to here.
    const known = kept.get(query.key) as { from: bigint; to: bigint; logs: T[] } | undefined;
    if (known && known.from <= from && from <= known.to + 1n) {
      const fresh = to > known.to ? await scan(read, known.to + 1n, to) : [];
      // Another read of this key may have kept more while this one waited: keep only what is past it.
      if (stable > known.to) {
        known.logs.push(...fresh.filter((log) => blockOf(log) > known.to && blockOf(log) <= stable));
        known.to = stable;
      }
      return [...known.logs, ...fresh.filter((log) => blockOf(log) > known.to)].filter(within);
    }
    const fresh = await scan(read, from, to);
    if (stable >= from) kept.set(query.key, { from, to: stable, logs: fresh.filter((log) => blockOf(log) <= stable) });
    return fresh;
  };
}
