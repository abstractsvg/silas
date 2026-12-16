/**
 * Human-verification (captcha / challenge) provider registry.
 *
 * Silas does not solve or bypass challenges. This registry only makes sure the
 * widgets can load and be completed by the person using the browser: the Privacy
 * Shield and Lite mode never touch these hosts, and the UI can tell the user
 * which provider is currently asking for verification.
 */
export interface CaptchaProvider {
  id: string;
  label: string;
  /** Hostname suffixes served by the provider */
  hosts: string[];
  /** Optional URL path prefixes for providers that share a host with other services */
  paths?: string[];
}

export const CAPTCHA_PROVIDERS: CaptchaProvider[] = [
  { id: "turnstile", label: "Cloudflare Turnstile", hosts: ["challenges.cloudflare.com"] },
  { id: "hcaptcha", label: "hCaptcha", hosts: ["hcaptcha.com", "hcaptcha-assets.com"] },
  {
    id: "recaptcha",
    label: "reCAPTCHA",
    hosts: ["recaptcha.net", "www.recaptcha.net"],
  },
  {
    id: "recaptcha",
    label: "reCAPTCHA",
    hosts: ["www.google.com", "www.gstatic.com", "gstatic.com"],
    paths: ["/recaptcha/", "/recaptcha"],
  },
  {
    id: "humansecurity",
    label: "HUMAN (PerimeterX)",
    hosts: ["perimeterx.net", "px-cdn.net", "px-cloud.net", "pxchk.net", "px-client.net", "humansecurity.com"],
  },
  { id: "datadome", label: "DataDome", hosts: ["datadome.co", "captcha-delivery.com", "geo.captcha-delivery.com"] },
  { id: "arkose", label: "Arkose Labs", hosts: ["arkoselabs.com", "funcaptcha.com", "arkoselabs.cn"] },
  { id: "geetest", label: "GeeTest", hosts: ["geetest.com", "gt3.geetest.com", "geevisit.com"] },
  { id: "friendlycaptcha", label: "Friendly Captcha", hosts: ["friendlycaptcha.com", "friendlycaptcha.eu"] },
  { id: "mtcaptcha", label: "MTCaptcha", hosts: ["mtcaptcha.com"] },
  { id: "kasada", label: "Kasada", hosts: ["kasada.io"] },
  { id: "akamai", label: "Akamai Bot Manager", hosts: ["akamaihd.net"], paths: ["/_sec/", "/akam/"] },
  { id: "cloudflare-challenge", label: "Cloudflare challenge", hosts: [], paths: ["/cdn-cgi/challenge-platform/", "/cdn-cgi/"] },
];

function hostMatches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith("." + suffix);
}

export function detectCaptchaProvider(targetUrl: string): CaptchaProvider | null {
  let u: URL;
  try {
    u = new URL(targetUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  for (const p of CAPTCHA_PROVIDERS) {
    const hostHit = p.hosts.some((h) => hostMatches(host, h));
    const pathHit = (p.paths ?? []).some((x) => u.pathname.startsWith(x));
    if (!p.paths) {
      if (hostHit) return p;
    } else if (p.hosts.length === 0 ? pathHit : hostHit && pathHit) {
      return p;
    }
  }
  return null;
}
