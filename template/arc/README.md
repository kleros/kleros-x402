# Arc testnet dispute template

The dispute template and the juror policy for `KlerosGatewayCaptureAuthorizer` on Arc testnet, whose cases are heard by court 8 on Arbitrum Sepolia through the Veashi gateways. **Not registered yet**: registering it is a step of the Arc deployment, before the operator is deployed.

- [dispute-template.json](dispute-template.json): the case page. Its data mappings are `[]`.
- [policy.md](policy.md): the juror policy, [template/policy.md](../policy.md) adapted to this case: the offer names an image by its SHA-256, and the question is whether the merchant delivered that file.

## Why no data mappings

The Court runs a template's data mappings on Arbitrum Sepolia only, and for a gateway case its arbitrable is the HomeGateway, not the operator. A mapping like [template/data-mappings.json](../data-mappings.json), which calls `getCaseData` on the arbitrable, would call the HomeGateway and fail, and on a failed mapping the Court's page drops the whole case text (read from its code, not tried). So, as the gateways' lightbulb demo did for its case 216, the template carries no mappings and its text gives jurors the path to the payment on Arc:

1. On Arbitrum Sepolia, the HomeGateway `0x4c36FFA35Ce17CbDEeEB3582288828B933faCbA5`: `disputeIDtoHash(case number)`, the dispute hash.
2. On Arc testnet, the ForeignGateway `0x9b2F1d258F7ded62874807c6DD15247b5C6Cff37`: `disputeHashtoDisputeData(dispute hash)`, whose first value is the local dispute ID and third value the operator.
3. On the operator: `getCaseData(local dispute ID)` and `disputeToPayment(local dispute ID)`.

On case 216 the first two steps return `0x519e…5cc1`, then local dispute 1 of the lightbulb `0xB431…d4CD`.

The mappings must be `[]`, not empty: the Court fills its own values into the template only through the mappings. The live Court site (`v2-testnet.kleros.builders`, read on 30 Nov 2026) fills `disputeID` (the case number), `arbitrableAddress` (the HomeGateway), `arbitrableChainID` (`421614`) and `externalDisputeID` (the dispute hash, in decimal); kleros-v2's `dev` branch calls the case number `arbitratorDisputeID`. The template prints the case number from whichever is set, and tells jurors to read it at the top of the case page if neither is. No address in the text comes from the Court.

## Registering it

1. **Pin the policy.** `policyURI` is `/ipfs/QmbAyebH8hWNStfGQ7wysBRpJbQHLL7Wgmb7fJTemrPp2n`, the CIDv0 of `policy.md` as `ipfs add --cid-version 0` computes it; it resolves only once the file is pinned. Pin `policy.md` unchanged, then check it is served:

   ```bash
   curl -s https://cdn.kleros.link/ipfs/QmbAyebH8hWNStfGQ7wysBRpJbQHLL7Wgmb7fJTemrPp2n | diff - template/arc/policy.md
   ```

   If the pinning service returns another CID (Pinata's Files API returns a CIDv1), put that one in `policyURI` instead. Any change to `policy.md` changes the CID.

2. **Simulate**, from the repository root. The registry is open to anyone; the call returns the ID the template will get:

   ```bash
   cast call 0xe763d31Cb096B4bc7294012B78FC7F148324ebcb "setDisputeTemplate(string,string,string)(uint256)" kleros-x402-arc-testnet "$(cat template/arc/dispute-template.json)" "[]" --rpc-url $ARBITRUM_SEPOLIA_RPC
   ```

3. **Register** on Kleros' DisputeTemplateRegistry on Arbitrum Sepolia, the one the Court indexes, about 172,000 gas:

   ```bash
   cast send 0xe763d31Cb096B4bc7294012B78FC7F148324ebcb "setDisputeTemplate(string,string,string)" kleros-x402-arc-testnet "$(cat template/arc/dispute-template.json)" "[]" --rpc-url $ARBITRUM_SEPOLIA_RPC --private-key $DEPLOYER_PK
   ```

   The template ID is the first indexed argument of the registry's `DisputeTemplate` event in the receipt.

4. **Use the ID** as the operator's `_templateId` when deploying it on Arc, with an empty `_templateUri`: the Court does not read the URI of a gateway case. For an operator already deployed, the governor calls `changeTemplate(templateId, "")`; disputes relayed from then on use it.

After the first case, check its page on the Court: the title, the steps with the case number, and the policy link.
