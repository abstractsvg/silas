import { SilasCodecKind, SilasConfig, SilasResourceCtx } from "../shared/config.js";
import { Native } from "../shared/natives.js";

export interface SilasWasmExports {
  memory: WebAssembly.Memory;
  silas_alloc(size: number): number;
  silas_free(ptr: number, size: number): void;
  silas_result_len(): number;
  silas_configure(cfgPtr: number, cfgLen: number): number;
  silas_rewrite_html(
    htmlPtr: number,
    htmlLen: number,
    urlPtr: number,
    urlLen: number,
    isDocument: number
  ): number;
  silas_rewrite_css(
    cssPtr: number,
    cssLen: number,
    basePtr: number,
    baseLen: number
  ): number;
  silas_rewrite_js(
    jsPtr: number,
    jsLen: number,
    pagePtr: number,
    pageLen: number,
    scriptPtr: number,
    scriptLen: number,
    isModule: number
  ): number;
  silas_encode_url(
    rawPtr: number,
    rawLen: number,
    basePtr: number,
    baseLen: number,
    ctxPtr: number,
    ctxLen: number
  ): number;
  silas_decode_route(routePtr: number, routeLen: number): number;
}

export interface WasmRewriteConfigPayload {
  prefix: string;
  runtime_global: string;
  runtime_script: string;
  wasm_url: string;
  codec: SilasCodecKind;
  cipher_key: string;
  profile_id: string;
  viewport_id: string;
  inject_bootstrap: boolean;
}

export interface TimedRewriteResult {
  output: string;
  durationMicros: number;
}

const encoder = new Native.TextEncoder();
const decoder = new Native.TextDecoder();

/**
 * High-speed zero-bindgen linear memory bridge over `silas.wasm`.
 * Supports both asynchronous loading (Controller / Service Worker / Node)
 * and synchronous instantiation (in-page runtime for `eval()`, `innerHTML`, and `document.write()`).
 */
export class SilasWasmEngine {
  private readonly exports: SilasWasmExports;
  public readonly compiledModule: WebAssembly.Module;
  private lastConfigJson = "";

  public constructor(mod: WebAssembly.Module, instance: WebAssembly.Instance) {
    this.compiledModule = mod;
    this.exports = instance.exports as unknown as SilasWasmExports;
  }

  public static async loadFromUrl(wasmUrl: string): Promise<SilasWasmEngine> {
    if (!Native.Fetch) {
      throw new Error("Global fetch is unavailable to load silas.wasm");
    }
    const res = await Native.Fetch(wasmUrl);
    if (!res.ok) {
      throw new Error(`Failed to fetch silas.wasm (${res.status} ${res.statusText})`);
    }
    const bytes = await res.arrayBuffer();
    return SilasWasmEngine.loadFromBytes(bytes);
  }

  public static async loadFromBytes(
    bytes: BufferSource
  ): Promise<SilasWasmEngine> {
    const view =
      bytes instanceof Uint8Array
        ? bytes
        : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    assertWasmMagic(view);
    const { module, instance } = await WebAssembly.instantiate(view, {});
    return new SilasWasmEngine(module, instance);
  }

  public static fromBytesSync(bytes: BufferSource): SilasWasmEngine {
    const view =
      bytes instanceof Uint8Array
        ? bytes
        : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    assertWasmMagic(view);
    const mod = new WebAssembly.Module(view);
    const instance = new WebAssembly.Instance(mod, {});
    return new SilasWasmEngine(mod, instance);
  }

  public static fromModuleSync(mod: WebAssembly.Module): SilasWasmEngine {
    const instance = new WebAssembly.Instance(mod, {});
    return new SilasWasmEngine(mod, instance);
  }

  private writeStr(str: string): [number, number] {
    if (!str) return [0, 0];
    const encoded = encoder.encode(str);
    const len = encoded.byteLength;
    const ptr = this.exports.silas_alloc(len);
    if (!ptr) {
      throw new Error(`silas.wasm allocation failed for ${len} bytes`);
    }
    const mem = new Uint8Array(this.exports.memory.buffer);
    mem.set(encoded, ptr);
    return [ptr, len];
  }

  private freeSlice(ptr: number, len: number): void {
    if (ptr && len > 0) {
      this.exports.silas_free(ptr, len);
    }
  }

  private readResult(outPtr: number): string {
    const outLen = this.exports.silas_result_len();
    if (!outPtr || outLen === 0) return "";
    const view = new Uint8Array(this.exports.memory.buffer, outPtr, outLen);
    return decoder.decode(view);
  }

  public configure(
    cfg: SilasConfig,
    options?: {
      profileId?: string;
      viewportId?: string;
      injectBootstrap?: boolean;
    }
  ): void {
    const payload: WasmRewriteConfigPayload = {
      prefix: cfg.prefix,
      runtime_global: cfg.runtimeGlobal,
      runtime_script: cfg.assets.runtime,
      wasm_url: cfg.assets.wasm,
      codec: cfg.codec,
      cipher_key: cfg.cipherKey,
      profile_id: options?.profileId ?? cfg.defaultProfile ?? "default",
      viewport_id: options?.viewportId ?? "",
      inject_bootstrap: options?.injectBootstrap ?? true,
    };
    const json = Native.jsonStringify(payload);
    if (json === this.lastConfigJson) return;

    const [ptr, len] = this.writeStr(json);
    try {
      const ok = this.exports.silas_configure(ptr, len);
      if (!ok) {
        throw new Error("silas.wasm rejected configuration payload");
      }
      this.lastConfigJson = json;
    } finally {
      this.freeSlice(ptr, len);
    }
  }

  public rewriteHtml(
    html: string,
    pageUrl: string,
    isDocument = true
  ): TimedRewriteResult {
    const t0 = nowMicros();
    const [hPtr, hLen] = this.writeStr(html);
    const [uPtr, uLen] = this.writeStr(pageUrl);
    try {
      const outPtr = this.exports.silas_rewrite_html(
        hPtr,
        hLen,
        uPtr,
        uLen,
        isDocument ? 1 : 0
      );
      return {
        output: this.readResult(outPtr),
        durationMicros: Math.max(1, Math.round(nowMicros() - t0)),
      };
    } finally {
      this.freeSlice(hPtr, hLen);
      this.freeSlice(uPtr, uLen);
    }
  }

  public rewriteCss(css: string, baseUrl: string): TimedRewriteResult {
    const t0 = nowMicros();
    const [cPtr, cLen] = this.writeStr(css);
    const [bPtr, bLen] = this.writeStr(baseUrl);
    try {
      const outPtr = this.exports.silas_rewrite_css(cPtr, cLen, bPtr, bLen);
      return {
        output: this.readResult(outPtr),
        durationMicros: Math.max(1, Math.round(nowMicros() - t0)),
      };
    } finally {
      this.freeSlice(cPtr, cLen);
      this.freeSlice(bPtr, bLen);
    }
  }

  public rewriteJs(
    js: string,
    pageUrl: string,
    scriptUrl: string,
    isModule = false
  ): TimedRewriteResult {
    const t0 = nowMicros();
    const [jPtr, jLen] = this.writeStr(js);
    const [pPtr, pLen] = this.writeStr(pageUrl);
    const [sPtr, sLen] = this.writeStr(scriptUrl || pageUrl);
    try {
      const outPtr = this.exports.silas_rewrite_js(
        jPtr,
        jLen,
        pPtr,
        pLen,
        sPtr,
        sLen,
        isModule ? 1 : 0
      );
      return {
        output: this.readResult(outPtr),
        durationMicros: Math.max(1, Math.round(nowMicros() - t0)),
      };
    } finally {
      this.freeSlice(jPtr, jLen);
      this.freeSlice(pPtr, pLen);
      this.freeSlice(sPtr, sLen);
    }
  }

  public encodeUrl(
    rawUrl: string,
    baseUrl: string,
    ctx: SilasResourceCtx = "raw"
  ): string {
    const [rPtr, rLen] = this.writeStr(rawUrl);
    const [bPtr, bLen] = this.writeStr(baseUrl);
    const [cPtr, cLen] = this.writeStr(ctx);
    try {
      const outPtr = this.exports.silas_encode_url(
        rPtr,
        rLen,
        bPtr,
        bLen,
        cPtr,
        cLen
      );
      return this.readResult(outPtr);
    } finally {
      this.freeSlice(rPtr, rLen);
      this.freeSlice(bPtr, bLen);
      this.freeSlice(cPtr, cLen);
    }
  }

  public decodeRoute(
    routeOrUrl: string
  ): { ctx: SilasResourceCtx; profile: string; url: string } | null {
    const [ptr, len] = this.writeStr(routeOrUrl);
    try {
      const outPtr = this.exports.silas_decode_route(ptr, len);
      const json = this.readResult(outPtr);
      if (!json) return null;
      return Native.jsonParse(json);
    } finally {
      this.freeSlice(ptr, len);
    }
  }
}

function assertWasmMagic(view: Uint8Array): void {
  if (
    view.byteLength < 8 ||
    view[0] !== 0x00 ||
    view[1] !== 0x61 ||
    view[2] !== 0x73 ||
    view[3] !== 0x6d
  ) {
    throw new Error(
      "Invalid silas.wasm binary: expected WebAssembly magic header (\\0asm)"
    );
  }
}

function nowMicros(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now() * 1000;
  }
  return Date.now() * 1000;
}
