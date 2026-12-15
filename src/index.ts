export {
  DEFAULT_SILAS_CONFIG,
  normalizePrefix,
  resolveConfig,
  type SilasCodecKind,
  type SilasConfig,
  type SilasResourceCtx,
  type SilasShieldConfig,
  type SilasSiteRule,
  type SilasTelemetryEvent,
} from "./shared/config.js";

export {
  base64UrlDecodeBytes,
  base64UrlEncodeBytes,
  decodePayload,
  decodeSilasRoute,
  encodePayload,
  encodeSilasRoute,
  isPassthroughUrl,
  type DecodedSilasRoute,
} from "./shared/codec.js";

export {
  SilasCookieVault,
  type SilasCookieRecord,
} from "./shared/cookies.js";

export {
  buildOutboundRequestHeaders,
  computeVirtualSecFetchSite,
  getRegistrableDomain,
  isBlockedByShield,
  sanitizeInboundResponseHeaders,
} from "./shared/headers.js";

export {
  executeSilasPipeline,
  type PipelineRequestInput,
  type PipelineResponseOutput,
} from "./shared/pipeline.js";

export {
  SilasWasmEngine,
  type SilasWasmExports,
  type TimedRewriteResult,
} from "./wasm/bridge.js";

export {
  type SilasInboundResponse,
  type SilasOutboundRequest,
  type SilasTransport,
  type SilasWebSocketCallbacks,
  type SilasWebSocketChannel,
} from "./transport/types.js";

export {
  RelayTransport,
  type RelayTransportOptions,
} from "./transport/relay-transport.js";

export {
  ExternalStreamTransport,
  type ExternalRawTransportClient,
} from "./transport/external-transport.js";

export {
  SilasController,
  type SilasControllerInit,
  type SilasProfileSnapshot,
} from "./controller/controller.js";

export {
  SilasViewport,
  type SilasViewportEventMap,
  type SilasViewportOptions,
} from "./controller/viewport.js";
