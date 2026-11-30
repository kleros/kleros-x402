import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAbiItem, parseEventLogs, toEventSelector, type Hex } from "viem";
import { foreignGatewayAbi, homeGatewayAbi, klerosGatewayCaptureAuthorizerAbi } from "../src/contractTypes.ts";

const repo = join(import.meta.dirname, "..", "..");

type Param = { name?: string; type: string; indexed?: boolean; components?: readonly Param[] };
type AbiEntry = { type: string; name?: string; stateMutability?: string; inputs?: readonly Param[]; outputs?: readonly Param[] };
const param = (p: Param): unknown => ({ name: p.name ?? "", type: p.type, indexed: p.indexed ?? false, components: p.components?.map(param) ?? null });
const shape = (e: AbiEntry) => ({
  type: e.type,
  name: e.name,
  stateMutability: e.stateMutability ?? null,
  inputs: e.inputs?.map(param) ?? [],
  outputs: e.outputs?.map(param) ?? [],
});
const artifact = (name: string) => join(repo, "out", `${name}.sol`, `${name}.json`);
const load = (name: string) => (JSON.parse(readFileSync(artifact(name), "utf8")) as { abi: AbiEntry[] }).abi;
const entries = (abi: readonly AbiEntry[]) => abi.filter((e) => e.type === "function" || e.type === "event");

/** Fails on the first entry of `ours` that no entry of `theirs` with its type and name matches. */
function assertAllIn(ours: readonly AbiEntry[], theirs: readonly AbiEntry[], label: string) {
  for (const entry of ours) {
    const candidates = theirs.filter((e) => e.type === entry.type && e.name === entry.name).map(shape);
    assert.ok(
      candidates.some((candidate) => isDeepStrictEqual(candidate, shape(entry))),
      `${entry.type} ${entry.name} differs from ${label}:\n${JSON.stringify(shape(entry))}\n${label}:\n${JSON.stringify(candidates)}`,
    );
  }
}

// Not in the frozen interface: the contract's public getter and its case view, checked against KlerosCaptureAuthorizer below.
const notInInterface = new Set(["payments", "getCaseData"]);

test("the gateway operator ABI is the frozen interface, every entry and nothing else, besides payments and getCaseData", (t) => {
  if (!existsSync(artifact("IKlerosGatewayCaptureAuthorizer"))) return t.skip("no forge artifact; run forge build at the repo root");
  const frozen = entries(load("IKlerosGatewayCaptureAuthorizer"));
  const ours = entries(klerosGatewayCaptureAuthorizerAbi).filter((e) => !notInInterface.has(e.name ?? ""));
  assertAllIn(ours, frozen, "the frozen interface");
  assertAllIn(frozen, ours, "the SDK");
});

test("payments is KlerosCaptureAuthorizer's getter with capturedAmount appended, and getCaseData is its", (t) => {
  if (!existsSync(artifact("KlerosCaptureAuthorizer"))) return t.skip("no forge artifact; run forge build at the repo root");
  const original = load("KlerosCaptureAuthorizer");
  const getter = original.find((e) => e.name === "payments")!;
  const ours = getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "payments" });
  assert.deepEqual(shape(ours), shape({ ...getter, outputs: [...getter.outputs!, { name: "capturedAmount", type: "uint120" }] }));
  assertAllIn([getAbiItem({ abi: klerosGatewayCaptureAuthorizerAbi, name: "getCaseData" })], original, "KlerosCaptureAuthorizer");
});

test("every gateway operator ABI entry matches the built contract, once it is in this tree", (t) => {
  if (!existsSync(artifact("KlerosGatewayCaptureAuthorizer"))) return t.skip("no KlerosGatewayCaptureAuthorizer artifact yet");
  assertAllIn(entries(klerosGatewayCaptureAuthorizerAbi), load("KlerosGatewayCaptureAuthorizer"), "KlerosGatewayCaptureAuthorizer");
});

test("the ForeignGateway calls of the frozen IForeignGateway match its artifact", (t) => {
  if (!existsSync(artifact("IForeignGateway"))) return t.skip("no forge artifact; run forge build at the repo root");
  const frozen = load("IForeignGateway");
  const named = new Set(frozen.map((e) => e.name));
  const fromFrozen = foreignGatewayAbi.filter((e) => named.has(e.name));
  assert.deepEqual(fromFrozen.map((e) => e.name), ["arbitrationCost", "executeRuling", "claimRefund", "homeChainID", "homeGateway"]);
  assertAllIn(fromFrozen, frozen, "IForeignGateway");
});

// The live HomeGateway's log for the lightbulb's case 216, Arbitrum Sepolia tx 0x06f7aefb…6e0831, block 332578049.
const case216 = {
  address: "0x4c36ffa35ce17cbdeeeb3582288828b933facba5",
  topics: [
    "0x7bdd942870e6528d890ac6842fbf96871f26779b13c2cba3fe25bd2fdfecce02",
    "0x000000000000000000000000b431c5907b76811164034faab763064364f9d4cd",
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    "0x00000000000000000000000000000000000000000000000000000000000000d8",
  ] as [Hex, ...Hex[]],
  data: "0x000000000000000000000000e8442307d36e9bf6ab27f1a009f95ce8e11c347900000000000000000000000000000000000000000000000000000000004cef5200000000000000000000000000000000000000000000000000000000000000c7" as Hex,
};

test("CrossChainDisputeIncoming is the live HomeGateway's six-field event: its topic, and case 216 decodes", () => {
  const event = getAbiItem({ abi: homeGatewayAbi, name: "CrossChainDisputeIncoming" });
  // The d361a298 source declares eight fields (0x2ecee3c6…); the live proxy emits these six.
  assert.equal(toEventSelector(event), case216.topics[0]);
  const [decoded] = parseEventLogs({ abi: homeGatewayAbi, logs: [case216 as never], strict: true });
  assert.deepEqual(decoded.args, {
    _arbitrator: "0xE8442307d36e9bf6aB27F1A009F95CE8E11C3479", // KlerosCore
    _arbitrableChainId: 5042002n, // Arc testnet
    _arbitrable: "0xB431C5907B76811164034fAaB763064364f9d4CD", // GatewayLightbulb
    _arbitrableDisputeID: 1n, // its ForeignGateway dispute ID
    _arbitratorDisputeID: 216n, // the Court case
    _templateId: 199n,
  });
});
