import { isAddressEqual, zeroAddress, type Address } from "viem";

/** Where our contracts live on one network. Filled in after each deploy; a redeploy is a new SDK version. */
export type KlerosX402Deployment = KlerosX402CourtDeployment | KlerosX402GatewayDeployment;

/** What every deployment has: the operator, the escrow and collector the buyer pays into, and the Court. */
interface KlerosX402DeploymentBase {
  /** The operator: `KlerosCaptureAuthorizer`, or `KlerosGatewayCaptureAuthorizer` on a gateway network. */
  operator: Address;
  /** The `AuthCaptureEscrow` the operator was deployed against. */
  authCaptureEscrow: Address;
  /** The escrow's ERC-3009 token collector, the `to` of the buyer's authorization. */
  tokenCollector: Address;
  /** The Court frontend URL. */
  courtUrl: string;
}

/** The operator is arbitrated by the Court on the same chain: `klerosX402Client`. */
export interface KlerosX402CourtDeployment extends KlerosX402DeploymentBase {
  kind: "court";
}

/**
 * The operator is arbitrated through a Veashi ForeignGateway, the Court being on the home chain: `klerosX402GatewayClient`.
 * The case number on the Court is not the gateway's local dispute ID; the HomeGateway's `CrossChainDisputeIncoming` maps one to the other.
 */
export interface KlerosX402GatewayDeployment extends KlerosX402DeploymentBase {
  kind: "gateway";
  /** The ForeignGateway on this chain, the operator's arbitrator. */
  foreignGateway: Address;
  /** The chain of the HomeGateway and the Court. */
  homeChainId: number;
  /** The HomeGateway, which creates the case on the Court. */
  homeGateway: Address;
  /** The HomeGateway's first block on the home chain, where the case lookup starts. */
  homeFromBlock: bigint;
  /** The operator's deploy block on this chain, where the payment's log reads start. Undefined until deployed. */
  fromBlock?: bigint;
}

/** Deployments by CAIP-2 network, e.g. `eip155:5042002`. */
export type KlerosX402Deployments = Readonly<Record<string, KlerosX402Deployment>>;

const deployments: KlerosX402Deployments = {
  // Arbitrum Sepolia, the test network. The canonical escrow is not deployed there, so this is our own deployment of it.
  "eip155:421614": {
    kind: "court",
    operator: "0x6B4E7055e0aDdB5F31A39b5f2719da843b1Bc4c9",
    authCaptureEscrow: "0x3e1e17725899ce96AF5C95b9f95a9c74588cf622",
    tokenCollector: "0xE96E9f608fE62a8A8A29cf1B9BBAE33799DaF8e3",
    courtUrl: "https://v2-testnet.kleros.builders",
  },
  // Arc testnet, the canonical escrow and collector; the Court is on Arbitrum Sepolia, reached over Veashi (CCTP v2 by default since 2 Dec 2026; Axelar before).
  "eip155:5042002": {
    kind: "gateway",
    operator: "0x9b724cb029F098a62f64F0163c35D708F0fb2aC4",
    authCaptureEscrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
    tokenCollector: "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88",
    courtUrl: "https://v2-testnet.kleros.builders",
    foreignGateway: "0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37",
    homeChainId: 421614,
    homeGateway: "0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5",
    homeFromBlock: 332549495n,
    fromBlock: 74933790n,
  },
};

/** The deployment for `network`, from `overrides` first, or undefined. */
export const findDeployment = (network: string, overrides?: KlerosX402Deployments): KlerosX402Deployment | undefined =>
  overrides?.[network] ?? deployments[network];

/**
 * The deployment for `network`, failing loudly when there is none or it is still a placeholder.
 * @param overrides - Deployments to use before the SDK's own, e.g. an operator deployed after this SDK version.
 */
export function deploymentFor(network: string, overrides?: KlerosX402Deployments): KlerosX402Deployment {
  const deployment = findDeployment(network, overrides);
  if (!deployment) throw new Error(`Kleros x402 has no deployment on ${network}`);
  if (isAddressEqual(deployment.operator, zeroAddress)) throw new Error(`Kleros x402 is not deployed on ${network} yet`);
  return deployment;
}

/**
 * `deployments` with the SDK's entry for `network` and `operator` in it: for an operator deployed after this SDK version.
 * @param fromBlock - A gateway operator's deploy block, where its log reads start.
 */
export function withOperator(network: string, operator: Address, fromBlock?: bigint): KlerosX402Deployments {
  const deployment = findDeployment(network);
  if (!deployment) throw new Error(`Kleros x402 has no deployment on ${network}`);
  return { [network]: deployment.kind === "gateway" ? { ...deployment, operator, fromBlock } : { ...deployment, operator } };
}
