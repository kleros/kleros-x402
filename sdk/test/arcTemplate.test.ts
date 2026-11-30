import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGREEMENT_FILE_NAME } from "../src/agreement.ts";

// The Arc template and juror policy describe what the SDK pins when the buyer disputes; the template points at the
// policy by its CID, which any change to policy.md changes.
const repo = join(import.meta.dirname, "..", "..");
const arc = (name: string) => join(repo, "template", "arc", name);

const varint = (n: number) => {
  const bytes: number[] = [];
  for (; n >= 0x80; n >>>= 7) bytes.push((n & 0x7f) | 0x80);
  bytes.push(n);
  return Buffer.from(bytes);
};
const field = (number: number, wire: number, payload: Buffer) => Buffer.concat([varint((number << 3) | wire), payload]);
const bytesField = (number: number, payload: Buffer) => field(number, 2, Buffer.concat([varint(payload.length), payload]));
const base58 = (bytes: Buffer) => {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt(`0x${bytes.toString("hex")}`);
  let out = "";
  for (; n > 0n; n /= 58n) out = alphabet[Number(n % 58n)] + out;
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
};

/** The CIDv0 `ipfs add --cid-version 0` gives a file of one chunk: a dag-pb node holding a UnixFS file. */
function cidV0(file: Buffer) {
  assert.ok(file.length <= 262_144, "one chunk only");
  const unixfs = Buffer.concat([field(1, 0, varint(2)), bytesField(2, file), field(3, 0, varint(file.length))]);
  const node = bytesField(1, unixfs);
  return base58(Buffer.concat([Buffer.from([0x12, 0x20]), createHash("sha256").update(node).digest()]));
}

test("the CIDv0 here is ipfs add's: it gives the CID of the policy pinned for Arbitrum Sepolia", () => {
  // README.md: template/policy.md, pinned at /ipfs/QmUXtVE2gGzWtYYhM68XTQMcDDfYFXkgTgeeVUXDbQwUnA and on the Court.
  assert.equal(cidV0(readFileSync(join(repo, "template", "policy.md"))), "QmUXtVE2gGzWtYYhM68XTQMcDDfYFXkgTgeeVUXDbQwUnA");
});

test("the Arc template's policyURI is the CIDv0 of template/arc/policy.md, as its README says", () => {
  const cid = cidV0(readFileSync(arc("policy.md")));
  const template = JSON.parse(readFileSync(arc("dispute-template.json"), "utf8")) as { policyURI: string };
  assert.equal(template.policyURI, `/ipfs/${cid}`);
  const readme = readFileSync(arc("README.md"), "utf8");
  assert.deepEqual([...readme.matchAll(/\bQm[1-9A-HJ-NP-Za-km-z]{44}\b/g)].map(([found]) => found), [cid, cid]);
});

test("the template and the policy send jurors to the folder the SDK pins: the agreement and the delivered file, by name", () => {
  const { description } = JSON.parse(readFileSync(arc("dispute-template.json"), "utf8")) as { description: string };
  const policy = readFileSync(arc("policy.md"), "utf8");
  for (const text of [description, policy]) {
    assert.match(text, new RegExp(`/?${AGREEMENT_FILE_NAME.replace(".", "\\.")}`));
    assert.match(text, /named\s+`delivered`\s+plus\s+its\s+own\s+extension/, "the name deliveredFileName gives");
    assert.match(text, /delivered\.png/);
    assert.match(text, /sha256sum delivered\.png/);
    assert.match(text, /paymentRequired\.resource\.description/);
    assert.match(text, /cast keccak < agreement\.json/);
    assert.match(text, /could have pinned any file/, "the delivered file is the payer's claim");
  }
});
