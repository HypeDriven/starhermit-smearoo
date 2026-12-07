// Browser e2e: serve the packaged game, paint with real pointer/touch input at desktop and phone sizes.
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium } from "playwright-core";

const port = Number(process.env.E2E_PORT || 8139);
const shots = process.env.E2E_SHOTS || "out/shots";
const MIME = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png",
  ".jpg": "image/jpeg", ".wasm": "application/wasm", ".ogg": "audio/ogg", ".wav": "audio/wav", ".rgba": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/") p = "/index.html";
    const n = normalize(p).replace(/^([/\\])+/, "");
    if (/^(tests|tools|src\/.*\.rs|target)/.test(n) || n.split("/").some((s) => s.startsWith("."))) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": MIME[extname(n)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(n));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(port, "127.0.0.1", r));
await mkdir(shots, { recursive: true });
const errors = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
async function session(name, opts, touch) {
  const ctx = await browser.newContext({ locale: "en-US", ...opts });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (["error", "warning"].includes(m.type())) errors.push(`${name}: ${m.text()}`); });
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`${name}: ${r.status()} ${r.url()}`); });
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/?webgl2=1`);
  await page.waitForTimeout(6000);
  const { width: w, height: h } = page.viewportSize();
  const at = (fx, fy) => [w * fx, h * fy];
  const stroke = async (a, b) => {
    const [x1, y1] = at(...a), [x2, y2] = at(...b);
    if (touch) { await page.touchscreen.tap(x1, y1); }
    else {
      await page.mouse.move(x1, y1); await page.mouse.down();
      for (let i = 1; i <= 12; i++) await page.mouse.move(x1 + (x2 - x1) * i / 12, y1 + (y2 - y1) * i / 12);
      await page.mouse.up();
    }
  };
  const tap = async (fx, fy) => { const [x, y] = at(fx, fy); touch ? await page.touchscreen.tap(x, y) : await page.mouse.click(x, y); };
  await page.screenshot({ path: `${shots}/${name}-0-start.png` });
  await tap(0.05, 0.3); await stroke([0.4, 0.45], [0.62, 0.56]);
  await tap(0.05, 0.5); await stroke([0.6, 0.45], [0.4, 0.6]);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/${name}-1-painted.png` });
  await page.keyboard.press("KeyZ");
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/${name}-2-undo.png` });
  await ctx.close();
}
await session("desktop", { viewport: { width: 1440, height: 900 } }, false);
await session("mobile", { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }, true);
await browser.close(); server.close();
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log("e2e ok");
