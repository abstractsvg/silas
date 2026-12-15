import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";

import {
  decodeSilasRoute,
  encodeSilasRoute,
  resolveConfig,
  SilasCodecKind,
  SilasWasmEngine,
} from "../src/index.js";

describe("SilasWasmEngine (Rust -> WASM Rewriter)", () => {
  let wasm: SilasWasmEngine;

  beforeAll(async () => {
    const wasmBytes = readFileSync(resolve(process.cwd(), "dist/silas.wasm"));
    wasm = await SilasWasmEngine.loadFromBytes(wasmBytes);
  });

  it("maintains bit-for-bit URL codec parity between WASM and TypeScript across all codecs and profiles", () => {
    const codecs: SilasCodecKind[] = ["plain", "base64url", "streamxor"];
    const profiles = ["default", "acct-b", "ephemeral_1"];

    for (const codec of codecs) {
      for (const profileId of profiles) {
        const cfg = resolveConfig({
          codec,
          cipherKey: "custom-secret-key",
        });
        wasm.configure(cfg, { profileId });

        const target = "https://www.chess.com/play/online?time=3+0#arena";
        const base = "https://www.chess.com/home";

        const fromWasm = wasm.encodeUrl("/play/online?time=3+0#arena", base, "doc");
        const fromTs = encodeSilasRoute(
          "/play/online?time=3+0#arena",
          base,
          "doc",
          cfg,
          profileId
        );

        expect(fromWasm).toBe(fromTs);

        const decodedWasm = wasm.decodeRoute(fromWasm);
        const decodedTs = decodeSilasRoute(fromTs, cfg);

        expect(decodedWasm).not.toBeNull();
        expect(decodedTs).not.toBeNull();
        expect(decodedWasm!.url).toBe(target);
        expect(decodedTs!.targetUrl).toBe(target);
        expect(decodedWasm!.profile).toBe(profileId);
        expect(decodedTs!.profileId).toBe(profileId);
      }
    }
  });

  it("rewrites HTML5 documents including importmaps, srcset, CSP/SRI neutralization, and inline scripts", () => {
    const cfg = resolveConfig({ codec: "plain" });
    wasm.configure(cfg, { profileId: "default", injectBootstrap: true });

    const rawHtml = `<!DOCTYPE html>
<html>
<head>
  <base href="https://www.tiktok.com/app/">
  <meta http-equiv="Content-Security-Policy" content="script-src 'none'">
  <link rel="stylesheet" href="styles/feed.css" integrity="sha384-hash">
  <script type="importmap">{"imports":{"@player":"./video/player.mjs"}}</script>
</head>
<body>
  <img src="thumb.jpg" srcset="thumb-1x.jpg 1x, thumb-2x.jpg 2x">
  <iframe src="https://challenges.cloudflare.com/turnstile/v0/widget"></iframe>
  <script>
    if (window.top !== window.self) {
      window.top.location = "https://www.tiktok.com/";
    }
  </script>
</body>
</html>`;

    const { output, durationMicros } = wasm.rewriteHtml(
      rawHtml,
      "https://www.tiktok.com/",
      true
    );

    expect(durationMicros).toBeGreaterThan(0);
    expect(output).toContain('src="/_silas/assets/silas.runtime.js"');
    expect(output).toContain("data-silas-disabled-policy");
    expect(output).toContain('data-silas-integrity="sha384-hash"');
    expect(output).toContain(
      "/_silas/css/https%3A%2F%2Fwww.tiktok.com%2Fapp%2Fstyles%2Ffeed.css"
    );
    expect(output).toContain(
      "/_silas/mod/https%3A%2F%2Fwww.tiktok.com%2Fapp%2Fvideo%2Fplayer.mjs"
    );
    expect(output).toContain(
      "/_silas/raw/https%3A%2F%2Fwww.tiktok.com%2Fapp%2Fthumb-2x.jpg 2x"
    );
    expect(output).toContain(
      "/_silas/doc/https%3A%2F%2Fchallenges.cloudflare.com%2Fturnstile%2Fv0%2Fwidget"
    );
    expect(output).toContain("__silas$.win.top !== __silas$.win.self");
  });

  it("rewrites complex JavaScript and executes cleanly in a virtualized VM realm", () => {
    const cfg = resolveConfig({ codec: "base64url" });
    wasm.configure(cfg, { profileId: "default", injectBootstrap: false });

    const guestJs = `
      "use strict";
      const frameBustPassed = (window.top === window.self) && (parent === self);
      const { location } = window;
      const virtualOrigin = location.origin;
      const docHost = document.location.hostname;
      function localShadow(location, top) {
        return location + ":" + top;
      }
      const rect = { top: 42, location: "local-prop" };
      const dynamicEval = eval("window.location.pathname");
      globalThis.__result = {
        frameBustPassed,
        virtualOrigin,
        docHost,
        shadowed: localShadow("a", "b"),
        rectTop: rect.top,
        rectLoc: rect.location,
        dynamicEval,
      };
    `;

    const rewritten = wasm.rewriteJs(
      guestJs,
      "https://discord.com/channels/@me",
      "https://discord.com/assets/app.js",
      false
    ).output;

    const fakeLoc = {
      href: "https://discord.com/channels/@me",
      origin: "https://discord.com",
      hostname: "discord.com",
      pathname: "/channels/@me",
    };

    const sandbox: Record<string, any> = {};
    const fakeDocument = { realDoc: true };
    const winProxy = {
      top: null as any,
      self: null as any,
      parent: null as any,
      location: fakeLoc,
    };
    winProxy.top = winProxy;
    winProxy.self = winProxy;
    winProxy.parent = winProxy;

    sandbox.window = {};
    sandbox.document = fakeDocument;
    sandbox.__silas$ = {
      win: winProxy,
      self: winProxy,
      top: winProxy,
      parent: winProxy,
      frames: winProxy,
      loc: fakeLoc,
      w(obj: any) {
        if (obj === sandbox || obj === winProxy) return winProxy;
        if (obj === fakeDocument) return { location: fakeLoc };
        return obj;
      },
      rewriteEval(code: string, url: string) {
        return wasm.rewriteJs(code, url, url, false).output;
      },
    };

    vm.createContext(sandbox);
    vm.runInContext(rewritten, sandbox);

    expect((winProxy as any).__result).toEqual({
      frameBustPassed: true,
      virtualOrigin: "https://discord.com",
      docHost: "discord.com",
      shadowed: "a:b",
      rectTop: 42,
      rectLoc: "local-prop",
      dynamicEval: "/channels/@me",
    });
  });
});
