import { SilasController } from "/_silas/assets/silas.bundle.js";

const statusDot = document.getElementById("sw-status-dot");
const tabsContainer = document.getElementById("tabs-container");
const profileSelect = document.getElementById("profile-select");
const codecSelect = document.getElementById("codec-select");
const omniboxForm = document.getElementById("omnibox-form");
const omniboxInput = document.getElementById("omnibox-input");
const viewportsHost = document.getElementById("viewports-host");
const homeOverlay = document.getElementById("home-overlay");
const telemetryDrawer = document.getElementById("telemetry-drawer");
const telemetryList = document.getElementById("telemetry-list");
const metricReqs = document.getElementById("metric-reqs");
const metricWasm = document.getElementById("metric-wasm");
const metricBlocked = document.getElementById("metric-blocked");
const btnShield = document.getElementById("btn-shield");

const controller = new SilasController({
  serviceWorkerUrl: "/sw.js",
});

// Expose controller on window for E2E verification & developer inspection
window.silasController = controller;

const tabs = new Map();
let activeTabId = null;

let totalRequests = 0;
let rewrittenCount = 0;
let totalWasmMicros = 0;
let blockedCount = 0;

async function boot() {
  await controller.init();
  statusDot.classList.add("ready");
  statusDot.title = "Silas WASM Engine & Service Worker Ready";

  controller.onTelemetry((ev) => {
    totalRequests++;
    if (ev.blocked) {
      blockedCount++;
    } else if (ev.rewriteMicros > 0) {
      rewrittenCount++;
      totalWasmMicros += ev.rewriteMicros;
    }

    metricReqs.textContent = String(totalRequests);
    metricBlocked.textContent = String(blockedCount);
    if (rewrittenCount > 0) {
      metricWasm.textContent = `${Math.round(totalWasmMicros / rewrittenCount)} µs`;
    }

    const row = document.createElement("div");
    row.className = "tele-row";
    const timingLabel = ev.blocked
      ? "BLOCKED"
      : ev.rewriteMicros > 0
      ? `WASM ${ev.rewriteMicros}µs · ${ev.totalMs}ms`
      : `RAW · ${ev.totalMs}ms`;

    row.innerHTML = `
      <div class="tele-top">
        <span><span class="ctx-badge">${ev.resourceCtx}</span> [${ev.profileId}] ${ev.method} ${ev.status}</span>
        <span>${timingLabel}</span>
      </div>
      <div class="tele-url" title="${escapeAttr(ev.targetUrl)}">${escapeHtml(ev.targetUrl)}</div>
    `;
    telemetryList.prepend(row);
    while (telemetryList.children.length > 80) {
      telemetryList.removeChild(telemetryList.lastChild);
    }
  });

  createTab("default");
}

function createTab(profileId = "default", initialUrl = "") {
  const viewport = controller.createViewport({ profileId });
  viewportsHost.appendChild(viewport.iframe);

  const tabEl = document.createElement("div");
  tabEl.className = "tab-item";
  const badgeClass =
    profileId === "acct-b"
      ? "acct-b"
      : profileId === "ephemeral"
      ? "ephemeral"
      : "";

  tabEl.innerHTML = `
    <span class="tab-profile-tag ${badgeClass}">${escapeHtml(profileId)}</span>
    <span class="tab-title">New Tab</span>
    <button class="tab-close" title="Close Tab">&times;</button>
  `;

  const titleSpan = tabEl.querySelector(".tab-title");
  const closeBtn = tabEl.querySelector(".tab-close");

  tabEl.addEventListener("click", (e) => {
    if (e.target === closeBtn) return;
    activateTab(viewport.id);
  });

  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeTab(viewport.id);
  });

  viewport.on("urlchange", ({ url, title }) => {
    const label =
      title && title !== "New Tab"
        ? title
        : url !== "about:blank"
        ? safeHost(url)
        : "New Tab";
    titleSpan.textContent = label;
    if (activeTabId === viewport.id) {
      omniboxInput.value = url === "about:blank" ? "" : url;
      homeOverlay.classList.toggle("hidden", url !== "about:blank");
    }
  });

  tabsContainer.appendChild(tabEl);
  tabs.set(viewport.id, { viewport, tabEl });
  activateTab(viewport.id);

  if (initialUrl) {
    viewport.navigate(initialUrl);
  }

  return viewport;
}

function activateTab(id) {
  const entry = tabs.get(id);
  if (!entry) return;
  activeTabId = id;

  for (const [tid, item] of tabs.entries()) {
    const isCurrent = tid === id;
    item.tabEl.classList.toggle("active", isCurrent);
    item.viewport.iframe.classList.toggle("active", isCurrent);
  }

  const curUrl = entry.viewport.url;
  omniboxInput.value = curUrl === "about:blank" ? "" : curUrl;
  homeOverlay.classList.toggle("hidden", curUrl !== "about:blank");
}

function closeTab(id) {
  const entry = tabs.get(id);
  if (!entry) return;
  if (entry.viewport.profileId === "ephemeral") {
    void controller.burnProfile("ephemeral");
  }
  entry.tabEl.remove();
  entry.viewport.destroy();
  tabs.delete(id);

  if (tabs.size === 0) {
    createTab(profileSelect.value);
  } else if (activeTabId === id) {
    const nextId = Array.from(tabs.keys()).pop();
    activateTab(nextId);
  }
}

function getActiveViewport() {
  return activeTabId ? tabs.get(activeTabId)?.viewport : null;
}

omniboxForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const val = omniboxInput.value.trim();
  if (!val) return;
  const vp = getActiveViewport() || createTab(profileSelect.value);
  homeOverlay.classList.add("hidden");
  vp.navigate(val);
});

document.getElementById("btn-new-tab").addEventListener("click", () => {
  createTab(profileSelect.value);
});

document.getElementById("btn-back").addEventListener("click", () => {
  getActiveViewport()?.back();
});

document.getElementById("btn-forward").addEventListener("click", () => {
  getActiveViewport()?.forward();
});

document.getElementById("btn-reload").addEventListener("click", () => {
  getActiveViewport()?.reload();
});

document.getElementById("btn-home").addEventListener("click", () => {
  const vp = getActiveViewport();
  if (vp) {
    vp.navigate("about:blank");
    homeOverlay.classList.remove("hidden");
    omniboxInput.value = "";
  }
});

codecSelect.addEventListener("change", () => {
  controller.modifyConfig({ codec: codecSelect.value });
});

btnShield.addEventListener("click", () => {
  const next = !controller.config.shield.enabled;
  controller.updateShield({ enabled: next });
  btnShield.textContent = next ? "Shield: On" : "Shield: Off";
  btnShield.classList.toggle("active", next);
});

document.getElementById("btn-burn").addEventListener("click", async () => {
  const vp = getActiveViewport();
  const pid = vp ? vp.profileId : profileSelect.value;
  await controller.burnProfile(pid);
  if (vp && vp.url !== "about:blank") {
    vp.reload();
  }
});

document.getElementById("btn-snapshot").addEventListener("click", () => {
  const vp = getActiveViewport();
  const pid = vp ? vp.profileId : "default";
  const snap = controller.exportProfileSnapshot(pid);
  const blob = new Blob([JSON.stringify(snap, null, 2)], {
    type: "application/json",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `silas-profile-${pid}-${Date.now()}.json`;
  a.click();
});

document.getElementById("btn-telemetry").addEventListener("click", (e) => {
  const hidden = telemetryDrawer.classList.toggle("hidden");
  e.currentTarget.classList.toggle("active", !hidden);
});

document.getElementById("btn-clear-tele").addEventListener("click", () => {
  telemetryList.innerHTML = "";
});

document.querySelectorAll(".quick-card").forEach((card) => {
  card.addEventListener("click", () => {
    const target = card.getAttribute("data-url");
    if (!target) return;
    const vp = getActiveViewport() || createTab(profileSelect.value);
    homeOverlay.classList.add("hidden");
    vp.navigate(target);
  });
});

function safeHost(u) {
  try {
    return new URL(u).hostname;
  } catch {
    return u;
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

boot().catch((err) => {
  console.error("[silas] Initialization failed:", err);
  statusDot.style.background = "#f25767";
  statusDot.title = String(err);
});
