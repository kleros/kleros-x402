#!/usr/bin/env bash
# Test build of @x402/core, @x402/extensions, @x402/evm and @x402/express from the pinned x402 submodule,
# with two patches applied for the build and reverted after it: our Arbitrum Sepolia escrow in @x402/evm's
# deployment table, and Arc's gas paid in USDC allowed in the facilitator's post-collect balance check.
# In production the packages come from npm. The escrow patch is for this PoC only; on Arc, npm's @x402/evm
# needs the gas patch until x402 ships the fix.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
patches=("$root/demo/x402-arbitrum-sepolia-escrow.patch" "$root/demo/x402-arc-gas-token.patch")
pnpm="npx --yes pnpm@11.1.1"

cd "$root/lib/x402"
git apply "${patches[@]}"
trap 'git apply -R "${patches[@]}"' EXIT

cd typescript
# x402_monorepo is the workspace root, whose devDependencies (tsup) the package builds need.
$pnpm install --frozen-lockfile --filter x402_monorepo --filter @x402/core --filter @x402/extensions --filter @x402/evm --filter @x402/express
$pnpm --filter @x402/core --filter @x402/extensions --filter @x402/evm --filter @x402/express run build
