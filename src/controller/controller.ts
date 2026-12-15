import { decodeSilasRoute, encodeSilasRoute } from "../shared/codec.js";
import {
  resolveConfig,
  SilasConfig,
  SilasResourceCtx,
  SilasShieldConfig,
  SilasTelemetryEvent,
} from "../shared/config.js";
import { SilasCookieRecord, SilasCookieVault } from "../shared/cookies.js";
import { Native } from "../shared/natives.js";
import {
  executeSilasPipeline,
  PipelineRequestInput,
} from "../shared/pipeline.js";
import { RelayTransport } from "../transport/relay-transport.js";
import { SilasTransport } from "../transport/types.js";
import { SilasWasmEngine } from "../wasm/bridge.js";
import { SilasViewport, SilasViewportOptions } from "./viewport.js";

const WASM_CACHE_SYM = Symbol.for("silas.wasm.compiled");

export interface SilasProfileSnapshot {
  version: 1;
  profileId: string;
  exportedAt: number;
  cookies: SilasCookieRecord[];
  localStorageEntries: Record<string, string>;
}

export interface SilasControllerInit {
  config?: Partial<SilasConfig>;
  transport?: SilasTransport;
  /** Optional custom path to register Service Worker (defaults to `/sw.js` or `config.assets.sw`) */
  serviceWorkerUrl?: string;
  serviceWorkerScope?: string;
}

type TelemetryListener = (ev: SilasTelemetryEvent) => void;

/**
 * Central orchestrator for Silas on the host page.
 * Manages the WebAssembly rewriter instance, Service Worker MessageChannel bridge,
 * pluggable network transport, multi-account container profiles, Privacy Shield, and session snapshots.
 */
export class SilasController {
  public config: SilasConfig;
  public readonly cookies = new SilasCookieVault();
  private transport: SilasTransport;
  private wasm: SilasWasmEngine | null = null;
  private readonly controllerId = `silas_ctrl_${Math.random().toString(36).slice(2, 10)}`;
  private readonly serviceWorkerUrl: string;
  private readonly serviceWorkerScope: string;
  private swPort: MessagePort | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private viewports = new Native.Map<string, SilasViewport>();
  private telemetryListeners = new Native.Set<TelemetryListener>();
  private readyPromise: Promise<void> | null = null;

  public constructor(init?: SilasControllerInit) {
    this.config = resolveConfig(init?.config);
    this.transport =
      init?.transport ??
      new RelayTransport({
        relayEndpoint: this.config.relayEndpoint,
        wsTunnelEndpoint: this.config.wsTunnelEndpoint,
      });
    this.serviceWorkerUrl = init?.serviceWorkerUrl ?? "/sw.js";
    this.serviceWorkerScope = init?.serviceWorkerScope ?? "/";
  }

  public async init(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.performInit();
    return this.readyPromise;
  }

  private async performInit(): Promise<void> {
    this.restorePersistedCookies();
    this.installWindowMessageListener();

    const [wasmEngine] = await Promise.all([
      SilasWasmEngine.loadFromUrl(this.config.assets.wasm),
      this.transport.init(),
    ]);

    this.wasm = wasmEngine;
    this.wasm.configure(this.config);

    // Expose compiled WebAssembly.Module on non-enumerable Symbol so same-origin child viewports
    // instantiate `silas.wasm` synchronously on line 1 in < 0.05ms!
    if (typeof window !== "undefined") {
      Native.defineProperty(window, WASM_CACHE_SYM, {
        value: wasmEngine.compiledModule,
        configurable: true,
        enumerable: false,
      });
    }

    await this.registerAndConnectServiceWorker();
  }

  private async registerAndConnectServiceWorker(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) {
      throw new Error(
        "Service Workers are unavailable (requires HTTPS or localhost)"
      );
    }

    const reg = await navigator.serviceWorker.register(this.serviceWorkerUrl, {
      scope: this.serviceWorkerScope,
    });

    await navigator.serviceWorker.ready;

    // On first visit, `ready` resolves as `activate` begins, slightly before `clients.claim()` sets `controller`.
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => {
        const done = () => {
          navigator.serviceWorker.removeEventListener("controllerchange", done);
          resolve();
        };
        navigator.serviceWorker.addEventListener("controllerchange", done);
        // Safety fallback if controller was set synchronously or scope differs
        setTimeout(done, 3000);
      });
    }

    const worker =
      navigator.serviceWorker.controller ||
      reg.active ||
      reg.waiting ||
      reg.installing;

    if (!worker) {
      throw new Error("Silas Service Worker failed to reach active state");
    }

    await this.attachPortToWorker(worker);

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (navigator.serviceWorker.controller) {
        void this.attachPortToWorker(navigator.serviceWorker.controller);
      }
    });

    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (this.swPort) {
        this.swPort.postMessage({ type: "ping", ts: Date.now() });
      } else if (navigator.serviceWorker.controller) {
        void this.attachPortToWorker(navigator.serviceWorker.controller);
      }
    }, 15000);
  }

  private attachPortToWorker(worker: ServiceWorker): Promise<void> {
    return new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      this.swPort = channel.port1;

      const timeout = setTimeout(() => resolve(), 2500);

      channel.port1.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "connected") {
          clearTimeout(timeout);
          resolve();
          return;
        }
        if (msg.type === "rpc_request" && msg.id && msg.payload) {
          void this.handleSwRpcRequest(
            channel.port1,
            msg.id,
            msg.payload as PipelineRequestInput
          );
        }
      };

      channel.port1.start();
      worker.postMessage(
        {
          type: "__silas_sw_connect__",
          controllerId: this.controllerId,
          config: this.config,
        },
        [channel.port2]
      );
    });
  }

  private async handleSwRpcRequest(
    port: MessagePort,
    rpcId: string,
    payload: PipelineRequestInput
  ): Promise<void> {
    if (!this.wasm) {
      port.postMessage({
        type: "rpc_response",
        id: rpcId,
        error: "Silas WASM engine not initialized",
      });
      return;
    }

    try {
      const out = await executeSilasPipeline(payload, {
        cfg: this.config,
        wasm: this.wasm,
        transport: this.transport,
        cookies: this.cookies,
      });

      this.persistProfileCookies(payload.profileId);
      this.dispatchTelemetry(out.telemetry);

      const transfer: Transferable[] =
        out.body && out.body.byteLength > 0 ? [out.body] : [];

      port.postMessage(
        {
          type: "rpc_response",
          id: rpcId,
          status: out.status,
          statusText: out.statusText,
          headers: out.headers,
          body: out.body,
        },
        transfer
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      port.postMessage({
        type: "rpc_response",
        id: rpcId,
        status: 502,
        statusText: "Bad Gateway",
        headers: [["content-type", "text/plain; charset=utf-8"]],
        body: new TextEncoder().encode(`Silas Transport Error: ${message}`)
          .buffer,
      });
    }
  }

  private installWindowMessageListener(): void {
    if (typeof window === "undefined") return;
    window.addEventListener("message", (ev: MessageEvent) => {
      const raw = ev.data;
      if (!raw || typeof raw !== "object") return;
      const data = raw.__silas_vpm__ === 1 ? raw.payload : raw;
      if (!data || typeof data !== "object") return;

      if (data.__silas_ctrl_event__ === "urlchange") {
        for (const vp of this.viewports.values()) {
          if (
            (data.viewportId && vp.id === data.viewportId) ||
            vp.iframe.contentWindow === ev.source
          ) {
            vp._handleRuntimeUrlChange(String(data.url), data.title);
          }
        }
      } else if (
        data.__silas_ctrl_event__ === "cookiesync" &&
        data.profileId &&
        Array.isArray(data.records)
      ) {
        this.cookies.importProfile(data.profileId, data.records);
      }
    });
  }

  public createViewport(options?: SilasViewportOptions): SilasViewport {
    const vp = new SilasViewport(this, options);
    this.viewports.set(vp.id, vp);
    return vp;
  }

  /** @internal */
  public _unregisterViewport(id: string): void {
    this.viewports.delete(id);
  }

  public async setTransport(nextTransport: SilasTransport): Promise<void> {
    if (this.transport === nextTransport) return;
    await nextTransport.init();
    this.transport = nextTransport;
  }

  public getTransport(): SilasTransport {
    return this.transport;
  }

  public modifyConfig(partial: Partial<SilasConfig>): void {
    this.config = resolveConfig({
      ...this.config,
      ...partial,
      shield: {
        ...this.config.shield,
        ...(partial.shield ?? {}),
      },
    });
    this.wasm?.configure(this.config);
    this.swPort?.postMessage({ type: "config", config: this.config });
  }

  public updateShield(partialShield: Partial<SilasShieldConfig>): void {
    this.modifyConfig({
      shield: {
        ...this.config.shield,
        ...partialShield,
      },
    });
  }

  public encodeUrl(
    url: string,
    ctx: SilasResourceCtx = "doc",
    profileId = "default"
  ): string {
    return encodeSilasRoute(url, url, ctx, this.config, profileId);
  }

  public decodeUrl(proxiedUrl: string): string | null {
    return decodeSilasRoute(proxiedUrl, this.config)?.targetUrl ?? null;
  }

  // ==========================================================================
  // Unique Silas Features: Multi-Profile Burn & Portable Session Snapshots
  // ==========================================================================

  /**
   * Immediately destroys all cookies, origin-isolated localStorage, sessionStorage,
   * and CacheStorage buckets associated with `profileId`.
   */
  public async burnProfile(profileId: string): Promise<void> {
    const pid = profileId || "default";
    this.cookies.clearProfile(pid);

    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(`__silas_cookies:${pid}`);
      const prefix = `__silas_st:${pid}:`;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) localStorage.removeItem(k);
      }
    }

    if (typeof sessionStorage !== "undefined") {
      const prefix = `__silas_st:${pid}:`;
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(prefix)) sessionStorage.removeItem(k);
      }
    }

    if (typeof caches !== "undefined") {
      try {
        const keys = await caches.keys();
        const cachePrefix = `silas:${pid}:`;
        await Promise.all(
          keys
            .filter((k) => k.startsWith(cachePrefix))
            .map((k) => caches.delete(k))
        );
      } catch {
        // Ignore CacheStorage permission restrictions
      }
    }
  }

  /**
   * Exports a portable JSON session snapshot (cookies + origin-scoped localStorage) for `profileId`.
   */
  public exportProfileSnapshot(profileId = "default"): SilasProfileSnapshot {
    const cookies = this.cookies.exportProfile(profileId);
    const localStorageEntries: Record<string, string> = {};

    if (typeof localStorage !== "undefined") {
      const prefix = `__silas_st:${profileId}:`;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) {
          const val = localStorage.getItem(k);
          if (val !== null) {
            localStorageEntries[k.slice(prefix.length)] = val;
          }
        }
      }
    }

    return {
      version: 1,
      profileId,
      exportedAt: Date.now(),
      cookies,
      localStorageEntries,
    };
  }

  /**
   * Restores a portable session snapshot into `targetProfileId` (or the snapshot's original `profileId`).
   */
  public importProfileSnapshot(
    snapshot: SilasProfileSnapshot,
    targetProfileId?: string
  ): string {
    const pid = targetProfileId || snapshot.profileId || "default";
    this.cookies.importProfile(pid, snapshot.cookies || []);
    this.persistProfileCookies(pid);

    if (typeof localStorage !== "undefined" && snapshot.localStorageEntries) {
      const prefix = `__silas_st:${pid}:`;
      for (const [scopedKey, val] of Native.entries(
        snapshot.localStorageEntries
      )) {
        localStorage.setItem(prefix + scopedKey, val);
      }
    }
    return pid;
  }

  public onTelemetry(listener: TelemetryListener): () => void {
    this.telemetryListeners.add(listener);
    return () => this.telemetryListeners.delete(listener);
  }

  private dispatchTelemetry(ev: SilasTelemetryEvent): void {
    for (const fn of this.telemetryListeners) {
      try {
        fn(ev);
      } catch {
        // Ignore
      }
    }
    for (const vp of this.viewports.values()) {
      if (vp.profileId === ev.profileId) {
        vp._notifyTelemetry(ev);
      }
    }
  }

  private persistProfileCookies(profileId: string): void {
    if (typeof localStorage === "undefined") return;
    try {
      const records = this.cookies.exportProfile(profileId);
      localStorage.setItem(
        `__silas_cookies:${profileId}`,
        Native.jsonStringify(records)
      );
    } catch {
      // Ignore quota exceeded
    }
  }

  private restorePersistedCookies(): void {
    if (typeof localStorage === "undefined") return;
    try {
      const prefix = "__silas_cookies:";
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) {
          const pid = k.slice(prefix.length);
          const raw = localStorage.getItem(k);
          if (raw) {
            this.cookies.importProfile(pid, Native.jsonParse(raw));
          }
        }
      }
    } catch {
      // Ignore corrupt cookie cache
    }
  }
}
