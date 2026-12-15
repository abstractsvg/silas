import { Native } from "./natives.js";

export interface SilasCookieRecord {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "lax" | "strict" | "none";
  expiresAt: number | null; // epoch ms, null = session cookie
  createdAt: number;
}

/**
 * Profile-isolated RFC 6265 virtual cookie vault.
 * Preserves `HttpOnly`, `Secure`, `Domain`, `Path`, and `SameSite` invariants per container profile
 * so multiple simultaneous accounts (e.g. two Discord, Google, or Chess.com sessions) never collide.
 */
export class SilasCookieVault {
  // profileId -> storageKey (`domain|path|name`) -> SilasCookieRecord
  private profiles = new Native.Map<string, Map<string, SilasCookieRecord>>();

  private getProfileBucket(profileId: string): Map<string, SilasCookieRecord> {
    const id = profileId || "default";
    let bucket = this.profiles.get(id);
    if (!bucket) {
      bucket = new Native.Map();
      this.profiles.set(id, bucket);
    }
    return bucket;
  }

  public ingestSetCookieHeaders(
    profileId: string,
    requestUrl: string,
    setCookies: string[]
  ): void {
    for (const raw of setCookies) {
      if (!raw || !raw.trim()) continue;
      this.storeCookieInternal(profileId, requestUrl, raw, true);
    }
  }

  public setFromDocumentCookie(
    profileId: string,
    documentUrl: string,
    cookieString: string
  ): void {
    this.storeCookieInternal(profileId, documentUrl, cookieString, false);
  }

  private storeCookieInternal(
    profileId: string,
    sourceUrl: string,
    rawHeader: string,
    fromHttpHeader: boolean
  ): void {
    let url: URL;
    try {
      url = new Native.URL(sourceUrl);
    } catch {
      return;
    }

    const parts = rawHeader.split(";");
    const first = parts[0]?.trim();
    if (!first) return;

    const eqIdx = first.indexOf("=");
    if (eqIdx <= 0) return;

    const name = first.slice(0, eqIdx).trim();
    const value = first.slice(eqIdx + 1).trim();
    if (!name) return;

    const reqHost = url.hostname.toLowerCase();
    let domain = reqHost;
    let hostOnly = true;
    let path = defaultCookiePath(url.pathname);
    let secure = false;
    let httpOnly = false;
    let sameSite: "lax" | "strict" | "none" = "lax";
    let expiresAt: number | null = null;

    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      if (!attr) continue;
      const aEq = attr.indexOf("=");
      const aName = (aEq === -1 ? attr : attr.slice(0, aEq)).trim().toLowerCase();
      const aVal = aEq === -1 ? "" : attr.slice(aEq + 1).trim();

      if (aName === "domain" && aVal) {
        const cleanDom = aVal.replace(/^\.+/, "").toLowerCase();
        if (domainMatches(reqHost, cleanDom)) {
          domain = cleanDom;
          hostOnly = false;
        } else {
          // Reject cross-domain cookie poisoning per RFC 6265
          return;
        }
      } else if (aName === "path" && aVal.startsWith("/")) {
        path = aVal;
      } else if (aName === "secure") {
        secure = true;
      } else if (aName === "httponly") {
        if (!fromHttpHeader) {
          // Scripts cannot set HttpOnly cookies via document.cookie
          return;
        }
        httpOnly = true;
      } else if (aName === "samesite") {
        const lowerSS = aVal.toLowerCase();
        if (lowerSS === "none" || lowerSS === "strict" || lowerSS === "lax") {
          sameSite = lowerSS;
        }
      } else if (aName === "max-age") {
        const secs = Number(aVal);
        if (!Number.isNaN(secs)) {
          expiresAt = secs <= 0 ? 0 : Date.now() + secs * 1000;
        }
      } else if (aName === "expires" && expiresAt === null) {
        const parsedTs = Date.parse(aVal);
        if (!Number.isNaN(parsedTs)) {
          expiresAt = parsedTs;
        }
      }
    }

    const bucket = this.getProfileBucket(profileId);
    const key = `${domain}|${path}|${name}`;

    // Non-HTTP (`document.cookie`) callers cannot overwrite an existing `HttpOnly` cookie
    if (!fromHttpHeader) {
      const existing = bucket.get(key);
      if (existing && existing.httpOnly) {
        return;
      }
    }

    if (expiresAt !== null && expiresAt <= Date.now()) {
      bucket.delete(key);
      return;
    }

    bucket.set(key, {
      name,
      value,
      domain,
      hostOnly,
      path,
      secure,
      httpOnly,
      sameSite,
      expiresAt,
      createdAt: Date.now(),
    });
  }

  public getRequestCookieHeader(profileId: string, requestUrl: string): string {
    return this.collectMatchingCookies(profileId, requestUrl, true);
  }

  public getDocumentCookieString(profileId: string, documentUrl: string): string {
    return this.collectMatchingCookies(profileId, documentUrl, false);
  }

  private collectMatchingCookies(
    profileId: string,
    targetUrl: string,
    includeHttpOnly: boolean
  ): string {
    let url: URL;
    try {
      url = new Native.URL(targetUrl);
    } catch {
      return "";
    }

    const bucket = this.profiles.get(profileId || "default");
    if (!bucket || bucket.size === 0) return "";

    const host = url.hostname.toLowerCase();
    const pathname = url.pathname || "/";
    const isSecure = url.protocol === "https:" || url.protocol === "wss:";
    const now = Date.now();

    const matched: SilasCookieRecord[] = [];
    for (const [key, rec] of bucket.entries()) {
      if (rec.expiresAt !== null && rec.expiresAt <= now) {
        bucket.delete(key);
        continue;
      }
      if (!includeHttpOnly && rec.httpOnly) continue;
      if (rec.secure && !isSecure) continue;
      if (rec.hostOnly) {
        if (host !== rec.domain) continue;
      } else if (!domainMatches(host, rec.domain)) {
        continue;
      }
      if (!pathMatches(pathname, rec.path)) continue;
      matched.push(rec);
    }

    // RFC 6265 §5.4: longer paths first, then earlier creation times
    matched.sort((a, b) => b.path.length - a.path.length || a.createdAt - b.createdAt);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  public exportProfile(profileId: string): SilasCookieRecord[] {
    const bucket = this.profiles.get(profileId || "default");
    if (!bucket) return [];
    const now = Date.now();
    return Array.from(bucket.values()).filter(
      (c) => c.expiresAt === null || c.expiresAt > now
    );
  }

  public importProfile(profileId: string, records: SilasCookieRecord[]): void {
    const bucket = this.getProfileBucket(profileId);
    const now = Date.now();
    for (const rec of records) {
      if (rec.expiresAt !== null && rec.expiresAt <= now) continue;
      bucket.set(`${rec.domain}|${rec.path}|${rec.name}`, { ...rec });
    }
  }

  public clearProfile(profileId: string): void {
    this.profiles.delete(profileId || "default");
  }

  public listProfiles(): string[] {
    return Array.from(this.profiles.keys());
  }
}

function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith("/")) return "/";
  const lastSlash = pathname.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return pathname.slice(0, lastSlash);
}

function domainMatches(reqHost: string, cookieDomain: string): boolean {
  if (reqHost === cookieDomain) return true;
  return (
    reqHost.endsWith("." + cookieDomain) &&
    !/^\d+\.\d+\.\d+\.\d+$/.test(reqHost)
  );
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  if (reqPath === cookiePath) return true;
  if (reqPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/")) return true;
    if (reqPath[cookiePath.length] === "/") return true;
  }
  return false;
}
