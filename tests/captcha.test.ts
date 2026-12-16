import { describe, it, expect } from "vitest";
import { detectCaptchaProvider } from "../src/shared/captcha";
import { isBlockedByShield } from "../src/shared/headers";
import { resolveConfig } from "../src/shared/config";

describe("captcha providers", () => {
  const cases: [string, string | undefined][] = [
    ["https://challenges.cloudflare.com/turnstile/v0/api.js", "turnstile"],
    ["https://newassets.hcaptcha.com/captcha/v1/x/hcaptcha.js", "hcaptcha"],
    ["https://www.google.com/recaptcha/api.js", "recaptcha"],
    ["https://www.google.com/search?q=a", undefined],
    ["https://client.px-cloud.net/PX123/main.min.js", "humansecurity"],
    ["https://geo.captcha-delivery.com/captcha/", "datadome"],
    ["https://client-api.arkoselabs.com/v2/x/api.js", "arkose"],
    ["https://example.com/cdn-cgi/challenge-platform/h/b/orchestrate", "cloudflare-challenge"],
    ["https://example.com/", undefined],
  ];
  for (const [url, id] of cases) {
    it(`${url}`, () => expect(detectCaptchaProvider(url)?.id).toBe(id));
  }
  it("shield never blocks verification hosts", () => {
    const cfg = resolveConfig({ shield: { enabled: true, blockedDomains: ["hcaptcha.com", "doubleclick.net"], blockedPatterns: [], customHeaders: {} } });
    expect(isBlockedByShield("https://hcaptcha.com/x", cfg)).toBe(false);
    expect(isBlockedByShield("https://ad.doubleclick.net/x", cfg)).toBe(true);
  });
});
