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
});

test("the whole SDK loads nothing of Node at import time: a web page can buy, dispute and follow", () => {
  const { modules, packages } = importGraph("index.ts");
  assert.ok(modules.includes("local.ts") && modules.includes("buyer.ts") && modules.includes("gateway.ts"));
  assert.deepEqual(packages.filter((name) => name.startsWith("node:")), []);
  // Node's file access is loaded on first use of a path option, never by a static import.
  const local = readFileSync(join(src, "local.ts"), "utf8");
  assert.match(local, /import\("node:fs"\)/);
  for (const file of modules) assert.doesNotMatch(readFileSync(join(src, file), "utf8"), /\bBuffer\./, `${file} uses Node's Buffer`);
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
