/**
 * The image shop on Arc: one picture for sale, a lit light bulb. Its offer, the 402's PAYMENT-REQUIRED header that the
 * buyer's agreement file wraps verbatim, states the file's SHA-256, so the buyer, and a juror, can check what was
 * delivered. The merchant cheats at random: some sales deliver a cracked bulb instead.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RouteConfig } from "@x402/core/server";
import type { Request, Response } from "express";

export const IMAGE_PATH = "/bulb.png";
/** The file the shop sells, and the one it sends when it cheats. */
export const LIT_BULB = new URL("./images/bulb-lit.png", import.meta.url);
export const CRACKED_BULB = new URL("./images/bulb-cracked.png", import.meta.url);
/** Where the buyer keeps the delivered file, next to the SDK's agreement.json and receipt.json. */
export const DELIVERED_FILE = "delivered.png";

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** What the offer says it sells. The hash is in hex, as `sha256sum` prints it. */
export const offerDescription = (hash: string) =>
  `bulb-lit.png: a PNG picture of a lit light bulb, 128 x 128 pixels. SHA-256 of the file: ${hash}`;
const OFFERED_HASH = /SHA-256 of the file: ([0-9a-f]{64})$/;

export type CheatMode = "random" | "always" | "never";
const CHEAT_MODES: readonly string[] = ["random", "always", "never"];

/** `--cheat random|always|never` (or `--cheat=...`) from the merchant's arguments; random when absent. */
export function cheatMode(args: readonly string[]): CheatMode {
  const at = args.findIndex((arg) => arg === "--cheat" || arg.startsWith("--cheat="));
  if (at === -1) return "random";
  const mode = args[at].startsWith("--cheat=") ? args[at].slice("--cheat=".length) : args[at + 1];
  if (!CHEAT_MODES.includes(mode)) throw new Error(`--cheat takes random, always or never, not ${mode}`);
  return mode as CheatMode;
}

/** Whether this sale cheats: always, never, or 1 in 3 at random. */
export const cheats = (mode: CheatMode, random: () => number = Math.random) =>
  mode === "always" || (mode === "random" && random() < 1 / 3);

export interface ImageShopConfig {
  /** The route's payment option: the SDK's `klerosX402PaymentOption`, with `payTo` and `price`. */
  accepts: RouteConfig["accepts"];
  cheat: CheatMode;
  random?: () => number;
  log?: (line: string) => void;
}

/** The shop's route for the x402 server, and the handler that answers a paid request with one of the two files. */
export function imageShop({ accepts, cheat, random = Math.random, log = console.log }: ImageShopConfig) {
  const lit = readFileSync(LIT_BULB);
  const cracked = readFileSync(CRACKED_BULB);
  const hash = sha256(lit); // From the bytes served, so the offer always names the file sold.
  const route: RouteConfig = { accepts, description: offerDescription(hash), mimeType: "image/png" };
  return {
    sha256: hash,
    routes: { [`GET ${IMAGE_PATH}`]: route },
    sell(_req: Request, res: Response) {
      const cheating = cheats(cheat, random);
      log(cheating ? "sale: sending the cracked bulb (cheating)" : "sale: sending the lit bulb");
      res.type("png").send(cheating ? cracked : lit);
    },
  };
}

/** The SHA-256 the offer in an agreement file names; undefined when it names none. */
export function offeredSha256(agreement: Uint8Array): string | undefined {
  const { paymentRequired } = JSON.parse(Buffer.from(agreement).toString("utf8"));
  const description = paymentRequired?.resource?.description;
  return typeof description === "string" ? OFFERED_HASH.exec(description)?.[1] : undefined;
}

/** The buyer's check: the delivered file against the SHA-256 in the offer it paid against. */
export function checkDelivery(agreement: Uint8Array, delivered: Uint8Array) {
  const offered = offeredSha256(agreement);
  if (!offered) throw new Error("The offer names no SHA-256");
  const got = sha256(delivered);
  return { offered, delivered: got, verdict: got === offered ? "right file" : "wrong file" } as const;
}

/** Keeps the delivered file in the payment's folder and checks it against that payment's agreement. */
export function keepDelivery(dir: string, paymentHash: string, delivered: Uint8Array) {
  const folder = join(dir, paymentHash);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, DELIVERED_FILE);
  writeFileSync(file, delivered);
  return { file, ...checkDelivery(readFileSync(join(folder, "agreement.json")), delivered) };
}
