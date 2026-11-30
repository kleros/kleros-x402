import { keccak256, toHex, type Hex } from "viem";
import { concatBytes } from "./local.ts";

/** Name of the agreement file when it is pinned. The juror policy refers to it by this name. */
export const AGREEMENT_FILE_NAME = "agreement.json";

/**
 * The agreement file, one line: `{"nonce":"0x<64 hex>","paymentRequired":<402 header bytes verbatim>}`.
 * Its keccak256 is the payment's salt; jurors check `cast keccak < agreement.json` against it.
 * The 32 random nonce bytes give repeat purchases of the same offer different salts.
 * @param paymentRequired - The `PAYMENT-REQUIRED` header base64-decoded, never re-serialized.
 * @returns The bytes to keep and pin as-is, and their keccak256.
 */
export function buildAgreementFile(paymentRequired: Uint8Array): { bytes: Uint8Array; hash: Hex } {
  const utf8 = new TextEncoder();
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(32)); // WebCrypto: Node 19+ and browsers.
  const bytes = concatBytes([utf8.encode(`{"nonce":"${toHex(nonce)}","paymentRequired":`), paymentRequired, utf8.encode("}")]);
  return { bytes, hash: keccak256(bytes) };
}
