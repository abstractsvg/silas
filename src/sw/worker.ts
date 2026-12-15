/// <reference lib="webworker" />

import { decodeSilasRoute } from "../shared/codec.js";
import {
  resolveConfig,
  SilasConfig,
  SilasResourceCtx,
} from "../shared/config.js";
import { SilasCookieVault } from "../shared/cookies.js";
import { Native } from "../shared/natives.js";
import {
  executeSilasPipeline,
  PipelineRequestInput,
} from "../shared/pipeline.js";
import { RelayTransport } from "../transport/relay-transport.js";
import { SilasWasmEngine } from "../wasm/bridge.js";

declare const self: ServiceWorkerGlobalScope;

interface ConnectedController {
  id: string;
  port: MessagePort;
  lastSeen: number;
}

interface PendingRpc {
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

let activeConfig: SilasConfig = resolveConfig();
const controllers = new Map<string, ConnectedController>();
const pendingRpcs = new Map<string, PendingRpc>();
let rpcSeq = 0;

// Autonomous fallback state when a proxied URL is opened in a standalone tab without a host Controller
let autonomousWasmPromise: Promise<SilasWasmEngine> | null = null;
const autonomousCookies = new SilasCookieVault();
let autonomousTransport = new RelayTransport({
  relayEndpoint: activeConfig.relayEndpoint,
  wsTunnelEndpoint: activeConfig.wsTunnelEndpoint,
});

self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "__silas_sw_connect__" && event.ports[0]) {
    const port = event.ports[0];
    const ctrlId = String(data.controllerId || `ctrl_${Date.now()}`);
    if (data.config) {
      applySwConfig(data.config);
    }

    controllers.set(ctrlId, {
      id: ctrlId,
      port,
      lastSeen: Date.now(),
    });

    port.onmessage = (portEv) => {
      const msg = portEv.data;
      if (!msg || typeof msg !== "object") return;

      const entry = controllers.get(ctrlId);
      if (entry) entry.lastSeen = Date.now();

      if (msg.type === "ping") {
        port.postMessage({ type: "pong", ts: Date.now() });
        return;
      }

      if (msg.type === "config" && msg.config) {
        applySwConfig(msg.config);
        return;
      }

      if (msg.type === "rpc_response" && msg.id) {
        const pending = pendingRpcs.get(msg.id);
        if (!pending) return;
        pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);

        if (msg.error) {
          pending.reject(new Error(String(msg.error)));
          return;
        }

        const status = Number(msg.status) || 200;
        const bodyAllowed = status !== 204 && status !== 205 && status !== 304;
        const response = new Native.Response(
          bodyAllowed ? msg.body : null,
          {
            status,
            statusText: msg.statusText || "",
            headers: msg.headers || [],
          }
        );
        pending.resolve(response);
      }
    };

    port.start();
    port.postMessage({ type: "connected", controllerId: ctrlId });
    return;
  }

  if (data.type === "__silas_sw_config__" && data.config) {
    applySwConfig(data.config);
  }
});

function applySwConfig(partial: Partial<SilasConfig>): void {
  activeConfig = resolveConfig(partial);
  autonomousTransport = new RelayTransport({
    relayEndpoint: activeConfig.relayEndpoint,
    wsTunnelEndpoint: activeConfig.wsTunnelEndpoint,
  });
}

self.addEventListener("fetch", (event: FetchEvent) => {
  const req = event.request;
  let reqUrl: URL;
  try {
    reqUrl = new Native.URL(req.url);
  } catch {
    return;
  }

  // Only intercept requests targeting our own Service Worker origin
  if (reqUrl.origin !== self.location.origin) {
    return;
  }

  const prefix = activeConfig.prefix;

  // Never intercept Silas internal static assets, relay endpoint, or WebSocket tunnel
  if (
    reqUrl.pathname.startsWith(`${prefix}assets/`) ||
    reqUrl.pathname === activeConfig.relayEndpoint ||
    reqUrl.pathname === activeConfig.wsTunnelEndpoint
  ) {
    return;
  }

  // 1. Primary Silas route match (`/_silas/<ctx>[~profile]/<encoded>`)
  const isModWorker = reqUrl.searchParams.get("__silas_mod") === "1";
  let cleanHref = req.url;
  if (isModWorker) {
    const copy = new Native.URL(req.url);
    copy.searchParams.delete("__silas_mod");
    cleanHref = copy.href;
  }

  const decoded = decodeSilasRoute(cleanHref, activeConfig);
  if (decoded) {
    event.respondWith(
      handleProxiedFetch(event, {
        targetUrl: decoded.targetUrl,
        ctx: decoded.ctx,
        profileId: decoded.profileId,
        isModuleWorker: isModWorker,
      })
    );
    return;
  }

  // 2. Referer / Client-Origin Fallback Routing:
  // Catches dynamically constructed root-relative requests (`/api/v1/items`, `/favicon.ico`) emitted by a proxied page!
  if (req.referrer) {
    const refDecoded = decodeSilasRoute(req.referrer, activeConfig);
    if (refDecoded) {
      try {
        const refOrigin = new Native.URL(refDecoded.targetUrl).origin;
        const resolvedFallback = new Native.URL(
          reqUrl.pathname + reqUrl.search,
          refOrigin
        ).href;
        const inferredCtx = inferCtxFromDestination(req.destination);
        event.respondWith(
          handleProxiedFetch(event, {
            targetUrl: resolvedFallback,
            ctx: inferredCtx,
            profileId: refDecoded.profileId,
            isModuleWorker: false,
          })
        );
        return;
      } catch {
        // Ignore invalid referrer fallback
      }
    }
  }
});

function inferCtxFromDestination(dest: RequestDestination): SilasResourceCtx {
  switch (dest) {
    case "document":
    case "iframe":
    case "frame":
      return "doc";
    case "script":
      return "js";
    case "style":
      return "css";
    case "worker":
    case "sharedworker":
      return "wk";
    default:
      return "raw";
  }
}

async function handleProxiedFetch(
  event: FetchEvent,
  route: {
    targetUrl: string;
    ctx: SilasResourceCtx;
    profileId: string;
    isModuleWorker: boolean;
  }
): Promise<Response> {
  const req = event.request;
  const headers: [string, string][] = [];
  req.headers.forEach((v, k) => {
    headers.push([k, v]);
  });

  let initiatorUrl: string | undefined;
  if (req.referrer) {
    const refDecoded = decodeSilasRoute(req.referrer, activeConfig);
    initiatorUrl = refDecoded ? refDecoded.targetUrl : undefined;
  }
  if (!initiatorUrl && event.clientId) {
    try {
      const client = await self.clients.get(event.clientId);
      if (client?.url) {
        const clientDecoded = decodeSilasRoute(client.url, activeConfig);
        if (clientDecoded) initiatorUrl = clientDecoded.targetUrl;
      }
    } catch {
      // Ignore client lookup error
    }
  }

  const method = req.method || "GET";
  const body =
    method !== "GET" && method !== "HEAD" ? await req.arrayBuffer() : null;

  const pipelineInput: PipelineRequestInput = {
    targetUrl: route.targetUrl,
    initiatorUrl,
    method,
    headers,
    body,
    ctx: route.ctx,
    profileId: route.profileId,
    viewportId: event.clientId || "",
    isModuleWorker: route.isModuleWorker,
  };

  // Prefer live Controller bridge if connected
  const activeCtrl = pickLiveController();
  if (activeCtrl) {
    try {
      return await dispatchViaControllerRpc(activeCtrl, pipelineInput);
    } catch {
      controllers.delete(activeCtrl.id);
      // Seamlessly recover via Autonomous Service Worker execution below!
    }
  }

  return executeAutonomousSwPipeline(pipelineInput);
}

function pickLiveController(): ConnectedController | null {
  let newest: ConnectedController | null = null;
  for (const ctrl of controllers.values()) {
    if (!newest || ctrl.lastSeen > newest.lastSeen) {
      newest = ctrl;
    }
  }
  return newest;
}

function dispatchViaControllerRpc(
  ctrl: ConnectedController,
  input: PipelineRequestInput
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const id = `sw_rpc_${++rpcSeq}_${Date.now()}`;
    const timer = setTimeout(() => {
      pendingRpcs.delete(id);
      reject(new Error("Controller RPC timed out"));
    }, 25000);

    pendingRpcs.set(id, { resolve, reject, timer });

    const transfer: Transferable[] = [];
    let bodyCopy: ArrayBuffer | null = null;
    if (input.body && input.body.byteLength > 0) {
      // Clone buffer so fallback can still use `input.body` if RPC fails
      bodyCopy = input.body.slice(0);
      transfer.push(bodyCopy);
    }

    ctrl.port.postMessage(
      {
        type: "rpc_request",
        id,
        payload: {
          ...input,
          body: bodyCopy,
        },
      },
      transfer
    );
  });
}

async function executeAutonomousSwPipeline(
  input: PipelineRequestInput
): Promise<Response> {
  try {
    if (!autonomousWasmPromise) {
      autonomousWasmPromise = SilasWasmEngine.loadFromUrl(
        activeConfig.assets.wasm
      );
    }
    const wasm = await autonomousWasmPromise;
    const out = await executeSilasPipeline(input, {
      cfg: activeConfig,
      wasm,
      transport: autonomousTransport,
      cookies: autonomousCookies,
    });
    const bodyAllowed =
      out.status !== 204 && out.status !== 205 && out.status !== 304;
    return new Native.Response(bodyAllowed ? out.body : null, {
      status: out.status,
      statusText: out.statusText,
      headers: out.headers,
    });
  } catch (err) {
    autonomousWasmPromise = null;
    const msg = err instanceof Error ? err.message : String(err);
    return new Native.Response(`Silas Gateway Error: ${msg}`, {
      status: 502,
      headers: [["content-type", "text/plain; charset=utf-8"]],
    });
  }
}
