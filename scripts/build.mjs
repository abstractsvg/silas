import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(rootDir, "dist");
const clientDir = resolve(distDir, "client");

mkdirSync(distDir, { recursive: true });
mkdirSync(clientDir, { recursive: true });

const wasmSrc = resolve(
  rootDir,
  "target/wasm32-unknown-unknown/release/silas_wasm.wasm"
);

if (!existsSync(wasmSrc)) {
  throw new Error(
    `Missing compiled WebAssembly binary at ${wasmSrc}. Run "pnpm run build:wasm" first.`
  );
}

copyFileSync(wasmSrc, resolve(distDir, "silas.wasm"));
copyFileSync(wasmSrc, resolve(clientDir, "silas.wasm"));

// 1. Injected document & worker virtualization runtime (IIFE, runs first in proxied realms)
await build({
  entryPoints: [resolve(rootDir, "src/runtime/client.ts")],
  outfile: resolve(clientDir, "silas.runtime.js"),
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  sourcemap: true,
  minify: false,
});

// 2. Service Worker interception router (IIFE, compatible with direct registration or importScripts)
await build({
  entryPoints: [resolve(rootDir, "src/sw/worker.ts")],
  outfile: resolve(clientDir, "silas.sw.js"),
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  sourcemap: true,
  minify: false,
});

// 3. Browser ESM Controller + Viewport bundle for web frontends
await build({
  entryPoints: [resolve(rootDir, "src/index.ts")],
  outfile: resolve(clientDir, "silas.bundle.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  sourcemap: true,
});

// 4. Node/Universal ESM library entry
await build({
  entryPoints: [resolve(rootDir, "src/index.ts")],
  outfile: resolve(distDir, "index.js"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  target: ["es2022"],
  sourcemap: true,
});

// 5. Node relay middleware & standalone dev/demo server
await build({
  entryPoints: [
    resolve(rootDir, "src/server/relay.ts"),
    resolve(rootDir, "src/server/dev-server.ts"),
  ],
  outdir: resolve(distDir, "server"),
  bundle: true,
  format: "esm",
  platform: "node",
  packages: "external",
  target: ["node20"],
  sourcemap: true,
});

// 6. Emit TypeScript declarations
execFileSync("npx", ["tsc", "--emitDeclarationOnly"], {
  cwd: rootDir,
  stdio: "inherit",
});

console.log("[silas] Build complete -> dist/");
