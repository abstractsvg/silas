import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, Server as HttpServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { attachSilasServer, SilasServerOptions } from "./relay.js";

const STATIC_MIMES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
};

export interface CreateSilasAppServerOptions extends SilasServerOptions {
  publicDir?: string;
  enableCrossOriginIsolation?: boolean;
}

export function createSilasAppServer(
  options?: CreateSilasAppServerOptions
): HttpServer {
  const here = dirname(fileURLToPath(import.meta.url));
  const publicDir =
    options?.publicDir ?? resolve(here, "../../public");
  const enableCoi = options?.enableCrossOriginIsolation ?? true;

  let silasHandler: ((req: any, res: any) => Promise<boolean>) | null = null;

  const server = createServer(async (req, res) => {
    try {
      if (silasHandler && (await silasHandler(req, res))) {
        return;
      }

      const parsed = new URL(req.url || "/", "http://silas.local");
      let relPath = parsed.pathname === "/" ? "index.html" : parsed.pathname.slice(1);
      relPath = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");

      let fullPath = join(publicDir, relPath);
      if (existsSync(fullPath) && statSync(fullPath).isDirectory()) {
        fullPath = join(fullPath, "index.html");
      }

      if (!fullPath.startsWith(publicDir) || !existsSync(fullPath)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }

      const ext = extname(fullPath).toLowerCase();
      const body = readFileSync(fullPath);
      const headers: Record<string, string> = {
        "content-type": STATIC_MIMES[ext] || "application/octet-stream",
        "cache-control": "no-cache",
        "service-worker-allowed": "/",
      };

      // Enable Cross-Origin Isolation (`credentialless`) so `SharedArrayBuffer` and WASM threads
      // (used by Chess.com Stockfish WASM, GeForce NOW, etc.) work seamlessly!
      if (enableCoi) {
        headers["cross-origin-opener-policy"] = "same-origin";
        headers["cross-origin-embedder-policy"] = "credentialless";
        headers["cross-origin-resource-policy"] = "cross-origin";
      }

      res.writeHead(200, headers);
      res.end(body);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        `Internal Server Error: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  });

  const attached = attachSilasServer(server, options);
  silasHandler = attached.handleHttp;

  return server;
}

// Auto-start when invoked directly (`node dist/server/dev-server.js`)
const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const port = Number(process.env.PORT) || 4321;
  const host = process.env.HOST || "0.0.0.0";
  const server = createSilasAppServer();
  server.listen(port, host, () => {
    console.log(`[silas] Server listening on http://localhost:${port}`);
  });
}
