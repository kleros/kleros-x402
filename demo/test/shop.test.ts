import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/server";
import { paymentMiddlewareFromHTTPServer, x402HTTPResourceServer, x402ResourceServer } from "@x402/express";
import express from "express";
import { klerosX402Fetch, klerosX402PaymentOption, withOperator } from "kleros-x402-sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CRACKED_BULB, IMAGE_PATH, LIT_BULB, checkDelivery, cheatMode, cheats, imageShop, keepDelivery, offerDescription, offeredSha256, sha256, type CheatMode } from "../shop.ts";

const ARC = "eip155:5042002";
const USDC = "0x3600000000000000000000000000000000000000";
const OPERATOR = "0x7777777777777777777777777777777777777777";
const MERCHANT = "0x3333333333333333333333333333333333333333";
const RELAYER = "0x4444444444444444444444444444444444444444";
const TX = `0x${"cd".repeat(32)}`;
const deployments = withOperator(ARC, OPERATOR, 100n);
const lit = readFileSync(LIT_BULB);
const cracked = readFileSync(CRACKED_BULB);
const agreementOf = (description: string) => Buffer.from(JSON.stringify({ nonce: "0x01", paymentRequired: { x402Version: 2, resource: { description } } }));

test("--cheat takes random, always or never, random by default", () => {
  assert.equal(cheatMode([]), "random");
  assert.equal(cheatMode(["--cheat", "always"]), "always");
  assert.equal(cheatMode(["--cheat=never"]), "never");
  assert.equal(cheatMode(["--port", "1", "--cheat", "random"]), "random");
  assert.throws(() => cheatMode(["--cheat", "sometimes"]), /random, always or never, not sometimes/);
  assert.throws(() => cheatMode(["--cheat"]), /not undefined/);
});

test("random cheats 1 in 3: below a third of the draw", () => {
  assert.equal(cheats("random", () => 0), true);
  assert.equal(cheats("random", () => 0.3333), true);
  assert.equal(cheats("random", () => 1 / 3), false);
  assert.equal(cheats("random", () => 0.99), false);
  assert.equal(cheats("always", () => 0.99), true);
  assert.equal(cheats("never", () => 0), false);
  // Over many sales, about a third.
  let seed = 1;
  const lcg = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const share = Array.from({ length: 3000 }, () => cheats("random", lcg)).filter(Boolean).length / 3000;
  assert.ok(share > 0.3 && share < 0.37, `cheated ${share} of the sales`);
});

test("the offer's SHA-256 reads back from the agreement, and the check compares the delivered file with it", () => {
  const hash = sha256(lit);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(sha256(cracked), hash);
  const agreement = agreementOf(offerDescription(hash));
  assert.equal(offeredSha256(agreement), hash);
  assert.deepEqual(checkDelivery(agreement, lit), { offered: hash, delivered: hash, verdict: "right file" });
  assert.deepEqual(checkDelivery(agreement, cracked), { offered: hash, delivered: sha256(cracked), verdict: "wrong file" });
  assert.equal(offeredSha256(agreementOf("Weather data")), undefined);
  assert.throws(() => checkDelivery(agreementOf("Weather data"), lit), /names no SHA-256/);
  // Only the offer's own words count: a hash elsewhere in the description, or upper case, is not the offer's.
  assert.equal(offeredSha256(agreementOf(`${offerDescription(hash)} or else`)), undefined);
});

/** A facilitator that accepts every payment and records what it was asked to settle. */
function fakeFacilitator() {
  const settled: PaymentRequirements[] = [];
  const client: FacilitatorClient = {
    async verify(payload: PaymentPayload) {
      return { isValid: true, payer: (payload.payload as { authorization: { from: string } }).authorization.from };
    },
    async settle(payload: PaymentPayload, requirements: PaymentRequirements) {
      settled.push(requirements);
      return { success: true, transaction: TX, network: ARC, payer: (payload.payload as { authorization: { from: string } }).authorization.from };
    },
    async getSupported() {
      // A custom operator's route still needs the facilitator to advertise its relayer.
      return { kinds: [{ x402Version: 2, scheme: "auth-capture", network: ARC, extra: { captureAuthorizer: RELAYER } }], extensions: [], signers: {} };
    },
  };
  return { client, settled };
}

/** The shop as merchant.ts runs it on Arc, with x402's own server and middleware, on a free local port. */
async function openShop(t: { after: (fn: () => void) => void }, cheat: CheatMode, random?: () => number) {
  const facilitator = fakeFacilitator();
  const option = klerosX402PaymentOption({ network: ARC, token: { name: "USDC", version: "2" }, deployments });
  const sales: string[] = [];
  const shop = imageShop({ accepts: { ...option, price: "$0.01", payTo: MERCHANT }, cheat, random, log: (line) => sales.push(line) });
  const resourceServer = new x402ResourceServer(facilitator.client).register(ARC, new AuthCaptureEvmScheme({ collectOnlyRoutes: true }));
  const httpServer = new x402HTTPResourceServer(resourceServer, shop.routes);
  await httpServer.initialize();
  const app = express();
  app.use(paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));
  app.get(IMAGE_PATH, shop.sell);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${IMAGE_PATH}`, shop, sales, settled: facilitator.settled };
}

/** The buyer: the SDK's fetch with a fresh key, then the demo's check, as buy.ts does. */
async function buyFrom(url: string) {
  const dir = mkdtempSync(join(tmpdir(), "kleros-x402-shop-"));
  const fetch = klerosX402Fetch({ account: privateKeyToAccount(generatePrivateKey()), dir, asset: USDC, maxAmount: 1_000_000n, deployments });
  const response = await fetch(url);
  const body = new Uint8Array(await response.arrayBuffer());
  const [paymentHash] = readdirSync(dir);
  return { response, body, dir, paymentHash, delivery: response.status === 200 ? keepDelivery(dir, paymentHash, body) : undefined };
}

test("the 402 itself states the lit bulb's SHA-256, whichever file the shop then sends", async (t) => {
  const { url, shop } = await openShop(t, "always");
  const response = await fetch(url);
  assert.equal(response.status, 402);
  const header = response.headers.get("PAYMENT-REQUIRED")!;
  const offer = decodePaymentRequiredHeader(header);
  assert.equal(shop.sha256, sha256(lit));
  assert.equal(offer.resource.description, offerDescription(sha256(lit)));
  assert.equal(offer.resource.mimeType, "image/png");
  assert.equal(offer.accepts.length, 1);
  const [accept] = offer.accepts;
  assert.equal(accept.network, ARC);
  assert.equal(accept.asset, USDC);
  assert.equal(accept.amount, "10000", "$0.01 in Arc USDC's 6 decimals");
  assert.equal(accept.payTo, MERCHANT);
  assert.equal((accept.extra as { captureAuthorizer: string }).captureAuthorizer, OPERATOR);
  // The agreement wraps these bytes verbatim: the hash is in what the buyer signs against.
  assert.ok(Buffer.from(header, "base64").toString("utf8").includes(`SHA-256 of the file: ${sha256(lit)}`));
});

test("an honest sale: the buyer pays through x402, gets the lit bulb and finds the right file", async (t) => {
  const { url, sales, settled } = await openShop(t, "never");
  const { response, body, dir, paymentHash, delivery } = await buyFrom(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.ok(response.headers.get("PAYMENT-RESPONSE"), "settled by the facilitator");
  assert.deepEqual(Buffer.from(body), lit);
  assert.deepEqual(sales, ["sale: sending the lit bulb"]);
  assert.equal(settled.length, 1);
  assert.equal(delivery!.verdict, "right file");
  assert.equal(delivery!.offered, sha256(lit));
  assert.equal(delivery!.file, join(dir, paymentHash, "delivered.png"));
  assert.deepEqual(readFileSync(delivery!.file), lit);
  // The offer the check used is the one in the agreement the payment was signed against.
  assert.equal(offeredSha256(readFileSync(join(dir, paymentHash, "agreement.json"))), sha256(lit));
});

test("a cheating sale: the buyer pays, gets the cracked bulb and finds the wrong file", async (t) => {
  const { url, sales } = await openShop(t, "always");
  const { response, body, delivery } = await buyFrom(url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(body), cracked);
  assert.deepEqual(sales, ["sale: sending the cracked bulb (cheating)"]);
  assert.deepEqual({ ...delivery!, file: undefined }, { file: undefined, offered: sha256(lit), delivered: sha256(cracked), verdict: "wrong file" });
});

test("cheating at random draws once per sale", async (t) => {
  const draws = [0.9, 0.1, 0.5];
  const { url, sales } = await openShop(t, "random", () => draws.shift()!);
  const verdicts = [];
  for (let i = 0; i < 3; i++) verdicts.push((await buyFrom(url)).delivery!.verdict);
  assert.deepEqual(verdicts, ["right file", "wrong file", "right file"]);
  assert.equal(sales.length, 3);
  assert.equal(draws.length, 0);
});

test("an unpaid request draws nothing and delivers nothing", async (t) => {
  let drawn = 0;
  const { url, sales } = await openShop(t, "random", () => (drawn++, 0));
  assert.equal((await fetch(url)).status, 402);
  assert.equal(drawn, 0);
  assert.deepEqual(sales, []);
});
