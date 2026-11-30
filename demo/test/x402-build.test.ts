import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, EIP3009_TOKEN_COLLECTOR_ADDRESS, resolveAuthCaptureDeployment } from "@x402/evm";
import { findDeployment } from "kleros-x402-sdk";

// The addresses in x402-arbitrum-sepolia-escrow.patch.
const ESCROW = "0x3e1e17725899ce96AF5C95b9f95a9c74588cf622";
const COLLECTOR = "0xE96E9f608fE62a8A8A29cf1B9BBAE33799DaF8e3";

test("the build knows our Arbitrum Sepolia escrow", () => {
  const deployment = resolveAuthCaptureDeployment(ESCROW);
  assert.equal(deployment?.escrow, ESCROW);
  assert.equal(deployment?.eip3009Collector, COLLECTOR);
  assert.equal(deployment?.version, "v1.1");
  assert.equal(resolveAuthCaptureDeployment("0x0000000000000000000000000000000000000001"), undefined);
});

// Arc has Coinbase's canonical escrow, which x402 knows from upstream: the patch is for Arbitrum Sepolia only.
test("the build knows Arc's escrow as the canonical one, which the patch does not touch", () => {
  const arc = findDeployment("eip155:5042002")!;
  assert.equal(arc.authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS);
  const deployment = resolveAuthCaptureDeployment(arc.authCaptureEscrow);
  assert.equal(deployment?.escrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS);
  assert.equal(deployment?.eip3009Collector, EIP3009_TOKEN_COLLECTOR_ADDRESS);
  assert.equal(deployment?.eip3009Collector, arc.tokenCollector);
  assert.equal(deployment?.version, "v1.1");
});
