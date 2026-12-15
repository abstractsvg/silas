import { base64UrlDecodeBytes, base64UrlEncodeBytes } from "../shared/codec.js";
import { Native } from "../shared/natives.js";
import {
  SilasInboundResponse,
  SilasOutboundRequest,
  SilasTransport,
  SilasWebSocketCallbacks,
  SilasWebSocketChannel,
} from "./types.js";

const encoder = new Native.TextEncoder();
const decoder = new Native.TextDecoder();

export interface RelayTransportOptions {
  relayEndpoint?: string;
  wsTunnelEndpoint?: string;
}

interface RelayResponseMeta {
  status: number;
  statusText: string;
  headers: [string, string][];
  setCookies: string[];
}

/**
 * Built-in HTTP & WebSocket Relay Transport.
 * Encapsulates forbidden browser headers (`Origin`, `Referer`, `Cookie`, `Sec-Fetch-*`)
 * and preserves raw `Set-Cookie` arrays + manual `3xx` redirects across `X-Silas-Meta`
 * while transferring response bodies as raw binary bytes.
 */
export class RelayTransport implements SilasTransport {
  public readonly name = "silas-relay";
  public ready = true;
  private readonly relayEndpoint: string;
  private readonly wsTunnelEndpoint: string;

  public constructor(opts?: RelayTransportOptions) {
    this.relayEndpoint = opts?.relayEndpoint ?? "/_silas/relay";
    this.wsTunnelEndpoint = opts?.wsTunnelEndpoint ?? "/_silas/tunnel";
  }

  public async init(): Promise<void> {
    this.ready = true;
  }

  public async request(req: SilasOutboundRequest): Promise<SilasInboundResponse> {
    if (!Native.Fetch) {
      throw new Error("Global fetch is unavailable in RelayTransport");
    }

    const reqMetaJson = Native.jsonStringify({
      url: req.url,
      method: req.method,
      headers: req.headers,
    });
    const encodedMeta = base64UrlEncodeBytes(encoder.encode(reqMetaJson));

    const methodUpper = req.method.toUpperCase();
    const hasBody =
      req.body !== undefined &&
      req.body !== null &&
      methodUpper !== "GET" &&
      methodUpper !== "HEAD";

    const res = await Native.Fetch(this.relayEndpoint, {
      method: "POST",
      headers: {
        "x-silas-request": encodedMeta,
        "content-type": "application/octet-stream",
      },
      body: hasBody ? (req.body as BodyInit) : undefined,
      signal: req.signal,
    });

    const rawBody = await res.arrayBuffer();
    const metaHeader = res.headers.get("x-silas-meta");

    if (metaHeader) {
      const metaBytes = base64UrlDecodeBytes(metaHeader);
      if (metaBytes) {
        const parsed = Native.jsonParse(decoder.decode(metaBytes)) as RelayResponseMeta;
        return {
          status: parsed.status,
          statusText: parsed.statusText || "",
          headers: parsed.headers || [],
          setCookies: parsed.setCookies || [],
          body: rawBody,
        };
      }
    }

    const fallbackHeaders: [string, string][] = [];
    res.headers.forEach((v, k) => {
      fallbackHeaders.push([k, v]);
    });

    return {
      status: res.status,
      statusText: res.statusText,
      headers: fallbackHeaders,
      setCookies: [],
      body: rawBody,
    };
  }

  public connectWebSocket(
    targetUrl: string,
    protocols: string[],
    requestHeaders: [string, string][],
    callbacks: SilasWebSocketCallbacks
  ): SilasWebSocketChannel {
    const WS = Native.WebSocket;
    if (!WS) {
      throw new Error("Global WebSocket is unavailable in RelayTransport");
    }

    const loc = globalThis.location;
    const wsScheme = loc.protocol === "https:" ? "wss:" : "ws:";
    const baseTunnel = this.wsTunnelEndpoint.startsWith("ws")
      ? this.wsTunnelEndpoint
      : `${wsScheme}//${loc.host}${this.wsTunnelEndpoint}`;

    const handshakePayload = base64UrlEncodeBytes(
      encoder.encode(
        Native.jsonStringify({
          url: targetUrl,
          protocols,
          headers: requestHeaders,
        })
      )
    );

    const tunnelUrl = `${baseTunnel}?hs=${handshakePayload}`;
    const socket = new WS(tunnelUrl);
    socket.binaryType = "arraybuffer";

    const sendQueue: (string | ArrayBuffer | ArrayBufferView)[] = [];
    let upstreamOpened = false;

    socket.onopen = () => {
      // Wait for initial `{"__silas_ws":"open","protocol":"..."}` frame from relay,
      // or flush once upstream confirms connection.
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (!upstreamOpened && typeof ev.data === "string" && ev.data.startsWith('{"__silas_ws":')) {
        try {
          const ctrl = Native.jsonParse(ev.data);
          if (ctrl.__silas_ws === "open") {
            upstreamOpened = true;
            callbacks.onOpen(ctrl.protocol || "");
            while (sendQueue.length > 0) {
              const item = sendQueue.shift()!;
              socket.send(item);
            }
            return;
          }
          if (ctrl.__silas_ws === "error") {
            callbacks.onError(ctrl.message || "Upstream WebSocket failed");
            return;
          }
        } catch {
          // Fall through as normal message
        }
      }
      if (!upstreamOpened) {
        upstreamOpened = true;
        callbacks.onOpen("");
      }
      callbacks.onMessage(ev.data);
    };

    socket.onerror = () => {
      callbacks.onError("WebSocket tunnel error");
    };

    socket.onclose = (ev: CloseEvent) => {
      callbacks.onClose(ev.code || 1000, ev.reason || "");
    };

    return {
      send(data) {
        if (upstreamOpened && socket.readyState === WS.OPEN) {
          socket.send(data);
        } else if (socket.readyState === WS.CONNECTING || socket.readyState === WS.OPEN) {
          sendQueue.push(data);
        }
      },
      close(code?: number, reason?: string) {
        try {
          socket.close(code ?? 1000, reason ?? "");
        } catch {
          socket.close();
        }
      },
    };
  }
}
