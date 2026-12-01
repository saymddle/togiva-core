// Bundles the API into a single Vercel Node.js function using the Build
// Output API (.vercel/output), so the workspace packages are compiled from
// source and nothing depends on Vercel's framework detection.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, "..");
const repoRoot = resolve(apiRoot, "../..");
const out = resolve(apiRoot, ".vercel/output");
const fn = resolve(out, "functions/index.func");

// Workspace packages resolve to their TypeScript sources.
const workspace = {
  "@togiva/api-contracts": "packages/api-contracts/src/index.ts",
  "@togiva/shared-types": "packages/shared-types/src/index.ts",
  "@togiva/database": "packages/database/src/index.ts",
};

await rm(out, { recursive: true, force: true });
await mkdir(fn, { recursive: true });

await build({
  entryPoints: [resolve(apiRoot, "src/vercel.ts")],
  outfile: resolve(fn, "index.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: "linked",
  external: ["pg-native"],
  // Some bundled CommonJS dependencies call require() at runtime.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{
    name: "workspace-sources",
    setup(b) {
      b.onResolve({ filter: /^@togiva\// }, (args) => {
        const target = workspace[args.path];
        return target ? { path: resolve(repoRoot, target) } : undefined;
      });
    },
  }],
  logLevel: "info",
});

await writeFile(resolve(fn, ".vc-config.json"), JSON.stringify({
  runtime: "nodejs22.x",
  handler: "index.mjs",
  launcherType: "Nodejs",
  shouldAddHelpers: false,
  supportsResponseStreaming: true,
  maxDuration: 30,
}, null, 2));
await writeFile(resolve(out, "config.json"), JSON.stringify({ version: 3, routes: [{ src: "/(.*)", dest: "/index" }] }, null, 2));
console.log("Wrote", out);
