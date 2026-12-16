import { existsSync, readFileSync } from "node:fs";
import type {
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { Readable, type Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

import {
  base64UrlDecodeBytes,
  base64UrlEncodeBytes,
} from "../shared/codec.js";
import { normalizePrefix } from "../shared/config.js";

export interface SilasServerOptions {
  prefix?: string;
  relayEndpoint?: string;
  wsTunnelEndpoint?: string;
  clientDistDir?: string;
  /** Optional allowlist or blocklist hook for outbound destinations */
  allowTarget?: (url: URL) => boolean;
}

interface RelayRequestEnvelope {
  url: string;
  method: string;
  headers: [string, string][];
}

interface WsHandshakeEnvelope {
  url: string;
  protocols?: string[];
  headers?: [string, string][];
}

const MIME_BY_EXT: Record<string, string> = {
  ".wasm": "application/wasm",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function resolveDefaultClientDist(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidateA = resolve(here, "../client");
  if (existsSync(candidateA)) return candidateA;
  return resolve(here, "../../dist/client");
}

/**
 * Attaches Silas asset serving (`/_silas/assets/*`), HTTP relay (`/_silas/relay`),
 * and WebSocket stream tunnel (`/_silas/tunnel`) to an existing Node `http.Server`.
 */
export function attachSilasServer(
  server: HttpServer,
  options?: SilasServerOptions
): {
  handleHttp: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  wss: WebSocketServer;
} {
  const prefix = normalizePrefix(options?.prefix ?? "/_silas/");
  const relayEndpoint = options?.relayEndpoint ?? `${prefix}relay`;
  const wsTunnelEndpoint = options?.wsTunnelEndpoint ?? `${prefix}tunnel`;
  const assetsPrefix = `${prefix}assets/`;
  const clientDir = options?.clientDistDir ?? resolveDefaultClientDist();

  const wss = new WebSocketServer({ noServer: true });

  const handleHttp = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<boolean> => {
    const rawUrl = req.url || "/";
    const parsedUrl = new URL(rawUrl, "http://silas.local");

    // 1. Serve Silas client runtime, Service Worker, bundle, and WASM binary
    if (parsedUrl.pathname.startsWith(assetsPrefix)) {
      const relAsset = normalize(
        parsedUrl.pathname.slice(assetsPrefix.length)
      ).replace(/^(\.\.(\/|\\|$))+/, "");
      const filePath = join(clientDir, relAsset);

      if (!filePath.startsWith(clientDir) || !existsSync(filePath)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Silas asset not found");
        return true;
      }

      const ext = extname(filePath).toLowerCase();
      const body = readFileSync(filePath);
      res.writeHead(200, {
        "content-type": MIME_BY_EXT[ext] || "application/octet-stream",
        "cache-control": "no-cache",
        "cross-origin-resource-policy": "cross-origin",
        "access-control-allow-origin": "*",
        "service-worker-allowed": "/",
      });
      res.end(body);
      return true;
    }

    // 2. Handle HTTP outbound relay requests (`POST /_silas/relay`)
    if (parsedUrl.pathname === relayEndpoint) {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "*",
          "access-control-expose-headers": "*",
        });
        res.end();
        return true;
      }

      await handleHttpRelay(req, res, options?.allowTarget);
      return true;
    }

    return false;
  };

  // 3. Handle WebSocket tunnel upgrades (`/_silas/tunnel?hs=...`)
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const parsedUrl = new URL(req.url || "/", "http://silas.local");
    if (parsedUrl.pathname !== wsTunnelEndpoint) {
      return;
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      handleWebSocketTunnel(
        clientWs,
        parsedUrl.searchParams.get("hs") || "",
        options?.allowTarget
      );
    });
  });

  return { handleHttp, wss };
}

async function handleHttpRelay(
  req: IncomingMessage,
  res: ServerResponse,
  allowTarget?: (url: URL) => boolean
): Promise<void> {
  const encodedMeta = req.headers["x-silas-request"];
  if (typeof encodedMeta !== "string" || !encodedMeta) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Missing x-silas-request header");
    return;
  }

  let envelope: RelayRequestEnvelope;
  try {
    const decodedBytes = base64UrlDecodeBytes(encodedMeta);
    if (!decodedBytes) throw new Error("Malformed base64url envelope");
    envelope = JSON.parse(decoder.decode(decodedBytes)) as RelayRequestEnvelope;
  } catch (err) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end(
      `Invalid x-silas-request envelope: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(envelope.url);
    if (!["http:", "https:"].includes(targetUrl.protocol)) {
      throw new Error(`Unsupported scheme ${targetUrl.protocol}`);
    }
  } catch (err) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end(
      `Invalid target URL: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }

  if (allowTarget && !allowTarget(targetUrl)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("Target blocked by relay policy");
    return;
  }

  const bodyChunks: Buffer[] = [];
  for await (const chunk of req) {
    bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const reqBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined;

  const outHeaders = new Headers();
  for (const [k, v] of envelope.headers || []) {
    const lower = k.toLowerCase();
    // Let Node fetch manage content-encoding negotiation & transparent decompression
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "content-length" ||
      lower === "accept-encoding"
    ) {
      continue;
    }
    try {
      outHeaders.append(k, v);
    } catch {
      // Skip invalid header characters
    }
  }

  // Present the real browser's identity upstream (UA, client hints, language) so sites like
  // Google sign-in and YouTube see a consistent, ordinary browser instead of the relay runtime.
  for (const h of ["user-agent", "accept-language", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]) {
    const v = req.headers[h];
    if (typeof v === "string" && !outHeaders.has(h)) outHeaders.set(h, v);
  }

  const method = (envelope.method || "GET").toUpperCase();
  const sendBody =
    reqBody && reqBody.byteLength > 0 && method !== "GET" && method !== "HEAD"
      ? reqBody
      : undefined;

  try {
    const upstream = await fetch(targetUrl.href, {
      method,
      headers: outHeaders,
      body: sendBody,
      redirect: "manual",
    });

    const setCookies: string[] =
      typeof (upstream.headers as any).getSetCookie === "function"
        ? (upstream.headers as any).getSetCookie()
        : [];

    const respHeaders: [string, string][] = [];
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower === "set-cookie" ||
        lower === "content-encoding" ||
        lower === "content-length" ||
        lower === "transfer-encoding"
      ) {
        return;
      }
      respHeaders.push([key, val]);
    });

    const metaJson = JSON.stringify({
      status: upstream.status,
      statusText: upstream.statusText || "",
      headers: respHeaders,
      setCookies,
    });
    const encodedRespMeta = base64UrlEncodeBytes(encoder.encode(metaJson));
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "x-silas-meta": encodedRespMeta,
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "x-silas-meta",
      "cross-origin-resource-policy": "cross-origin",
    });
    // Stream the body through (video/audio segments, large downloads) instead of buffering it.
    if (!upstream.body) {
      res.end();
    } else {
      const src = Readable.fromWeb(upstream.body as any);
      res.on("close", () => src.destroy());
      src.on("error", () => res.destroy());
      src.pipe(res);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const errMeta = base64UrlEncodeBytes(
      encoder.encode(
        JSON.stringify({
          status: 502,
          statusText: "Bad Gateway",
          headers: [["content-type", "text/plain; charset=utf-8"]],
          setCookies: [],
        })
      )
    );
    const body = Buffer.from(`Upstream fetch failed: ${msg}`, "utf-8");
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(body.byteLength),
      "x-silas-meta": errMeta,
      "access-control-expose-headers": "x-silas-meta",
    });
    res.end(body);
  }
}

function handleWebSocketTunnel(
  clientWs: WebSocket,
  encodedHandshake: string,
  allowTarget?: (url: URL) => boolean
): void {
  let hs: WsHandshakeEnvelope;
  try {
    const bytes = base64UrlDecodeBytes(encodedHandshake);
    if (!bytes) throw new Error("Empty handshake");
    hs = JSON.parse(decoder.decode(bytes)) as WsHandshakeEnvelope;
  } catch (err) {
    clientWs.send(
      JSON.stringify({
        __silas_ws: "error",
        message: "Malformed tunnel handshake",
      })
    );
    clientWs.close(1002, "Invalid handshake");
    return;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(hs.url);
    if (!["ws:", "wss:"].includes(targetUrl.protocol)) {
      throw new Error("Invalid WebSocket protocol");
    }
  } catch {
    clientWs.close(1002, "Invalid target WebSocket URL");
    return;
  }

  if (allowTarget && !allowTarget(targetUrl)) {
    clientWs.close(1008, "Target blocked");
    return;
  }

  const wsHeaders: Record<string, string> = {};
  for (const [k, v] of hs.headers || []) {
    const lower = k.toLowerCase();
    if (
      lower === "host" ||
      lower === "upgrade" ||
      lower === "connection" ||
      lower.startsWith("sec-websocket-")
    ) {
      continue;
    }
    wsHeaders[k] = v;
  }

  const upstreamWs = new WebSocket(targetUrl.href, hs.protocols || [], {
    headers: wsHeaders,
  });

  const pendingFromClient: { data: Buffer | string; isBinary: boolean }[] = [];

  clientWs.on("message", (data, isBinary) => {
    const payload = isBinary
      ? Buffer.isBuffer(data)
        ? data
        : Buffer.from(data as ArrayBuffer)
      : data.toString();

    if (upstreamWs.readyState === WebSocket.OPEN) {
      upstreamWs.send(payload, { binary: isBinary });
    } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
      pendingFromClient.push({ data: payload, isBinary });
    }
  });

  upstreamWs.on("open", () => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(
        JSON.stringify({
          __silas_ws: "open",
          protocol: upstreamWs.protocol || "",
        })
      );
      while (pendingFromClient.length > 0) {
        const item = pendingFromClient.shift()!;
        upstreamWs.send(item.data, { binary: item.isBinary });
      }
    }
  });

  upstreamWs.on("message", (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      if (isBinary) {
        clientWs.send(data, { binary: true });
      } else {
        clientWs.send(data.toString(), { binary: false });
      }
    }
  });

  upstreamWs.on("error", (err) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(
        JSON.stringify({
          __silas_ws: "error",
          message: err.message,
        })
      );
      clientWs.close(1011, "Upstream socket error");
    }
  });

  upstreamWs.on("close", (code, reasonBuf) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      const safeCode =
        code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
          ? code
          : 1000;
      clientWs.close(safeCode, reasonBuf.toString());
    }
  });

  clientWs.on("close", (code, reasonBuf) => {
    if (
      upstreamWs.readyState === WebSocket.OPEN ||
      upstreamWs.readyState === WebSocket.CONNECTING
    ) {
      const safeCode =
        code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
          ? code
          : 1000;
      try {
        upstreamWs.close(safeCode, reasonBuf.toString());
      } catch {
        upstreamWs.terminate();
      }
    }
  });

  clientWs.on("error", () => {
    upstreamWs.terminate();
  });
}
