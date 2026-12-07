# Kleros x402 Escrow Dispute Policy: Arc testnet

Basic policy for the Kleros x402 escrow proof of concept on Arc testnet. The
payment is held in escrow on Arc testnet and the case is heard by this court
on Arbitrum Sepolia, which it reaches through the Veashi gateways. In this
deployment the merchant sells one image. Disputes under this policy concern
one question: did the merchant deliver the image its offer names? If not, the
payer receives the disputed amount; if so, the merchant does.

## Where the facts are

The case page shows no amounts or addresses: the payment is on another chain.
The facts are read from the two chains, following the path in the case
description:

1. On Arbitrum Sepolia, the HomeGateway that opened the case gives the
   dispute hash of the case number, `disputeIDtoHash(case number)`.
2. On Arc testnet, the ForeignGateway gives the dispute's number on Arc and
   the escrow operator, the contract through which Kleros releases or
   refunds the payment held in escrow,
   `disputeHashtoDisputeData(dispute hash)` (first and third values).
3. The escrow operator gives the payment, `getCaseData(dispute number on Arc)`.

## The facts of a case

`getCaseData` returns, in this order:

- **The payment hash**: the payment's identifier in the escrow.
- **The payer** and **the merchant**: the two addresses of the payment.
- **The token** and **the authorized amount**: what was locked in escrow.
  The token is USDC, 6 decimals: `1000000` is 1 USDC.
- **The disputed amount**: what the payer claims back. It is the only amount
  the ruling decides.
- **The locked refund**: what the merchant conceded to the payer before the
  dispute, if anything. It is paid to the payer whatever the ruling.
- **The dispute window end**, **the status** and **the ruling**: bookkeeping.
  While the case is open the status is `2`, disputed.
- **The agreement**: the IPFS path the payer pinned when opening the dispute,
  if any. With the Kleros x402 SDK it is a folder holding two files: the
  agreement file, `agreement.json`, and the file the payer received, named
  `delivered` plus its own extension, e.g. `delivered.png` for a PNG image.
  Each opens at `https://cdn.kleros.link` followed by the
  path, a slash and the file's name. A path to a single file is the agreement
  file alone.
- **The agreement hash**: the payment's `salt`, fixed when the payer signed
  the payment. Payments made through the Kleros x402 SDK carry the hash of
  the agreement file there.

Parties may submit additional arguments and material as evidence through the court.

## The agreement file

A payer who pays through the Kleros x402 SDK has the merchant's offer saved at
payment time: the `402` response stating the resource, its description and its
price, kept verbatim in one file together with a random nonce. The SDK puts the
keccak256 of that file in the payment's `salt`, so the offer is bound to the
payment the payer signed. When the payer opens a dispute, the SDK pins the file,
unchanged, in one folder with the file the payer received, and stores the
folder's path with the dispute.

To verify the agreement, hash the file, for example with
`cast keccak < agreement.json`, and compare the result with the agreement hash.
If they match, the file is the offer the payer paid against, and neither party
can claim other terms. If they do not match, or no file is linked, the offer
has to be established from the evidence.

In this deployment the offer states the SHA-256 of the image it sells, in
`agreement.json` at `paymentRequired.resource.description`. That hash names
the image: a file is the image of the offer if and only if its SHA-256 is the
one the offer states.

## The delivered file

The folder also holds the file the payer received in response to the paid
request, named `delivered` plus its own extension (`delivered.png` for a PNG
image), pinned by the payer when opening the dispute. Hash it, for example with
`sha256sum delivered.png`, and compare the result with the SHA-256 the offer
states.

The delivered file is the payer's claim of what the merchant delivered, not a
proof of it: the payer chose the file to pin and could have pinned any file.
The merchant can answer the claim with evidence through the court, for
example that it delivered the offered image.

When no delivered file is pinned, the payer submits the delivery as evidence:
the file received, or a link to it. When no agreement file is linked, or the
linked file does not match the agreement hash, the payer also submits the
`402` response as evidence of the offer.

## How to vote

1. Establish the agreement: the agreement file, if it hashes (keccak256) to
   the agreement hash, is the offer the payer paid against, and neither party
   can claim other terms. If no file was linked or the hash does not match,
   establish the offer from the evidence; if it cannot be established, vote
   **Pay the merchant**: a claim that cannot be checked against the offer
   cannot be upheld.
2. Compare the delivery with the offer: hash the delivered file, for example
   with `sha256sum delivered.png`, and compare the result with the SHA-256 the
   offer states. If they match, the payer's own claim is that the offered
   image was delivered: vote **Pay the merchant**.
3. If they differ, judge the payer's claim: the delivered file is what the
   payer says it received, and the payer could have pinned any file. If the
   evidence on the case shows the merchant delivered the offered image, vote
   **Pay the merchant**. Otherwise vote **Refund the payer**.
4. The payer bears the burden of proof: if no delivered file is pinned and the
   evidence does not establish which file was delivered, or that it differs
   from the offer, vote **Pay the merchant**.
5. Rulings are binary over the disputed amount. Where the payer disputed only
   part of the payment, decide whether the shortfall justifies returning that
   part.
6. Reserve **Refuse to Arbitrate** for malformed disputes. In this deployment
   a refusal is settled like **Pay the merchant**, so a merchant's failure to
   deliver is a **Refund the payer**, never a Refuse to Arbitrate.
