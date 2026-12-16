export type SilasCodecKind = "plain" | "base64url" | "streamxor";

export type SilasResourceCtx = "doc" | "js" | "mod" | "css" | "wk" | "raw";

export interface SilasShieldConfig {
  enabled: boolean;
  /** Data saver: replace images with a 1x1 pixel and drop audio/video fetches */
  liteMode?: boolean;
  /** Hostname suffixes or exact domains blocked before transport execution */
  blockedDomains: string[];
  /** URL substring or regex patterns blocked */
  blockedPatterns: string[];
  /** Custom outbound HTTP headers injected into proxied requests */
  customHeaders: Record<string, string>;
}

export interface SilasSiteRule {
  /** Override User-Agent for specific domains */
  userAgent?: string;
  /** Inject site-specific headers */
  headers?: Record<string, string>;
  /** Disable script rewriting for known static binary/wasm JS blobs if needed */
  bypassJsRewrite?: boolean;
  /** Force COEP/CORP compatibility headers for WASM threads (Chess.com, GeForce NOW) */
  forceCrossOriginIsolation?: boolean;
}

export interface SilasTelemetryEvent {
  id: string;
  timestamp: number;
  viewportId: string;
  profileId: string;
  method: string;
  targetUrl: string;
  resourceCtx: SilasResourceCtx;
  status: number;
  rewriteMicros: number;
  totalMs: number;
  bytes: number;
  blocked: boolean;
  /** Set when the request belongs to a captcha / human-verification provider */
  captchaProvider?: string;
}

export interface SilasConfig {
  prefix: string;
  runtimeGlobal: string;
  assets: {
    wasm: string;
    runtime: string;
    sw: string;
  };
  relayEndpoint: string;
  wsTunnelEndpoint: string;
  codec: SilasCodecKind;
  cipherKey: string;
  defaultProfile: string;
  shield: SilasShieldConfig;
  siteRules: Record<string, SilasSiteRule>;
}

export const DEFAULT_SILAS_CONFIG: SilasConfig = {
  prefix: "/_silas/",
  runtimeGlobal: "__silas$",
  assets: {
    wasm: "/_silas/assets/silas.wasm",
    runtime: "/_silas/assets/silas.runtime.js",
    sw: "/_silas/assets/silas.sw.js",
  },
  relayEndpoint: "/_silas/relay",
  wsTunnelEndpoint: "/_silas/tunnel",
  codec: "base64url",
  cipherKey: "silas-v1-stream",
  defaultProfile: "default",
  shield: {
    enabled: false,
    blockedDomains: [
      "doubleclick.net",
      "googlesyndication.com",
      "adservice.google.com",
      "pagead2.googlesyndication.com",
    ],
    blockedPatterns: [],
    customHeaders: {},
  },
  siteRules: {
    "chess.com": {
      forceCrossOriginIsolation: true,
    },
    "geforcenow.com": {
      forceCrossOriginIsolation: true,
    },
    "nvidiagrid.net": {
      forceCrossOriginIsolation: true,
    },
  },
};

export function resolveConfig(partial?: Partial<SilasConfig>): SilasConfig {
  const prefix = normalizePrefix(partial?.prefix ?? DEFAULT_SILAS_CONFIG.prefix);
  return {
    ...DEFAULT_SILAS_CONFIG,
    ...partial,
    prefix,
    assets: {
      wasm: partial?.assets?.wasm ?? `${prefix}assets/silas.wasm`,
      runtime: partial?.assets?.runtime ?? `${prefix}assets/silas.runtime.js`,
      sw: partial?.assets?.sw ?? `${prefix}assets/silas.sw.js`,
    },
    relayEndpoint: partial?.relayEndpoint ?? `${prefix}relay`,
    wsTunnelEndpoint: partial?.wsTunnelEndpoint ?? `${prefix}tunnel`,
    shield: {
      ...DEFAULT_SILAS_CONFIG.shield,
      ...(partial?.shield ?? {}),
    },
    siteRules: {
      ...DEFAULT_SILAS_CONFIG.siteRules,
      ...(partial?.siteRules ?? {}),
    },
  };
}

export function normalizePrefix(raw: string): string {
  let p = raw.trim() || "/_silas/";
  if (!p.startsWith("/")) p = "/" + p;
  if (!p.endsWith("/")) p = p + "/";
  return p;
}
