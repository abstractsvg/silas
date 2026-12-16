import { existsSync } from "node:fs";
import { createServer, Server as HttpServer } from "node:http";
import { AddressInfo } from "node:net";
import { chromium, Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { createSilasAppServer } from "../src/server/dev-server.js";

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    "/opt/google/chrome/chrome",
    "/opt/ms-playwright/chromium-1255/chrome-linux64/chrome",
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return undefined;
}

function listenRandomPort(server: HttpServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
    server.on("error", reject);
  });
}

describe("Silas Live Chromium End-to-End Virtualization Suite", () => {
  let appUpstream: HttpServer;
  let widgetUpstream: HttpServer;
  let silasServer: HttpServer;
  let browser: Browser;

  let appOrigin = "";
  let widgetOrigin = "";
  let silasOrigin = "";
  let lastWsOriginHeader = "";

  beforeAll(async () => {
    // 1. Cross-origin embedded verification widget server (Origin B)
    widgetUpstream = createServer((req, res) => {
      if (req.url?.startsWith("/widget")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "SAMEORIGIN",
        });
        res.end(`<!DOCTYPE html>
<html>
<head><title>Embedded Widget</title></head>
<body>
<script>
  window.addEventListener("message", (ev) => {
    if (ev.data && ev.data.type === "WIDGET_PING") {
      // Reply strictly targeting the sender's virtual origin!
      window.parent.postMessage({
        type: "WIDGET_PONG",
        seenSenderOrigin: ev.origin,
        widgetSelfOrigin: window.location.origin,
        isSubframe: window.parent !== window.self,
        perfClean: performance.getEntries().every(e => !e.name.includes("/_silas/")), perfBad: performance.getEntries().filter(e => e.name.includes("/_silas/")).map(e=>e.name),
      }, ev.origin);
    }
  });
</script>
</body>
</html>`);
        return;
      }
      res.writeHead(404).end();
    });
    const widgetPort = await listenRandomPort(widgetUpstream);
    widgetOrigin = `http://127.0.0.1:${widgetPort}`;

    // 2. Main Web Application + Binary WebSocket Server (Origin A)
    appUpstream = createServer(async (req, res) => {
      const u = new URL(req.url || "/", appOrigin || "http://127.0.0.1");

      if (u.pathname === "/login") {
        const user = u.searchParams.get("user") || "guest";
        res.writeHead(302, {
          location: "/dashboard",
          "set-cookie": [
            `sid=${user}_http_only; Path=/; HttpOnly`,
            `display_user=${user}; Path=/`,
          ],
        });
        res.end();
        return;
      }

      if (u.pathname === "/api/whoami") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            cookie: req.headers.cookie || "",
            origin: req.headers.origin || "",
            referer: req.headers.referer || "",
            secFetchSite: req.headers["sec-fetch-site"] || "",
          })
        );
        return;
      }

      if (u.pathname === "/api/worker-ping") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, from: "upstream-worker-api" }));
        return;
      }

      if (u.pathname === "/dashboard" || u.pathname === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
        });
        res.end(`<!DOCTYPE html>
<html>
<head>
  <title>App Dashboard</title>
</head>
<body>
  <h1 id="heading">Dashboard Ready</h1>
  <iframe id="widget-frame" src="${widgetOrigin}/widget"></iframe>
  <script>
    // Discord-style synchronous about:blank iframe localStorage extraction
    const tempFrame = document.createElement("iframe");
    document.body.appendChild(tempFrame);
    const extractedStorage = tempFrame.contentWindow.localStorage;
    tempFrame.remove();

    window.__appDiagnostics = async function(profileTag) {
      extractedStorage.setItem("active_persona", profileTag);

      // 1. Stealth & Realm checks
      const stealth = {
        virtualHref: window.location.href,
        docDomain: document.domain,
        topEqualsSelf: window.top === window.self,
        parentEqualsSelf: window.parent === window.self,
        evalHref: eval("window.location.pathname"),
        fnCtorOrigin: (new Function("return location.origin"))(),
        fetchNativeMask: fetch.toString(),
        pmNativeMask: window.postMessage.toString(),
        leakedGlobals: Object.keys(window).filter(k => k.toLowerCase().includes("silas")),
        leakedBootTags: document.querySelectorAll("script[data-silas-boot]").length,
        docCookie: document.cookie,
        personaInStorage: localStorage.getItem("active_persona"),
      };

      // 2. Request / Fetch API URL virtualization
      const reqObj = new Request("/api/whoami", { method: "POST" });
      const reqSeenUrl = reqObj.url;
      const whoamiRes = await fetch(reqObj);
      const whoamiJson = await whoamiRes.json();

      // 3. Cross-origin Widget postMessage handshake
      const widgetResult = await new Promise((resolve) => {
        const wf = document.getElementById("widget-frame");
        window.addEventListener("message", function onMsg(ev) {
          if (ev.data && ev.data.type === "WIDGET_PONG") {
            window.removeEventListener("message", onMsg);
            resolve({
              eventOrigin: ev.origin,
              payload: ev.data,
            });
          }
        });
        wf.contentWindow.postMessage({ type: "WIDGET_PING" }, "${widgetOrigin}");
      });

      // 4. Binary WebSocket roundtrip (Discord / Chess.com pattern)
      const wsResult = await new Promise((resolve, reject) => {
        const ws = new WebSocket("${appOrigin.replace("http:", "ws:")}/ws-binary");
        ws.binaryType = "arraybuffer";
        ws.onopen = () => {
          ws.send(new Uint8Array([10, 20, 30, 40]));
        };
        ws.onmessage = (ev) => {
          const arr = Array.from(new Uint8Array(ev.data));
          ws.close();
          resolve({ wsUrl: ws.url, echoed: arr });
        };
        ws.onerror = () => reject(new Error("WS failed"));
      });

      // 5. Blob Web Worker virtualization (Chess.com Stockfish pattern)
      const workerResult = await new Promise((resolve, reject) => {
        const workerCode = \`
          (async () => {
            const r = await fetch("/api/worker-ping");
            const j = await r.json();
            postMessage({ workerOrigin: self.location.origin, api: j });
          })();
        \`;
        const blob = new Blob([workerCode], { type: "application/javascript" });
        const wk = new Worker(URL.createObjectURL(blob));
        wk.onmessage = (e) => {
          wk.terminate();
          resolve(e.data);
        };
        wk.onerror = (err) => reject(new Error(err.message || "Worker error"));
      });

      // 6. History pushState URL virtualization
      history.pushState({}, "", "/dashboard/settings?tab=security");
      const afterPushHref = window.location.href;

      return {
        stealth,
        reqSeenUrl,
        whoamiJson,
        widgetResult,
        wsResult,
        workerResult,
        afterPushHref,
      };
    };
  </script>
</body>
</html>`);
        return;
      }

      res.writeHead(404).end("Not found");
    });

    const appWss = new WebSocketServer({ server: appUpstream, path: "/ws-binary" });
    appWss.on("connection", (ws, req) => {
      lastWsOriginHeader = req.headers.origin || "";
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          const doubled = Buffer.from(buf.map((b) => b * 2));
          ws.send(doubled, { binary: true });
        }
      });
    });

    const appPort = await listenRandomPort(appUpstream);
    appOrigin = `http://127.0.0.1:${appPort}`;

    // 3. Silas Host Server
    silasServer = createSilasAppServer();
    const silasPort = await listenRandomPort(silasServer);
    silasOrigin = `http://localhost:${silasPort}`;

    // 4. Launch real headless Chromium
    browser = await chromium.launch({
      headless: true,
      executablePath: findChromiumExecutable(),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    silasServer?.close();
    appUpstream?.close();
    widgetUpstream?.close();
  });

  it("virtualizes multi-origin apps, cross-origin widget postMessage, binary WebSockets, Blob Workers, and isolated multi-account profiles", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(silasOrigin, { waitUntil: "networkidle" });
    await page.waitForSelector("#sw-status-dot.ready", { timeout: 15000 });

    // Create two isolated viewports ("default" as Alice, "acct-b" as Bob) on the exact same upstream site!
    const results = await page.evaluate(
      async ({ targetBase }) => {
        const ctrl = (window as any).silasController;

        const vpAlice = ctrl.createViewport({ profileId: "default" });
        const vpBob = ctrl.createViewport({ profileId: "acct-b" });
        document.getElementById("viewports-host")!.append(vpAlice.iframe, vpBob.iframe);

        const waitLoad = (vp: any, loginUrl: string) =>
          new Promise<void>((resolve) => {
            const off = vp.on("load", ({ url }: { url: string }) => {
              if (url.endsWith("/dashboard")) {
                off();
                resolve();
              }
            });
            vp.navigate(loginUrl);
          });

        await Promise.all([
          waitLoad(vpAlice, `${targetBase}/login?user=alice`),
          waitLoad(vpBob, `${targetBase}/login?user=bob`),
        ]);

        // Wait for nested widget iframes to finish loading inside both viewports
        const waitWidget = async (iframe: HTMLIFrameElement) => {
          const wf = iframe.contentDocument!.getElementById(
            "widget-frame"
          ) as HTMLIFrameElement;
          if (wf.contentDocument?.readyState === "complete" && wf.contentWindow?.location.href !== "about:blank") {
            return;
          }
          await new Promise<void>((r) => wf.addEventListener("load", () => r(), { once: true }));
        };

        await Promise.all([
          waitWidget(vpAlice.iframe),
          waitWidget(vpBob.iframe),
        ]);

        const aliceDiag = await (vpAlice.iframe.contentWindow as any).__appDiagnostics(
          "alice_persona"
        );
        const bobDiag = await (vpBob.iframe.contentWindow as any).__appDiagnostics(
          "bob_persona"
        );

        // Re-read Alice's storage to prove Bob's write on the same origin did NOT overwrite Alice!
        const aliceStorageAfterBob =
          vpAlice.iframe.contentWindow!.localStorage.getItem("active_persona");

        return { aliceDiag, bobDiag, aliceStorageAfterBob, aliceViewportUrl: vpAlice.url };
      },
      { targetBase: appOrigin }
    );

    const { aliceDiag, bobDiag, aliceStorageAfterBob, aliceViewportUrl } = results;

    // 1. Verify Stealth & Location/Frame Virtualization
    expect(aliceDiag.stealth.virtualHref).toBe(`${appOrigin}/dashboard`);
    expect(aliceDiag.stealth.topEqualsSelf).toBe(true);
    expect(aliceDiag.stealth.parentEqualsSelf).toBe(true);
    expect(aliceDiag.stealth.evalHref).toBe("/dashboard");
    expect(aliceDiag.stealth.fnCtorOrigin).toBe(appOrigin);
    expect(aliceDiag.stealth.fetchNativeMask).toBe("function fetch() { [native code] }");
    expect(aliceDiag.stealth.pmNativeMask).toBe("function postMessage() { [native code] }");
    expect(aliceDiag.stealth.leakedGlobals).toEqual([]);
    expect(aliceDiag.stealth.leakedBootTags).toBe(0);

    // 2. Verify Multi-Account Container Profile Isolation (Alice vs Bob)
    expect(aliceDiag.stealth.docCookie).toBe("display_user=alice"); // HttpOnly `sid` hidden from JS!
    expect(bobDiag.stealth.docCookie).toBe("display_user=bob");
    expect(aliceDiag.whoamiJson.cookie).toContain("sid=alice_http_only");
    expect(aliceDiag.whoamiJson.cookie).toContain("display_user=alice");
    expect(bobDiag.whoamiJson.cookie).toContain("sid=bob_http_only");
    expect(bobDiag.whoamiJson.cookie).toContain("display_user=bob");
    expect(aliceStorageAfterBob).toBe("alice_persona");
    expect(bobDiag.stealth.personaInStorage).toBe("bob_persona");

    // 3. Verify Request.url, Origin, Referer, and Sec-Fetch-Site synthesis
    expect(aliceDiag.reqSeenUrl).toBe(`${appOrigin}/api/whoami`);
    expect(aliceDiag.whoamiJson.origin).toBe(appOrigin);
    expect(aliceDiag.whoamiJson.referer).toBe(`${appOrigin}/dashboard`);
    expect(aliceDiag.whoamiJson.secFetchSite).toBe("same-origin");

    // 4. Verify Cross-Origin Embedded Widget (Turnstile pattern) postMessage & PerformanceEntry stealth
    expect(aliceDiag.widgetResult.eventOrigin).toBe(widgetOrigin);
    expect(aliceDiag.widgetResult.payload).toEqual({
      type: "WIDGET_PONG",
      seenSenderOrigin: appOrigin,
      widgetSelfOrigin: widgetOrigin,
      isSubframe: true,
      perfClean: true, perfBad: [],
    });

    // 5. Verify Binary WebSocket Tunnel & Virtual Origin Header
    expect(lastWsOriginHeader).toBe(appOrigin);
    expect(aliceDiag.wsResult).toEqual({
      wsUrl: `${appOrigin.replace("http:", "ws:")}/ws-binary`,
      echoed: [20, 40, 60, 80],
    });

    // 6. Verify Blob Web Worker WASM Rewriting & Worker Fetch Interception
    expect(aliceDiag.workerResult).toEqual({
      workerOrigin: appOrigin,
      api: { ok: true, from: "upstream-worker-api" },
    });

    // 7. Verify History pushState Virtualization & Host Viewport URL Sync
    expect(aliceDiag.afterPushHref).toBe(
      `${appOrigin}/dashboard/settings?tab=security`
    );
    expect(aliceViewportUrl).toBe(
      `${appOrigin}/dashboard/settings?tab=security`
    );

    await context.close();
  }, 30000);
});
