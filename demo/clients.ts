/** What the demo scripts share: the resource, the buyer's folder, the purchase and the operator clients. */
import "dotenv/config";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { klerosX402Client, klerosX402Fetch, klerosX402GatewayClient, type KlerosX402LogRange, type KlerosX402Receipt } from "kleros-x402-sdk";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia, arcTestnet } from "viem/chains";
import { ARBITRUM_SEPOLIA_RPC_URL, ARC_RPC_URL, deployments, onArc } from "./network.ts";
import { IMAGE_PATH } from "./shop.ts";

// On Arc, the image shop's picture; on Arbitrum Sepolia, the weather.
export const RESOURCE = `http://localhost:4021${onArc ? IMAGE_PATH : "/weather"}`;
export const DIR = "./payments";

export const buyerKey = () => process.env.BUYER_PRIVATE_KEY as Hex;
export const merchantKey = () => process.env.MERCHANT_PRIVATE_KEY as Hex;

/** Buys the resource through the SDK; the receipt is the folder that appeared under DIR. The body is kept as bytes. */
export async function buy() {
  const fetch = klerosX402Fetch({
    account: privateKeyToAccount(buyerKey()),
    dir: DIR,
    // USDC: on Arc the ERC-20 interface of the native coin, 6 decimals; on Arbitrum Sepolia Circle's testnet USDC.
    asset: onArc ? "0x3600000000000000000000000000000000000000" : "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
    maxAmount: 1_000_000n, // 1 USDC
    deployments: deployments(),
  });
  const before = new Set(existsSync(DIR) ? readdirSync(DIR) : []);
  const response = await fetch(RESOURCE);
  const [paymentHash] = readdirSync(DIR).filter((name) => !before.has(name));
  const receipt: KlerosX402Receipt = JSON.parse(readFileSync(`${DIR}/${paymentHash}/receipt.json`, "utf8"));
  const body = new Uint8Array(await response.arrayBuffer());
  return { response, receipt, body };
}

/** The operator client signing with `key`, and the public client its transactions are awaited on. Arbitrum Sepolia. */
export function kleros(key: Hex) {
  const transport = http(ARBITRUM_SEPOLIA_RPC_URL);
  const publicClient = createPublicClient({ chain: arbitrumSepolia, transport });
  const walletClient = createWalletClient({ account: privateKeyToAccount(key), chain: arbitrumSepolia, transport });
  return { publicClient, client: klerosX402Client({ publicClient, walletClient }) };
}

/**
 * The gateway client on Arc, signing with `key`, following the case on Arbitrum Sepolia; `mined` waits for one of its
 * transactions; `range` says where a payment's log reads start. Both chains' RPCs cap eth_getLogs: the SDK reads its
 * logs in ranges they answer, 10,000 blocks at a time on Arc by default (rpc.testnet.arc.io's cap).
 */
export function gateway(key: Hex) {
  const publicClient = createPublicClient({ chain: arcTestnet, transport: http(ARC_RPC_URL) });
  const homePublicClient = createPublicClient({ chain: arbitrumSepolia, transport: http(ARBITRUM_SEPOLIA_RPC_URL) });
  const walletClient = createWalletClient({ account: privateKeyToAccount(key), chain: arcTestnet, transport: http(ARC_RPC_URL) });
  const client = klerosX402GatewayClient({ publicClient, walletClient, homePublicClient, deployments: deployments() });

  const mined = async (hash: Hex) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status === "reverted") throw new Error(`Transaction ${hash} reverted`);
    return receipt;
  };
  /** From the payment's authorization block, the facilitator's transaction in the buyer's receipt, when the folder has it. */
  const range = async (paymentHash: Hex): Promise<KlerosX402LogRange> => {
    const file = `${DIR}/${paymentHash}/receipt.json`;
    const transaction = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as KlerosX402Receipt).settlement?.transaction : undefined;
    if (!transaction) return {}; // The operator's deploy block: the SDK's, or ARC_OPERATOR_BLOCK.
    const { blockNumber } = await publicClient.getTransactionReceipt({ hash: transaction as Hex });
    return { fromBlock: blockNumber };
  };
  return { publicClient, client, mined, range };
}
