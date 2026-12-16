/**
 * Captures pristine global intrinsics at load time so guest scripts that monkey-patch
 * globals (e.g., `URL`, `Array.prototype.map`, `Function.prototype.toString`, `Reflect`)
 * cannot tamper with Silas internals, and provides native signature masking (`[native code]`)
 * for stealth compatibility with strict integrity widgets (e.g. Turnstile, Discord, Google).
 */

export const Native = {
  URL: globalThis.URL,
  Fetch: globalThis.fetch ? globalThis.fetch.bind(globalThis) : undefined,
  Request: globalThis.Request,
  Response: globalThis.Response,
  Headers: globalThis.Headers,
  WebSocket: globalThis.WebSocket,
  XMLHttpRequest: globalThis.XMLHttpRequest,
  Worker: globalThis.Worker,
  SharedWorker: globalThis.SharedWorker,
  Blob: globalThis.Blob,
  Map: globalThis.Map,
  WeakMap: globalThis.WeakMap,
  Set: globalThis.Set,
  WeakSet: globalThis.WeakSet,
  Proxy: globalThis.Proxy,
  Reflect: globalThis.Reflect,
  Promise: globalThis.Promise,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
  defineProperty: Object.defineProperty,
  getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
  getOwnPropertyDescriptors: Object.getOwnPropertyDescriptors,
  getPrototypeOf: Object.getPrototypeOf,
  setPrototypeOf: Object.setPrototypeOf,
  keys: Object.keys,
  entries: Object.entries,
  fromEntries: Object.fromEntries,
  assign: Object.assign,
  create: Object.create,
  fnToString: Function.prototype.toString,
  jsonParse: JSON.parse,
  jsonStringify: JSON.stringify,
};

const maskedFunctions = new Native.WeakMap<Function, string>();
let fnToStringInstalled = false;

/**
 * Installs a stealth `Function.prototype.toString` hook once per realm so every hooked
 * native API function or getter/setter reports its original `function name() { [native code] }`.
 */
export function installNativeFunctionMasking(targetGlobal: typeof globalThis = globalThis): void {
  if (fnToStringInstalled) return;
  fnToStringInstalled = true;

  const rawToString = targetGlobal.Function.prototype.toString;
  const toStringProxy = new Native.Proxy(rawToString, {
    apply(target, thisArg, argArray) {
      if (typeof thisArg === "function" && maskedFunctions.has(thisArg)) {
        return maskedFunctions.get(thisArg)!;
      }
      return Native.Reflect.apply(target, thisArg, argArray);
    },
  });

  maskedFunctions.set(toStringProxy, "function toString() { [native code] }");

  try {
    Native.defineProperty(targetGlobal.Function.prototype, "toString", {
      value: toStringProxy,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // Ignore frozen Function.prototype in restricted sandboxes
  }
}

export function maskFunction<T extends Function>(fn: T, nativeOrName: Function | string): T {
  let signature: string;
  if (typeof nativeOrName === "string") {
    signature = `function ${nativeOrName}() { [native code] }`;
  } else {
    try {
      signature = Native.Reflect.apply(Native.fnToString, nativeOrName, []);
    } catch {
      signature = `function ${(nativeOrName as any)?.name || fn.name || ""}() { [native code] }`;
    }
  }
  maskedFunctions.set(fn, signature);
  return fn;
}
