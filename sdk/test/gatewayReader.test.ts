import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const src = join(import.meta.dirname, "..", "src");

/** Every module `entry` loads, relative imports followed, and the packages they name. */
function importGraph(entry: string) {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (modules.has(file)) return;
    modules.add(file);
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\b[^;]*?from\s+"([^"]+)"/gms)) {
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else packages.add(specifier);
    }
  };
  visit(join(src, entry));
  return { modules: [...modules].map((file) => file.slice(src.length + 1)).sort(), packages: [...packages] };
}

test("the gateway reader, what a web page imports to follow a payment, loads viem and nothing of Node", () => {
  assert.deepEqual(importGraph("gatewayReader.ts"), {
    modules: ["contractTypes.ts", "deployments.ts", "gatewayReader.ts", "logs.ts"],
    packages: ["viem"],
  });
  // The client does load Node: it reads and pins the agreement file.
  assert.ok(importGraph("gateway.ts").packages.some((name) => name.startsWith("node:")));
});

test("the package exports the reader on its own path", () => {
  const { exports } = JSON.parse(readFileSync(join(src, "..", "package.json"), "utf8")) as { exports: Record<string, string> };
  assert.deepEqual(exports, { ".": "./dist/index.js", "./gateway-reader": "./dist/gatewayReader.js" });
});

test("the reader's entry point gives a page the log pager too", async () => {
  const reader = await import("../src/gatewayReader.ts");
  assert.equal(typeof reader.logPager, "function");
  assert.equal(reader.DEFAULT_MAX_LOG_RANGE, 10_000n);
  const index = await import("../src/index.ts");
  assert.equal(index.logPager, reader.logPager);
});
