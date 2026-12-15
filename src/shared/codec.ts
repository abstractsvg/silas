import {
  normalizePrefix,
  SilasCodecKind,
  SilasConfig,
  SilasResourceCtx,
} from "./config.js";
import { Native } from "./natives.js";

const encoder = new Native.TextEncoder();
const decoder = new Native.TextDecoder();

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export interface DecodedSilasRoute {
  ctx: SilasResourceCtx;
  profileId: string;
  targetUrl: string;
}

export function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i + 3 <= bytes.length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64_CHARS[(n >> 18) & 63] +
      B64_CHARS[(n >> 12) & 63] +
      B64_CHARS[(n >> 6) & 63] +
      B64_CHARS[n & 63];
    i += 3;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63];
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      B64_CHARS[(n >> 18) & 63] +
      B64_CHARS[(n >> 12) & 63] +
      B64_CHARS[(n >> 6) & 63];
  }
  return out;
}

function b64Val(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97 + 26;
  if (code >= 48 && code <= 57) return code - 48 + 52;
  if (code === 45 || code === 43) return 62;
  if (code === 95 || code === 47) return 63;
  return -1;
}

export function base64UrlDecodeBytes(str: string): Uint8Array | null {
  const clean = str.replace(/=+$/, "");
  const len = clean.length;
  if (len % 4 === 1) return null;
  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let i = 0;
  let o = 0;
  while (i + 4 <= len) {
    const a = b64Val(clean.charCodeAt(i));
    const b = b64Val(clean.charCodeAt(i + 1));
    const c = b64Val(clean.charCodeAt(i + 2));
    const d = b64Val(clean.charCodeAt(i + 3));
    if ((a | b | c | d) < 0) return null;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
    out[o++] = n & 0xff;
    i += 4;
  }
  const rem = len - i;
  if (rem === 2) {
    const a = b64Val(clean.charCodeAt(i));
    const b = b64Val(clean.charCodeAt(i + 1));
    if ((a | b) < 0) return null;
    const n = (a << 18) | (b << 12);
    out[o++] = (n >> 16) & 0xff;
  } else if (rem === 3) {
    const a = b64Val(clean.charCodeAt(i));
    const b = b64Val(clean.charCodeAt(i + 1));
    const c = b64Val(clean.charCodeAt(i + 2));
    if ((a | b | c) < 0) return null;
    const n = (a << 18) | (b << 12) | (c << 6);
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
  }
  return out;
}

function xorTransform(data: Uint8Array, keyStr: string): Uint8Array {
  const key = encoder.encode(keyStr || "silas-v1-stream");
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i] ^ key[i % key.length] ^ ((i * 17) & 0xff);
  }
  return out;
}

export function encodePayload(
  targetUrl: string,
  codec: SilasCodecKind,
  cipherKey = "silas-v1-stream"
): string {
  if (codec === "plain") {
    return encodeURIComponent(targetUrl);
  }
  const bytes = encoder.encode(targetUrl);
  if (codec === "streamxor") {
    return base64UrlEncodeBytes(xorTransform(bytes, cipherKey));
  }
  return base64UrlEncodeBytes(bytes);
}

export function decodePayload(
  encoded: string,
  codec: SilasCodecKind,
  cipherKey = "silas-v1-stream"
): string | null {
  try {
    if (codec === "plain") {
      return decodeURIComponent(encoded);
    }
    const bytes = base64UrlDecodeBytes(encoded);
    if (!bytes) return null;
    if (codec === "streamxor") {
      return decoder.decode(xorTransform(bytes, cipherKey));
    }
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function isPassthroughUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("data:") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tel:") ||
    lower.startsWith("sms:") ||
    lower.startsWith("about:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("javascript:") ||
    lower.startsWith("urn:")
  );
}

export function sanitizeProfileSegment(profileId?: string): string {
  if (!profileId || profileId === "default") return "default";
  const cleaned = profileId.replace(/[^A-Za-z0-9_-]/g, "");
  return cleaned || "default";
}

export function encodeSilasRoute(
  rawUrl: string,
  baseUrl: string,
  ctx: SilasResourceCtx,
  cfg: Pick<SilasConfig, "prefix" | "codec" | "cipherKey">,
  profileId = "default"
): string {
  const trimmed = rawUrl.trim();
  if (isPassthroughUrl(trimmed)) return rawUrl;

  const prefix = normalizePrefix(cfg.prefix);
  if (trimmed.startsWith(prefix)) return trimmed;

  try {
    const maybeAlready = new Native.URL(trimmed);
    if (maybeAlready.pathname.startsWith(prefix)) {
      return trimmed;
    }
  } catch {
    // Relative URL; resolve against baseUrl below
  }

  let resolved: URL;
  try {
    resolved = baseUrl ? new Native.URL(trimmed, baseUrl) : new Native.URL(trimmed);
  } catch {
    return rawUrl;
  }

  if (!["http:", "https:", "ws:", "wss:"].includes(resolved.protocol)) {
    return rawUrl;
  }

  const hash = resolved.hash;
  resolved.hash = "";

  const encoded = encodePayload(resolved.href, cfg.codec, cfg.cipherKey);
  const safeProfile = sanitizeProfileSegment(profileId);
  const seg = safeProfile === "default" ? ctx : `${ctx}~${safeProfile}`;
  return `${prefix}${seg}/${encoded}${hash}`;
}

const VALID_CTX = new Native.Set<string>(["doc", "js", "mod", "css", "wk", "raw"]);

export function decodeSilasRoute(
  routeOrUrl: string,
  cfg: Pick<SilasConfig, "prefix" | "codec" | "cipherKey">
): DecodedSilasRoute | null {
  const prefix = normalizePrefix(cfg.prefix);
  let input = routeOrUrl.trim();
  let outerHash = "";

  const hashIdx = input.indexOf("#");
  if (hashIdx !== -1) {
    outerHash = input.slice(hashIdx);
    input = input.slice(0, hashIdx);
  }

  let rest: string;
  if (input.startsWith(prefix)) {
    rest = input.slice(prefix.length);
  } else {
    try {
      const parsed = new Native.URL(input);
      const fullPath = parsed.pathname + parsed.search;
      if (!fullPath.startsWith(prefix)) return null;
      rest = fullPath.slice(prefix.length);
    } catch {
      return null;
    }
  }

  if (rest.startsWith("assets/") || rest.startsWith("relay") || rest.startsWith("tunnel")) {
    return null;
  }

  const slashIdx = rest.indexOf("/");
  if (slashIdx === -1) return null;

  const seg = rest.slice(0, slashIdx);
  const remainder = rest.slice(slashIdx + 1);

  const tildeIdx = seg.indexOf("~");
  const ctxTag = tildeIdx === -1 ? seg : seg.slice(0, tildeIdx);
  const profileId = tildeIdx === -1 ? "default" : seg.slice(tildeIdx + 1) || "default";

  if (!VALID_CTX.has(ctxTag)) return null;

  const qIdx = remainder.indexOf("?");
  const encodedPart = qIdx === -1 ? remainder : remainder.slice(0, qIdx);
  const extraQuery = qIdx === -1 ? "" : remainder.slice(qIdx + 1);

  let decoded = decodePayload(encodedPart, cfg.codec, cfg.cipherKey);
  if (!decoded) return null;

  if (extraQuery) {
    try {
      const u = new Native.URL(decoded);
      u.search = extraQuery;
      decoded = u.href;
    } catch {
      // Keep decoded as-is
    }
  }

  if (outerHash && !decoded.includes("#")) {
    decoded += outerHash;
  }

  return {
    ctx: ctxTag as SilasResourceCtx,
    profileId,
    targetUrl: decoded,
  };
}
