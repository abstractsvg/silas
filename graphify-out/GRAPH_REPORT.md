# Graph Report - silas  (2026-12-16)

## Corpus Check
- 36 files · ~37,580 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 1 file(s) not represented in the graph (top: (none) 1)

## Summary
- 544 nodes · 1260 edges · 18 communities (15 shown, 3 thin omitted)
- Extraction: 94% EXTRACTED · 6% INFERRED · 0% AMBIGUOUS · INFERRED: 79 edges (avg confidence: 0.86)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `eeb58b28`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- index.ts
- html.rs
- js_rewriter.rs
- SilasController
- client.ts
- SilasWasmEngine
- app.js
- pipeline.test.ts
- package.json
- compilerOptions
- relay.ts
- wasm.test.ts
- scripts
- e2e.browser.test.ts
- exports
- allowBuilds
- silas-wasm

## God Nodes (most connected - your core abstractions)
1. `SilasController` - 32 edges
2. `Token` - 26 edges
3. `RewriteConfig` - 24 edges
4. `rewrite_js()` - 23 edges
5. `SilasCookieVault` - 23 edges
6. `SilasWasmEngine` - 23 edges
7. `SilasViewport` - 22 edges
8. `resolve_and_encode()` - 21 edges
9. `executeSilasPipeline()` - 20 edges
10. `encodeSilasRoute()` - 19 edges

## Surprising Connections (you probably didn't know these)
- `Architecture` --references--> `SilasController`  [INFERRED]
  README.md → src/controller/controller.ts
- `Architecture` --references--> `ExternalStreamTransport`  [INFERRED]
  README.md → src/transport/external-transport.ts
- `Architecture` --references--> `RelayTransport`  [INFERRED]
  README.md → src/transport/relay-transport.ts
- `Frontend (`SilasController` & `SilasViewport`)` --references--> `SilasController`  [INFERRED]
  README.md → src/controller/controller.ts
- `Frontend (`SilasController` & `SilasViewport`)` --references--> `SilasViewport`  [INFERRED]
  README.md → src/controller/viewport.ts

## Import Cycles
- 2-file cycle: `crates/silas-wasm/src/css.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/css.rs`
- 2-file cycle: `crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/url_codec.rs -> crates/silas-wasm/src/lib.rs`
- 2-file cycle: `crates/silas-wasm/src/html.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/html.rs`
- 2-file cycle: `crates/silas-wasm/src/js_rewriter.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/js_rewriter.rs`
- 3-file cycle: `crates/silas-wasm/src/html.rs -> crates/silas-wasm/src/js_rewriter.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/html.rs`
- 3-file cycle: `crates/silas-wasm/src/js_rewriter.rs -> crates/silas-wasm/src/url_codec.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/js_rewriter.rs`
- 3-file cycle: `crates/silas-wasm/src/css.rs -> crates/silas-wasm/src/url_codec.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/css.rs`
- 3-file cycle: `crates/silas-wasm/src/css.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/html.rs -> crates/silas-wasm/src/css.rs`
- 3-file cycle: `crates/silas-wasm/src/html.rs -> crates/silas-wasm/src/url_codec.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/html.rs`
- 4-file cycle: `crates/silas-wasm/src/html.rs -> crates/silas-wasm/src/js_rewriter.rs -> crates/silas-wasm/src/url_codec.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/html.rs`
- 4-file cycle: `crates/silas-wasm/src/css.rs -> crates/silas-wasm/src/url_codec.rs -> crates/silas-wasm/src/lib.rs -> crates/silas-wasm/src/html.rs -> crates/silas-wasm/src/css.rs`

## Communities (18 total, 3 thin omitted)

### Community 0 - "index.ts"
Cohesion: 0.05
Nodes (81): RFC-6265, SilasControllerInit, SilasProfileSnapshot, TelemetryListener, WASM_CACHE_SYM, Listener, SilasViewportEventMap, SilasViewportOptions (+73 more)

### Community 1 - "html.rs"
Cohesion: 0.06
Nodes (64): copy_ws_and_comments(), escape_css_string(), is_ident_char(), match_image_set(), parse_css_string(), rewrite_css(), rewrites_imports_urls_and_image_sets_safely(), starts_with_ignore_case() (+56 more)

### Community 2 - "js_rewriter.rs"
Cohesion: 0.07
Nodes (65): classify_open_brace(), consume_js_ident(), is_class_header(), is_js_ident_start_at(), match_js_punct(), OpenKind, Brace, Bracket (+57 more)

### Community 3 - "SilasController"
Cohesion: 0.06
Nodes (17): Build & Run, Embedding Silas Programmatically, Frontend (`SilasController` & `SilasViewport`), Key Capabilities, License, Node.js HTTP & WebSocket Server Integration, Prerequisites, Quick Start (+9 more)

### Community 4 - "client.ts"
Cohesion: 0.10
Nodes (38): Architecture, bindToRawGlobal(), classifyDomAttrCtx(), coerceTrustedScript(), coerceTrustedString(), dynamicImport(), ensureChildIframeInitialized(), ensureWasmSync() (+30 more)

### Community 5 - "SilasWasmEngine"
Cohesion: 0.16
Nodes (5): findCachedWasmEngine(), loadWasmEngineFallback(), nowMicros(), SilasWasmEngine, SilasWasmExports

### Community 6 - "app.js"
Cohesion: 0.10
Nodes (23): activateTab(), boot(), btnShield, closeTab(), codecSelect, controller, createTab(), escapeAttr() (+15 more)

### Community 7 - "pipeline.test.ts"
Cohesion: 0.12
Nodes (6): ExternalRawTransportClient, ExternalStreamTransport, normalizeToArrayBuffer(), SilasInboundResponse, SilasOutboundRequest, MockTransport

### Community 8 - "package.json"
Cohesion: 0.12
Nodes (21): description, devDependencies, esbuild@^0.24.2, playwright@^1.50.0, @types/node@^22.10.0, @types/ws@^8.5.13, typescript@^5.7.2, vitest@^3.0.4 (+13 more)

### Community 9 - "compilerOptions"
Cohesion: 0.11
Nodes (18): compilerOptions, declaration, declarationMap, esModuleInterop, forceConsistentCasingInFileNames, isolatedModules, lib, module (+10 more)

### Community 10 - "relay.ts"
Cohesion: 0.17
Nodes (13): createSilasAppServer(), CreateSilasAppServerOptions, STATIC_MIMES, attachSilasServer(), handleHttp(), decoder, encoder, handleWebSocketTunnel() (+5 more)

### Community 11 - "wasm.test.ts"
Cohesion: 0.17
Nodes (4): clientDir, distDir, rootDir, wasmSrc

### Community 12 - "scripts"
Cohesion: 0.20
Nodes (10): scripts, build, build:js, build:wasm, dev, start, test, test:rust (+2 more)

### Community 13 - "e2e.browser.test.ts"
Cohesion: 0.25
Nodes (3): dependencies, ws@^8.18.0, ws

### Community 14 - "exports"
Cohesion: 0.40
Nodes (5): exports, ./server, ./wasm, import, types

## Knowledge Gaps
- **32 isolated node(s):** `silas-wasm`, `Ident`, `PrivateIdent`, `Number`, `String` (+27 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 180 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **3 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `vitest` connect `package.json` to `wasm.test.ts`, `e2e.browser.test.ts`, `pipeline.test.ts`?**
  _High betweenness centrality (0.061) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `SilasController` (e.g. with `Architecture` and `Frontend (`SilasController` & `SilasViewport`)`) actually correct?**
  _`SilasController` has 2 INFERRED edges - model-reasoned connections that need verification._
- **What connects `silas-wasm`, `Ident`, `PrivateIdent` to the rest of the system?**
  _32 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `index.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.050432022570975135 - nodes in this community are weakly interconnected._
- **Why does `SilasController` connect `SilasController` to `index.ts`, `client.ts`, `SilasWasmEngine`?**
  _High betweenness centrality (0.041) - this node is a cross-community bridge._
- **Are the 4 inferred relationships involving `rewrite_js()` (e.g. with `render_rewritten_open_tag()` and `rewrite_html()`) actually correct?**
  _`rewrite_js()` has 4 INFERRED edges - model-reasoned connections that need verification._
- **Should `html.rs` be split into smaller, more focused modules?**
  _Cohesion score 0.05658263305322129 - nodes in this community are weakly interconnected._