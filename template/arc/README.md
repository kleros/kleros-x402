# Arc testnet dispute template

The dispute template and the juror policy for `KlerosGatewayCaptureAuthorizer` on Arc testnet, whose cases are heard by court 8 on Arbitrum Sepolia through the Veashi gateways. **Registered** on Arbitrum Sepolia as template 204, on 30 Nov 2026 at 19:12:08 UTC: Kleros' DisputeTemplateRegistry `0xe763d31Cb096B4bc7294012B78FC7F148324ebcb`, tx `0x45e7092f71c8f0f2591dca2ee7a1e796207a9ff4157f7ddf8ddb487e50d0964c`, block 333972979. The steps in [Registering it](#registering-it) are for registering it again after a change.

- [dispute-template.json](dispute-template.json): the case page. Its data mappings are `[]`.
- [policy.md](policy.md): the juror policy, [template/policy.md](../policy.md) adapted to this case: the offer names an image by its SHA-256, and the question is whether the merchant delivered that file.

## What jurors see

The case page shows the template's text, with the steps below to the payment on Arc. The payment's agreement URI, the last-but-one value of `getCaseData(local dispute ID)`, is a folder the SDK pinned when the buyer disputed:

- `agreement.json`: the agreement file, unchanged. Its keccak256 is the payment's salt, the last value of `getCaseData`. It holds the merchant's offer verbatim, whose `paymentRequired.resource.description` states the SHA-256 of the image sold.
- `delivered.png`: the file the buyer received. The SDK pins it named `delivered` plus its own extension, whatever the buyer called it; this shop sells PNG images.

Jurors download both from `https://cdn.kleros.link` followed by the folder's path, run `sha256sum delivered.png`, and compare the result with the SHA-256 in `agreement.json`. The delivered file is the buyer's claim: the buyer could pin any file, and the merchant can answer with evidence on the case. The policy says how to weigh it. A payment disputed with a single-file agreement URI, as the Arbitrum Sepolia flow does, has no delivered file there.

## Why no data mappings

The Court runs a template's data mappings on Arbitrum Sepolia only, and for a gateway case its arbitrable is the HomeGateway, not the operator. A mapping like [template/data-mappings.json](../data-mappings.json), which calls `getCaseData` on the arbitrable, would call the HomeGateway and fail, and on a failed mapping the Court's page drops the whole case text (read from its code, not tried). So, as the gateways' lightbulb demo did for its case 216, the template carries no mappings and its text gives jurors the path to the payment on Arc:

1. On Arbitrum Sepolia, the HomeGateway `0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5`: `disputeIDtoHash(case number)`, the dispute hash.
2. On Arc testnet, the ForeignGateway `0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37`: `disputeHashtoDisputeData(dispute hash)`, whose first value is the local dispute ID and third value the operator.
3. On the operator: `getCaseData(local dispute ID)` and `disputeToPayment(local dispute ID)`.

On case 216 the first two steps return `0x519e…5cc1`, then local dispute 1 of the lightbulb `0xB431…d4CD`.

The mappings must be `[]`, not empty: the Court fills its own values into the template only through the mappings. The live Court site (`v2-testnet.kleros.builders`, read on 30 Nov 2026) fills `disputeID` (the case number), `arbitrableAddress` (the HomeGateway), `arbitrableChainID` (`421614`) and `externalDisputeID` (the dispute hash, in decimal); kleros-v2's `dev` branch calls the case number `arbitratorDisputeID`. The template prints the case number from whichever is set, and tells jurors to read it at the top of the case page if neither is. No address in the text comes from the Court.

## Registering it

1. **Pin the policy.** `policyURI` is `/ipfs/Qmf8UWwMtC2nGYiAUjoYwYdbKoBNtxUU2cXJNFP4QgaMjk`, the CIDv0 of `policy.md` as `ipfs add --cid-version 0` computes it; it resolves only once the file is pinned. Pin `policy.md` unchanged, then check it is served:

   ```bash
   curl -s https://cdn.kleros.link/ipfs/Qmf8UWwMtC2nGYiAUjoYwYdbKoBNtxUU2cXJNFP4QgaMjk | diff - template/arc/policy.md
   ```

   If the pinning service returns another CID (Pinata's Files API returns a CIDv1), put that one in `policyURI` instead. Any change to `policy.md` changes the CID.

2. **Simulate**, from the repository root. The registry is open to anyone; the call returns the ID the template will get:

   ```bash
   cast call 0xe763d31Cb096B4bc7294012B78FC7F148324ebcb "setDisputeTemplate(string,string,string)(uint256)" kleros-x402-arc-testnet "$(cat template/arc/dispute-template.json)" "[]" --rpc-url $ARBITRUM_SEPOLIA_RPC
   ```

3. **Register** on Kleros' DisputeTemplateRegistry on Arbitrum Sepolia, the one the Court indexes, about 190,000 gas (`cast estimate` on 30 Nov 2026):

   ```bash
   cast send 0xe763d31Cb096B4bc7294012B78FC7F148324ebcb "setDisputeTemplate(string,string,string)" kleros-x402-arc-testnet "$(cat template/arc/dispute-template.json)" "[]" --rpc-url $ARBITRUM_SEPOLIA_RPC --account <name>
   ```

   The template ID is the first indexed argument of the registry's `DisputeTemplate` event in the receipt. `$(cat ...)` strips the file's final newline, so the registered JSON is the file without it. Template 204 is registered that way.

4. **Use the ID** as the operator's `_templateId` when deploying it on Arc, with an empty `_templateUri`: the Court does not read the URI of a gateway case. For an operator already deployed, the governor calls `changeTemplate(templateId, "")`; disputes relayed from then on use it.

After the first case, check its page on the Court: the title, the steps with the case number, and the policy link.
