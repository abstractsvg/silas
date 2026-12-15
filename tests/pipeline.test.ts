import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
  computeVirtualSecFetchSite,
  decodeSilasRoute,
  executeSilasPipeline,
  resolveConfig,
  SilasCookieVault,
  SilasInboundResponse,
  SilasOutboundRequest,
  SilasTransport,
  SilasWasmEngine,
} from "../src/index.js";

class MockTransport implements SilasTransport {
  public readonly name = "mock-transport";
  public ready = true;
  public lastRequest: SilasOutboundRequest | null = null;
  public handler: (req: SilasOutboundRequest) => Promise<SilasInboundResponse>;

  public constructor(
    handler: (req: SilasOutboundRequest) => Promise<SilasInboundResponse>
  ) {
    this.handler = handler;
  }

  public async init(): Promise<void> {}

  public async request(req: SilasOutboundRequest): Promise<SilasInboundResponse> {
    this.lastRequest = req;
    return this.handler(req);
  }

  public connectWebSocket() {
    return { send() {}, close() {} };
  }
}

describe("Silas Pipeline, Profile CookieVault, & Virtual Sec-Fetch Synthesis", () => {
  let wasm: SilasWasmEngine;

  beforeAll(async () => {
    const bytes = readFileSync(resolve(process.cwd(), "dist/silas.wasm"));
    wasm = await SilasWasmEngine.loadFromBytes(bytes);
  });

  it("isolates cookies across container profiles and enforces HttpOnly invariants", () => {
    const vault = new SilasCookieVault();

    vault.ingestSetCookieHeaders("default", "https://discord.com/api/login", [
      "__Host-token=acct1_secret; Path=/; Secure; HttpOnly",
      "locale=en-US; Domain=.discord.com; Path=/",
    ]);

    vault.ingestSetCookieHeaders("acct-b", "https://discord.com/api/login", [
      "__Host-token=acct2_secret; Path=/; Secure; HttpOnly",
      "locale=ja-JP; Domain=.discord.com; Path=/",
    ]);

    // Outbound HTTP requests include HttpOnly cookies for the matching profile only
    expect(
      vault.getRequestCookieHeader("default", "https://discord.com/channels/@me")
    ).toBe("__Host-token=acct1_secret; locale=en-US");
    expect(
      vault.getRequestCookieHeader("acct-b", "https://discord.com/channels/@me")
    ).toBe("__Host-token=acct2_secret; locale=ja-JP");

    // Subdomain matching works for Domain=.discord.com, while host-only __Host-token stays on discord.com
    expect(
      vault.getRequestCookieHeader("default", "https://gateway.discord.com/ws")
    ).toBe("locale=en-US");

    // document.cookie hides HttpOnly cookies and blocks JS from overwriting HttpOnly cookies
    expect(
      vault.getDocumentCookieString("default", "https://discord.com/app")
    ).toBe("locale=en-US");
    vault.setFromDocumentCookie(
      "default",
      "https://discord.com/app",
      "__Host-token=hacked; Path=/"
    );
    expect(
      vault.getRequestCookieHeader("default", "https://discord.com/app")
    ).toContain("__Host-token=acct1_secret");
  });

  it("synthesizes accurate virtual Sec-Fetch-Site relationships across subdomains and widget origins", () => {
    expect(
      computeVirtualSecFetchSite(
        "https://www.chess.com/play",
        "https://www.chess.com/api/game"
      )
    ).toBe("same-origin");

    expect(
      computeVirtualSecFetchSite(
        "https://discord.com/app",
        "https://api.discord.com/v10/users/@me"
      )
    ).toBe("same-site");

    expect(
      computeVirtualSecFetchSite(
        "https://example.com/login",
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g"
      )
    ).toBe("cross-site");
  });

  it("rewrites 302 redirect Location headers, ingests Set-Cookie, and emits COOP/COEP headers for Chess.com", async () => {
    const cfg = resolveConfig();
    const cookies = new SilasCookieVault();

    const transport = new MockTransport(async (req) => {
      if (req.url === "https://www.chess.com/login-check") {
        return {
          status: 302,
          statusText: "Found",
          headers: [["location", "/play/online"]],
          setCookies: ["chess_session=xyz987; Domain=.chess.com; Path=/; HttpOnly"],
          body: new ArrayBuffer(0),
        };
      }
      return {
        status: 200,
        statusText: "OK",
        headers: [
          ["content-type", "text/html; charset=utf-8"],
          ["x-frame-options", "DENY"],
          ["content-security-policy", "frame-ancestors 'none'"],
        ],
        setCookies: [],
        body: new TextEncoder().encode(
          "<!DOCTYPE html><html><head></head><body><h1>Chess Arena</h1></body></html>"
        ).buffer as ArrayBuffer,
      };
    });

    // Step 1: 302 Redirect hop
    const hop1 = await executeSilasPipeline(
      {
        targetUrl: "https://www.chess.com/login-check",
        initiatorUrl: "https://www.chess.com/login",
        method: "POST",
        headers: [["origin", "http://localhost:4321"]],
        body: null,
        ctx: "doc",
        profileId: "acct-b",
        viewportId: "vp_1",
      },
      { cfg, wasm, transport, cookies }
    );

    expect(transport.lastRequest?.headers).toContainEqual([
      "origin",
      "https://www.chess.com",
    ]);
    expect(hop1.status).toBe(302);

    const locHeader = hop1.headers.find(([k]) => k.toLowerCase() === "location")?.[1];
    expect(locHeader).toBeDefined();
    const decodedLoc = decodeSilasRoute(locHeader!, cfg);
    expect(decodedLoc).toEqual({
      ctx: "doc",
      profileId: "acct-b",
      targetUrl: "https://www.chess.com/play/online",
    });

    // Step 2: Follow rewritten redirect and verify cookie forwarding + COOP/COEP headers + XFO removal
    const hop2 = await executeSilasPipeline(
      {
        targetUrl: decodedLoc!.targetUrl,
        initiatorUrl: "https://www.chess.com/login",
        method: "GET",
        headers: [],
        body: null,
        ctx: "doc",
        profileId: "acct-b",
        viewportId: "vp_1",
      },
      { cfg, wasm, transport, cookies }
    );

    expect(transport.lastRequest?.headers).toContainEqual([
      "cookie",
      "chess_session=xyz987",
    ]);
    const respHeaderNames = hop2.headers.map(([k]) => k.toLowerCase());
    expect(respHeaderNames).not.toContain("x-frame-options");
    expect(respHeaderNames).not.toContain("content-security-policy");
    expect(hop2.headers).toContainEqual([
      "cross-origin-opener-policy",
      "same-origin",
    ]);
    expect(hop2.headers).toContainEqual([
      "cross-origin-embedder-policy",
      "credentialless",
    ]);
  });

  it("enforces Silas Privacy Shield domain blocking", async () => {
    const cfg = resolveConfig({
      shield: {
        enabled: true,
        blockedDomains: ["tracker.invalid"],
        blockedPatterns: [],
        customHeaders: {},
      },
    });
    const cookies = new SilasCookieVault();
    let networkCalled = false;
    const transport = new MockTransport(async () => {
      networkCalled = true;
      throw new Error("Should not be called");
    });

    const out = await executeSilasPipeline(
      {
        targetUrl: "https://sub.tracker.invalid/pixel.js",
        method: "GET",
        headers: [],
        ctx: "js",
        profileId: "default",
        viewportId: "vp_1",
      },
      { cfg, wasm, transport, cookies }
    );

    expect(networkCalled).toBe(false);
    expect(out.telemetry.blocked).toBe(true);
    expect(out.status).toBe(204);
  });
});
