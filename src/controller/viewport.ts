import { decodeSilasRoute, encodeSilasRoute } from "../shared/codec.js";
import { SilasTelemetryEvent } from "../shared/config.js";
import { Native } from "../shared/natives.js";
import type { SilasController } from "./controller.js";

export interface SilasViewportOptions {
  /** Existing iframe element to bind, or omit to create a pre-configured iframe */
  iframe?: HTMLIFrameElement;
  /** Isolated container profile ID (default: `"default"`). Different profiles isolate cookies, storage, and caches! */
  profileId?: string;
  /** Custom search engine template for non-URL omnibox queries */
  searchTemplate?: string;
}

export interface SilasViewportEventMap {
  urlchange: { url: string; title: string; profileId: string };
  load: { url: string; title: string };
  telemetry: SilasTelemetryEvent;
}

type Listener<T> = (payload: T) => void;

let vpCounter = 0;

/**
 * Manages a single virtualized browser tab/frame inside Silas.
 * Pre-configured with full hardware/media feature permissions for cloud gaming (GeForce NOW),
 * WASM workers (Chess.com), media playback (TikTok/Instagram), and embedded verification frames (Turnstile).
 */
export class SilasViewport {
  public readonly id: string;
  public readonly iframe: HTMLIFrameElement;
  public profileId: string;
  private readonly controller: SilasController;
  private readonly searchTemplate: string;
  private currentUrl = "about:blank";
  private currentTitle = "New Tab";
  private historyStack: string[] = [];
  private historyIndex = -1;
  private listeners = new Native.Map<
    keyof SilasViewportEventMap,
    Set<Listener<any>>
  >();

  public constructor(
    controller: SilasController,
    options?: SilasViewportOptions
  ) {
    this.id = `vp_${++vpCounter}_${Date.now().toString(36)}`;
    this.controller = controller;
    this.profileId = options?.profileId || controller.config.defaultProfile || "default";
    this.searchTemplate =
      options?.searchTemplate || "https://www.google.com/search?q=%s";

    this.iframe = options?.iframe ?? document.createElement("iframe");
    this.configureIframeAttributes();
    this.bindIframeLoadListener();
  }

  private configureIframeAttributes(): void {
    this.iframe.dataset.silasViewport = this.id;
    this.iframe.dataset.silasProfile = this.profileId;
    if (!this.iframe.getAttribute("allow")) {
      this.iframe.setAttribute(
        "allow",
        [
          "autoplay",
          "fullscreen",
          "gamepad",
          "clipboard-read",
          "clipboard-write",
          "encrypted-media",
          "picture-in-picture",
          "microphone",
          "camera",
          "midi",
        ].join("; ")
      );
    }
  }

  private bindIframeLoadListener(): void {
    this.iframe.addEventListener("load", () => {
      try {
        const win = this.iframe.contentWindow;
        const doc = this.iframe.contentDocument;
        if (win?.location?.href) {
          const decoded = decodeSilasRoute(
            win.location.href,
            this.controller.config
          );
          if (decoded) {
            this.currentUrl = decoded.targetUrl;
          }
        }
        if (doc?.title) {
          this.currentTitle = doc.title;
        }
      } catch {
        // Ignore cross-origin frame errors
      }
      this.emit("load", { url: this.currentUrl, title: this.currentTitle });
      this.emit("urlchange", {
        url: this.currentUrl,
        title: this.currentTitle,
        profileId: this.profileId,
      });
    });
  }

  public get url(): string {
    return this.currentUrl;
  }

  public get title(): string {
    return this.currentTitle;
  }

  /**
   * Resolves user input (full URL, bare domain like `chess.com`, or search query) into a target URL.
   */
  public resolveInput(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return "about:blank";
    if (trimmed === "about:blank") return trimmed;

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      return trimmed;
    }

    // Bare domain or localhost:port detection
    if (
      !trimmed.includes(" ") &&
      (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed) ||
        /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(trimmed) ||
        /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:\d+)?(\/.*)?$/.test(trimmed))
    ) {
      const isLocal =
        /^localhost/i.test(trimmed) || /^127\./.test(trimmed);
      return `${isLocal ? "http" : "https"}://${trimmed}`;
    }

    return this.searchTemplate.replace("%s", encodeURIComponent(trimmed));
  }

  public navigate(inputOrUrl: string): string {
    const resolved = this.resolveInput(inputOrUrl);
    if (resolved === "about:blank") {
      this.currentUrl = "about:blank";
      this.iframe.src = "about:blank";
      return resolved;
    }

    const proxied = encodeSilasRoute(
      resolved,
      resolved,
      "doc",
      this.controller.config,
      this.profileId
    );

    this.currentUrl = resolved;
    if (this.historyStack[this.historyIndex] !== resolved) {
      this.historyStack = this.historyStack.slice(0, this.historyIndex + 1);
      this.historyStack.push(resolved);
      this.historyIndex = this.historyStack.length - 1;
    }

    this.iframe.src = proxied;
    this.emit("urlchange", {
      url: this.currentUrl,
      title: this.currentTitle,
      profileId: this.profileId,
    });
    return resolved;
  }

  public back(): void {
    try {
      this.iframe.contentWindow?.history.back();
    } catch {
      if (this.historyIndex > 0) {
        this.historyIndex--;
        this.navigate(this.historyStack[this.historyIndex]);
      }
    }
  }

  public forward(): void {
    try {
      this.iframe.contentWindow?.history.forward();
    } catch {
      if (this.historyIndex + 1 < this.historyStack.length) {
        this.historyIndex++;
        this.navigate(this.historyStack[this.historyIndex]);
      }
    }
  }

  public reload(): void {
    try {
      this.iframe.contentWindow?.location.reload();
    } catch {
      if (this.currentUrl && this.currentUrl !== "about:blank") {
        this.navigate(this.currentUrl);
      }
    }
  }

  /**
   * Switches this viewport to a different isolated container profile and reloads.
   */
  public switchProfile(newProfileId: string): void {
    this.profileId = newProfileId || "default";
    this.iframe.dataset.silasProfile = this.profileId;
    if (this.currentUrl && this.currentUrl !== "about:blank") {
      this.navigate(this.currentUrl);
    }
  }

  /** @internal Called by SilasController when runtime posts urlchange */
  public _handleRuntimeUrlChange(url: string, title?: string): void {
    this.currentUrl = url;
    if (title) this.currentTitle = title;
    this.emit("urlchange", {
      url: this.currentUrl,
      title: this.currentTitle,
      profileId: this.profileId,
    });
  }

  /** @internal */
  public _notifyTelemetry(ev: SilasTelemetryEvent): void {
    this.emit("telemetry", ev);
  }

  public on<K extends keyof SilasViewportEventMap>(
    event: K,
    listener: Listener<SilasViewportEventMap[K]>
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Native.Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  private emit<K extends keyof SilasViewportEventMap>(
    event: K,
    payload: SilasViewportEventMap[K]
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch {
        // Ignore listener exception
      }
    }
  }

  public destroy(): void {
    this.listeners.clear();
    this.controller._unregisterViewport(this.id);
    if (this.iframe.parentNode) {
      this.iframe.parentNode.removeChild(this.iframe);
    }
  }
}
