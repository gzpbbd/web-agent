#!/usr/bin/env node
/**
 * Builds the publishable Runner package into dist/:
 *
 *   dist/runner.js      single CommonJS bundle: workspace packages inlined,
 *                       only `ws` left as a runtime dependency
 *   dist/package.json   public package metadata (name: web-agent-runner)
 *   dist/README.md      copied from apps/runner/README.md
 *
 *   node scripts/build.mjs          build only
 *   node scripts/build.mjs --pack   build, then `npm pack` into <repo>/.local-artifacts/
 */
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/** Public npm name. Keep in sync with RUNNER_PACKAGE in apps/admin/src/application/device-setup.ts. */
const PUBLIC_NAME = "web-agent-runner";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(pkgDir, "../..");
const outDir = path.join(pkgDir, "dist");

const pkg = JSON.parse(await readFile(path.join(pkgDir, "package.json"), "utf8"));

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const outfile = path.join(outDir, "runner.js");
await build({
  entryPoints: [path.join(pkgDir, "src/index.ts")],
  outfile,
  bundle: true,
  // CommonJS keeps `require` available for ws's optional native addons and
  // runs on every Node version we support without ESM loader flags.
  format: "cjs",
  platform: "node",
  target: "node18",
  // ws is small and pure JS; leave it as a real dependency so npm installs
  // it normally and Node resolves its optional addons the usual way.
  external: ["ws"],
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "warning",
});
await chmod(outfile, 0o755);

const publicPackage = {
  name: PUBLIC_NAME,
  version: pkg.version,
  description:
    "Device Runner for web-agent: connects a machine to a web-agent gateway so the agent can read/write files and run shell commands inside one workspace directory.",
  bin: { [PUBLIC_NAME]: "runner.js" },
  files: ["runner.js"],
  engines: { node: ">=18" },
  dependencies: { ws: pkg.dependencies.ws },
  keywords: [
    "web-agent",
    "agent",
    "runner",
    "device",
    "remote-tools",
    "websocket",
  ],
  repository: {
    type: "git",
    url: "git+https://github.com/gzpbbd/web-agent.git",
    directory: "apps/runner",
  },
  bugs: "https://github.com/gzpbbd/web-agent/issues",
  publishConfig: { registry: "https://registry.npmjs.org/", access: "public" },
};
await writeFile(path.join(outDir, "package.json"), `${JSON.stringify(publicPackage, null, 2)}\n`);
await copyFile(path.join(pkgDir, "README.md"), path.join(outDir, "README.md"));

const sizeKb = Math.round((await stat(outfile)).size / 1024);
console.log(
  `[runner] built ${PUBLIC_NAME}@${pkg.version} → ${path.relative(repoRoot, outfile)} (${sizeKb} KB, node >= 18)`,
);

if (process.argv.includes("--pack")) {
  const artifactsDir = path.join(repoRoot, ".local-artifacts");
  await mkdir(artifactsDir, { recursive: true });
  const output = execFileSync("npm", ["pack", outDir, "--pack-destination", artifactsDir, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const packed = JSON.parse(output)[0];
  console.log(`[runner] packed ${path.relative(repoRoot, path.join(artifactsDir, packed.filename))}`);
}
