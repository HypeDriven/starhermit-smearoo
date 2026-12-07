import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { extname, normalize } from "node:path";
import { chromium } from "playwright-core";

const port = Number(process.env.PT_PORT || 8140);
const OUT = process.env.PT_OUT || "out/playtest/phone";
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
const ctx = await browser.newContext({
  locale: "en-US", viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2, hasTouch: true, isMobile: true,
});
const page = await ctx.newPage();
page.on("console", (m) => { if (["error", "warning"].includes(m.type())) errors.push(`${m.type()}: ${m.text()}`); });
page.on("response", (r) => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
page.on("pageerror", (e) => errors.push(e.message));

await page.goto(`http://127.0.0.1:${port}/?webgl2=1`);
await page.waitForTimeout(6000);

let n = 0;
const shot = async (label, wait = 300) => {
  await page.waitForTimeout(wait);
  const name = `${String(n++).padStart(2, "0")}.png`;
  await page.screenshot({ path: `${OUT}/${name}` });
  console.log(`[phone] ${name} ${label}`);
};
const tap = async (x, y) => { await page.touchscreen.tap(x, y); await page.waitForTimeout(220); };
const cdp = await ctx.newCDPSession(page);
const touch = (type, x, y, id = 1) => cdp.send("Input.dispatchTouchEvent", {
  type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id }],
});
const drag = async (x1, y1, x2, y2, steps = 14) => {
  await touch("touchStart", x1, y1);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await touch("touchMove", x1 + (x2 - x1) * t, y1 + (y2 - y1) * t + Math.sin(t * Math.PI * 2) * 14);
    await page.waitForTimeout(18);
  }
  await touch("touchEnd");
  await page.waitForTimeout(220);
};
const hold = async (x, y, ms) => {
  await touch("touchStart", x, y);
  await page.waitForTimeout(ms);
  await touch("touchEnd");
  await page.waitForTimeout(350);
};

// Exact visible CSS centers at 390x844 (DPI-aware layout, 46 CSS px touch targets)
const bucket = (i) => [42, 241.5 + i * 48.1];
const toolX = [69, 132, 195, 258, 321];
const tool = (i) => [toolX[i % 5], i < 5 ? 759 : 811];
const undoBtn = [274, 23];
const menuBtn = [350, 23];

await shot("start");

// 1. Finger painting + wet color mixing (red + yellow -> orange, yellow + blue -> green)
await tap(...bucket(0));
await drag(120, 140, 330, 165);
await tap(...bucket(2));
await drag(120, 170, 330, 155);
await tap(...bucket(4));
await drag(120, 215, 330, 185);
await shot("finger-mix");

// 2. Clean smudge finger blending across the strokes
await tap(...bucket(6));
await drag(220, 110, 230, 260);
await shot("smudge");

// 3. Fat marker + purple
await tap(...tool(1));
await tap(...bucket(5));
await drag(120, 290, 330, 320);
await shot("marker");

// 4. Stipple dots + green
await tap(...tool(2));
await tap(...bucket(3));
await drag(120, 365, 330, 385);
await shot("stipple");

// 5. Rainbow spray
await tap(...tool(3));
await drag(120, 435, 330, 455);
await shot("spray");

// 6. Stickers: star, heart, flower (tapping sticker button cycles kind)
await tap(...tool(4));
await tap(...bucket(2));
await tap(150, 520); // star
await tap(...tool(4)); // cycle -> heart
await tap(...bucket(0));
await tap(230, 520); // heart
await tap(...tool(4)); // cycle -> flower
await tap(...bucket(5));
await tap(310, 520); // flower
await shot("stickers");

// 7. Lift / eyedropper from mixed region + paint with lifted color
await tap(...tool(5));
await tap(220, 162); // lift orange mix
await tap(...tool(0)); // finger
await drag(120, 610, 330, 625);
await shot("lift");

// 8. Glitter + Mirror symmetry
await tap(...tool(6)); // glitter on
await tap(...tool(7)); // mirror on
await tap(...bucket(4)); // blue
await drag(120, 650, 190, 700);
await shot("glitter-mirror");
await tap(...tool(6)); // glitter off
await tap(...tool(7)); // mirror off

// 9. Outline pictures cycle (fish -> house -> cat)
await tap(...tool(8));
await shot("outline-fish");
await tap(...tool(8));
await shot("outline-house");
await tap(...tool(8));
await shot("outline-cat");

// 10. Multi-step undo button (undo twice!)
await tap(...undoBtn);
await tap(...undoBtn);
await shot("after-undo");

// 11. Menu hold -> New paper -> Confirm -> Fresh sheet saved to book
await hold(...menuBtn, 950);
await shot("studio-menu");
// Studio menu buttons: card centered at y=422; 4 buttons: ph = (96 + 4*59)*0.75 = 249, card.y = 297.5
// button i=1 (New paper): y = 297.5 + (74+59)*0.75 + 17.6 = 415
await tap(195, 415);
await shot("confirm-new-paper");
// Confirm modal: 2 buttons: ph = (96 + 2*59)*0.75 = 160.5, card.y = 341.75
// button i=0 (New paper): y = 341.75 + 74*0.75 + 17.6 = 415
await tap(195, 415);
await shot("fresh-sheet-with-book-badge");

// 12. Open book, see saved sheet thumbnail, tap to reopen it
await tap(...tool(9));
await shot("book-open", 500);
// First thumbnail cell in 2-col layout at phone portrait
await tap(115, 250);
await shot("book-reopened", 500);

// 13. Idle gallery mode (10s inactivity; wait 16s for software-GL)
await page.waitForTimeout(16000);
await shot("idle-gallery-1");
await page.waitForTimeout(2500);
await shot("idle-gallery-2");
// Tap to wake from gallery without leaving a stray mark
await tap(220, 400);
await shot("woke-from-gallery");

await ctx.close();
await browser.close();
server.close();
console.log("[phone] errors:", errors.length ? "\n" + errors.join("\n") : "none");
