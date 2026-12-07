import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { extname, normalize } from "node:path";
import { chromium } from "playwright-core";

const port = Number(process.env.PT_PORT || 8142);
const OUT = process.env.PT_OUT || "out/playtest/casual";
const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".wasm": "application/wasm",
  ".ogg": "audio/ogg", ".wav": "audio/wav", ".rgba": "application/octet-stream",
};
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/") p = "/index.html";
    const n = normalize(p).replace(/^([/\\])+/, "");
    if (/^(tests|tools|out|src\/.*\.rs|target)/.test(n) || n.split("/").some((s) => s.startsWith("."))) {
      res.writeHead(404); return res.end();
    }
    res.writeHead(200, { "content-type": MIME[extname(n)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(n));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(port, "127.0.0.1", r));
await mkdir(OUT, { recursive: true });
const errors = [];
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const ctx = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("console", (m) => { if (["error", "warning"].includes(m.type())) errors.push(`${m.type()}: ${m.text()}`); });
page.on("pageerror", (e) => errors.push(e.message));
page.on("response", (r) => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });

await page.goto(`http://127.0.0.1:${port}/?webgl2=1`);
await page.waitForTimeout(6000);

const bucket = (i) => [84, 149 + i * 96.2];
const tool = (i) => [166.5 + i * 123, 859.5];
const S = { x: 162, y: 72, w: 1245, h: 732 };
const P = (fx, fy) => [S.x + S.w * fx, S.y + S.h * fy];

let n = 0;
const shot = async (label, wait = 300) => {
  await page.waitForTimeout(wait);
  const name = `${String(n++).padStart(2, "0")}.png`;
  await page.screenshot({ path: `${OUT}/${name}` });
  console.log(`[casual] ${name} ${label}`);
};
const click = async ([x, y]) => { await page.mouse.click(x, y); await page.waitForTimeout(180); };
const drag = async (pts) => {
  const [x0, y0] = pts[0];
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i < pts.length; i++) {
    await page.mouse.move(pts[i][0], pts[i][1], { steps: 10 });
  }
  await page.mouse.up();
  await page.waitForTimeout(180);
};

await shot("start");

// Casual player immediately starts drawing with default color (red) — draws a smiley!
await drag([P(0.35, 0.3), P(0.35, 0.38)]);
await drag([P(0.65, 0.3), P(0.65, 0.38)]);
await drag([P(0.32, 0.58), P(0.45, 0.72), P(0.55, 0.72), P(0.68, 0.58)]);
await shot("first-doodle");

// Tries rainbow spray around the smiley
await click(tool(3));
await drag([P(0.2, 0.2), P(0.5, 0.14), P(0.8, 0.22), P(0.84, 0.65)]);
await shot("rainbow-spray");

// Discovers outline picture (fish), tries coloring the fish with marker + glitter
await click(tool(8));
await click(tool(1)); // marker
await click(tool(6)); // glitter on
await click(bucket(1)); // orange
await drag([P(0.32, 0.52), P(0.55, 0.48), P(0.68, 0.52)]);
await click(bucket(4)); // blue water
await drag([P(0.15, 0.82), P(0.5, 0.78), P(0.85, 0.82)]);
await shot("fish-coloring");

// Tries stamping stars on the sky
await click(tool(4));
await click(bucket(2));
await click(P(0.25, 0.22));
await click(P(0.75, 0.25));
await shot("stars-stamped");

// Curiously clicks the book icon while book is empty
await click(tool(9));
await shot("empty-book", 400);
// Clicks outside book card to close it
await click([40, 40]);
await shot("book-closed");

// Tries a quick click on the "..." menu button (should pulse hold hint ring!)
await page.mouse.click(1372, 36);
await shot("quick-click-menu", 160);

// Then tries holding the menu button
await page.mouse.move(1372, 36);
await page.mouse.down();
await page.waitForTimeout(380);
await shot("holding-menu-midway", 50);
await page.waitForTimeout(450);
await page.mouse.up();
await shot("menu-opened", 300);
// Clicks "Keep painting" (button 0)
await click([720, 377]);
await shot("keep-painting");

// Sits back to admire the artwork -> idle gallery mode
await page.waitForTimeout(16000);
await shot("idle-gallery");

await ctx.close();
await browser.close();
server.close();
console.log("[casual] errors:", errors.length ? "\n" + errors.join("\n") : "none");
