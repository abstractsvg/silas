import { Native } from "../shared/natives.js";
import {
  SilasInboundResponse,
  SilasOutboundRequest,
  SilasTransport,
  SilasWebSocketCallbacks,
  SilasWebSocketChannel,
} from "./types.js";

/**
 * Contract for external pluggable stream/TLS-in-WASM transport clients (e.g. Wisp/libcurl/TLS stacks).
 */
export interface ExternalRawTransportClient {
  ready: boolean;
  init(): Promise<void>;
  request(
    remote: URL,
    method: string,
    body: BodyInit | null,
    headers: Record<string, string> | [string, string][],
    signal?: AbortSignal
  ): Promise<{
    body: ReadableStream<Uint8Array> | ArrayBuffer | Blob | string;
    headers: [string, string][] | Record<string, string | string[]>;
    status: number;
    statusText: string;
  }>;
  connect(
    url: URL,
    protocols: string[],
    requestHeaders: [string, string][],
    onopen: (protocol: string) => void,
    onmessage: (data: Blob | ArrayBuffer | string) => void,
    onclose: (code: number, reason: string) => void,
    onerror: (error: string) => void
  ): [
    send: (data: Blob | ArrayBuffer | string) => void,
    close: (code: number, reason: string) => void
  ];
}

const encoder = new Native.TextEncoder();

/**
 * Wraps any external stream/Wisp-compatible transport client into a `SilasTransport`.
 */
export class ExternalStreamTransport implements SilasTransport {
  public readonly name: string;
  private readonly inner: ExternalRawTransportClient;

  public constructor(inner: ExternalRawTransportClient, name = "external-stream") {
    this.inner = inner;
    this.name = name;
  }

  public get ready(): boolean {
    return this.inner.ready;
  }

  public async init(): Promise<void> {
    if (!this.inner.ready) {
      await this.inner.init();
    }
  }

  public async request(req: SilasOutboundRequest): Promise<SilasInboundResponse> {
    if (!this.inner.ready) {
      await this.inner.init();
    }
    const remote = new Native.URL(req.url);
    const res = await this.inner.request(
      remote,
      req.method,
      (req.body as BodyInit | null) ?? null,
      req.headers,
      req.signal
    );

    const normalizedHeaders: [string, string][] = [];
    const setCookies: string[] = [];

    if (Array.isArray(res.headers)) {
      for (const [k, v] of res.headers) {
        if (k.toLowerCase() === "set-cookie") {
          setCookies.push(v);
        } else {
          normalizedHeaders.push([k, v]);
        }
      }
    } else {
      for (const [k, v] of Native.entries(res.headers)) {
        if (k.toLowerCase() === "set-cookie") {
          if (Array.isArray(v)) setCookies.push(...v);
          else setCookies.push(v);
        } else if (Array.isArray(v)) {
          for (const item of v) normalizedHeaders.push([k, item]);
        } else {
          normalizedHeaders.push([k, v]);
        }
      }
    }

    const bodyBuf = await normalizeToArrayBuffer(res.body);
    return {
      status: res.status,
      statusText: res.statusText,
      headers: normalizedHeaders,
      setCookies,
      body: bodyBuf,
    };
  }

  public connectWebSocket(
    targetUrl: string,
    protocols: string[],
    requestHeaders: [string, string][],
    callbacks: SilasWebSocketCallbacks
  ): SilasWebSocketChannel {
    const [sendFn, closeFn] = this.inner.connect(
      new Native.URL(targetUrl),
      protocols,
      requestHeaders,
      callbacks.onOpen,
      async (data) => {
        if (typeof Blob !== "undefined" && data instanceof Blob) {
          callbacks.onMessage(await data.arrayBuffer());
        } else {
          callbacks.onMessage(data as string | ArrayBuffer);
        }
      },
      callbacks.onClose,
      callbacks.onError
    );

    return {
      send(data) {
        if (ArrayBuffer.isView(data)) {
          const copy = data.buffer.slice(
            data.byteOffset,
            data.byteOffset + data.byteLength
          ) as ArrayBuffer;
          sendFn(copy);
        } else {
          sendFn(data);
        }
      },
      close(code = 1000, reason = "") {
        closeFn(code, reason);
      },
    };
  }
}

async function normalizeToArrayBuffer(
  body: ReadableStream<Uint8Array> | ArrayBuffer | Blob | string
): Promise<ArrayBuffer> {
  if (body instanceof ArrayBuffer) return body;
  if (typeof body === "string") return encoder.encode(body).buffer as ArrayBuffer;
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return body.arrayBuffer();
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged.buffer as ArrayBuffer;
}
