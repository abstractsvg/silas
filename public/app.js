import { SilasController } from "/_silas/assets/silas.bundle.js";

const $ = (id) => document.getElementById(id);
const dot = $("sw-status-dot");
const host = $("viewports-host");
const home = $("home-overlay");
const input = $("omnibox-input");

const controller = new SilasController({ serviceWorkerUrl: "/sw.js" });
window.silasController = controller; // handy for debugging / automated tests

let vp = null;

function showUrl(url) {
  const blank = !url || url === "about:blank";
  input.value = blank ? "" : url;
  home.classList.toggle("hidden", !blank);
}

function ensureViewport() {
  if (vp) return vp;
  vp = controller.createViewport({ profileId: "default" });
  vp.iframe.classList.add("active");
  host.appendChild(vp.iframe);
  vp.on("urlchange", ({ url }) => showUrl(url));
  return vp;
}

function go(value) {
  const v = value.trim();
  if (!v) return;
  home.classList.add("hidden");
  ensureViewport().navigate(v);
}

$("omnibox-form").addEventListener("submit", (e) => { e.preventDefault(); go(input.value); });
$("btn-back").addEventListener("click", () => vp?.back());
$("btn-forward").addEventListener("click", () => vp?.forward());
$("btn-reload").addEventListener("click", () => vp?.reload());
document.querySelectorAll(".quick button").forEach((b) =>
  b.addEventListener("click", () => go(b.dataset.url)));

const shield = $("btn-shield");
shield.addEventListener("click", () => {
  const on = !controller.config.shield.enabled;
  controller.updateShield({ enabled: on });
  shield.classList.toggle("on", on);
});

const lite = $("btn-lite");
lite.addEventListener("click", () => {
  const on = !controller.config.shield.liteMode;
  controller.updateShield({ liteMode: on });
  lite.classList.toggle("on", on);
});

$("btn-burn").addEventListener("click", async () => {
  await controller.burnProfile(vp?.profileId || "default");
  vp?.reload();
});

$("btn-snapshot").addEventListener("click", () => {
  const pid = vp?.profileId || "default";
  const blob = new Blob([JSON.stringify(controller.exportProfileSnapshot(pid), null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `silas-profile-${pid}.json`;
  a.click();
});

const CAPTCHA_LABELS = { turnstile: "Cloudflare Turnstile", hcaptcha: "hCaptcha", recaptcha: "reCAPTCHA",
  humansecurity: "HUMAN (PerimeterX)", datadome: "DataDome", arkose: "Arkose", geetest: "GeeTest",
  "cloudflare-challenge": "Cloudflare check" };
const note = $("captcha-note");
let noteTimer;
controller.onTelemetry((ev) => {
  if (!ev.captchaProvider) return;
  note.textContent = "Verification: " + (CAPTCHA_LABELS[ev.captchaProvider] || ev.captchaProvider);
  note.hidden = false;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => (note.hidden = true), 20000);
});

controller.init().then(() => {
  dot.classList.add("ready");
  dot.title = "Ready";
  ensureViewport();
  showUrl("about:blank");
}).catch((err) => {
  console.error("[silas] init failed:", err);
  dot.style.background = "#f25767";
  dot.title = String(err);
});
