# Silas

**Silas** is a high-performance, WebAssembly-powered client-side web virtualization and interception proxy engine written in **Rust** and **TypeScript**.

It allows arbitrary modern web applications—including WebAssembly multi-threaded apps, binary WebSocket apps, single-page applications, media streaming platforms, and embedded cross-origin widget iframes—to run seamlessly inside virtualized browser viewports on any host domain.

---

## Architecture

Silas separates **content virtualization** from **network transport** across four clean layers:

1. **Zero-Bindgen Rust/WASM Rewriter (`crates/silas-wasm`)**
   - Compiles directly to `wasm32-unknown-unknown` on **stable Rust** with a pure linear-memory C-ABI (`silas_alloc`, `silas_free`, `silas_configure`, `silas_rewrite_html`, `silas_rewrite_css`, `silas_rewrite_js`, `silas_encode_url`, `silas_decode_route`)—requiring zero external `wasm-bindgen` CLI version pinning or nightly toolchains.
   - **Dual-Realm Execution**: The compiled `WebAssembly.Module` runs both in the host `SilasController` pipeline for incoming network responses *and* synchronously inside every virtualized document/worker realm (`__silas$`) in microseconds for dynamic `eval()`, `new Function()`, `innerHTML`, `document.write()`, `CSSStyleSheet.insertRule()`, and `Blob` Workers.
2. **Dual-Mode Interception Service Worker (`src/sw/worker.ts`)**
   - Intercepts virtualized `/_silas/<ctx>[~profile]/<encoded>` routes and bridges requests over a zero-copy `MessageChannel` to `SilasController`.
   - Includes **Client-Origin Referer Fallback Routing** to catch dynamically constructed root-relative requests and **Autonomous WASM Recovery Mode** so standalone proxied browser tabs continue functioning even without a parent controller frame.
3. **In-Realm Virtualization Runtime (`src/runtime/client.ts`)**
   - Stealth bootstrap that self-erases initialization `<script>` tags, hides runtime symbols from `Object.keys(window)`, and masks all hooked Web APIs via `Function.prototype.toString` (`[native code]`).
   - Virtualizes `window`, `location`, `document`, `top`/`parent` frame hierarchies, cross-origin `postMessage` & `MessageEvent.origin`/`source`, `fetch`/`Request`/`Response`, `XMLHttpRequest`, binary `WebSocket`s, Classic/ESM/`Blob` `Worker`s, `History`, `TrustedTypes`, `PerformanceEntry`, `BroadcastChannel`, `localStorage`, `sessionStorage`, `indexedDB`, and `CacheStorage`.
4. **Pluggable Transports & Node Relay (`src/transport/`, `src/server/`)**
   - Ships with `RelayTransport` (preserving forbidden browser headers, multi-header `Set-Cookie` arrays, manual `3xx` redirect hops, and binary WebSocket streams) plus `ExternalStreamTransport` for plugging in custom multiplexed stream / TLS-in-WASM transports.

---

## Key Capabilities

- **Multi-Account Container Profiles (`profileId`)**: Run multiple completely isolated sessions (e.g., `default`, `acct-b`, `ephemeral`) side-by-side. Cookies (`SilasCookieVault`), `localStorage`, `sessionStorage`, `indexedDB`, `CacheStorage`, `BroadcastChannel`, and HTTP route caches are isolated per `(profileId, virtualOrigin)`, with 1-click `controller.burnProfile(profileId)` destruction.
- **Portable Session Snapshots**: Export and restore live authenticated container sessions (`controller.exportProfileSnapshot()` / `controller.importProfileSnapshot()`).
- **Virtual `Sec-Fetch-*` & Cross-Origin Frame Bus**: Synthesizes accurate `Sec-Fetch-Site` (`same-origin`, `same-site`, `cross-site`), `Origin`, and `Referer` headers using eTLD+1 domain comparison, and validates virtual `targetOrigin` on cross-frame `postMessage`—enabling embedded cross-origin widgets (such as Cloudflare Turnstile and OAuth frames) to communicate naturally.
- **WASM Threading & Media Compatibility**: Automatically emits `Cross-Origin-Resource-Policy: cross-origin` and supports `COOP`/`COEP` (`credentialless`) for `SharedArrayBuffer` / WebAssembly threads (e.g., Chess.com Stockfish workers, GeForce NOW), binary WebSockets & synchronous `about:blank` child iframe storage (Discord), Trusted Types & Service Worker sandboxing (Google), and byte-range media streaming (TikTok, Instagram).
- **Silas Privacy Shield & Microsecond WASM Telemetry**: Built-in domain/pattern firewall and real-time `µs`-resolution WASM rewrite telemetry stream.

---

## Quick Start

### Prerequisites

- **Node.js** 20+ and **pnpm**
- **Rust** (stable toolchain) with the `wasm32-unknown-unknown` target:
  ```bash
  rustup target add wasm32-unknown-unknown
  ```

### Build & Run

```bash
pnpm install
pnpm run build
pnpm run start
```

Open `http://localhost:4321` to launch the interactive **Silas Virtual Browser**.

### Run Tests

```bash
pnpm test
```

---

## Embedding Silas Programmatically

### Frontend (`SilasController` & `SilasViewport`)

```ts
import { SilasController } from "silas-proxy";

const controller = new SilasController({
  serviceWorkerUrl: "/sw.js",
  config: {
    prefix: "/_silas/",
    codec: "base64url", // "base64url" | "streamxor" | "plain"
    shield: {
      enabled: true,
      blockedDomains: ["doubleclick.net"],
      blockedPatterns: [],
      customHeaders: {},
    },
  },
});

await controller.init();

// Create two isolated account viewports side-by-side
const mainTab = controller.createViewport({ profileId: "default" });
const secondTab = controller.createViewport({ profileId: "persona-2" });

document.getElementById("stage")!.append(mainTab.iframe, secondTab.iframe);

mainTab.on("urlchange", ({ url, title, profileId }) => {
  console.log(`[${profileId}] Navigated to ${url} (${title})`);
});

mainTab.navigate("https://www.chess.com");
```

### Node.js HTTP & WebSocket Server Integration

```ts
import { createServer } from "node:http";
import { attachSilasServer } from "silas-proxy/server";

const server = createServer();
const silas = attachSilasServer(server, { prefix: "/_silas/" });

server.on("request", async (req, res) => {
  if (await silas.handleHttp(req, res)) return;
  // Your application routes here...
});

server.listen(4321);
```

---

## License

MIT
