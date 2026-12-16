// Live smoke test against real sites: node scripts/smoke.mjs <url> [waitMs]
import { chromium } from "playwright";
const url = process.argv[2] || "https://www.google.com";
const wait = Number(process.argv[3] || 8000);
const browser = await chromium.launch({ executablePath: "/opt/google/chrome/chrome", args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type()==="error"||m.type()==="warning") errs.push("console: "+m.text().slice(0,220)); });
page.on("response", (r) => { if (r.status()>=400 && r.url().includes("_silas")) errs.push("HTTP "+r.status()+" "+r.url().slice(0,100)); });
await page.goto("http://localhost:4321/");
await page.waitForSelector("#sw-status-dot.ready", { timeout: 20000 });
await page.fill("#omnibox-input", url);
await page.press("#omnibox-input", "Enter");
await page.waitForTimeout(wait);
const info = await page.evaluate(() => {
  const f = document.querySelector("#viewports-host iframe");
  let d = null; try { d = f.contentDocument; } catch {}
  return { src: f?.src, title: d?.title, text: d?.body?.innerText?.slice(0, 300), bar: document.getElementById("omnibox-input").value,
    videos: d ? [...d.querySelectorAll("video")].map((v) => ({ t: v.currentTime, rs: v.readyState, paused: v.paused, err: v.error?.message })) : null };
});
console.log(JSON.stringify(info, null, 1));
console.log("pageerrors:", errs.slice(0, 25));
await page.screenshot({ path: process.argv[4] || "/tmp/shot.png" });
await browser.close();
