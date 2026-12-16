import { detectCaptchaProvider } from "./captcha.js";
import { encodeSilasRoute } from "./codec.js";
import { SilasConfig, SilasResourceCtx, SilasSiteRule } from "./config.js";
import { SilasCookieVault } from "./cookies.js";
import { Native } from "./natives.js";

const STRIPPED_RESPONSE_HEADERS = new Native.Set<string>([
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "x-webkit-csp",
  "strict-transport-security",
  "clear-site-data",
  "set-cookie",
  "set-cookie2",
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "alt-svc",
]);

const HOP_BY_HOP_REQUEST_HEADERS = new Native.Set<string>([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cookie",
]);

const TWO_PART_TLDS = new Native.Set<string>([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.au",
  "co.jp",
  "co.kr",
  "com.br",
  "co.in",
]);

/**
 * Extracts registrable base domain (e.g. `api.discord.com` -> `discord.com`)
 * so Silas can synthesize realistic `Sec-Fetch-Site` headers (`same-origin`, `same-site`, `cross-site`)
 * across virtualized origins — crucial for Turnstile widgets, OAuth frames, Google, and Discord.
 */
export function getRegistrableDomain(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(lower) || lower.includes(":")) {
    return lower;
  }
  const parts = lower.split(".");
  if (parts.length <= 2) return lower;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (TWO_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

export function computeVirtualSecFetchSite(
  initiatorUrl: string | undefined,
  targetUrl: string
): "none" | "same-origin" | "same-site" | "cross-site" {
  if (!initiatorUrl) return "none";
  try {
    const init = new Native.URL(initiatorUrl);
    const target = new Native.URL(targetUrl);
    if (init.origin === target.origin) return "same-origin";
    if (
      init.protocol === target.protocol &&
      getRegistrableDomain(init.hostname) === getRegistrableDomain(target.hostname)
    ) {
      return "same-site";
    }
    return "cross-site";
  } catch {
    return "cross-site";
  }
}

export function matchSiteRule(
  hostname: string,
  rules: Record<string, SilasSiteRule>
): SilasSiteRule | undefined {
  const lower = hostname.toLowerCase();
  for (const [domain, rule] of Native.entries(rules)) {
    const d = domain.toLowerCase();
    if (lower === d || lower.endsWith("." + d)) {
      return rule;
    }
  }
  return undefined;
}

export function isBlockedByShield(targetUrl: string, cfg: SilasConfig): boolean {
  if (!cfg.shield.enabled) return false;
  if (detectCaptchaProvider(targetUrl)) return false; // never break human verification
  try {
    const parsed = new Native.URL(targetUrl);
    const host = parsed.hostname.toLowerCase();
    for (const blocked of cfg.shield.blockedDomains) {
      const b = blocked.toLowerCase().trim();
      if (!b) continue;
      if (host === b || host.endsWith("." + b)) return true;
    }
    for (const pattern of cfg.shield.blockedPatterns) {
      if (pattern && targetUrl.includes(pattern)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export interface BuildOutboundHeadersInput {
  targetUrl: string;
  initiatorUrl?: string;
  method: string;
  ctx: SilasResourceCtx;
  profileId: string;
  incomingHeaders: [string, string][];
  cookies: SilasCookieVault;
  cfg: SilasConfig;
}

export function buildOutboundRequestHeaders(
  input: BuildOutboundHeadersInput
): [string, string][] {
  const target = new Native.URL(input.targetUrl);
  const out = new Native.Map<string, string>();

  for (const [rawName, val] of input.incomingHeaders) {
    const lower = rawName.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
    if (lower.startsWith("x-silas-")) continue;

    if (lower === "origin") {
      // Rewrite proxy host origin to virtual initiator origin
      if (input.initiatorUrl) {
        try {
          out.set("origin", new Native.URL(input.initiatorUrl).origin);
        } catch {
          out.set("origin", target.origin);
        }
      } else {
        out.set("origin", target.origin);
      }
      continue;
    }

    if (lower === "referer") {
      if (input.initiatorUrl) {
        out.set("referer", input.initiatorUrl);
      }
      continue;
    }

    out.set(lower, val);
  }

  // Ensure Referer is set when navigating or fetching subresources from an active viewport
  if (input.initiatorUrl && !out.has("referer")) {
    out.set("referer", input.initiatorUrl);
  }

  // Ensure POST/PUT/PATCH/DELETE or CORS module/fetch requests carry a realistic virtual Origin
  const methodUpper = input.method.toUpperCase();
  if (
    !out.has("origin") &&
    (methodUpper !== "GET" && methodUpper !== "HEAD" || input.ctx === "mod")
  ) {
    try {
      out.set(
        "origin",
        input.initiatorUrl ? new Native.URL(input.initiatorUrl).origin : target.origin
      );
    } catch {
      out.set("origin", target.origin);
    }
  }

  // Synthesize accurate virtual Sec-Fetch-* metadata
  out.set("sec-fetch-site", computeVirtualSecFetchSite(input.initiatorUrl, input.targetUrl));
  if (!out.has("sec-fetch-dest")) {
    const destMap: Record<SilasResourceCtx, string> = {
      doc: "document",
      js: "script",
      mod: "script",
      css: "style",
      wk: "worker",
      raw: "empty",
    };
    out.set("sec-fetch-dest", destMap[input.ctx]);
  }
  if (!out.has("sec-fetch-mode")) {
    out.set(
      "sec-fetch-mode",
      input.ctx === "doc" ? "navigate" : input.ctx === "mod" ? "cors" : "no-cors"
    );
  }

  // Attach profile-isolated cookies from SilasCookieVault
  const cookieHeader = input.cookies.getRequestCookieHeader(input.profileId, input.targetUrl);
  if (cookieHeader) {
    out.set("cookie", cookieHeader);
  }

  // Apply Privacy Shield custom headers & site-specific overrides
  for (const [k, v] of Native.entries(input.cfg.shield.customHeaders)) {
    out.set(k.toLowerCase(), v);
  }

  const siteRule = matchSiteRule(target.hostname, input.cfg.siteRules);
  if (siteRule) {
    if (siteRule.userAgent) {
      out.set("user-agent", siteRule.userAgent);
    }
    if (siteRule.headers) {
      for (const [k, v] of Native.entries(siteRule.headers)) {
        out.set(k.toLowerCase(), v);
      }
    }
  }

  return Array.from(out.entries());
}

export interface SanitizeInboundHeadersInput {
  targetUrl: string;
  status: number;
  ctx: SilasResourceCtx;
  profileId: string;
  rawHeaders: [string, string][];
  setCookies?: string[];
  cookies: SilasCookieVault;
  cfg: SilasConfig;
  overrideContentType?: string;
}

export function sanitizeInboundResponseHeaders(
  input: SanitizeInboundHeadersInput
): [string, string][] {
  const collectedSetCookies: string[] = [...(input.setCookies ?? [])];
  const out: [string, string][] = [];

  for (const [rawName, val] of input.rawHeaders) {
    const lower = rawName.toLowerCase();

    if (lower === "set-cookie" || lower === "set-cookie2") {
      collectedSetCookies.push(val);
      continue;
    }

    if (STRIPPED_RESPONSE_HEADERS.has(lower)) {
      continue;
    }

    // Rewrite HTTP 3xx `Location` redirect headers back into Silas so redirect chains & auth flows stay virtualized
    if (lower === "location" && input.status >= 300 && input.status < 400) {
      const rewrittenLoc = encodeSilasRoute(
        val,
        input.targetUrl,
        input.ctx,
        input.cfg,
        input.profileId
      );
      out.push(["location", rewrittenLoc]);
      continue;
    }

    // Rewrite HTTP `Link: </foo.js>; rel=preload; as=script` headers if present
    if (lower === "link") {
      out.push(["link", rewriteHttpLinkHeader(val, input.targetUrl, input.cfg, input.profileId)]);
      continue;
    }

    if (lower === "content-type" && input.overrideContentType) {
      continue;
    }

    // Strip restrictive CORP/COEP/COOP from upstream and replace with WASM-thread friendly headers below
    if (
      lower === "cross-origin-resource-policy" ||
      lower === "cross-origin-embedder-policy" ||
      lower === "cross-origin-opener-policy" ||
      lower === "access-control-allow-origin" ||
      lower === "access-control-allow-credentials"
    ) {
      continue;
    }

    out.push([rawName, val]);
  }

  if (collectedSetCookies.length > 0) {
    input.cookies.ingestSetCookieHeaders(
      input.profileId,
      input.targetUrl,
      collectedSetCookies
    );
  }

  if (input.overrideContentType) {
    out.push(["content-type", input.overrideContentType]);
  }

  // Enable cross-origin subresource loading & SharedArrayBuffer compatibility across all child document iframes
  out.push(["cross-origin-resource-policy", "cross-origin"]);
  out.push(["access-control-allow-origin", "*"]);
  out.push(["access-control-expose-headers", "*"]);

  if (input.ctx === "doc") {
    out.push(["cross-origin-opener-policy", "same-origin"]);
    out.push(["cross-origin-embedder-policy", "credentialless"]);
  }

  return out;
}

function rewriteHttpLinkHeader(
  headerVal: string,
  baseUrl: string,
  cfg: SilasConfig,
  profileId: string
): string {
  return headerVal.replace(/<([^>]+)>([^,]*)/g, (_full, rawUri: string, params: string) => {
    const lowerParams = params.toLowerCase();
    let ctx: SilasResourceCtx = "raw";
    if (lowerParams.includes("as=script") || lowerParams.includes('as="script"')) {
      ctx = lowerParams.includes("modulepreload") ? "mod" : "js";
    } else if (lowerParams.includes("modulepreload")) {
      ctx = "mod";
    } else if (lowerParams.includes("as=style") || lowerParams.includes("stylesheet")) {
      ctx = "css";
    }
    const rewritten = encodeSilasRoute(rawUri, baseUrl, ctx, cfg, profileId);
    return `<${rewritten}>${params}`;
  });
}
