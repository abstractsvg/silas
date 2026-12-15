export interface SilasOutboundRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body?: ArrayBuffer | Uint8Array | string | null;
  signal?: AbortSignal;
}

export interface SilasInboundResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  setCookies: string[];
  body: ArrayBuffer;
}

export interface SilasWebSocketCallbacks {
  onOpen: (selectedProtocol: string) => void;
  onMessage: (data: string | ArrayBuffer) => void;
  onClose: (code: number, reason: string) => void;
  onError: (message: string) => void;
}

export interface SilasWebSocketChannel {
  send: (data: string | ArrayBuffer | ArrayBufferView) => void;
  close: (code?: number, reason?: string) => void;
}

export interface SilasTransport {
  readonly name: string;
  readonly ready: boolean;
  init(): Promise<void>;
  request(req: SilasOutboundRequest): Promise<SilasInboundResponse>;
  connectWebSocket(
    targetUrl: string,
    protocols: string[],
    requestHeaders: [string, string][],
    callbacks: SilasWebSocketCallbacks
  ): SilasWebSocketChannel;
}
