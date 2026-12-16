import {
  decodeSilasRoute,
  encodeSilasRoute,
  isPassthroughUrl,
} from "../shared/codec.js";
import {
  resolveConfig,
  SilasCodecKind,
  SilasConfig,
  SilasResourceCtx,
} from "../shared/config.js";
import { SilasCookieVault } from "../shared/cookies.js";
import {
  installNativeFunctionMasking,
  maskFunction,
  Native,
} from "../shared/natives.js";
import { buildWorkerPreamble } from "../shared/pipeline.js";
import { RelayTransport } from "../transport/relay-transport.js";
import { SilasWasmEngine } from "../wasm/bridge.js";

interface RuntimeBootPayload {
  url: string;
  base: string;
  prefix: string;
  global: string;
  wasm: string;
  codec: SilasCodecKind;
  cipherKey: string;
  profile: string;
  viewport: string;
  isWorker?: boolean;
}

const WASM_CACHE_SYM: symbol = Symbol.for("silas.wasm.compiled");
const REALM_API_SYM: symbol = Symbol.for("silas.realm.api");
const ORIGINAL_ATTR_PREFIX = "data-silas-orig-";

const PRISTINE_LOCAL_STORAGE: Storage | null = (() => {
  try {
    return typeof globalThis.localStorage !== "undefined"
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
})();

const PRISTINE_SESSION_STORAGE: Storage | null = (() => {
  try {
    return typeof globalThis.sessionStorage !== "undefined"
      ? globalThis.sessionStorage
      : null;
  } catch {
    return null;
  }
})();

(function bootSilasRealm() {
  const rawGlobal = globalThis as Record<PropertyKey, any>;

  // Prevent double-initialization in the same realm
  if (rawGlobal[REALM_API_SYM]) return;

  const bootPayload: RuntimeBootPayload | undefined = rawGlobal.__silas_init;
  try {
    delete rawGlobal.__silas_init;
  } catch {
    rawGlobal.__silas_init = undefined;
  }

  // Self-erase bootstrap `<script data-silas-boot="1">` tags before any guest script runs
  if (typeof document !== "undefined" && document.querySelectorAll) {
    try {
      const bootNodes = document.querySelectorAll('script[data-silas-boot="1"]');
      bootNodes.forEach((n) => n.parentNode?.removeChild(n));
    } catch {
      // Ignore DOM cleanup errors
    }
  }

  const cfg: SilasConfig = resolveConfig({
    prefix: bootPayload?.prefix ?? "/_silas/",
    runtimeGlobal: bootPayload?.global ?? "__silas$",
    codec: bootPayload?.codec ?? "base64url",
    cipherKey: bootPayload?.cipherKey ?? "silas-v1-stream",
    assets: bootPayload
      ? {
          wasm: bootPayload.wasm,
          runtime: `${bootPayload.prefix}assets/silas.runtime.js`,
          sw: `${bootPayload.prefix}assets/silas.sw.js`,
        }
      : undefined,
  });

  // Determine initial virtual URL (from boot payload or decoded from current location)
  const decodedFromLoc = decodeSilasRoute(rawGlobal.location?.href ?? "", cfg);
  let currentVirtualUrl =
    decodedFromLoc?.targetUrl || bootPayload?.url || "https://example.com/";
  let currentBaseUrl = bootPayload?.base || currentVirtualUrl;
  const profileId =
    decodedFromLoc?.profileId || bootPayload?.profile || "default";
  const viewportId = bootPayload?.viewport || "";
  const isWorkerRealm =
    Boolean(bootPayload?.isWorker) || typeof window === "undefined";

  installNativeFunctionMasking(globalThis);

  // Obtain or synchronously compile `silas.wasm` (reusing pre-compiled WebAssembly.Module from same-origin host window if available!)
  let wasmEngine: SilasWasmEngine | null = findCachedWasmEngine(
    rawGlobal,
    cfg,
    profileId,
    viewportId
  );
  if (!wasmEngine) {
    loadWasmEngineFallback(cfg, profileId, viewportId, rawGlobal).then(
      (eng) => {
        if (eng && !wasmEngine) wasmEngine = eng;
      }
    );
  }

  function ensureWasmSync(): SilasWasmEngine | null {
    if (wasmEngine) {
      wasmEngine.configure(cfg, {
        profileId,
        viewportId,
        injectBootstrap: false,
      });
      return wasmEngine;
    }
    // Synchronous XHR fallback for early `eval()` / `innerHTML` when opened in a standalone tab without host Controller
    if (Native.XMLHttpRequest) {
      try {
        const xhr = new Native.XMLHttpRequest();
        xhr.open("GET", cfg.assets.wasm, false);
        xhr.overrideMimeType("text/plain; charset=x-user-defined");
        xhr.send(null);
        if (xhr.status === 200 && xhr.responseText) {
          const text = xhr.responseText;
          const bytes = new Uint8Array(text.length);
          for (let i = 0; i < text.length; i++) {
            bytes[i] = text.charCodeAt(i) & 0xff;
          }
          wasmEngine = SilasWasmEngine.fromBytesSync(bytes);
          rawGlobal[WASM_CACHE_SYM] = wasmEngine.compiledModule;
          wasmEngine.configure(cfg, {
            profileId,
            viewportId,
            injectBootstrap: false,
          });
          return wasmEngine;
        }
      } catch {
        // Ignore sync XHR restriction in module/worker contexts
      }
    }
    return null;
  }

  // Sync current virtual URL whenever browser location changes (hashchange, popstate, pushState)
  function getLiveVirtualUrlObj(): URL {
    try {
      const liveHref = rawGlobal.location?.href ?? "";
      const liveDecoded = decodeSilasRoute(liveHref, cfg);
      if (liveDecoded) {
        currentVirtualUrl = liveDecoded.targetUrl;
      } else if (rawGlobal.location?.hash) {
        const u = new Native.URL(currentVirtualUrl);
        u.hash = rawGlobal.location.hash;
        currentVirtualUrl = u.href;
      }
    } catch {
      // Keep last known currentVirtualUrl
    }
    try {
      return new Native.URL(currentVirtualUrl);
    } catch {
      return new Native.URL("https://example.com/");
    }
  }

  function getEffectiveBaseUrl(): string {
    if (!isWorkerRealm && typeof document !== "undefined") {
      const baseEl = document.querySelector("base[data-silas-orig-href]");
      const origBase = baseEl?.getAttribute("data-silas-orig-href");
      if (origBase) {
        try {
          return new Native.URL(origBase, getLiveVirtualUrlObj().href).href;
        } catch {
          // Fall through
        }
      }
    }
    return getLiveVirtualUrlObj().href || currentBaseUrl;
  }

  function rewriteResourceUrl(
    rawUrl: string,
    ctx: SilasResourceCtx,
    customBase?: string
  ): string {
    const str = coerceTrustedString(rawUrl);
    const routed = encodeSilasRoute(
      str,
      customBase || getEffectiveBaseUrl(),
      ctx,
      cfg,
      profileId
    );
    // Blob/data workers have no hierarchical base, so root-relative routes must be absolutized.
    if (isWorkerRealm && routed.startsWith("/")) {
      try {
        const o = new Native.URL(String(rawGlobal.location?.href)).origin;
        if (o && o !== "null") return o + routed;
      } catch {
        // keep relative
      }
    }
    return routed;
  }

  function unrewriteUrl(maybeProxied: string): string {
    if (!maybeProxied) return maybeProxied;
    const decoded = decodeSilasRoute(maybeProxied, cfg);
    return decoded ? decoded.targetUrl : maybeProxied;
  }

  function notifyHostViewportNavigation(newVirtualUrl: string): void {
    currentVirtualUrl = newVirtualUrl;
    if (!isWorkerRealm && typeof window !== "undefined") {
      try {
        // Notify host SilasController / SilasViewport if running inside a managed iframe
        if (window.top && window.top !== window) {
          Native.Reflect.apply(Window.prototype.postMessage, window.top, [
            {
              __silas_ctrl_event__: "urlchange",
              viewportId,
              profileId,
              url: newVirtualUrl,
              title: typeof document !== "undefined" ? document.title : "",
            },
            "*",
          ]);
        }
      } catch {
        // Ignore cross-frame notification error
      }
    }
  }

  function navigateVirtualLocation(target: string, replace = false): void {
    const str = coerceTrustedString(target).trim();
    if (!str) return;
    if (str.toLowerCase().startsWith("javascript:")) {
      const code = str.slice("javascript:".length);
      const rewritten = rewriteEvalCode(code, getLiveVirtualUrlObj().href);
      // eslint-disable-next-line no-eval
      (0, eval)(rewritten);
      return;
    }
    let resolved: URL;
    try {
      resolved = new Native.URL(str, getEffectiveBaseUrl());
    } catch {
      return;
    }

    // Hash-only navigation on the same virtual document
    const cur = getLiveVirtualUrlObj();
    if (
      resolved.origin === cur.origin &&
      resolved.pathname === cur.pathname &&
      resolved.search === cur.search &&
      resolved.hash !== cur.hash
    ) {
      currentVirtualUrl = resolved.href;
      rawGlobal.location.hash = resolved.hash;
      notifyHostViewportNavigation(resolved.href);
      return;
    }

    const proxied = encodeSilasRoute(
      resolved.href,
      cur.href,
      "doc",
      cfg,
      profileId
    );
    notifyHostViewportNavigation(resolved.href);
    if (replace) {
      rawGlobal.location.replace(proxied);
    } else {
      rawGlobal.location.assign(proxied);
    }
  }

  // 1. Virtual `Location` object (`__silas$.loc`)
  const locationTarget: Record<string, any> = {};
  const virtualLocation: any = new Native.Proxy(locationTarget, {
    get(_t, prop) {
      const u = getLiveVirtualUrlObj();
      switch (prop) {
        case "href":
          return u.href;
        case "protocol":
          return u.protocol;
        case "host":
          return u.host;
        case "hostname":
          return u.hostname;
        case "port":
          return u.port;
        case "pathname":
          return u.pathname;
        case "search":
          return u.search;
        case "hash":
          return u.hash;
        case "origin":
          return u.origin;
        case "ancestorOrigins":
          return { length: 0, item: () => null, contains: () => false };
        case "assign":
          return maskFunction(
            (url: string) => navigateVirtualLocation(url, false),
            "assign"
          );
        case "replace":
          return maskFunction(
            (url: string) => navigateVirtualLocation(url, true),
            "replace"
          );
        case "reload":
          return maskFunction(() => rawGlobal.location.reload(), "reload");
        case "toString":
          return maskFunction(() => getLiveVirtualUrlObj().href, "toString");
        case "valueOf":
          return maskFunction(() => virtualLocation, "valueOf");
        case Symbol.toPrimitive:
          return () => getLiveVirtualUrlObj().href;
        default:
          return undefined;
      }
    },
    set(_t, prop, value) {
      const u = getLiveVirtualUrlObj();
      const str = String(value);
      switch (prop) {
        case "href":
          navigateVirtualLocation(str, false);
          return true;
        case "protocol":
          u.protocol = str;
          navigateVirtualLocation(u.href, false);
          return true;
        case "host":
          u.host = str;
          navigateVirtualLocation(u.href, false);
          return true;
        case "hostname":
          u.hostname = str;
          navigateVirtualLocation(u.href, false);
          return true;
        case "port":
          u.port = str;
          navigateVirtualLocation(u.href, false);
          return true;
        case "pathname":
          u.pathname = str.startsWith("/") ? str : "/" + str;
          navigateVirtualLocation(u.href, false);
          return true;
        case "search":
          u.search = str;
          navigateVirtualLocation(u.href, false);
          return true;
        case "hash":
          u.hash = str;
          currentVirtualUrl = u.href;
          rawGlobal.location.hash = u.hash;
          notifyHostViewportNavigation(u.href);
          return true;
        default:
          return true;
      }
    },
    ownKeys() {
      return [
        "ancestorOrigins",
        "href",
        "origin",
        "protocol",
        "host",
        "hostname",
        "port",
        "pathname",
        "search",
        "hash",
        "assign",
        "reload",
        "replace",
        "toString",
      ];
    },
    getOwnPropertyDescriptor(_t, prop) {
      return {
        configurable: true,
        enumerable: true,
        value: (virtualLocation as any)[prop],
      };
    },
  });

  const pristinePostMessage: Function | undefined =
    !isWorkerRealm && rawGlobal.Window?.prototype?.postMessage
      ? rawGlobal.Window.prototype.postMessage
      : undefined;

  const foreignPortalCache = new Native.WeakMap<object, any>();

  function sendVirtualPostMessage(
    targetRawWin: any,
    targetApi: any | undefined,
    message: any,
    targetOriginOrOptions?: any,
    transfer?: Transferable[]
  ): void {
    let targetOrigin = "*";
    let actualTransfer = transfer;
    if (typeof targetOriginOrOptions === "string") {
      targetOrigin = targetOriginOrOptions;
    } else if (
      targetOriginOrOptions &&
      typeof targetOriginOrOptions === "object"
    ) {
      targetOrigin = targetOriginOrOptions.targetOrigin || "*";
      actualTransfer = targetOriginOrOptions.transfer;
    }

    // Incumbent (caller) realm's virtual origin!
    const senderOrigin = getLiveVirtualUrlObj().origin;
    if (targetOrigin === "/") {
      targetOrigin = senderOrigin;
    }

    if (targetOrigin !== "*" && targetApi) {
      try {
        const expectedOrigin = new Native.URL(targetOrigin).origin;
        const actualRecipientOrigin = targetApi.getVirtualOrigin();
        if (expectedOrigin !== actualRecipientOrigin) {
          return;
        }
      } catch {
        // Ignore malformed origin check
      }
    }

    const envelope = {
      __silas_vpm__: 1,
      origin: senderOrigin,
      payload: message,
    };

    const pmFn =
      targetApi?.rawPostMessage ||
      pristinePostMessage ||
      targetRawWin.postMessage;

    if (actualTransfer !== undefined) {
      Native.Reflect.apply(pmFn, targetRawWin, [envelope, "*", actualTransfer]);
    } else {
      Native.Reflect.apply(pmFn, targetRawWin, [envelope, "*"]);
    }
  }

  function getForeignWindowPortal(foreignApi: any): any {
    if (!foreignApi || foreignApi === runtimeApi) return winProxy;
    let cached = foreignPortalCache.get(foreignApi);
    if (cached) return cached;

    const boundPm = maskFunction(function postMessage(
      message: any,
      targetOriginOrOptions?: any,
      transfer?: Transferable[]
    ): void {
      sendVirtualPostMessage(
        foreignApi.rawWin,
        foreignApi,
        message,
        targetOriginOrOptions,
        transfer
      );
    },
    "postMessage");

    cached = new Native.Proxy(foreignApi.win, {
      get(target, prop) {
        if (prop === "postMessage") return boundPm;
        if (prop === REALM_API_SYM) return foreignApi;
        return Native.Reflect.get(target, prop, target);
      },
      set(target, prop, value) {
        return Native.Reflect.set(target, prop, value, target);
      },
    });
    foreignPortalCache.set(foreignApi, cached);
    return cached;
  }

  // 2. Virtual Frame Hierarchy (`top`, `parent`, `frames`) — isolates proxied root viewport from host UI
  function resolveVirtualParentWindow(): any {
    if (isWorkerRealm) return winProxy;
    try {
      const parentWin = window.parent;
      if (!parentWin || parentWin === window) return winProxy;
      const parentApi = (parentWin as any)[REALM_API_SYM];
      if (parentApi) {
        return getForeignWindowPortal(parentApi);
      }
    } catch {
      // Cross-origin frame boundary
    }
    return winProxy;
  }

  function resolveVirtualTopWindow(): any {
    if (isWorkerRealm) return winProxy;
    let curr: Window = window;
    let topProxiedApi: any = runtimeApi;
    try {
      while (curr.parent && curr.parent !== curr) {
        const pApi = (curr.parent as any)[REALM_API_SYM];
        if (!pApi) break;
        topProxiedApi = pApi;
        curr = curr.parent;
      }
    } catch {
      // Stop at highest reachable virtualized ancestor
    }
    return getForeignWindowPortal(topProxiedApi);
  }

  // Cache bound global functions so `window.addEventListener === window.addEventListener` holds!
  const boundGlobalFnCache = new Native.WeakMap<Function, Function>();

  function bindToRawGlobal(val: any): any {
    if (typeof val !== "function") return val;
    let cached = boundGlobalFnCache.get(val);
    if (cached) return cached;

    const wrapped = new Native.Proxy(val, {
      apply(target, thisArg, args) {
        const effectiveThis =
          thisArg === winProxy || thisArg === undefined ? rawGlobal : thisArg;
        return Native.Reflect.apply(target, effectiveThis, args);
      },
      construct(target, args, newTarget) {
        return Native.Reflect.construct(target, args, newTarget);
      },
    });
    maskFunction(wrapped, val);
    boundGlobalFnCache.set(val, wrapped);
    return wrapped;
  }

  // 3. Virtual `Window` / `WorkerGlobalScope` Proxy (`__silas$.win`)
  const winProxy: any = new Native.Proxy(rawGlobal, {
    get(target, prop) {
      if (prop === "location") return virtualLocation;
      if (prop === "top") return resolveVirtualTopWindow();
      if (prop === "parent") return resolveVirtualParentWindow();
      if (
        prop === "window" ||
        prop === "self" ||
        prop === "globalThis" ||
        prop === "frames"
      ) {
        return winProxy;
      }
      if (prop === "origin") return getLiveVirtualUrlObj().origin;
      if (prop === "opener") return null;
      if (prop === REALM_API_SYM) return runtimeApi;

      const val = Native.Reflect.get(target, prop, target);
      return bindToRawGlobal(val);
    },
    set(target, prop, value) {
      if (prop === "location") {
        navigateVirtualLocation(String(value), false);
        return true;
      }
      return Native.Reflect.set(target, prop, value, target);
    },
    has(target, prop) {
      if (prop === cfg.runtimeGlobal) return false;
      return Native.Reflect.has(target, prop);
    },
  });

  // Document location facade used ONLY when `__silas$.w(document).location` is accessed,
  // keeping raw `document` a genuine WebIDL `Document` everywhere else!
  const docFacade: any =
    typeof document !== "undefined"
      ? new Native.Proxy(document, {
          get(target, prop) {
            if (prop === "location") return virtualLocation;
            if (prop === "URL" || prop === "documentURI") {
              return getLiveVirtualUrlObj().href;
            }
            if (prop === "domain") return getLiveVirtualUrlObj().hostname;
            if (prop === "origin") return getLiveVirtualUrlObj().origin;
            const val = Native.Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
          set(target, prop, value) {
            if (prop === "location") {
              navigateVirtualLocation(String(value), false);
              return true;
            }
            if (prop === "domain") return true;
            return Native.Reflect.set(target, prop, value, target);
          },
        })
      : null;

  // Receiver wrapper `__silas$.w(obj)` called by rewritten JS on `.location`, `.top`, `.parent`, `.origin`, etc.
  function wrapReceiver(obj: any): any {
    if (obj === null || obj === undefined) return obj;
    if (obj === rawGlobal || obj === winProxy) return winProxy;
    if (typeof document !== "undefined" && obj === document) return docFacade;
    // Check if `obj` is another same-origin Window (e.g. `iframe.contentWindow`)
    if (typeof obj === "object" || typeof obj === "function") {
      try {
        const foreignApi = obj[REALM_API_SYM];
        if (foreignApi) return getForeignWindowPortal(foreignApi);
        // Uninitialized synchronous `about:blank` child iframe window (e.g. Discord's localStorage iframe pattern!)
        if (
          !isWorkerRealm &&
          obj !== rawGlobal &&
          obj.window === obj &&
          obj.document
        ) {
          ensureChildIframeInitialized(obj);
          return obj;
        }
      } catch {
        // Ignore cross-origin security error
      }
    }
    return obj;
  }

  function rewriteEvalCode(code: any, scriptUrl?: string): any {
    if (typeof code !== "string") {
      const coerced = coerceTrustedScript(code);
      if (coerced === null) return code;
      code = coerced;
    }
    const eng = ensureWasmSync();
    if (!eng) return code;
    const curUrl = getLiveVirtualUrlObj().href;
    return eng.rewriteJs(code, curUrl, scriptUrl || curUrl, false).output;
  }

  async function dynamicImport(
    scriptUrl: string,
    specifier: any,
    options?: any
  ): Promise<any> {
    const rawSpec = String(specifier);
    const rewritten = encodeSilasRoute(
      rawSpec,
      scriptUrl || getEffectiveBaseUrl(),
      "mod",
      cfg,
      profileId
    );
    if (options !== undefined) {
      return import(/* @vite-ignore */ rewritten);
    }
    return import(/* @vite-ignore */ rewritten);
  }

  const runtimeApi = {
    cfg,
    profileId,
    viewportId,
    rawWin: rawGlobal,
    rawPostMessage: pristinePostMessage,
    sendVirtualPostMessage,
    win: winProxy,
    self: winProxy,
    get top() {
      return resolveVirtualTopWindow();
    },
    get parent() {
      return resolveVirtualParentWindow();
    },
    frames: winProxy,
    loc: virtualLocation,
    w: wrapReceiver,
    metaUrl: (scriptUrl: string) => scriptUrl || getLiveVirtualUrlObj().href,
    meta: (scriptUrl: string) => ({
      url: scriptUrl || getLiveVirtualUrlObj().href,
      resolve: (spec: string) => {
        try {
          return new Native.URL(spec, scriptUrl || getLiveVirtualUrlObj().href)
            .href;
        } catch {
          return spec;
        }
      },
    }),
    dynamicImport,
    rewriteEval: rewriteEvalCode,
    encodeUrl: rewriteResourceUrl,
    decodeUrl: unrewriteUrl,
    getVirtualUrl: () => getLiveVirtualUrlObj().href,
    getVirtualOrigin: () => getLiveVirtualUrlObj().origin,
  };

  Native.defineProperty(rawGlobal, REALM_API_SYM, {
    value: runtimeApi,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  Native.defineProperty(rawGlobal, cfg.runtimeGlobal, {
    value: runtimeApi,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  // Install runtime Web API hooks
  installNetworkHooks(
    rawGlobal,
    cfg,
    profileId,
    viewportId,
    getLiveVirtualUrlObj,
    rewriteResourceUrl,
    unrewriteUrl,
    ensureWasmSync
  );

  installStorageAndCookieHooks(
    rawGlobal,
    profileId,
    isWorkerRealm,
    getLiveVirtualUrlObj
  );

  installFunctionConstructorHook(rawGlobal, rewriteEvalCode, getLiveVirtualUrlObj);

  if (isWorkerRealm) {
    installWorkerSpecificHooks(rawGlobal, rewriteResourceUrl);
  } else {
    installWindowAndDomHooks(
      rawGlobal,
      cfg,
      profileId,
      viewportId,
      runtimeApi,
      getLiveVirtualUrlObj,
      getEffectiveBaseUrl,
      rewriteResourceUrl,
      unrewriteUrl,
      rewriteEvalCode,
      ensureWasmSync,
      notifyHostViewportNavigation,
      ensureChildIframeInitialized
    );
  }

  function ensureChildIframeInitialized(childWin: any): void {
    const BLANK_INIT_SYM = Symbol.for("silas.blank.storage.init");
    try {
      if (!childWin || childWin[REALM_API_SYM] || childWin[BLANK_INIT_SYM]) {
        return;
      }
      if (childWin.location?.href !== "about:blank") return;
      Native.defineProperty(childWin, BLANK_INIT_SYM, {
        value: true,
        enumerable: false,
        configurable: true,
      });
      installStorageAndCookieHooks(
        childWin,
        profileId,
        false,
        getLiveVirtualUrlObj
      );
    } catch (e) {
      console.warn("SILAS_DBG", String((e as any)?.stack || e));
    }
  }
})();

// ============================================================================
// Network Virtualization: fetch, Request, Response, XHR, WebSocket, Worker, Beacon, EventSource
// ============================================================================

function installNetworkHooks(
  rawGlobal: Record<string, any>,
  cfg: SilasConfig,
  profileId: string,
  viewportId: string,
  getVirtualUrl: () => URL,
  rewriteUrl: (u: string, ctx: SilasResourceCtx) => string,
  unrewriteUrl: (u: string) => string,
  ensureWasmSync: () => SilasWasmEngine | null
): void {
  const VIRTUAL_REQ_URL = Symbol("silas.req.url");
  const blobRegistry = new Native.Map<string, Blob>();

  // 1. Track Blob URLs (`URL.createObjectURL`) so `new Worker(blobUrl)` rewrites Worker code in WASM!
  if (rawGlobal.URL && typeof rawGlobal.URL.createObjectURL === "function") {
    const rawCreateObjUrl = rawGlobal.URL.createObjectURL;
    const rawRevokeObjUrl = rawGlobal.URL.revokeObjectURL;

    rawGlobal.URL.createObjectURL = maskFunction(function createObjectURL(
      obj: Blob | MediaSource
    ): string {
      const url = Native.Reflect.apply(
        rawCreateObjUrl,
        rawGlobal.URL,
        [obj]
      ) as string;
      if (typeof Blob !== "undefined" && obj instanceof Blob) {
        blobRegistry.set(url, obj);
      }
      return url;
    },
    rawCreateObjUrl);

    if (typeof rawRevokeObjUrl === "function") {
      rawGlobal.URL.revokeObjectURL = maskFunction(function revokeObjectURL(
        url: string
      ): void {
        blobRegistry.delete(url);
        return Native.Reflect.apply(rawRevokeObjUrl, rawGlobal.URL, [url]);
      },
      rawRevokeObjUrl);
    }
  }

  // 2. `Request` constructor & `Request.prototype.url` + `Response.prototype.url`
  if (rawGlobal.Request) {
    const RawRequest = rawGlobal.Request;
    const reqUrlDesc = Native.getOwnPropertyDescriptor(
      RawRequest.prototype,
      "url"
    );

    const ProxiedRequest = new Native.Proxy(RawRequest, {
      construct(target, args, newTarget) {
        let virtualHref = "";
        if (typeof args[0] === "string" || args[0] instanceof Native.URL) {
          const rawStr = String(args[0]);
          try {
            virtualHref = new Native.URL(rawStr, getVirtualUrl().href).href;
          } catch {
            virtualHref = rawStr;
          }
          args[0] = rewriteUrl(rawStr, "raw");
        } else if (args[0] && typeof args[0] === "object" && args[0][VIRTUAL_REQ_URL]) {
          virtualHref = args[0][VIRTUAL_REQ_URL];
        }
        const instance = Native.Reflect.construct(target, args, newTarget);
        if (virtualHref) {
          Native.defineProperty(instance, VIRTUAL_REQ_URL, {
            value: virtualHref,
            enumerable: false,
          });
        }
        return instance;
      },
    });
    maskFunction(ProxiedRequest, RawRequest);
    rawGlobal.Request = ProxiedRequest;

    if (reqUrlDesc?.get) {
      const origGet = reqUrlDesc.get;
      const getUrl = maskFunction(function url(this: Request): string {
        if ((this as any)[VIRTUAL_REQ_URL]) return (this as any)[VIRTUAL_REQ_URL];
        return unrewriteUrl(Native.Reflect.apply(origGet, this, []));
      }, origGet);
      Native.defineProperty(RawRequest.prototype, "url", {
        ...reqUrlDesc,
        get: getUrl,
      });
    }
  }

  if (rawGlobal.Response) {
    const resUrlDesc = Native.getOwnPropertyDescriptor(
      rawGlobal.Response.prototype,
      "url"
    );
    if (resUrlDesc?.get) {
      const origGet = resUrlDesc.get;
      Native.defineProperty(rawGlobal.Response.prototype, "url", {
        ...resUrlDesc,
        get: maskFunction(function url(this: Response): string {
          return unrewriteUrl(Native.Reflect.apply(origGet, this, []));
        }, origGet),
      });
    }
  }

  // 3. `fetch(input, init)`
  if (typeof rawGlobal.fetch === "function") {
    const rawFetch = rawGlobal.fetch;
    rawGlobal.fetch = maskFunction(function fetch(
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      if (typeof input === "string" || input instanceof Native.URL) {
        input = rewriteUrl(String(input), "raw");
      }
      return Native.Reflect.apply(rawFetch, rawGlobal, [input, init]);
    },
    rawFetch);
  }

  // 4. `XMLHttpRequest` (`open` & `responseURL`)
  if (rawGlobal.XMLHttpRequest) {
    const XHRProto = rawGlobal.XMLHttpRequest.prototype;
    const rawOpen = XHRProto.open;
    XHRProto.open = maskFunction(function open(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      async = true,
      username?: string | null,
      password?: string | null
    ): void {
      const rewritten = rewriteUrl(String(url), "raw");
      return Native.Reflect.apply(rawOpen, this, [
        method,
        rewritten,
        async,
        username,
        password,
      ]);
    },
    rawOpen);

    const respUrlDesc = Native.getOwnPropertyDescriptor(XHRProto, "responseURL");
    if (respUrlDesc?.get) {
      const origGet = respUrlDesc.get;
      Native.defineProperty(XHRProto, "responseURL", {
        ...respUrlDesc,
        get: maskFunction(function responseURL(this: XMLHttpRequest): string {
          return unrewriteUrl(Native.Reflect.apply(origGet, this, []));
        }, origGet),
      });
    }
  }

  // 5. `Navigator.prototype.sendBeacon`
  if (
    rawGlobal.Navigator &&
    typeof rawGlobal.Navigator.prototype.sendBeacon === "function"
  ) {
    const rawBeacon = rawGlobal.Navigator.prototype.sendBeacon;
    rawGlobal.Navigator.prototype.sendBeacon = maskFunction(function sendBeacon(
      this: Navigator,
      url: string | URL,
      data?: BodyInit | null
    ): boolean {
      const rewritten = rewriteUrl(String(url), "raw");
      return Native.Reflect.apply(rawBeacon, this, [rewritten, data]);
    },
    rawBeacon);
  }

  // 6. `EventSource`
  if (rawGlobal.EventSource) {
    const RawES = rawGlobal.EventSource;
    const esUrlDesc = Native.getOwnPropertyDescriptor(RawES.prototype, "url");
    rawGlobal.EventSource = maskFunction(
      new Native.Proxy(RawES, {
        construct(target, args, newTarget) {
          if (args[0] !== undefined) {
            args[0] = rewriteUrl(String(args[0]), "raw");
          }
          return Native.Reflect.construct(target, args, newTarget);
        },
      }),
      RawES
    );
    if (esUrlDesc?.get) {
      const origGet = esUrlDesc.get;
      Native.defineProperty(RawES.prototype, "url", {
        ...esUrlDesc,
        get: maskFunction(function url(this: EventSource): string {
          return unrewriteUrl(Native.Reflect.apply(origGet, this, []));
        }, origGet),
      });
    }
  }

  // 7. Virtual `WebSocket` (supports Discord binary ETF/zlib-stream, Chess.com live sockets, custom Origin & cookies!)
  if (rawGlobal.WebSocket) {
    const relayTransport = new RelayTransport({
      relayEndpoint: cfg.relayEndpoint,
      wsTunnelEndpoint: cfg.wsTunnelEndpoint,
    });

    class SilasVirtualWebSocket extends EventTarget {
      public static readonly CONNECTING = 0;
      public static readonly OPEN = 1;
      public static readonly CLOSING = 2;
      public static readonly CLOSED = 3;

      public readonly CONNECTING = 0;
      public readonly OPEN = 1;
      public readonly CLOSING = 2;
      public readonly CLOSED = 3;

      public readonly url: string;
      public readyState = 0;
      public protocol = "";
      public extensions = "";
      public bufferedAmount = 0;
      public binaryType: BinaryType = "blob";

      public onopen: ((this: WebSocket, ev: Event) => any) | null = null;
      public onmessage: ((this: WebSocket, ev: MessageEvent) => any) | null = null;
      public onclose: ((this: WebSocket, ev: CloseEvent) => any) | null = null;
      public onerror: ((this: WebSocket, ev: Event) => any) | null = null;

      private channel: ReturnType<RelayTransport["connectWebSocket"]>;

      public constructor(url: string | URL, protocols?: string | string[]) {
        super();
        const curPage = getVirtualUrl();
        let resolved: URL;
        try {
          resolved = new Native.URL(String(url), curPage.href);
          if (resolved.protocol === "http:") resolved.protocol = "ws:";
          if (resolved.protocol === "https:") resolved.protocol = "wss:";
        } catch {
          throw new DOMException(`The URL '${String(url)}' is invalid.`, "SyntaxError");
        }
        this.url = resolved.href;

        const protoList =
          typeof protocols === "string"
            ? [protocols]
            : Array.isArray(protocols)
            ? protocols
            : [];

        const reqHeaders: [string, string][] = [["origin", curPage.origin]];
        if (typeof document !== "undefined" && document.cookie) {
          reqHeaders.push(["cookie", document.cookie]);
        }

        this.channel = relayTransport.connectWebSocket(
          this.url,
          protoList,
          reqHeaders,
          {
            onOpen: (selectedProto) => {
              if (this.readyState !== 0) return;
              this.readyState = 1;
              this.protocol = selectedProto;
              const ev = new Event("open");
              if (typeof this.onopen === "function") this.onopen.call(this as any, ev);
              this.dispatchEvent(ev);
            },
            onMessage: (rawData) => {
              if (this.readyState !== 1) return;
              let payload: any = rawData;
              if (rawData instanceof ArrayBuffer && this.binaryType === "blob") {
                payload = new Native.Blob([rawData]);
              }
              const ev = new MessageEvent("message", {
                data: payload,
                origin: resolved.origin,
              });
              if (typeof this.onmessage === "function") {
                this.onmessage.call(this as any, ev);
              }
              this.dispatchEvent(ev);
            },
            onClose: (code, reason) => {
              if (this.readyState === 3) return;
              this.readyState = 3;
              const ev = new CloseEvent("close", {
                code,
                reason,
                wasClean: code === 1000,
              });
              if (typeof this.onclose === "function") this.onclose.call(this as any, ev);
              this.dispatchEvent(ev);
            },
            onError: () => {
              const ev = new Event("error");
              if (typeof this.onerror === "function") this.onerror.call(this as any, ev);
              this.dispatchEvent(ev);
            },
          }
        );
      }

      public send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (this.readyState === 0) {
          throw new DOMException(
            "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.",
            "InvalidStateError"
          );
        }
        if (this.readyState !== 1) return;
        if (typeof Blob !== "undefined" && data instanceof Blob) {
          data.arrayBuffer().then((buf) => this.channel.send(buf));
        } else {
          this.channel.send(data as any);
        }
      }

      public close(code?: number, reason?: string): void {
        if (this.readyState === 2 || this.readyState === 3) return;
        this.readyState = 2;
        this.channel.close(code, reason);
      }
    }

    maskFunction(SilasVirtualWebSocket, rawGlobal.WebSocket);
    rawGlobal.WebSocket = SilasVirtualWebSocket;
  }

  // 8. `Worker` & `SharedWorker` (including `blob:` Worker WASM rewriting for Chess.com Stockfish, Discord, TikTok!)
  if (rawGlobal.Worker) {
    const RawWorker = rawGlobal.Worker;
    rawGlobal.Worker = maskFunction(
      new Native.Proxy(RawWorker, {
        construct(target, args, newTarget) {
          const rawScript = coerceTrustedString(args[0]);
          const opts: WorkerOptions | undefined = args[1];
          const isMod = opts?.type === "module";

          if (rawScript.startsWith("blob:")) {
            const trackedBlob = blobRegistry.get(rawScript);
            if (trackedBlob) {
              // Rewrite Blob worker asynchronously via Bootstrap Loader Blob!
              const virtualHref = getVirtualUrl().href;
              const absoluteRuntime = new Native.URL(
                cfg.assets.runtime,
                rawGlobal.location.origin
              ).href;
              const absoluteWasm = new Native.URL(
                cfg.assets.wasm,
                rawGlobal.location.origin
              ).href;
              const bootCfg = {
                ...cfg,
                assets: {
                  ...cfg.assets,
                  runtime: absoluteRuntime,
                  wasm: absoluteWasm,
                },
              };
              const preamble = buildWorkerPreamble(
                virtualHref,
                profileId,
                viewportId,
                isMod,
                bootCfg
              );
              const syncEng = ensureWasmSync();
              if (syncEng && (trackedBlob as any).__silasText) {
                const rewritten = syncEng.rewriteJs(
                  (trackedBlob as any).__silasText,
                  virtualHref,
                  virtualHref,
                  isMod
                ).output;
                const newBlob = new Native.Blob([preamble, rewritten], {
                  type: "application/javascript",
                });
                args[0] = URL.createObjectURL(newBlob);
              } else {
                // Prepend runtime preamble directly to existing Blob slice!
                const newBlob = new Native.Blob([preamble, trackedBlob], {
                  type: "application/javascript",
                });
                args[0] = URL.createObjectURL(newBlob);
              }
              return Native.Reflect.construct(target, args, newTarget);
            }
          }

          let proxied = rewriteUrl(rawScript, "wk");
          if (isMod) {
            proxied += (proxied.includes("?") ? "&" : "?") + "__silas_mod=1";
          }
          args[0] = proxied;
          return Native.Reflect.construct(target, args, newTarget);
        },
      }),
      RawWorker
    );
  }

  // Capture string/array parts passed into `new Blob(parts, opts)` when JS MIME type is used so `new Worker(blobUrl)` can synchronously WASM-rewrite it!
  if (rawGlobal.Blob) {
    const RawBlob = rawGlobal.Blob;
    rawGlobal.Blob = maskFunction(
      new Native.Proxy(RawBlob, {
        construct(target, args, newTarget) {
          const instance = Native.Reflect.construct(target, args, newTarget);
          const parts = args[0];
          if (Array.isArray(parts) && parts.every((p) => typeof p === "string")) {
            Native.defineProperty(instance, "__silasText", {
              value: parts.join(""),
              enumerable: false,
            });
          }
          return instance;
        },
      }),
      RawBlob
    );
  }

  // 9a. Hide Silas' own runtime assets from the Performance timeline lists.
  if (rawGlobal.Performance?.prototype) {
    const assetNeedle = `${cfg.prefix}assets/`;
    for (const m of ["getEntries", "getEntriesByType", "getEntriesByName"]) {
      const orig = rawGlobal.Performance.prototype[m];
      if (typeof orig !== "function") continue;
      rawGlobal.Performance.prototype[m] = maskFunction(function (this: Performance, ...a: any[]) {
        const list = Native.Reflect.apply(orig, this, a) as PerformanceEntry[];
        return list.filter((e) => {
          try {
            return !Native.Reflect.apply(
              Native.getOwnPropertyDescriptor(rawGlobal.PerformanceEntry.prototype, "name")!.get!,
              e,
              []
            ).includes(assetNeedle);
          } catch {
            return true;
          }
        });
      }, orig);
    }
  }

  // 9. `PerformanceEntry.prototype.name` unrewriting (prevents `/_silas/...` leaks to Turnstile & GeForce NOW timing checks!)
  if (rawGlobal.PerformanceEntry) {
    const nameDesc = Native.getOwnPropertyDescriptor(
      rawGlobal.PerformanceEntry.prototype,
      "name"
    );
    if (nameDesc?.get) {
      const origGet = nameDesc.get;
      Native.defineProperty(rawGlobal.PerformanceEntry.prototype, "name", {
        ...nameDesc,
        get: maskFunction(function name(this: PerformanceEntry): string {
          return unrewriteUrl(Native.Reflect.apply(origGet, this, []));
        }, origGet),
      });
    }
  }
}

// ============================================================================
// Profile-Isolated Storage, IndexedDB, BroadcastChannel, and Cookie Hooks
// ============================================================================

function installStorageAndCookieHooks(
  targetGlobal: Record<string, any>,
  profileId: string,
  isWorkerRealm: boolean,
  getVirtualUrl: () => URL
): void {
  // 1. `BroadcastChannel` isolated by `(profileId, virtualOrigin)`
  if (targetGlobal.BroadcastChannel) {
    const RawBC = targetGlobal.BroadcastChannel;
    const bcNameDesc = Native.getOwnPropertyDescriptor(RawBC.prototype, "name");
    const BC_ORIG_NAME = Symbol("silas.bc.name");
    targetGlobal.BroadcastChannel = maskFunction(
      new Native.Proxy(RawBC, {
        construct(target, args, newTarget) {
          const origName = String(args[0]);
          const scopedName = `silas:${profileId}:${getVirtualUrl().origin}:${origName}`;
          const inst = Native.Reflect.construct(target, [scopedName], newTarget);
          Native.defineProperty(inst, BC_ORIG_NAME, {
            value: origName,
            enumerable: false,
          });
          return inst;
        },
      }),
      RawBC
    );
    if (bcNameDesc?.get) {
      const origGet = bcNameDesc.get;
      Native.defineProperty(RawBC.prototype, "name", {
        ...bcNameDesc,
        get: maskFunction(function name(this: BroadcastChannel): string {
          return (
            (this as any)[BC_ORIG_NAME] ??
            Native.Reflect.apply(origGet, this, [])
          );
        }, origGet),
      });
    }
  }

  // 2. `IDBFactory` (`indexedDB.open`, `deleteDatabase`, `databases`) isolated by `(profileId, virtualOrigin)`
  if (targetGlobal.IDBFactory) {
    const IDBProto = targetGlobal.IDBFactory.prototype;
    const getPrefix = () => `__silas_${profileId}_${getVirtualUrl().origin}__`;

    if (typeof IDBProto.open === "function") {
      const rawOpen = IDBProto.open;
      IDBProto.open = maskFunction(function open(
        this: IDBFactory,
        name: string,
        version?: number
      ) {
        const prefixed = getPrefix() + String(name);
        return version !== undefined
          ? Native.Reflect.apply(rawOpen, this, [prefixed, version])
          : Native.Reflect.apply(rawOpen, this, [prefixed]);
      },
      rawOpen);
    }

    if (typeof IDBProto.deleteDatabase === "function") {
      const rawDel = IDBProto.deleteDatabase;
      IDBProto.deleteDatabase = maskFunction(function deleteDatabase(
        this: IDBFactory,
        name: string
      ) {
        return Native.Reflect.apply(rawDel, this, [getPrefix() + String(name)]);
      },
      rawDel);
    }

    if (typeof IDBProto.databases === "function") {
      const rawDbs = IDBProto.databases;
      IDBProto.databases = maskFunction(async function databases(
        this: IDBFactory
      ) {
        const all: IDBDatabaseInfo[] = await Native.Reflect.apply(
          rawDbs,
          this,
          []
        );
        const pref = getPrefix();
        return all
          .filter((d) => d.name && d.name.startsWith(pref))
          .map((d) => ({ ...d, name: d.name!.slice(pref.length) }));
      },
      rawDbs);
    }
  }

  // 3. `CacheStorage` (`caches`) isolated by `(profileId, virtualOrigin)`
  if (targetGlobal.CacheStorage) {
    const CSProto = targetGlobal.CacheStorage.prototype;
    const getCachePrefix = () => `silas:${profileId}:${getVirtualUrl().origin}:`;
    for (const method of ["open", "has", "delete"] as const) {
      if (typeof CSProto[method] === "function") {
        const rawFn = CSProto[method];
        CSProto[method] = maskFunction(function (
          this: CacheStorage,
          cacheName: string
        ) {
          return Native.Reflect.apply(rawFn, this, [
            getCachePrefix() + String(cacheName),
          ]);
        },
        rawFn);
      }
    }
    if (typeof CSProto.keys === "function") {
      const rawKeys = CSProto.keys;
      CSProto.keys = maskFunction(async function keys(this: CacheStorage) {
        const list: string[] = await Native.Reflect.apply(rawKeys, this, []);
        const pref = getCachePrefix();
        return list
          .filter((k) => k.startsWith(pref))
          .map((k) => k.slice(pref.length));
      }, rawKeys);
    }
  }

  if (isWorkerRealm) return;

  // 4. `localStorage` & `sessionStorage` full Proxy isolated by `(profileId, virtualOrigin)`
  // Backed by the live host realm's pristine Storage so detached `about:blank` iframes (Discord pattern) keep working after `.remove()`!
  for (const kind of ["localStorage", "sessionStorage"] as const) {
    try {
      const rawBacking: Storage | null =
        kind === "localStorage"
          ? PRISTINE_LOCAL_STORAGE
          : PRISTINE_SESSION_STORAGE;
      if (!rawBacking) continue;

      const prefixForNow = () =>
        `__silas_st:${profileId}:${getVirtualUrl().origin}:`;

      const listScopedKeys = (): string[] => {
        const pref = prefixForNow();
        const keys: string[] = [];
        for (let i = 0; i < rawBacking.length; i++) {
          const k = rawBacking.key(i);
          if (k && k.startsWith(pref)) {
            keys.push(k.slice(pref.length));
          }
        }
        return keys;
      };

      const virtualStorage = new Native.Proxy(rawBacking, {
        get(_t, prop) {
          if (prop === "length") return listScopedKeys().length;
          if (prop === "getItem") {
            return maskFunction(
              (key: string) => rawBacking.getItem(prefixForNow() + String(key)),
              "getItem"
            );
          }
          if (prop === "setItem") {
            return maskFunction((key: string, val: string) => {
              rawBacking.setItem(prefixForNow() + String(key), String(val));
            }, "setItem");
          }
          if (prop === "removeItem") {
            return maskFunction((key: string) => {
              rawBacking.removeItem(prefixForNow() + String(key));
            }, "removeItem");
          }
          if (prop === "clear") {
            return maskFunction(() => {
              const pref = prefixForNow();
              for (const k of listScopedKeys()) {
                rawBacking.removeItem(pref + k);
              }
            }, "clear");
          }
          if (prop === "key") {
            return maskFunction(
              (index: number) => listScopedKeys()[index] ?? null,
              "key"
            );
          }
          if (typeof prop === "string") {
            const val = rawBacking.getItem(prefixForNow() + prop);
            return val !== null ? val : undefined;
          }
          return undefined;
        },
        set(_t, prop, value) {
          if (typeof prop === "string") {
            rawBacking.setItem(prefixForNow() + prop, String(value));
          }
          return true;
        },
        deleteProperty(_t, prop) {
          if (typeof prop === "string") {
            rawBacking.removeItem(prefixForNow() + prop);
          }
          return true;
        },
        ownKeys() {
          return listScopedKeys();
        },
        getOwnPropertyDescriptor(_t, prop) {
          if (typeof prop === "string") {
            const val = rawBacking.getItem(prefixForNow() + prop);
            if (val !== null) {
              return {
                configurable: true,
                enumerable: true,
                writable: true,
                value: val,
              };
            }
          }
          return undefined;
        },
      });

      Native.defineProperty(targetGlobal, kind, {
        configurable: true,
        enumerable: true,
        get: maskFunction(() => virtualStorage, `get ${kind}`),
      });
    } catch {
      // Storage disabled in sandboxed iframe
    }
  }

  // 5. `document.cookie` backed by profile-isolated SilasCookieVault + localStorage persistence + Controller sync!
  if (targetGlobal.Document) {
    const localVault = new SilasCookieVault();
    const storageRef: Storage | null = PRISTINE_LOCAL_STORAGE;

    const vaultStorageKey = `__silas_cookies:${profileId}`;
    const reloadVaultFromDisk = () => {
      try {
        const raw = storageRef?.getItem(vaultStorageKey);
        if (raw) {
          localVault.importProfile(profileId, Native.jsonParse(raw));
        }
      } catch {
        // Ignore storage read error
      }
    };
    const saveVaultToDisk = () => {
      try {
        const exported = localVault.exportProfile(profileId);
        storageRef?.setItem(vaultStorageKey, Native.jsonStringify(exported));
        // Sync updated document.cookie up to SilasController so HTTP requests carry it immediately!
        if (typeof window !== "undefined" && window.top && window.top !== window) {
          Native.Reflect.apply(Window.prototype.postMessage, window.top, [
            {
              __silas_ctrl_event__: "cookiesync",
              profileId,
              records: exported,
            },
            "*",
          ]);
        }
      } catch {
        // Ignore storage write error
      }
    };

    reloadVaultFromDisk();

    const DocProto = targetGlobal.Document.prototype;
    const origCookieDesc = Native.getOwnPropertyDescriptor(DocProto, "cookie");
    Native.defineProperty(DocProto, "cookie", {
      configurable: true,
      enumerable: true,
      get: maskFunction(function getCookie(): string {
        reloadVaultFromDisk();
        return localVault.getDocumentCookieString(
          profileId,
          getVirtualUrl().href
        );
      }, origCookieDesc?.get || "get cookie"),
      set: maskFunction(function setCookie(val: string): void {
        reloadVaultFromDisk();
        localVault.setFromDocumentCookie(
          profileId,
          getVirtualUrl().href,
          String(val)
        );
        saveVaultToDisk();
      }, origCookieDesc?.set || "set cookie"),
    });
  }
}

// ============================================================================
// Function Constructor Hook (`new Function(...)`)
// ============================================================================

function installFunctionConstructorHook(
  rawGlobal: Record<string, any>,
  rewriteEvalCode: (code: any, scriptUrl?: string) => any,
  getVirtualUrl: () => URL
): void {
  const RawFunction = rawGlobal.Function;
  if (!RawFunction) return;

  const ProxiedFunction = new Native.Proxy(RawFunction, {
    apply(target, thisArg, args) {
      if (args.length > 0) {
        const lastIdx = args.length - 1;
        args[lastIdx] = rewriteEvalCode(args[lastIdx], getVirtualUrl().href);
      }
      return Native.Reflect.apply(target, thisArg, args);
    },
    construct(target, args, newTarget) {
      if (args.length > 0) {
        const lastIdx = args.length - 1;
        args[lastIdx] = rewriteEvalCode(args[lastIdx], getVirtualUrl().href);
      }
      return Native.Reflect.construct(target, args, newTarget);
    },
  });

  maskFunction(ProxiedFunction, RawFunction);
  rawGlobal.Function = ProxiedFunction;
  try {
    Native.defineProperty(RawFunction.prototype, "constructor", {
      value: ProxiedFunction,
      writable: true,
      configurable: true,
    });
  } catch {
    // Ignore frozen prototype
  }
}

// ============================================================================
// Worker-only `importScripts` Hook
// ============================================================================

function installWorkerSpecificHooks(
  rawGlobal: Record<string, any>,
  rewriteUrl: (u: string, ctx: SilasResourceCtx) => string
): void {
  if (typeof rawGlobal.importScripts === "function") {
    const rawImportScripts = rawGlobal.importScripts;
    rawGlobal.importScripts = maskFunction(function importScripts(
      ...urls: string[]
    ): void {
      const rewritten = urls.map((u) => rewriteUrl(String(u), "js"));
      return Native.Reflect.apply(rawImportScripts, rawGlobal, rewritten);
    },
    rawImportScripts);
  }
}

// ============================================================================
// Window, History, Cross-Origin postMessage Bus, ServiceWorker Sandbox, & DOM Hooks
// ============================================================================

function installWindowAndDomHooks(
  rawGlobal: Record<string, any>,
  cfg: SilasConfig,
  profileId: string,
  viewportId: string,
  runtimeApi: any,
  getVirtualUrl: () => URL,
  getBaseUrl: () => string,
  rewriteUrl: (u: string, ctx: SilasResourceCtx, base?: string) => string,
  unrewriteUrl: (u: string) => string,
  rewriteEvalCode: (code: any, scriptUrl?: string) => any,
  ensureWasmSync: () => SilasWasmEngine | null,
  notifyNav: (newUrl: string) => void,
  ensureChildIframeInitialized: (win: any) => void
): void {
  // 1. Cross-Origin `postMessage` & `MessageEvent` Virtualization (Turnstile, OAuth, Discord, Chess.com embeds!)
  if (rawGlobal.Window && rawGlobal.MessageEvent) {
    const rawPostMessage = rawGlobal.Window.prototype.postMessage;
    rawGlobal.Window.prototype.postMessage = maskFunction(function postMessage(
      this: Window,
      message: any,
      targetOriginOrOptions?: any,
      transfer?: Transferable[]
    ): void {
      const targetApi = (this as any)?.[REALM_API_SYM];
      const realTargetWin = targetApi?.rawWin || this;
      return runtimeApi.sendVirtualPostMessage(
        realTargetWin,
        targetApi,
        message,
        targetOriginOrOptions,
        transfer
      );
    },
    rawPostMessage);

    const MEProto = rawGlobal.MessageEvent.prototype;
    const origDataDesc = Native.getOwnPropertyDescriptor(MEProto, "data");
    const origOriginDesc = Native.getOwnPropertyDescriptor(MEProto, "origin");
    const origSourceDesc = Native.getOwnPropertyDescriptor(MEProto, "source");

    if (origDataDesc?.get) {
      const rawGetData = origDataDesc.get;
      Native.defineProperty(MEProto, "data", {
        ...origDataDesc,
        get: maskFunction(function data(this: MessageEvent): any {
          const raw = Native.Reflect.apply(rawGetData, this, []);
          if (raw && typeof raw === "object" && raw.__silas_vpm__ === 1) {
            return raw.payload;
          }
          return raw;
        }, rawGetData),
      });

      if (origOriginDesc?.get) {
        const rawGetOrigin = origOriginDesc.get;
        Native.defineProperty(MEProto, "origin", {
          ...origOriginDesc,
          get: maskFunction(function origin(this: MessageEvent): string {
            const raw = Native.Reflect.apply(rawGetData, this, []);
            if (raw && typeof raw === "object" && raw.__silas_vpm__ === 1) {
              return raw.origin;
            }
            const fallback = Native.Reflect.apply(rawGetOrigin, this, []);
            if (fallback === rawGlobal.location.origin) {
              return getVirtualUrl().origin;
            }
            return fallback;
          }, rawGetOrigin),
        });
      }
    }

    if (origSourceDesc?.get) {
      const rawGetSource = origSourceDesc.get;
      Native.defineProperty(MEProto, "source", {
        ...origSourceDesc,
        get: maskFunction(function source(this: MessageEvent): any {
          const src = Native.Reflect.apply(rawGetSource, this, []);
          return runtimeApi.w(src);
        }, rawGetSource),
      });
    }
  }

  // 2. `window.open` rewriting
  if (typeof rawGlobal.open === "function") {
    const rawWinOpen = rawGlobal.open;
    rawGlobal.open = maskFunction(function open(
      url?: string | URL,
      target?: string,
      features?: string
    ) {
      const proxied =
        url && String(url) !== "about:blank"
          ? rewriteUrl(String(url), "doc")
          : url;
      const opened = Native.Reflect.apply(rawWinOpen, rawGlobal, [
        proxied,
        target,
        features,
      ]);
      if (opened) ensureChildIframeInitialized(opened);
      return runtimeApi.w(opened);
    },
    rawWinOpen);
  }

  // 3. `History.prototype.pushState` & `replaceState` + `popstate`/`hashchange` listeners
  if (rawGlobal.History) {
    const HistProto = rawGlobal.History.prototype;
    for (const method of ["pushState", "replaceState"] as const) {
      const rawFn = HistProto[method];
      if (typeof rawFn !== "function") continue;
      HistProto[method] = maskFunction(function (
        this: History,
        data: any,
        unused: string,
        url?: string | URL | null
      ) {
        let newVirtualHref = getVirtualUrl().href;
        let rewrittenArg: string | undefined;
        if (url !== undefined && url !== null && String(url) !== "") {
          const cur = getVirtualUrl();
          const target = new Native.URL(String(url), cur.href);
          if (target.origin !== cur.origin) {
            throw new DOMException(
              `Failed to execute '${method}' on 'History': A history state object with URL '${target.href}' cannot be created in a document with origin '${cur.origin}'.`,
              "SecurityError"
            );
          }
          newVirtualHref = target.href;
          rewrittenArg = encodeSilasRoute(
            target.href,
            cur.href,
            "doc",
            cfg,
            profileId
          );
        }
        const res = Native.Reflect.apply(
          rawFn,
          this,
          rewrittenArg !== undefined ? [data, unused, rewrittenArg] : [data, unused]
        );
        notifyNav(newVirtualHref);
        return res;
      },
      rawFn);
    }

    rawGlobal.addEventListener("popstate", () => {
      notifyNav(getVirtualUrl().href);
    });
    rawGlobal.addEventListener("hashchange", () => {
      notifyNav(getVirtualUrl().href);
    });
  }

  // 4. `Document` metadata getters (`URL`, `documentURI`, `baseURI`, `domain`, `referrer`, `origin`)
  if (rawGlobal.Document) {
    const DocProto = rawGlobal.Document.prototype;
    for (const prop of ["URL", "documentURI"] as const) {
      const desc = Native.getOwnPropertyDescriptor(DocProto, prop);
      if (desc?.get) {
        Native.defineProperty(DocProto, prop, {
          ...desc,
          get: maskFunction(() => getVirtualUrl().href, desc.get),
        });
      }
    }
    const baseDesc = Native.getOwnPropertyDescriptor(DocProto, "baseURI");
    if (baseDesc?.get && rawGlobal.Node) {
      Native.defineProperty(rawGlobal.Node.prototype, "baseURI", {
        configurable: true,
        enumerable: true,
        get: maskFunction(() => getBaseUrl(), baseDesc.get),
      });
    }
    const domDesc = Native.getOwnPropertyDescriptor(DocProto, "domain");
    if (domDesc?.get) {
      Native.defineProperty(DocProto, "domain", {
        configurable: true,
        enumerable: true,
        get: maskFunction(() => getVirtualUrl().hostname, domDesc.get),
        set: maskFunction(() => {}, domDesc.set || "set domain"),
      });
    }
    const refDesc = Native.getOwnPropertyDescriptor(DocProto, "referrer");
    if (refDesc?.get) {
      const origRefGet = refDesc.get;
      Native.defineProperty(DocProto, "referrer", {
        ...refDesc,
        get: maskFunction(function referrer(this: Document): string {
          const rawRef = Native.Reflect.apply(origRefGet, this, []);
          const decoded = decodeSilasRoute(rawRef, cfg);
          return decoded ? decoded.targetUrl : "";
        }, origRefGet),
      });
    }
  }

  // 5. Virtualize `navigator.serviceWorker` so guest pages (Google, Discord, TikTok) cannot hijack or inspect Silas's host Service Worker!
  if (rawGlobal.Navigator && rawGlobal.Navigator.prototype) {
    const swDesc = Native.getOwnPropertyDescriptor(
      rawGlobal.Navigator.prototype,
      "serviceWorker"
    );
    if (swDesc) {
      const virtualSwContainer = new EventTarget() as any;
      virtualSwContainer.controller = null;
      virtualSwContainer.ready = new Native.Promise(() => {}); // Remains pending calmly without throwing
      virtualSwContainer.register = maskFunction(async () => {
        const fakeReg = new EventTarget() as any;
        fakeReg.scope = getVirtualUrl().origin + "/";
        fakeReg.installing = null;
        fakeReg.waiting = null;
        fakeReg.active = null;
        fakeReg.update = async () => fakeReg;
        fakeReg.unregister = async () => true;
        return fakeReg;
      }, "register");
      virtualSwContainer.getRegistration = maskFunction(
        async () => undefined,
        "getRegistration"
      );
      virtualSwContainer.getRegistrations = maskFunction(
        async () => [],
        "getRegistrations"
      );
      virtualSwContainer.startMessages = maskFunction(() => {}, "startMessages");

      Native.defineProperty(rawGlobal.Navigator.prototype, "serviceWorker", {
        configurable: true,
        enumerable: true,
        get: maskFunction(() => virtualSwContainer, "get serviceWorker"),
      });
    }
  }

  // 6. DOM Sinks: `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `writeln` (with Google TrustedTypes support!)
  const rewriteHtmlFragmentSync = (rawHtml: any, isDoc = false): string => {
    const htmlStr = coerceTrustedString(rawHtml);
    if (!htmlStr) return htmlStr;
    const eng = ensureWasmSync();
    if (!eng) return htmlStr;
    return eng.rewriteHtml(htmlStr, getBaseUrl(), isDoc).output;
  };

  for (const Cls of [rawGlobal.Element, rawGlobal.ShadowRoot]) {
    if (!Cls?.prototype) continue;
    const innerDesc = Native.getOwnPropertyDescriptor(
      Cls.prototype,
      "innerHTML"
    );
    if (innerDesc?.set) {
      const origSet = innerDesc.set;
      Native.defineProperty(Cls.prototype, "innerHTML", {
        ...innerDesc,
        set: maskFunction(function setInnerHTML(
          this: Element,
          val: any
        ): void {
          const tag = (this as Element).tagName?.toLowerCase();
          if (tag === "script") {
            const rewrittenJs = rewriteEvalCode(String(val), getBaseUrl());
            return Native.Reflect.apply(origSet, this, [rewrittenJs]);
          }
          if (tag === "style") {
            const eng = ensureWasmSync();
            const outCss = eng
              ? eng.rewriteCss(coerceTrustedString(val), getBaseUrl()).output
              : coerceTrustedString(val);
            return Native.Reflect.apply(origSet, this, [outCss]);
          }
          const rewritten = rewriteHtmlFragmentSync(val, false);
          return Native.Reflect.apply(origSet, this, [rewritten]);
        },
        origSet),
      });
    }
  }

  if (rawGlobal.Element?.prototype) {
    const ElProto = rawGlobal.Element.prototype;
    const outerDesc = Native.getOwnPropertyDescriptor(ElProto, "outerHTML");
    if (outerDesc?.set) {
      const origSet = outerDesc.set;
      Native.defineProperty(ElProto, "outerHTML", {
        ...outerDesc,
        set: maskFunction(function setOuterHTML(this: Element, val: any): void {
          return Native.Reflect.apply(origSet, this, [
            rewriteHtmlFragmentSync(val, false),
          ]);
        }, origSet),
      });
    }

    if (typeof ElProto.insertAdjacentHTML === "function") {
      const rawInsertAdj = ElProto.insertAdjacentHTML;
      ElProto.insertAdjacentHTML = maskFunction(function insertAdjacentHTML(
        this: Element,
        position: InsertPosition,
        text: any
      ): void {
        return Native.Reflect.apply(rawInsertAdj, this, [
          position,
          rewriteHtmlFragmentSync(text, false),
        ]);
      },
      rawInsertAdj);
    }

    // `setAttribute` & `getAttribute` virtualization
    const rawSetAttr = ElProto.setAttribute;
    const rawGetAttr = ElProto.getAttribute;

    ElProto.setAttribute = maskFunction(function setAttribute(
      this: Element,
      name: string,
      value: any
    ): void {
      const lower = String(name).toLowerCase();
      const tag = this.tagName?.toLowerCase() || "";
      const strVal = coerceTrustedString(value);

      if ((tag === "script" || tag === "link") && lower === "integrity") {
        return Native.Reflect.apply(rawSetAttr, this, [
          "data-silas-integrity",
          strVal,
        ]);
      }
      if (lower === "nonce") {
        return Native.Reflect.apply(rawSetAttr, this, [
          "data-silas-nonce",
          strVal,
        ]);
      }

      if (lower === "style") {
        const eng = ensureWasmSync();
        const rewrittenCss = eng
          ? eng.rewriteCss(strVal, getBaseUrl()).output
          : strVal;
        return Native.Reflect.apply(rawSetAttr, this, [name, rewrittenCss]);
      }

      if (lower.startsWith("on") && lower.length > 2) {
        const rewrittenJs = rewriteEvalCode(strVal, getBaseUrl());
        return Native.Reflect.apply(rawSetAttr, this, [name, rewrittenJs]);
      }

      if (lower === "srcset" || lower === "imagesrcset") {
        Native.Reflect.apply(rawSetAttr, this, [
          ORIGINAL_ATTR_PREFIX + lower,
          strVal,
        ]);
        const rewrittenSrcset = strVal
          .split(",")
          .map((part) => {
            const t = part.trim();
            if (!t) return "";
            const [u, ...rest] = t.split(/\s+/);
            return [rewriteUrl(u, "raw"), ...rest].join(" ");
          })
          .filter(Boolean)
          .join(", ");
        return Native.Reflect.apply(rawSetAttr, this, [name, rewrittenSrcset]);
      }

      const urlCtx = classifyDomAttrCtx(this, tag, lower);
      if (urlCtx) {
        Native.Reflect.apply(rawSetAttr, this, [
          ORIGINAL_ATTR_PREFIX + lower,
          strVal,
        ]);
        if (strVal.trim().toLowerCase().startsWith("javascript:")) {
          const code = strVal.trim().slice("javascript:".length);
          return Native.Reflect.apply(rawSetAttr, this, [
            name,
            "javascript:" + rewriteEvalCode(code, getBaseUrl()),
          ]);
        }
        return Native.Reflect.apply(rawSetAttr, this, [
          name,
          rewriteUrl(strVal, urlCtx),
        ]);
      }

      return Native.Reflect.apply(rawSetAttr, this, [name, strVal]);
    },
    rawSetAttr);

    ElProto.getAttribute = maskFunction(function getAttribute(
      this: Element,
      name: string
    ): string | null {
      const lower = String(name).toLowerCase();
      const origStored = Native.Reflect.apply(rawGetAttr, this, [
        ORIGINAL_ATTR_PREFIX + lower,
      ]) as string | null;
      if (origStored !== null) return origStored;
      const val = Native.Reflect.apply(rawGetAttr, this, [name]) as
        | string
        | null;
      if (val && (lower === "src" || lower === "href" || lower === "action")) {
        return unrewriteUrl(val);
      }
      return val;
    },
    rawGetAttr);
  }

  // `document.write` & `document.writeln`
  if (rawGlobal.Document?.prototype) {
    const DocProto = rawGlobal.Document.prototype;
    for (const method of ["write", "writeln"] as const) {
      const rawWrite = DocProto[method];
      if (typeof rawWrite !== "function") continue;
      DocProto[method] = maskFunction(function (
        this: Document,
        ...chunks: any[]
      ): void {
        const joined = chunks.map(coerceTrustedString).join("");
        const rewritten = rewriteHtmlFragmentSync(joined, false);
        return Native.Reflect.apply(rawWrite, this, [rewritten]);
      },
      rawWrite);
    }
  }

  // 7. Typed Element URL property descriptors (`HTMLScriptElement.src`, `HTMLImageElement.src`, `HTMLAnchorElement.href`/parts, `HTMLIFrameElement.src`/`contentWindow`, etc.)
  hookElementUrlProp(rawGlobal.HTMLScriptElement, "src", (el) =>
    (el as HTMLScriptElement).type === "module" ? "mod" : "js"
  );
  hookElementUrlProp(rawGlobal.HTMLImageElement, "src", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLMediaElement, "src", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLSourceElement, "src", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLEmbedElement, "src", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLTrackElement, "src", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLInputElement, "src", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLInputElement, "formAction", () => "doc");
  hookElementUrlProp(rawGlobal.HTMLButtonElement, "formAction", () => "doc");
  hookElementUrlProp(rawGlobal.HTMLFormElement, "action", () => "doc");
  hookElementUrlProp(rawGlobal.HTMLObjectElement, "data", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLVideoElement, "poster", () => "raw");
  hookElementUrlProp(rawGlobal.HTMLLinkElement, "href", (el) => {
    const rel = ((el as HTMLLinkElement).rel || "").toLowerCase();
    if (rel.includes("stylesheet")) return "css";
    if (rel.includes("modulepreload")) return "mod";
    return "raw";
  });
  hookElementUrlProp(rawGlobal.HTMLIFrameElement, "src", () => "doc");

  // `HTMLIFrameElement.prototype.contentWindow` & `srcdoc` (crucial for Discord localStorage iframe & Turnstile widgets!)
  if (rawGlobal.HTMLIFrameElement?.prototype) {
    const IFrameProto = rawGlobal.HTMLIFrameElement.prototype;
    const cwDesc = Native.getOwnPropertyDescriptor(
      IFrameProto,
      "contentWindow"
    );
    if (cwDesc?.get) {
      const origCwGet = cwDesc.get;
      Native.defineProperty(IFrameProto, "contentWindow", {
        ...cwDesc,
        get: maskFunction(function contentWindow(
          this: HTMLIFrameElement
        ): Window | null {
          const cw = Native.Reflect.apply(origCwGet, this, []);
          if (cw) {
            ensureChildIframeInitialized(cw);
            return runtimeApi.w(cw);
          }
          return null;
        },
        origCwGet),
      });
    }

    const srcdocDesc = Native.getOwnPropertyDescriptor(IFrameProto, "srcdoc");
    if (srcdocDesc?.set) {
      const origSet = srcdocDesc.set;
      Native.defineProperty(IFrameProto, "srcdoc", {
        ...srcdocDesc,
        set: maskFunction(function setSrcdoc(
          this: HTMLIFrameElement,
          val: any
        ): void {
          return Native.Reflect.apply(origSet, this, [
            rewriteHtmlFragmentSync(val, true),
          ]);
        },
        origSet),
      });
    }
  }

  // `HTMLAnchorElement` & `HTMLAreaElement` URL decomposition (`href`, `origin`, `host`, `hostname`, `pathname`, `protocol`, `port`, `search`, `hash`)
  for (const LinkCls of [
    rawGlobal.HTMLAnchorElement,
    rawGlobal.HTMLAreaElement,
  ]) {
    if (!LinkCls?.prototype) continue;
    const proto = LinkCls.prototype;
    const hrefDesc = Native.getOwnPropertyDescriptor(proto, "href");
    if (!hrefDesc?.get || !hrefDesc?.set) continue;
    const origGetHref = hrefDesc.get;
    const origSetHref = hrefDesc.set;

    const getVirtualAnchorUrl = (el: Element): URL | null => {
      const rawHref = Native.Reflect.apply(origGetHref, el, []);
      if (!rawHref) return null;
      const unrewritten = unrewriteUrl(rawHref);
      try {
        return new Native.URL(unrewritten, getBaseUrl());
      } catch {
        return null;
      }
    };

    Native.defineProperty(proto, "href", {
      ...hrefDesc,
      get: maskFunction(function href(this: Element): string {
        const rawHref = Native.Reflect.apply(origGetHref, this, []);
        return unrewriteUrl(rawHref);
      }, origGetHref),
      set: maskFunction(function setHref(this: Element, val: any): void {
        const str = coerceTrustedString(val);
        if (str.trim().toLowerCase().startsWith("javascript:")) {
          const code = str.trim().slice("javascript:".length);
          Native.Reflect.apply(origSetHref, this, [
            "javascript:" + rewriteEvalCode(code, getBaseUrl()),
          ]);
          return;
        }
        Native.Reflect.apply(origSetHref, this, [rewriteUrl(str, "doc")]);
      }, origSetHref),
    });

    for (const part of [
      "origin",
      "protocol",
      "host",
      "hostname",
      "port",
      "pathname",
      "search",
      "hash",
    ] as const) {
      const partDesc = Native.getOwnPropertyDescriptor(proto, part);
      if (!partDesc?.get) continue;
      Native.defineProperty(proto, part, {
        ...partDesc,
        get: maskFunction(function (this: Element): string {
          const u = getVirtualAnchorUrl(this);
          return u ? (u as any)[part] : "";
        }, partDesc.get),
        set: partDesc.set
          ? maskFunction(function (this: Element, v: string): void {
              const u = getVirtualAnchorUrl(this);
              if (!u) return;
              (u as any)[part] = v;
              Native.Reflect.apply(origSetHref, this, [
                rewriteUrl(u.href, "doc"),
              ]);
            }, partDesc.set)
          : undefined,
      });
    }
  }

  // 8. `CSSStyleSheet` (`insertRule`, `replaceSync`, `replace`)
  if (rawGlobal.CSSStyleSheet?.prototype) {
    const SheetProto = rawGlobal.CSSStyleSheet.prototype;
    if (typeof SheetProto.insertRule === "function") {
      const rawInsert = SheetProto.insertRule;
      SheetProto.insertRule = maskFunction(function insertRule(
        this: CSSStyleSheet,
        rule: string,
        index?: number
      ): number {
        const eng = ensureWasmSync();
        const rewritten = eng
          ? eng.rewriteCss(String(rule), getBaseUrl()).output
          : rule;
        return index !== undefined
          ? Native.Reflect.apply(rawInsert, this, [rewritten, index])
          : Native.Reflect.apply(rawInsert, this, [rewritten]);
      },
      rawInsert);
    }
    if (typeof SheetProto.replaceSync === "function") {
      const rawRepSync = SheetProto.replaceSync;
      SheetProto.replaceSync = maskFunction(function replaceSync(
        this: CSSStyleSheet,
        text: string
      ): void {
        const eng = ensureWasmSync();
        const rewritten = eng
          ? eng.rewriteCss(String(text), getBaseUrl()).output
          : text;
        return Native.Reflect.apply(rawRepSync, this, [rewritten]);
      },
      rawRepSync);
    }
    if (typeof SheetProto.replace === "function") {
      const rawRep = SheetProto.replace;
      SheetProto.replace = maskFunction(function replace(
        this: CSSStyleSheet,
        text: string
      ): Promise<CSSStyleSheet> {
        const eng = ensureWasmSync();
        const rewritten = eng
          ? eng.rewriteCss(String(text), getBaseUrl()).output
          : text;
        return Native.Reflect.apply(rawRep, this, [rewritten]);
      },
      rawRep);
    }
  }

  function hookElementUrlProp(
    Cls: any,
    prop: string,
    ctxResolver: (el: Element) => SilasResourceCtx
  ): void {
    if (!Cls?.prototype) return;
    const desc = Native.getOwnPropertyDescriptor(Cls.prototype, prop);
    if (!desc?.get || !desc?.set) return;
    const origGet = desc.get;
    const origSet = desc.set;

    Native.defineProperty(Cls.prototype, prop, {
      ...desc,
      get: maskFunction(function (this: Element): string {
        return unrewriteUrl(Native.Reflect.apply(origGet, this, []));
      }, origGet),
      set: maskFunction(function (this: Element, val: any): void {
        const str = coerceTrustedString(val);
        if (!str || isPassthroughUrl(str)) {
          Native.Reflect.apply(origSet, this, [str]);
          return;
        }
        const ctx = ctxResolver(this);
        Native.Reflect.apply(origSet, this, [rewriteUrl(str, ctx)]);
      }, origSet),
    });
  }
}

function classifyDomAttrCtx(
  el: Element,
  tagLower: string,
  attrLower: string
): SilasResourceCtx | null {
  if (tagLower === "script" && attrLower === "src") {
    return (el as HTMLScriptElement).type === "module" ? "mod" : "js";
  }
  if (tagLower === "link" && attrLower === "href") {
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    if (rel.includes("stylesheet")) return "css";
    if (rel.includes("modulepreload")) return "mod";
    return "raw";
  }
  if (
    (tagLower === "a" || tagLower === "area" || tagLower === "base") &&
    attrLower === "href"
  ) {
    return "doc";
  }
  if ((tagLower === "iframe" || tagLower === "frame") && attrLower === "src") {
    return "doc";
  }
  if (tagLower === "form" && attrLower === "action") return "doc";
  if (
    (tagLower === "button" || tagLower === "input") &&
    attrLower === "formaction"
  ) {
    return "doc";
  }
  if (
    attrLower === "src" ||
    attrLower === "poster" ||
    attrLower === "data" ||
    attrLower === "background"
  ) {
    return "raw";
  }
  return null;
}

function findCachedWasmEngine(
  rawGlobal: Record<PropertyKey, any>,
  cfg: SilasConfig,
  profileId: string,
  viewportId: string
): SilasWasmEngine | null {
  const candidates: Record<PropertyKey, any>[] = [rawGlobal];
  try {
    if (typeof window !== "undefined") {
      if (window.parent && window.parent !== window) {
        candidates.push(window.parent as any);
      }
      if (window.top && window.top !== window) {
        candidates.push(window.top as any);
      }
    }
  } catch {
    // Ignore cross-origin access
  }

  for (const win of candidates) {
    try {
      const mod = win?.[WASM_CACHE_SYM];
      if (mod instanceof WebAssembly.Module) {
        rawGlobal[WASM_CACHE_SYM] = mod;
        const eng = SilasWasmEngine.fromModuleSync(mod);
        eng.configure(cfg, {
          profileId,
          viewportId,
          injectBootstrap: false,
        });
        return eng;
      }
    } catch {
      // Ignore
    }
  }
  return null;
}

async function loadWasmEngineFallback(
  cfg: SilasConfig,
  profileId: string,
  viewportId: string,
  rawGlobal: Record<PropertyKey, any>
): Promise<SilasWasmEngine | null> {
  try {
    const eng = await SilasWasmEngine.loadFromUrl(cfg.assets.wasm);
    rawGlobal[WASM_CACHE_SYM] = eng.compiledModule;
    eng.configure(cfg, {
      profileId,
      viewportId,
      injectBootstrap: false,
    });
    return eng;
  } catch {
    return null;
  }
}

function coerceTrustedString(val: any): string {
  if (typeof val === "string") return val;
  if (val === null || val === undefined) return "";
  return String(val);
}

function coerceTrustedScript(val: any): string | null {
  if (typeof val === "string") return val;
  const TS = (globalThis as any).TrustedScript;
  if (val && typeof val === "object" && typeof TS === "function" && val instanceof TS) {
    return String(val);
  }
  return null;
}
