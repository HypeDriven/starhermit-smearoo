import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { extname, normalize } from "node:path";
import { chromium } from "playwright-core";

const port = Number(process.env.PT_PORT || 8141);
const OUT = process.env.PT_OUT || "out/playtest/desktop";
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

// Exact layout at 1440x900 (u = 1.5)
const bucket = (i) => [84, 149 + i * 96.2];
const tool = (i) => [166.5 + i * 123, 859.5];
const S = { x: 162, y: 72, w: 1245, h: 732 };
const P = (fx, fy) => [S.x + S.w * fx, S.y + S.h * fy];
const undoBtn = [1247, 36];

let n = 0;
const shot = async (label, wait = 300) => {
  await page.waitForTimeout(wait);
  const name = `${String(n++).padStart(2, "0")}.png`;
  await page.screenshot({ path: `${OUT}/${name}` });
  console.log(`[desktop] ${name} ${label}`);
};
const click = async ([x, y]) => { await page.mouse.click(x, y); await page.waitForTimeout(160); };
const drag = async (pts, steps = 8, stepMs = 16) => {
  const [x0, y0] = pts[0];
  await page.mouse.move(x0, y0);
  await page.waitForTimeout(90);
  await page.mouse.down();
  await page.waitForTimeout(25);
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = pts[i - 1], [c, d] = pts[i];
    for (let k = 1; k <= steps; k++) {
      await page.mouse.move(a + (c - a) * k / steps, b + (d - b) * k / steps);
      if (stepMs > 0) await page.waitForTimeout(stepMs);
    }
  }
  await page.mouse.up();
  await page.waitForTimeout(150);
};
const wave = (fy, amp, x0 = 0.08, x1 = 0.92) =>
  Array.from({ length: 18 }, (_, i) => P(x0 + (x1 - x0) * i / 17, fy + amp * Math.sin(i / 2.2)));
const newPaper = async (captureConfirm = false) => {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  // 4-button studio menu: card.y = 450 - 249 = 201; button 1 (New paper) center y = 201 + 199.5 + 35.25 = 435.75
  await page.mouse.click(720, 436);
  await page.waitForTimeout(350);
  if (captureConfirm) await shot("confirm-modal");
  // 2-button confirm modal: card.y = 450 - 160.5 = 289.5; button 0 (New paper) center y = 289.5 + 111 + 35.25 = 435.75
  await page.mouse.click(720, 436);
  await page.waitForTimeout(450);
};

await shot("start");

// 1. Finger painting + rapid bucket switch splash + wet pigment mixing
await click(bucket(0));
await drag(wave(0.18, 0.04));
await click(bucket(2));
await drag(wave(0.22, 0.04));
await click(bucket(4));
await drag(wave(0.27, 0.04));
// Fast flick for splatter
await click(bucket(5));
await drag([P(0.1, 0.42), P(0.9, 0.36)], 3);
await shot("finger-mix-splatter");

// 2. Smudge finger across the bands
await click(bucket(6));
await drag([P(0.35, 0.12), P(0.38, 0.45)]);
await drag([P(0.65, 0.12), P(0.62, 0.45)]);
await shot("smudge");

// 3. Marker, stipple, rainbow spray
await click(tool(1)); await click(bucket(1)); await drag(wave(0.55, 0.03));
await click(tool(2)); await click(bucket(3)); await drag(wave(0.68, 0.03));
await click(tool(3)); await drag(wave(0.80, 0.03));
await shot("marker-stipple-spray");

// 4. Stickers (star, heart, flower)
await click(tool(4)); await click(bucket(2)); await click(P(0.2, 0.90));
await click(tool(4)); await click(bucket(0)); await click(P(0.5, 0.90));
await click(tool(4)); await click(bucket(5)); await click(P(0.8, 0.90));
await shot("stickers");

// 5. Glitter + Mirror symmetry
await click(tool(6)); // glitter on
await click(tool(7)); // mirror on
await click(tool(0)); // finger
await click(bucket(4));
await drag([P(0.12, 0.55), P(0.28, 0.72), P(0.15, 0.85)]);
await shot("glitter-mirror");
await click(tool(6)); await click(tool(7));

// 6. Lift mixed color & paint with it
await click(tool(5));
await click(P(0.36, 0.21));
await drag([P(0.3, 0.92), P(0.7, 0.92)]);
await shot("lift-paint");

// 7. Undo via KeyZ and Undo button
await page.keyboard.press("KeyZ");
await page.waitForTimeout(250);
await click(undoBtn);
await shot("after-undo");

// 8. Save sheet 1 via New paper, then paint a Cat outline sheet
await newPaper(true);
await click(tool(8)); // fish
await click(tool(8)); // house
await click(tool(8)); // cat
await shot("outline-cat-blank");
await click(tool(1)); // marker
await click(bucket(1)); // orange cat
await drag([P(0.38, 0.45), P(0.62, 0.45), P(0.5, 0.65), P(0.38, 0.55)]);
await click(tool(0));
await click(bucket(0)); // pink nose & ears
await click(P(0.5, 0.62));
await click(tool(6)); // glitter whiskers
await drag([P(0.30, 0.62), P(0.70, 0.62)]);
await click(tool(6));
await shot("outline-cat-painted");

// 9. Save sheet 2, paint sheet 3 (mirror mandala), open book
await newPaper();
await click(tool(7)); // mirror on
await click(tool(0));
await click(bucket(0)); await drag([P(0.25, 0.2), P(0.45, 0.5), P(0.25, 0.8)]);
await click(bucket(3)); await drag([P(0.18, 0.4), P(0.48, 0.45), P(0.22, 0.7)]);
await click(tool(4)); await click(bucket(2)); await click(P(0.32, 0.3));
await click(tool(7)); // mirror off
await shot("mirror-mandala");

// Open book (has 2 saved sheets)
await click(tool(9));
await shot("book-open", 500);
// Reopen first saved sheet (4-col desktop grid, left cell ~ x=340, y=380)
await click([340, 380]);
await shot("book-reopened", 500);

// 10. Idle gallery mode (10s inactivity; wait 16s for software-GL)
await page.waitForTimeout(16000);
await shot("idle-gallery");
await click(P(0.5, 0.5));
await shot("woke-from-gallery");

await ctx.close();
await browser.close();
server.close();
console.log("[desktop] errors:", errors.length ? "\n" + errors.join("\n") : "none");
