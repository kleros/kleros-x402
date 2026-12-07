/**
 * The demo's network, from NETWORK in .env: Arbitrum Sepolia, the default, where the Court is on the same chain, or Arc
 * testnet, where the operator reaches the Court on Arbitrum Sepolia through a Veashi ForeignGateway.
 */
import "dotenv/config";
import { withOperator, type KlerosX402Deployments } from "kleros-x402-sdk";
import { getAddress } from "viem";
import { arbitrumSepolia, arcTestnet } from "viem/chains";

export const ARBITRUM_SEPOLIA = "eip155:421614";
export const ARC = "eip155:5042002";

const network = process.env.NETWORK?.trim() || ARBITRUM_SEPOLIA;
if (network !== ARBITRUM_SEPOLIA && network !== ARC) throw new Error(`NETWORK must be ${ARBITRUM_SEPOLIA} or ${ARC}, not ${network}`);
export const NETWORK: typeof ARBITRUM_SEPOLIA | typeof ARC = network;
export const onArc = NETWORK === ARC;
export const chain = onArc ? arcTestnet : arbitrumSepolia;

/**
 * The scripts' RPC on Arc. viem's default for Arc, rpc.testnet.arc.network, does not resolve; rpc.testnet.arc.io answers
 * eth_getLogs over 10,000 blocks, where arc-testnet.drpc.org answers 100.
 */
export const ARC_RPC_URL = process.env.ARC_RPC_URL?.trim() || "https://rpc.testnet.arc.io";
/** The Court's chain, for following a case from Arc. Defaults to viem's, Arbitrum's public RPC. */
export const ARBITRUM_SEPOLIA_RPC_URL = process.env.ARBITRUM_SEPOLIA_RPC_URL?.trim() || undefined;

/**
 * On Arc with ARC_OPERATOR set, the SDK's deployments with that operator instead of the SDK's, and its deploy block
 * ARC_OPERATOR_BLOCK, where log reads start when the payment's own block is unknown. Otherwise undefined: the SDK's own.
 */
export function deployments(): KlerosX402Deployments | undefined {
  const operator = process.env.ARC_OPERATOR?.trim();
  if (!onArc || !operator) return undefined;
  const block = process.env.ARC_OPERATOR_BLOCK?.trim();
  return withOperator(ARC, getAddress(operator), block ? BigInt(block) : undefined);
}
