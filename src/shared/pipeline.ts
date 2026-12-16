import { detectCaptchaProvider } from "./captcha.js";
import {
  SilasConfig,
  SilasResourceCtx,
  SilasTelemetryEvent,
} from "./config.js";
import { SilasCookieVault } from "./cookies.js";
import {
  buildOutboundRequestHeaders,
  isBlockedByShield,
  matchSiteRule,
  sanitizeInboundResponseHeaders,
} from "./headers.js";
import { Native } from "./natives.js";
import { SilasTransport } from "../transport/types.js";
import { SilasWasmEngine } from "../wasm/bridge.js";

const encoder = new Native.TextEncoder();
const decoder = new Native.TextDecoder();

export interface PipelineRequestInput {
  targetUrl: string;
  initiatorUrl?: string;
  method: string;
  headers: [string, string][];
  body?: ArrayBuffer | null;
  ctx: SilasResourceCtx;
  profileId: string;
  viewportId: string;
  isModuleWorker?: boolean;
}

export interface PipelineResponseOutput {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer;
  telemetry: SilasTelemetryEvent;
}

let seqCounter = 0;

export async function executeSilasPipeline(
  req: PipelineRequestInput,
  deps: {
    cfg: SilasConfig;
    wasm: SilasWasmEngine;
    transport: SilasTransport;
    cookies: SilasCookieVault;
  }
): Promise<PipelineResponseOutput> {
  const startedAt = performance.now();
  const eventId = `req_${++seqCounter}_${Date.now().toString(36)}`;

  // 1. Privacy Shield firewall check
  if (isBlockedByShield(req.targetUrl, deps.cfg)) {
    const empty = new ArrayBuffer(0);
    return {
      status: 204,
      statusText: "Blocked by Silas Shield",
      headers: [
        ["x-silas-shield", "blocked"],
        ["access-control-allow-origin", "*"],
      ],
      body: empty,
      telemetry: {
        id: eventId,
        timestamp: Date.now(),
        viewportId: req.viewportId,
        profileId: req.profileId,
        method: req.method,
        targetUrl: req.targetUrl,
        resourceCtx: req.ctx,
        status: 204,
        rewriteMicros: 0,
        totalMs: Math.round(performance.now() - startedAt),
        bytes: 0,
        blocked: true,
      },
    };
  }

  // 1b. Lite mode (data saver): never hit the network for pictures or media
  const captcha = detectCaptchaProvider(req.targetUrl);
  if (deps.cfg.shield.liteMode && !captcha) {
    const dest = (findHeader(req.headers, "sec-fetch-dest") || "").toLowerCase();
    if (dest === "image" || dest === "video" || dest === "audio") {
      const px = dest === "image";
      const gif = Uint8Array.from(
        atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
        (c) => c.charCodeAt(0)
      ).buffer;
      return {
        status: px ? 200 : 204,
        statusText: "Lite",
        headers: [
          ["content-type", px ? "image/gif" : "application/octet-stream"],
          ["x-silas-lite", "1"],
          ["access-control-allow-origin", "*"],
        ],
        body: px ? gif : new ArrayBuffer(0),
        telemetry: {
          id: eventId,
          timestamp: Date.now(),
          viewportId: req.viewportId,
          profileId: req.profileId,
          method: req.method,
          targetUrl: req.targetUrl,
          resourceCtx: req.ctx,
          status: px ? 200 : 204,
          rewriteMicros: 0,
          totalMs: 0,
          bytes: 0,
          blocked: true,
        },
      };
    }
  }

  // 2. Synthesize outbound headers (Origin, Referer, Sec-Fetch-Site, Profile CookieVault)
  const outboundHeaders = buildOutboundRequestHeaders({
    targetUrl: req.targetUrl,
    initiatorUrl: req.initiatorUrl,
    method: req.method,
    ctx: req.ctx,
    profileId: req.profileId,
    incomingHeaders: req.headers,
    cookies: deps.cookies,
    cfg: deps.cfg,
  });

  // 3. Execute request through active SilasTransport
  const upstream = await deps.transport.request({
    url: req.targetUrl,
    method: req.method,
    headers: outboundHeaders,
    body: req.body,
  });

  const rawContentType = findHeader(upstream.headers, "content-type") || "";
  const lowerCt = rawContentType.toLowerCase();

  // Do not rewrite 3xx redirect bodies, 204/304 empty statuses, or 206 partial byte-range media slices
  const isRedirectOrEmpty =
    (upstream.status >= 300 && upstream.status < 400) ||
    upstream.status === 204 ||
    upstream.status === 304 ||
    upstream.status === 206 ||
    upstream.body.byteLength === 0;

  let finalBody = upstream.body;
  let rewriteMicros = 0;
  let overrideContentType: string | undefined;

  if (!isRedirectOrEmpty) {
    deps.wasm.configure(deps.cfg, {
      profileId: req.profileId,
      viewportId: req.viewportId,
      injectBootstrap: true,
    });

    const host = safeHostname(req.targetUrl);
    const siteRule = matchSiteRule(host, deps.cfg.siteRules);

    if (
      req.ctx === "wk" ||
      (lowerCt.includes("javascript") &&
        findHeader(req.headers, "sec-fetch-dest") === "worker")
    ) {
      const srcText = decoder.decode(upstream.body);
      const isMod = Boolean(req.isModuleWorker);
      const res = deps.wasm.rewriteJs(srcText, req.targetUrl, req.targetUrl, isMod);
      rewriteMicros = res.durationMicros;
      const boot = buildWorkerPreamble(req.targetUrl, req.profileId, req.viewportId, isMod, deps.cfg);
      finalBody = encoder.encode(boot + res.output).buffer as ArrayBuffer;
      overrideContentType = "application/javascript; charset=utf-8";
    } else if (
      req.ctx === "doc" &&
      (lowerCt.includes("text/html") ||
        lowerCt.includes("application/xhtml+xml") ||
        (!lowerCt && looksLikeHtml(upstream.body)))
    ) {
      const htmlText = decoder.decode(upstream.body);
      const res = deps.wasm.rewriteHtml(htmlText, req.targetUrl, true);
      rewriteMicros = res.durationMicros;
      finalBody = encoder.encode(res.output).buffer as ArrayBuffer;
      overrideContentType = rawContentType || "text/html; charset=utf-8";
    } else if (
      req.ctx === "css" ||
      lowerCt.includes("text/css")
    ) {
      const cssText = decoder.decode(upstream.body);
      const res = deps.wasm.rewriteCss(cssText, req.targetUrl);
      rewriteMicros = res.durationMicros;
      finalBody = encoder.encode(res.output).buffer as ArrayBuffer;
      overrideContentType = rawContentType || "text/css; charset=utf-8";
    } else if (
      !siteRule?.bypassJsRewrite &&
      (req.ctx === "js" ||
        req.ctx === "mod" ||
        lowerCt.includes("javascript") ||
        lowerCt.includes("ecmascript")) &&
      !lowerCt.includes("json") &&
      !lowerCt.includes("wasm")
    ) {
      const jsText = decoder.decode(upstream.body);
      const isMod = req.ctx === "mod";
      const res = deps.wasm.rewriteJs(
        jsText,
        req.initiatorUrl || req.targetUrl,
        req.targetUrl,
        isMod
      );
      rewriteMicros = res.durationMicros;
      finalBody = encoder.encode(res.output).buffer as ArrayBuffer;
      overrideContentType = rawContentType || "application/javascript; charset=utf-8";
    }
  }

  // 4. Sanitize inbound headers, ingest Set-Cookie into CookieVault, rewrite 3xx Location
  const sanitizedHeaders = sanitizeInboundResponseHeaders({
    targetUrl: req.targetUrl,
    status: upstream.status,
    ctx: req.ctx,
    profileId: req.profileId,
    rawHeaders: upstream.headers,
    setCookies: upstream.setCookies,
    cookies: deps.cookies,
    cfg: deps.cfg,
    overrideContentType,
  });

  return {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: sanitizedHeaders,
    body: finalBody,
    telemetry: {
      captchaProvider: captcha?.id,
      id: eventId,
      timestamp: Date.now(),
      viewportId: req.viewportId,
      profileId: req.profileId,
      method: req.method,
      targetUrl: req.targetUrl,
      resourceCtx: req.ctx,
      status: upstream.status,
      rewriteMicros,
      totalMs: Math.round(performance.now() - startedAt),
      bytes: finalBody.byteLength,
      blocked: false,
    },
  };
}

export function buildWorkerPreamble(
  workerUrl: string,
  profileId: string,
  viewportId: string,
  isModule: boolean,
  cfg: SilasConfig
): string {
  const initJson = Native.jsonStringify({
    url: workerUrl,
    base: workerUrl,
    prefix: cfg.prefix,
    global: cfg.runtimeGlobal,
    wasm: cfg.assets.wasm,
    codec: cfg.codec,
    cipherKey: cfg.cipherKey,
    profile: profileId,
    viewport: viewportId,
    isWorker: true,
  });
  if (isModule) {
    return `globalThis.__silas_init=${initJson};import ${Native.jsonStringify(cfg.assets.runtime)};\n`;
  }
  return `self.__silas_init=${initJson};importScripts(${Native.jsonStringify(cfg.assets.runtime)});\n`;
}

function findHeader(headers: [string, string][], lowerName: string): string | undefined {
  for (const [k, v] of headers) {
    if (k.toLowerCase() === lowerName) return v;
  }
  return undefined;
}

function safeHostname(urlStr: string): string {
  try {
    return new Native.URL(urlStr).hostname;
  } catch {
    return "";
  }
}

function looksLikeHtml(buf: ArrayBuffer): boolean {
  const sample = decoder
    .decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 256)))
    .trimStart()
    .toLowerCase();
  return (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<head") ||
    sample.startsWith("<body")
  );
}
