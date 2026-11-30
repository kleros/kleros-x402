import {
  hexToBigInt,
  isHash,
  keccak256,
  parseEventLogs,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { AGREEMENT_FILE_NAME } from "./agreement.ts";
import { STATUS, arbitratorAbi, klerosCaptureAuthorizerAbi } from "./contractTypes.ts";
import { deploymentFor, findDeployment } from "./deployments.ts";
import { bytesEqual, joinPath, readLocalFile } from "./local.ts";

/** Pins `file` under `name` and returns the URI the Court resolves, e.g. `/ipfs/<cid>`. */
export type Pinner = (file: Uint8Array<ArrayBuffer>, name: string) => Promise<string>;

/** Pins `files` as one IPFS folder, each under its `name`, and returns the folder's URI, e.g. `/ipfs/<cid>`. */
export type FolderPinner = (files: { name: string; file: Uint8Array<ArrayBuffer> }[]) => Promise<string>;

export interface KlerosX402Config {
  publicClient: PublicClient<Transport, Chain>;
  /** Needed for the calls that send transactions; its account is the caller. */
  walletClient?: WalletClient<Transport, Chain, Account>;
}

/**
 * Pin the agreement from the buyer's folder (Node), or from the bytes the buyer kept (a browser), or name where it is
 * pinned. Empty `agreementURI` = no agreement.
 */
export type DisputeArgs = { paymentHash: Hex; disputedAmount: bigint } & (
  | { agreementDir: string; pin: Pinner }
  | { agreement: Uint8Array<ArrayBuffer>; pin: Pinner }
  | { agreementURI: string }
);

/**
 * For `klerosX402GatewayClient`: pin the agreement and the file the payer received together, one folder holding
 * `agreement.json` and the delivered file, named `delivered` plus its own extension (e.g. `delivered.png`) whatever its
 * local name, so jurors know where to find it. The agreement URI is the folder's.
 */
export type DeliveryDisputeArgs = {
  paymentHash: Hex;
  disputedAmount: bigint;
  pinFolder: FolderPinner;
} & (
  | {
      /** The buyer's payment folder, where `klerosX402Fetch` wrote `<paymentHash>/agreement.json`. */
      agreementDir: string;
      /** The file the payer received for the payment, as it received it. Its name in the folder is `deliveredFileName`'s. */
      deliveredFile: string;
    }
  | {
      /** The agreement bytes `klerosX402Fetch` gave the buyer's store, as they are. */
      agreement: Uint8Array<ArrayBuffer>;
      /** The file the payer received, as it received it, with its local name (only its extension is used). */
      delivered: { name: string; file: Uint8Array<ArrayBuffer> };
    }
);

/** The gateway the Court resolves `/ipfs/<cid>` through. */
const COURT_GATEWAY = "https://cdn.kleros.link";
/** A fresh pin takes a moment to become readable; the read-back, retries included, gives up after this. */
const PIN_READ_TIMEOUT_MS = 60_000;

/** Reads the pinned file the way jurors will; every attempt, body included, is bounded by the deadline. */
async function readPinned(uri: string): Promise<Uint8Array> {
  const deadline = Date.now() + PIN_READ_TIMEOUT_MS;
  let last = "";
  for (let remaining = PIN_READ_TIMEOUT_MS; remaining > 0; remaining = deadline - Date.now()) {
    try {
      const response = await fetch(`${COURT_GATEWAY}${uri}`, { signal: AbortSignal.timeout(remaining) });
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      last = `status ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(3000, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`${uri} is not readable through ${COURT_GATEWAY} within ${PIN_READ_TIMEOUT_MS / 1000} s (${last})`);
}

/** `/ipfs/<cid>`, the form the Court resolves from the case page, from that, `<cid>` or `ipfs://<cid>`; anything else is refused. */
function toCourtUri(uri: string): string {
  const path = uri.replace(/^ipfs:\/\//, "").replace(/^\/ipfs\//, "");
  if (!/^[A-Za-z0-9]+(\/[^\s]*)?$/.test(path)) throw new Error(`Not an IPFS URI, expected /ipfs/<cid>, <cid> or ipfs://<cid>: ${uri}`);
  return `/ipfs/${path}`;
}

/** The agreement the payment was signed with hashes to the salt the escrow stores. */
const hashesToSalt = (file: Uint8Array, salt: bigint) => hexToBigInt(keccak256(file)) === salt;

/**
 * The agreement URI to put on chain: "" for none; else the Court URI of a file that hashes to the payment's salt,
 * checked on the local file before pinning and on the pinned file after reading it back, as jurors will.
 * Shared with the gateway client.
 */
export async function verifiedAgreementUri(args: DisputeArgs, readSalt: () => Promise<bigint>): Promise<string> {
  const alreadyPinned = "agreementURI" in args;
  // No agreement.
  if (alreadyPinned && args.agreementURI === "") return "";
  const salt = await readSalt();
  let uri: string;
  if (alreadyPinned) {
    // Already pinned.
    uri = args.agreementURI;
  } else {
    // The agreement the buyer's fetch wrapper kept; pin it only if it is the one the payment was signed with.
    const local = "agreement" in args ? args.agreement : await readLocalFile(await joinPath(args.agreementDir, args.paymentHash, AGREEMENT_FILE_NAME));
    if (!hashesToSalt(local, salt)) throw new Error("The local agreement does not hash to the payment's salt");
    uri = await args.pin(local, AGREEMENT_FILE_NAME);
  }
  // Read it back as jurors will and check it against the salt.
  uri = toCourtUri(uri);
  if (!hashesToSalt(await readPinned(uri), salt)) throw new Error(`The file at ${uri} does not hash to the payment's salt`);
  return uri;
}

/** The delivered file's name in the folder the SDK pins, the name the juror text gives. */
export const DELIVERED_FILE_STEM = "delivered";

/**
 * The name the delivered file is pinned under: `delivered` plus the file's own extension in lower case, whatever the
 * payer called it locally (`photo.PNG` is pinned as `delivered.png`, the path the juror text gives, and a file with no
 * extension as `delivered`). The extension must be one a URI path carries as it is.
 */
export function deliveredFileName(deliveredFile: string): string {
  // node:path's extname(basename(...)) on POSIX, without Node: a leading dot alone is no extension ('.png', '..').
  const base = deliveredFile.replace(/\/+$/, "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const extension = base === ".." || dot <= 0 ? "" : base.slice(dot);
  if (!/^(\.[A-Za-z0-9]{1,16})?$/.test(extension)) {
    throw new Error(`The delivered file cannot be pinned with the extension ${JSON.stringify(extension)}: use letters and digits only, e.g. .png`);
  }
  return `${DELIVERED_FILE_STEM}${extension.toLowerCase()}`;
}

/**
 * The agreement URI to put on chain for a dispute with the delivered file: the Court URI of a folder holding the
 * agreement, `agreement.json`, and the delivered file. The agreement is checked against the payment's salt before
 * pinning and, read back from the folder as jurors will, after; the delivered file is read back too. For the gateway
 * client, whose jurors open the folder from the payment's case data.
 */
export async function verifiedAgreementFolderUri(args: DeliveryDisputeArgs, readSalt: () => Promise<bigint>): Promise<string> {
  const name = deliveredFileName("delivered" in args ? args.delivered.name : args.deliveredFile);
  const salt = await readSalt();
  const agreement =
    "agreement" in args ? args.agreement : await readLocalFile(await joinPath(args.agreementDir, args.paymentHash, AGREEMENT_FILE_NAME));
  if (!hashesToSalt(agreement, salt)) throw new Error("The local agreement does not hash to the payment's salt");
  const delivered = "delivered" in args ? args.delivered.file : await readLocalFile(args.deliveredFile);
  const pinned = await args.pinFolder([
    { name: AGREEMENT_FILE_NAME, file: agreement },
    { name, file: delivered },
  ]);
  const folder = toCourtUri(pinned).replace(/\/+$/, "");
  // Read both back as jurors will: the agreement must still be the one the payment was signed with.
  if (!hashesToSalt(await readPinned(`${folder}/${AGREEMENT_FILE_NAME}`), salt)) {
    throw new Error(`The file at ${folder}/${AGREEMENT_FILE_NAME} does not hash to the payment's salt`);
  }
  if (!bytesEqual(await readPinned(`${folder}/${name}`), delivered)) {
    throw new Error(`The file at ${folder}/${name} is not the delivered file`);
  }
  return folder;
}

export function klerosX402Client(config: KlerosX402Config) {
  const { publicClient, walletClient } = config;
  // Reads and transactions on different chains would send value to a dead address.
  if (walletClient && walletClient.chain.id !== publicClient.chain.id) {
    throw new Error(`walletClient is on chain ${walletClient.chain.id}, publicClient on ${publicClient.chain.id}`);
  }
  const network = `eip155:${publicClient.chain.id}`;
  // A gateway network's operator has another ABI, and its dispute IDs are not Court case numbers.
  if (findDeployment(network)?.kind === "gateway") {
    throw new Error(`Kleros x402 on ${network} goes through a ForeignGateway: use klerosX402GatewayClient`);
  }
  const { operator, courtUrl } = deploymentFor(network);
  const contract = { address: operator, abi: klerosCaptureAuthorizerAbi } as const;
  const wallet = () => {
    if (!walletClient) throw new Error("walletClient is required to send transactions");
    return walletClient;
  };
  const courtCaseUrl = (disputeID: bigint) => `${courtUrl}/#/cases/${disputeID}/overview`;

  return {
    courtCaseUrl,

    /** Get payment information */
    async payment(paymentHash: Hex) {
      const [[status, disputeWindowEnd, authorizedAmount, disputedAmount, lockedRefundAmount, disputeID, ruling, agreementURI], paymentInfo] =
        await Promise.all([
          publicClient.readContract({ ...contract, functionName: "payments", args: [paymentHash] }),
          publicClient.readContract({ ...contract, functionName: "getPaymentInfo", args: [paymentHash] }),
        ]);
      return {
        status: STATUS[status],
        disputeWindowEnd,
        authorizedAmount,
        disputedAmount,
        lockedRefundAmount,
        disputeID,
        ruling,
        agreementURI,
        paymentInfo,
      };
    },

    /** Get a payment dispute case data. Convenience only. */
    async caseData(disputeID: bigint) {
      const data = await publicClient.readContract({ ...contract, functionName: "getCaseData", args: [disputeID] });
      return { ...data, status: STATUS[data.status] };
    },

    /** Payer only. Pins the agreement, pays the arbitration cost, opens the dispute. */
    async dispute(args: DisputeArgs) {
      const signer = wallet();
      // The hash is also the name of the folder the buyer client stores the payment in.
      if (!isHash(args.paymentHash)) throw new Error(`Not a payment hash: ${args.paymentHash}`);
      const agreementURI = await verifiedAgreementUri(args, async () => {
        const info = await publicClient.readContract({ ...contract, functionName: "getPaymentInfo", args: [args.paymentHash] });
        return info.salt;
      });
      const arbitrator = await publicClient.readContract({ ...contract, functionName: "arbitrator" });
      const extraData = await publicClient.readContract({ ...contract, functionName: "arbitratorExtraData" });
      const value = await publicClient.readContract({
        address: arbitrator,
        abi: arbitratorAbi,
        functionName: "arbitrationCost",
        args: [extraData],
      });
      const hash = await signer.writeContract({
        ...contract,
        functionName: "dispute",
        args: [args.paymentHash, args.disputedAmount, agreementURI],
        value,
      });
      // Only the mined event says which dispute ID is ours, and carries the amount after the contract's clamp.
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status === "reverted") throw new Error(`Dispute transaction ${hash} reverted`);
      const logs = receipt.logs.filter((log) => log.address.toLowerCase() === operator.toLowerCase());
      const [opened] = parseEventLogs({ abi: klerosCaptureAuthorizerAbi, eventName: "DisputeOpened", logs });
      if (!opened) throw new Error(`Transaction ${hash} did not open a dispute`);
      const disputeID = opened.args._disputeID;
      return { hash, disputeID, disputedAmount: opened.args._disputedAmount, agreementURI, courtUrl: courtCaseUrl(disputeID) };
    },

    /** Payer only. Releases the payment to the merchant before the dispute window ends. */
    payerAccept: async (paymentHash: Hex) =>
      wallet().writeContract({ ...contract, functionName: "payerAccept", args: [paymentHash] }),

    /** Merchant only. Raises the total refunded to the payer; refunding all settles the payment. */
    merchantRefund: async (paymentHash: Hex, newTotal: bigint) =>
      wallet().writeContract({ ...contract, functionName: "merchantRefund", args: [paymentHash, newTotal] }),

    /** Anyone, once the dispute window closed without a dispute. */
    captureIfUnchallenged: async (paymentHash: Hex) =>
      wallet().writeContract({ ...contract, functionName: "captureIfUnchallenged", args: [paymentHash] }),

    /** Anyone, for a ruling the arbitrator could not settle in its own transaction. */
    executeRuling: async (paymentHash: Hex) =>
      wallet().writeContract({ ...contract, functionName: "executeRuling", args: [paymentHash] }),
  };
}

/** A `Pinner` for Pinata's Files API. Read the JWT from the environment, never commit it. */
export function pinataPinner(jwt: string): Pinner {
  return async (file, name) => {
    const body = new FormData();
    body.append("file", new Blob([file]), name);
    body.append("network", "public");
    const response = await fetch("https://uploads.pinata.cloud/v3/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
      body,
    });
    if (!response.ok) throw new Error(`Pinata upload failed with status ${response.status}`);
    const { data } = (await response.json()) as { data?: { cid?: unknown } };
    if (typeof data?.cid !== "string" || data.cid === "") throw new Error("Pinata upload returned no CID");
    return `/ipfs/${data.cid}`;
  };
}

/**
 * A `FolderPinner` for Pinata: one upload to its `pinFileToIPFS` endpoint, each file under `<folder>/<name>`, which
 * Pinata pins as one folder. Read the JWT from the environment, never commit it; it needs the `pinFileToIPFS` scope.
 * @param folder - The folder's name in Pinata; it is not part of the URI.
 */
export function pinataFolderPinner(jwt: string, folder = "kleros-x402-dispute"): FolderPinner {
  return async (files) => {
    const body = new FormData();
    for (const { name, file } of files) body.append("file", new Blob([file]), `${folder}/${name}`);
    body.append("pinataMetadata", JSON.stringify({ name: folder }));
    body.append("pinataOptions", JSON.stringify({ cidVersion: 1 }));
    const response = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
      body,
    });
    if (!response.ok) throw new Error(`Pinata folder upload failed with status ${response.status}`);
    const { IpfsHash } = (await response.json()) as { IpfsHash?: unknown };
    if (typeof IpfsHash !== "string" || IpfsHash === "") throw new Error("Pinata folder upload returned no CID");
    return `/ipfs/${IpfsHash}`;
  };
}
