import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const pkgDir = path.resolve(import.meta.dirname, "..");
const dist = path.join(pkgDir, "dist");

test("the publishable bundle runs standalone with plain node", async () => {
  execFileSync(process.execPath, [path.join(pkgDir, "scripts/build.mjs")], { stdio: "ignore" });

  const pkg = JSON.parse(await readFile(path.join(dist, "package.json"), "utf8")) as {
    name: string;
    bin: Record<string, string>;
    dependencies: Record<string, string>;
    engines: { node: string };
  };
  assert.equal(pkg.name, "web-agent-runner");
  assert.equal(pkg.bin["web-agent-runner"], "runner.js");
  assert.deepEqual(Object.keys(pkg.dependencies), ["ws"]);
  assert.equal(pkg.engines.node, ">=18");

  // No token → usage on stderr, exit 1. Running with plain node proves the
  // bundle needs neither tsx nor the monorepo at runtime.
  const result = spawnSync(process.execPath, [path.join(dist, "runner.js")], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--token/);

  const bundle = await readFile(path.join(dist, "runner.js"), "utf8");
  assert.ok(bundle.startsWith("#!/usr/bin/env node"), "bin needs a shebang");
  assert.doesNotMatch(bundle, /@web-agent\//, "workspace packages must be inlined");
  assert.doesNotMatch(bundle, /require\("tsx"\)/);
});
