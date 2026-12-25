import { files, frame, onStart, onRender, onFocus, onFixedUpdate, openMenu, quit, setFixedRate, setReady, stats, strings } from "starhermit:engine";
import { loadClip, play } from "starhermit:audio";
import { OffscreenCanvas, ImageData, Path2D, createImageBitmap } from "starhermit:canvas";
import { onAction, onPointerButton, onPointerMove, onTouch, setCursor } from "starhermit:input";
import * as draw from "starhermit:draw";
import { keys, translations, undoLabels } from "./words.js";
import { outlines } from "./pictures.js";

const colors = ["#f74d6c", "#ff9742", "#ffd33e", "#48c485", "#419cf6", "#9b71f0"];
const shades = ["#b92e59", "#c96032", "#da9825", "#268c67", "#2a66bc", "#6947b8"];
const ink = "#302345";
const smudgeTool = "smudge";
const smudgeIndex = colors.length;
const liftIndex = colors.length + 1;
// Tools along the bottom: the first five are tips, then lift, glitter, mirror, picture, book.
const toolIds = ["finger", "marker", "stipple", "spray", "sticker", "lift", "glitter", "mirror", "picture", "book"];
const bookSheets = 8;
const thumbWidth = 256;
const thumbHeight = 192;
const tile = 48;
const columns = 16;
const rows = 12;
const width = columns * tile;
const height = rows * tile;
const paper = new OffscreenCanvas(width, height);
const context = paper.getContext("2d");
const pixelTile = new ImageData(tile, tile);
const sound = {};
const contacts = new Map();
const dips = new Map();
const fingers = new Set();
const mouse = -1;
const menuHoldSeconds = 0.65;
const box = (x, y, width, height) => ({ x, y, width, height });
const hit = (r, x, y) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (x) => { const t = Math.max(0, Math.min(1, x)); return t * t * (3 - 2 * t); };
const t = (key) => strings.t(key);
const now = () => frame().time;

let wasm, pixels, cursor, grain, layout, music;
let loaded = 0, total = 1, failed = false, ready = false;
let tip = 0, stickerKind = 0, glitter = false, mirror = false, armLift = false, picture = 0, liftColor = 0;
let bookPictures = [], thumbs = [], sparkles = new Float32Array(0);
const outlineCanvases = [], thumbOutlineCanvases = [];
let selected = 0, lastPaint = 0, marked = false, paintChanged = false, panel = "";
let menuHold = null, menuNudgeUntil = -10;
let swap = -10, rapid = false, lastSquish = -10, lastTouch = -10, lastFlick = -10;
let focus = true;
let pointerX = -1, pointerY = -1;
let lastStampX = -999, lastStampY = -999;
let cursorMode = "default";
let showingGallery = false;
// Paint shader: 0 studio lamp, 1 relief, 2 flat pigment. Weak devices take 2.
let shadeMode = 0;
let shadeHold = 0;
let appliedShade = 0;
let touchX = -1, touchY = -1;
const audioPaths = {
  dip: "sfx/dip.wav", plop: "sfx/plop.wav", smear: "sfx/smear.wav",
  flick: "sfx/flick.wav", gallery: "sfx/gallery.wav", paper: "sfx/paper.wav",
  menu: "sfx/menu.wav", music: "assets/music.ogg",
};

function audio(event, gain, pitch = 1, pan = 0) {
  if (sound[event]) play(sound[event], { gain, pitch, pan });
}
function startMusic() {
  if (!music && sound.music) music = play(sound.music, { gain: 0.26, loop: true, bus: "music" });
}

function chooseShade() {
  const level = frame().levelIndex ?? 9;
  const sample = stats();
  const frames = sample.frameWindow || 0;
  const measured = frames >= 48;
  const over33 = measured ? (sample.framesOver33Ms || 0) / frames : 0;
  const over50 = measured ? (sample.framesOver50Ms || 0) / frames : 0;
  let want = 0;
  if (level <= 0) want = 2;
  else if (level <= 1) want = 1;
  if (over50 > 0.15) want = 2;
  else if (over33 > 0.3) want = Math.max(want, 1);
  if (want > shadeMode) {
    shadeMode = want;
    shadeHold = 180;
  } else if (want < shadeMode) {
    if (shadeHold > 0) shadeHold -= 1;
    else shadeMode = want;
  }
  if (appliedShade !== shadeMode) {
    appliedShade = shadeMode;
    wasm.set_shade(shadeMode);
    paintChanged = true;
    // A slow frame should not catch up five paint steps.
    setFixedRate(60, { maxSteps: shadeMode === 0 ? 5 : 1 });
  }
}

onStart(() => {
  setFixedRate(60);
  const tables = {};
  for (const locale of Object.keys(translations)) {
    tables[locale] = {};
    keys.forEach((key, index) => { tables[locale][key] = translations[locale][index]; });
  }
  for (const [locale, undo] of Object.entries(undoLabels)) {
    tables[locale] = { ...tables[locale], undo };
  }
  for (const [alias, locale] of Object.entries({
    en: "en-US", es: "es-419", de: "de-DE", fr: "fr-FR", pt: "pt-BR", it: "it-IT",
    zh: "zh-CN", hi: "hi-IN", bn: "bn-BD", ru: "ru-RU", ja: "ja-JP", ur: "ur-PK",
  })) tables[alias] = tables[locale];
  strings.load(tables);
  setReady(false, { label: t("loading") });
  const tasks = [
    files.readBytesAsync("assets/paint.wasm").then((bytes) => WebAssembly.instantiate(bytes))
      .then(({ instance }) => { wasm = instance.exports; }),
    createImageBitmap("assets/grain.png").then((image) => { grain = image; }),
    files.readBytesAsync("assets/cursor.rgba").then((data) => {
      cursor = { image: { data, width: 32, height: 32 }, hotspot: [10, 8], fallback: "crosshair" };
    }),
  ];
  for (const event of Object.keys(audioPaths)) {
    tasks.push(loadClip(audioPaths[event]).then((clip) => { sound[event] = clip; }));
  }
  total = tasks.length;
  Promise.all(tasks.map((task) => task.then(() => { loaded++; }))).then(() => {
    ready = true;
    wasm.activity();
    setReady(true);
  }).catch((error) => {
    failed = true;
    setReady(true);
    console.error(String(error));
  });
});

function getLayout(w, h, insets, scale, key) {
  const usableWidth = w - insets.left - insets.right;
  const usableHeight = h - insets.top - insets.bottom;
  const cssW = usableWidth / scale;
  const cssH = usableHeight / scale;
  const unit = Math.min(cssW / 390, cssH / 420, Math.max(0.75, Math.min(cssW, cssH) / 600)) * scale;
  const u = unit;
  const margin = 22 * u;
  const left = insets.left + margin;
  const headerHeight = Math.max(46 * scale, 48 * u);
  const top = insets.top + headerHeight;
  const bottom = h - insets.bottom;
  const trayWidth = 68 * u;
  const roomWidth = usableWidth - margin * 2 - trayWidth - 18 * u;
  // Ten icon tools in one row on wide windows, two rows of five on narrow ones.
  const toolGap = Math.max(6 * scale, 6 * u);
  const toolCols = usableWidth - margin * 2 >= 640 * u ? 10 : 5;
  const toolRows = toolIds.length / toolCols;
  const toolHeight = Math.max(46 * scale, 48 * u);
  const toolsHeight = toolRows * toolHeight + (toolRows - 1) * toolGap;
  const bottomPad = Math.max(10 * scale, 8 * u);
  const toolsY = bottom - toolsHeight - bottomPad;
  const roomHeight = toolsY - top - 14 * u;
  const trayHeight = Math.min(roomHeight, 465 * u);
  const tray = box(left, top + (roomHeight - trayHeight) / 2, trayWidth, trayHeight);
  const canvasX = left + trayWidth + 18 * u;
  const surface = box(canvasX, top, roomWidth, roomHeight);
  const bucketHeight = (trayHeight - 16 * u) / (colors.length + 1);
  // The extra slot after the six buckets is the clean smudge finger.
  const buckets = [...colors, smudgeTool].map((_, index) => box(tray.x, tray.y + 8 * u + index * bucketHeight,
    trayWidth, bucketHeight));
  const menuWidth = Math.max(46 * scale, 46 * u);
  const menu = box(w - insets.right - margin - menuWidth, insets.top, menuWidth, headerHeight);
  const undoWidth = Math.max(96 * scale, 105 * u);
  const undo = box(menu.x - undoWidth - 8 * u, insets.top, undoWidth, headerHeight);
  const toolsWidth = usableWidth - margin * 2;
  const toolWidth = Math.min(76 * u, (toolsWidth - toolGap * (toolCols - 1)) / toolCols);
  const toolsX = left + (toolsWidth - (toolWidth * toolCols + toolGap * (toolCols - 1))) / 2;
  const tools = toolIds.map((_, index) => box(toolsX + (index % toolCols) * (toolWidth + toolGap),
    toolsY + Math.floor(index / toolCols) * (toolHeight + toolGap), toolWidth, toolHeight));
  const gallery = box(insets.left + margin * 1.3, insets.top + 63 * u,
    usableWidth - 2.6 * margin, usableHeight - 99 * u);
  return { key, w, h, u, scale, left, insets, margin, surface, gallery, tray, buckets, menu, undo, tools };
}

function paintPoint(x, y) {
  const r = layout.surface;
  return [Math.max(0, Math.min(width - 1, (x - r.x) / r.width * width)),
    Math.max(0, Math.min(height - 1, (y - r.y) / r.height * height))];
}

function cancelContacts() {
  for (const stroke of contacts.values()) wasm.end(stroke.slot);
  contacts.clear();
  dips.clear();
  menuHold = null;
}

function changePanel(value) {
  cancelContacts();
  wasm.activity();
  audio("menu", 0.35);
  panel = value;
}

function undoStroke() {
  if (!wasm.undo_stroke()) return;
  marked = wasm.has_paint();
  paintChanged = true;
  audio("paper", 0.38, 1.15);
}

function keepSheet() {
  if (!wasm.book_save()) return;
  bookPictures.push(picture);
  if (bookPictures.length > bookSheets) bookPictures.shift();
}

function openSheet(index) {
  const had = wasm.has_paint();
  if (!wasm.book_open(index)) return;
  const [next] = bookPictures.splice(index, 1);
  if (had) {
    bookPictures.push(picture);
    if (bookPictures.length > bookSheets) bookPictures.shift();
  }
  picture = next ?? 0;
  marked = wasm.has_paint();
  paintChanged = true;
  audio("paper", 0.6, 0.95);
  changePanel("");
}

function openBook() {
  thumbs = [];
  for (let index = 0; index < wasm.book_count(); index++) {
    if (!wasm.thumb_build(index)) break;
    const image = new ImageData(thumbWidth, thumbHeight);
    image.data.set(new Uint8Array(wasm.memory.buffer, wasm.thumb_pixels(), thumbWidth * thumbHeight * 4));
    const canvas = new OffscreenCanvas(thumbWidth, thumbHeight);
    canvas.getContext("2d").putImageData(image, 0, 0);
    thumbs.push(canvas);
  }
  changePanel("book");
}

function toolAction(index) {
  const id = toolIds[index];
  audio("dip", 0.5, 1.1 + index * 0.05, -0.2);
  if (index < 5) {
    if (id === "sticker" && tip === 4 && selected !== smudgeIndex) stickerKind = (stickerKind + 1) % 3;
    tip = index;
    if (selected === smudgeIndex) selected = lastPaint;
    armLift = false;
  } else if (id === "lift") {
    armLift = !armLift;
  } else if (id === "glitter") {
    glitter = !glitter;
  } else if (id === "mirror") {
    mirror = !mirror;
  } else if (id === "picture") {
    picture = (picture + 1) % (outlines.length + 1);
  } else if (id === "book") {
    openBook();
  }
}

function toolMode() {
  return tip | (glitter ? 8 : 0) | (mirror ? 16 : 0) | (stickerKind << 5);
}

function choices() {
  if (!panel) return [];
  if (panel === "confirm") return [
    ["fresh", () => {
      keepSheet();
      picture = 0;
      wasm.clear();
      context.clearRect(0, 0, width, height);
      sparkles = new Float32Array(0);
      marked = false;
      paintChanged = false;
      panel = "";
      audio("paper", 0.68);
    }],
    ["cancel", () => changePanel("")],
  ];
  return [
    ["resume", () => changePanel("")],
    ["fresh", () => changePanel("confirm")],
    ["options", () => { changePanel(""); openMenu(); }],
    ["quit", () => { cancelContacts(); quit(); }],
  ];
}

function panelLayout() {
  const { w, h, u } = layout;
  const options = choices();
  const pw = Math.min(w - 36 * u, 390 * u);
  const ph = (96 + options.length * 59) * u;
  const card = box((w - pw) / 2, (h - ph) / 2, pw, ph);
  return {
    card,
    buttons: options.map(([key, action], index) => ({
      key, action, area: box(card.x + 22 * u, card.y + (74 + 59 * index) * u, pw - 44 * u, 47 * u),
    })),
  };
}

function press(id, x, y) {
  if (!ready || !layout) return;
  wasm.activity();
  startMusic();
  if (showingGallery) {
    // The visible painting has moved during the showcase. Wake it without leaving a stray mark.
    return;
  }
  if (panel === "book") {
    bookPress(x, y);
    return;
  }
  if (panel) {
    const button = panelLayout().buttons.find((item) => hit(item.area, x, y));
    if (button) button.action();
    return;
  }
  if (hit(layout.menu, x, y)) {
    if (!menuHold) menuHold = { id, since: now() };
    return;
  }
  if (hit(layout.undo, x, y)) {
    undoStroke();
    return;
  }
  const toolIndex = layout.tools.findIndex((r) => hit(r, x, y));
  if (toolIndex >= 0) {
    toolAction(toolIndex);
    return;
  }
  if (armLift && hit(layout.surface, x, y)) {
    const [px, py] = paintPoint(x, y);
    if (wasm.lift(px, py)) {
      liftColor = wasm.lift_color();
      selected = liftIndex;
      lastPaint = liftIndex;
      armLift = false;
      audio("dip", 0.56, 1.2, px / width - 0.5);
    } else {
      audio("smear", 0.2, 0.8);
    }
    return;
  }
  const paletteIndex = layout.buckets.findIndex((r) => hit(r, x, y));
  const time = now();
  if (paletteIndex >= 0) {
    if (paletteIndex !== selected) {
      rapid = time - swap < 0.48;
      swap = time;
    }
    selected = paletteIndex;
    if (paletteIndex !== smudgeIndex) lastPaint = paletteIndex;
    dips.set(id, paletteIndex);
    audio("dip", 0.56, 0.86 + paletteIndex * 0.075, -0.45);
    return;
  }
  if (hit(layout.surface, x, y)) beginStroke(id, x, y, selected);
}

function beginStroke(id, x, y, color) {
  if (contacts.has(id) || contacts.size >= 10) return;
  const time = now();
  const usedSlots = Array.from(contacts.values()).map((stroke) => stroke.slot);
  let slot = 0;
  while (usedSlots.includes(slot)) slot++;
  const [px, py] = paintPoint(x, y);
  const splash = rapid && time - swap < 0.68;
  rapid = false;
  contacts.set(id, { slot, color, time, x: px, y: py });
  const aspect = Math.sqrt(width * layout.surface.height / (height * layout.surface.width));
  wasm.begin(slot, px, py, color, splash, aspect, color === smudgeIndex ? 0 : toolMode());
  if (color !== smudgeIndex && tip === 4) { lastStampX = x; lastStampY = y; }
  paintChanged = true;
  if (color === smudgeIndex) return;
  marked = true;
  audio("plop", 0.69, 0.85 + color * 0.067, px / width - 0.5);
  if (splash) audio("flick", 0.53, 1.07, px / width - 0.5);
}

function move(id, x, y) {
  if (!ready || !layout) return;
  wasm.activity();
  if (menuHold?.id === id && !hit(layout.menu, x, y)) menuHold = null;
  const stroke = contacts.get(id);
  if (!stroke) {
    if (dips.has(id) && hit(layout.surface, x, y)) {
      beginStroke(id, x, y, dips.get(id));
      if (contacts.has(id)) dips.delete(id);
    }
    return;
  }
  const [px, py] = paintPoint(x, y);
  if (Math.hypot(px - stroke.x, py - stroke.y) < 1.5) return;
  const time = now();
  const splatter = wasm.drag(stroke.slot, px, py, Math.min(0.25, time - stroke.time || 1 / 60));
  paintChanged = true;
  stroke.x = px;
  stroke.y = py;
  stroke.time = time;
  if (splatter && time - lastFlick > 0.11) {
    audio("flick", 0.43, 0.98 + stroke.color * 0.04, px / width - 0.5);
    lastFlick = time;
  } else if (time - lastSquish > 0.16) {
    audio("smear", 0.28, 0.92 + stroke.color * 0.052, px / width - 0.5);
    lastSquish = time;
  }
}

function release(id) {
  if (!ready) return;
  if (menuHold?.id === id) {
    if (now() - menuHold.since < menuHoldSeconds) {
      // Bold visual ring pulse so a quick tap clearly hints to hold the menu button.
      menuNudgeUntil = now() + 0.9;
      audio("menu", 0.16, 1.3);
    }
    menuHold = null;
  }
  const stroke = contacts.get(id);
  if (stroke) wasm.end(stroke.slot);
  contacts.delete(id);
  dips.delete(id);
  wasm.activity();
}

onTouch(({ id, phase, x, y, primary, control }) => {
  if (control) return;
  if (primary) {
    lastTouch = now();
    touchX = x;
    touchY = y;
  }
  if (phase === "start") {
    fingers.add(id);
    press(id, x, y);
  } else if (phase === "move") {
    move(id, x, y);
  } else {
    if (phase === "end" && contacts.has(id)) move(id, x, y);
    release(id);
    fingers.delete(id);
  }
});

// A platform may also deliver the first finger through its mouse stream.
// Keep secondary contacts from overwriting the point used to match that echo.
function fromTouch(x, y) {
  return fingers.size > 0 ||
    (now() - lastTouch < 0.65 && Math.hypot(x - touchX, y - touchY) < 9 * frame().scale);
}
onPointerButton(({ button, pressed, x, y }) => {
  if (button !== 0) return;
  if (fromTouch(x, y)) {
    if (!pressed && (contacts.has(mouse) || dips.has(mouse) || menuHold?.id === mouse)) release(mouse);
    return;
  }
  if (pressed) press(mouse, x, y);
  else {
    if (contacts.has(mouse)) move(mouse, x, y);
    release(mouse);
  }
});
onPointerMove((x, y) => {
  pointerX = x;
  pointerY = y;
  if (!fromTouch(x, y)) move(mouse, x, y);
});
onFocus((focused) => {
  focus = focused;
  fingers.clear();
  if (ready) { cancelContacts(); wasm.activity(); }
});
onAction(({ action, pressed }) => {
  if (!ready || !pressed) return;
  wasm.activity();
  if (action === "menu") changePanel(panel ? "" : "menu");
  if (action === "undo" && !panel && !frame().overlayOpen) undoStroke();
});

onFixedUpdate((step) => {
  if (!ready || !focus || panel) return;
  if (frame().overlayOpen) {
    if (menuHold) menuHold = null;
    return;
  }
  if (menuHold) {
    if (now() - menuHold.since >= menuHoldSeconds) changePanel("menu");
    return;
  }
  if (wasm.tick(step)) audio("gallery", 0.48);
});

function round(r, radius, color) {
  draw.roundRect(r.x, r.y, r.width, r.height, radius, color);
}

function label(text, x, y, size, color = ink, align = "center", maxWidth) {
  const options = { size, weight: "bold", color, align, maxWidth };
  if (/^(ar|ur)/.test(strings.locale)) options.direction = "rtl";
  draw.text(text, x, y, options);
}

function brand(x, y, u) {
  draw.circle(x + 16 * u, y + 19 * u, 14 * u, "#ffbc52");
  draw.circle(x + 27 * u, y + 11 * u, 6 * u, "#ffbc52");
  draw.circle(x + 6 * u, y + 7 * u, 4 * u, "#ffbc52");
  draw.circle(x + 13 * u, y + 19 * u, 1.65 * u, ink);
  draw.circle(x + 21 * u, y + 19 * u, 1.65 * u, ink);
  draw.strokeArc(x + 17 * u, y + 21 * u, 4 * u, 0.1, Math.PI - 0.1, ink, 1.4 * u);
  draw.text("Smearoo", x + 39 * u, y - 3 * u, { size: 36 * u, weight: 900, color: ink });
}

function drawMenuButton(area, u) {
  const x = area.x + area.width / 2;
  const y = area.y + area.height / 2;
  const size = 24 * u;
  const radius = 7 * u;
  round(box(x - size / 2, y - size / 2 + 2 * u, size, size), radius, "#d7c5ea");
  round(box(x - size / 2, y - size / 2, size, size), radius, "#fff9ff");
  for (let offset = -1; offset <= 1; offset++) draw.circle(x + offset * 4.8 * u, y, 1.45 * u, ink);
}

function drawMenuHold(area, u) {
  const progress = Math.min(1, (now() - menuHold.since) / menuHoldSeconds);
  if (progress <= 0) return;
  draw.strokeArc(area.x + area.width / 2, area.y + area.height / 2, 15 * u,
    -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * progress, "#8852d4", 2.8 * u);
}

function drawMenuNudge(area, u) {
  const remaining = menuNudgeUntil - now();
  if (remaining <= 0) return;
  const p = 1 - remaining / 0.9;
  const pulse = Math.sin(p * Math.PI);
  const x = area.x + area.width / 2;
  const y = area.y + area.height / 2;
  draw.circle(x, y, (16 + pulse * 3) * u, [0.43, 0.20, 0.79, pulse * 0.28]);
  draw.strokeArc(x, y, (15.5 + pulse * 2.5) * u,
    -Math.PI / 2, -Math.PI / 2 + Math.PI * (1.05 + 0.75 * pulse),
    [1, 1, 1, Math.min(1, pulse * 0.9)], 5 * u);
  draw.strokeArc(x, y, (15.5 + pulse * 2.5) * u,
    -Math.PI / 2, -Math.PI / 2 + Math.PI * (1.05 + 0.75 * pulse),
    [0.43, 0.20, 0.79, Math.min(1, pulse * 1.25)], 3.4 * u);
}

function drawUndoButton(area, u, enabled) {
  const inset = Math.max(6 * layout.scale, 6 * u);
  const face = box(area.x, area.y + inset, area.width, area.height - 2 * inset);
  const size = Math.min(15 * layout.scale, 17 * u);
  round(face, 12 * u, enabled ? "#fff9ff" : "#eddff4");
  label(t("undo"), face.x + face.width / 2, face.y + (face.height - size) / 2,
    size, enabled ? ink : "#786684", "center", face.width - 12 * u);
}

function liftCss() {
  return [(liftColor & 255) / 255, ((liftColor >> 8) & 255) / 255, ((liftColor >> 16) & 255) / 255, 1];
}

function activePaintColor() {
  const src = selected === smudgeIndex ? lastPaint : selected;
  if (src === liftIndex) return liftCss();
  return colors[src] ?? colors[0];
}

function bucket(r, index) {
  const u = layout.u;
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  const size = Math.min(r.width * 0.79, r.height * 0.79);
  const active = selected === index;
  if (active) {
    draw.circle(x, y, size * 0.59, "#fff9e9");
    draw.strokeCircle(x, y, size * 0.59, ink, 2 * u);
  }
  if (index === smudgeIndex) {
    // A clean fingertip smudging a two-tone swirl of paint.
    draw.ellipse(x - size * 0.14, y + size * 0.25, size * 0.24, size * 0.11, "#f74d6c");
    draw.ellipse(x + size * 0.14, y + size * 0.26, size * 0.24, size * 0.11, "#419cf6");
    draw.ellipse(x, y + size * 0.26, size * 0.18, size * 0.09, "#9b71f0");
    round(box(x - size * 0.14, y - size * 0.34, size * 0.28, size * 0.58), size * 0.14, "#ffd9b8");
    draw.strokeRoundRect(x - size * 0.14, y - size * 0.34, size * 0.28, size * 0.58, size * 0.14, ink, 1.5 * u);
    draw.ellipse(x, y - size * 0.22, size * 0.09, size * 0.055, "#fff3e8");
    return;
  }
  draw.ellipse(x + size * 0.04, y + size * 0.32, size * 0.43, size * 0.12, "#ddabc7");
  draw.strokeArc(x, y - size * 0.15, size * 0.35, Math.PI, 2 * Math.PI, shades[index], 3 * u);
  round(box(x - size * 0.34, y - size * 0.105, size * 0.68, size * 0.46), size * 0.13, shades[index]);
  round(box(x - size * 0.30, y - size * 0.11, size * 0.58, size * 0.40), size * 0.11, colors[index]);
  draw.ellipse(x, y - size * 0.105, size * 0.36, size * 0.15, shades[index]);
  draw.ellipse(x, y - size * 0.145, size * 0.32, size * 0.106, colors[index]);
  draw.ellipse(x - size * 0.12, y - size * 0.165, size * 0.083, size * 0.027, "#fff3da");
  draw.circle(x + size * 0.13, y + size * 0.106, size * 0.05, "#fff3da");
  draw.circle(x + size * 0.06, y + size * 0.04, size * 0.024, "#fff3da");
}

const star = (x, y, radius, color, points = 5, inner = 0.45) => {
  const shape = [];
  for (let i = 0; i < points * 2; i++) {
    const angle = -Math.PI / 2 + i * Math.PI / points;
    const r = i % 2 ? radius * inner : radius;
    shape.push([x + Math.cos(angle) * r, y + Math.sin(angle) * r]);
  }
  draw.polygon(shape, color);
};

function stickerIcon(x, y, size, kind, tint) {
  const u = layout.u;
  if (kind === 0) {
    star(x, y, size * 0.48, ink);
    star(x, y, size * 0.42, tint);
  } else if (kind === 1) {
    draw.circle(x - size * 0.15, y - size * 0.09, size * 0.22, ink);
    draw.circle(x + size * 0.15, y - size * 0.09, size * 0.22, ink);
    draw.polygon([[x - size * 0.35, y - size * 0.01], [x + size * 0.35, y - size * 0.01], [x, y + size * 0.41]], ink);
    draw.circle(x - size * 0.15, y - size * 0.09, size * 0.19, tint);
    draw.circle(x + size * 0.15, y - size * 0.09, size * 0.19, tint);
    draw.polygon([[x - size * 0.32, y - size * 0.01], [x + size * 0.32, y - size * 0.01], [x, y + size * 0.36]], tint);
  } else {
    for (let i = 0; i < 5; i++) {
      const angle = -Math.PI / 2 + i * Math.PI * 0.4;
      draw.circle(x + Math.cos(angle) * size * 0.22, y + Math.sin(angle) * size * 0.22, size * 0.165, ink);
    }
    for (let i = 0; i < 5; i++) {
      const angle = -Math.PI / 2 + i * Math.PI * 0.4;
      draw.circle(x + Math.cos(angle) * size * 0.22, y + Math.sin(angle) * size * 0.22, size * 0.145, tint);
    }
    draw.circle(x, y, size * 0.125, (selected === 2 || (selected === smudgeIndex && lastPaint === 2)) ? "#ff9742" : "#ffd33e");
    draw.strokeCircle(x, y, size * 0.125, ink, 0.9 * u);
  }
}

function drawCycleDots(x, y, size, activeIndex, count) {
  const gap = size * 0.18;
  const startX = x - ((count - 1) * gap) / 2;
  for (let i = 0; i < count; i++) {
    draw.circle(startX + i * gap, y, size * 0.048, i === activeIndex ? ink : "#cbb8dd");
  }
}

function toolIcon(id, area, active) {
  const u = layout.u;
  const x = area.x + area.width / 2;
  const y = area.y + area.height / 2;
  const size = Math.min(area.height * 0.78, area.width * 0.7);
  const paintColor = activePaintColor();
  if (id === "finger") {
    round(box(x - size * 0.14, y - size * 0.38, size * 0.28, size * 0.72), size * 0.14, "#ffd9b8");
    draw.strokeRoundRect(x - size * 0.14, y - size * 0.38, size * 0.28, size * 0.72, size * 0.14, ink, 1.4 * u);
    draw.circle(x, y + size * 0.18, size * 0.12, paintColor);
  } else if (id === "marker") {
    round(box(x - size * 0.14, y - size * 0.4, size * 0.28, size * 0.5), size * 0.06, paintColor);
    draw.strokeRoundRect(x - size * 0.14, y - size * 0.4, size * 0.28, size * 0.5, size * 0.06, ink, 1.2 * u);
    draw.polygon([[x - size * 0.14, y + size * 0.1], [x + size * 0.14, y + size * 0.1], [x + size * 0.07, y + size * 0.4], [x - size * 0.07, y + size * 0.4]], ink);
    draw.rect(x - size * 0.12, y - size * 0.06, size * 0.24, size * 0.08, "#fff9ff");
  } else if (id === "stipple") {
    [[-0.22, -0.2, 0.1], [0.22, -0.22, 0.085], [0, 0, 0.105], [-0.24, 0.22, 0.09], [0.24, 0.2, 0.1], [0.02, 0.34, 0.08]].forEach(([dx, dy, r]) => {
      draw.circle(x + dx * size, y + dy * size, size * r, paintColor);
    });
  } else if (id === "spray") {
    colors.forEach((color, i) => {
      const angle = -Math.PI / 2 + (i - 2.5) * 0.36;
      draw.circle(x + Math.cos(angle) * size * 0.34, y + size * 0.3 + Math.sin(angle) * size * 0.62, size * 0.08, color);
      draw.circle(x + Math.cos(angle) * size * 0.18, y + size * 0.3 + Math.sin(angle) * size * 0.3, size * 0.06, color);
    });
    round(box(x - size * 0.1, y + size * 0.18, size * 0.2, size * 0.24), size * 0.05, "#7e6a93");
  } else if (id === "sticker") {
    stickerIcon(x, y - size * 0.07, size * 0.9, stickerKind, paintColor);
    drawCycleDots(x, area.y + area.height - 5.5 * u, size, stickerKind, 3);
  } else if (id === "lift") {
    draw.line(x + size * 0.28, y - size * 0.28, x - size * 0.12, y + size * 0.12, "#7e6a93", size * 0.14);
    draw.circle(x + size * 0.3, y - size * 0.3, size * 0.15, "#302345");
    draw.polygon([[x - size * 0.2, y + size * 0.04], [x - size * 0.04, y + size * 0.2], [x - size * 0.32, y + size * 0.38]], "#7e6a93");
    const hasLifted = selected === liftIndex;
    draw.circle(x - size * 0.28, y + size * 0.32, size * (hasLifted ? 0.19 : 0.08),
      hasLifted ? liftCss() : "#fff9ff");
    if (hasLifted) draw.strokeCircle(x - size * 0.28, y + size * 0.32, size * 0.19, ink, 1.3 * u);
  } else if (id === "glitter") {
    round(box(x - size * 0.24, y - size * 0.1, size * 0.48, size * 0.46), size * 0.1, "#c9a7f0");
    round(box(x - size * 0.28, y - size * 0.22, size * 0.56, size * 0.16), size * 0.05, "#8852d4");
    star(x - size * 0.3, y - size * 0.34, size * 0.15, "#ffd33e", 4, 0.28);
    star(x + size * 0.28, y - size * 0.26, size * 0.19, "#ffffff", 4, 0.28);
    star(x + size * 0.04, y - size * 0.42, size * 0.11, "#ff7eb8", 4, 0.28);
  } else if (id === "mirror") {
    draw.polygon([[x - size * 0.42, y - size * 0.3], [x - size * 0.08, y], [x - size * 0.42, y + size * 0.3]], "#419cf6");
    draw.polygon([[x + size * 0.42, y - size * 0.3], [x + size * 0.08, y], [x + size * 0.42, y + size * 0.3]], "#419cf6");
    draw.line(x, y - size * 0.42, x, y + size * 0.42, "#302345", 2 * u);
  } else if (id === "picture") {
    const py = y - size * 0.07;
    draw.strokeRoundRect(x - size * 0.38, py - size * 0.28, size * 0.76, size * 0.56, size * 0.06, "#302345", 2.2 * u);
    if (picture === 1) {
      // Mini fish silhouette
      draw.ellipse(x - size * 0.05, py, size * 0.2, size * 0.13, "#419cf6");
      draw.polygon([[x + size * 0.12, py], [x + size * 0.28, py - size * 0.13], [x + size * 0.28, py + size * 0.13]], "#419cf6");
      draw.circle(x - size * 0.14, py - size * 0.02, size * 0.03, "#fff9ff");
    } else if (picture === 2) {
      // Mini house silhouette
      draw.polygon([[x - size * 0.2, py + size * 0.01], [x, py - size * 0.19], [x + size * 0.2, py + size * 0.01]], "#f74d6c");
      draw.rect(x - size * 0.14, py + size * 0.01, size * 0.28, size * 0.2, "#ff9742");
      draw.circle(x + size * 0.22, py - size * 0.15, size * 0.06, "#ffc02e");
    } else if (picture === 3) {
      // Mini cat silhouette
      draw.polygon([[x - size * 0.19, py - size * 0.02], [x - size * 0.17, py - size * 0.22], [x - size * 0.04, py - size * 0.09]], "#9b71f0");
      draw.polygon([[x + size * 0.19, py - size * 0.02], [x + size * 0.17, py - size * 0.22], [x + size * 0.04, py - size * 0.09]], "#9b71f0");
      draw.ellipse(x, py + size * 0.05, size * 0.2, size * 0.15, "#9b71f0");
      draw.circle(x - size * 0.07, py + size * 0.04, size * 0.03, "#fff9ff");
      draw.circle(x + size * 0.07, py + size * 0.04, size * 0.03, "#fff9ff");
    } else {
      draw.circle(x + size * 0.16, py - size * 0.1, size * 0.075, "#ffc02e");
      draw.polygon([[x - size * 0.28, py + size * 0.2], [x - size * 0.07, py - size * 0.06], [x + size * 0.1, py + size * 0.2]], "#48c485");
    }
    drawCycleDots(x, area.y + area.height - 5.5 * u, size, picture - 1, outlines.length);
  } else if (id === "book") {
    round(box(x - size * 0.42, y - size * 0.32, size * 0.84, size * 0.64), size * 0.08, "#8852d4");
    round(box(x - size * 0.36, y - size * 0.26, size * 0.34, size * 0.52), size * 0.04, "#fff9ef");
    round(box(x + size * 0.02, y - size * 0.26, size * 0.34, size * 0.52), size * 0.04, "#fff9ef");
    const count = wasm.book_count();
    if (count > 0) {
      draw.circle(x + size * 0.36, y - size * 0.3, size * 0.17, "#f74d6c");
      label(String(count), x + size * 0.36, y - size * 0.3 - size * 0.12, size * 0.26, "#fff9ff");
    }
  }
}

function drawTool(area, index) {
  const id = toolIds[index];
  const u = layout.u;
  const active = index < 5 ? (selected !== smudgeIndex && tip === index) : id === "glitter" ? glitter
    : id === "mirror" ? mirror : id === "lift" ? armLift : id === "picture" ? picture > 0 : false;
  round(box(area.x, area.y + 3 * u, area.width, area.height - 2 * u), 14 * u, "#d7c5ea");
  round(box(area.x, area.y, area.width, area.height - 2 * u), 14 * u, active ? "#ffe9a8" : "#fff9ff");
  if (active) draw.strokeRoundRect(area.x, area.y, area.width, area.height - 2 * u, 14 * u, "#302345", 2 * u);
  toolIcon(id, box(area.x, area.y, area.width, area.height - 2 * u), active);
}

function bookLayout() {
  const { w, h, u, scale, insets } = layout;
  const cols = w > h ? 4 : 2;
  const rowsNeeded = bookSheets / cols;
  const pad = 14 * u;
  const cardWidth = Math.min(w - 24 * u, 760 * u);
  const closeSize = Math.max(44 * scale, 44 * u);
  const headerHeight = closeSize + 14 * u;
  const cellWidth = (cardWidth - pad * (cols + 1)) / cols;
  const cellHeight = Math.min(cellWidth * 0.75, (h - insets.top - insets.bottom - headerHeight - pad * (rowsNeeded + 3)) / rowsNeeded);
  const cardHeight = headerHeight + pad + rowsNeeded * (cellHeight + pad);
  const card = box((w - cardWidth) / 2, (h - cardHeight) / 2, cardWidth, cardHeight);
  const cellW = cellHeight / 0.75;
  const close = box(card.x + card.width - closeSize - pad * 0.5, card.y + pad * 0.5, closeSize, closeSize);
  const cells = Array.from({ length: bookSheets }, (_, index) => box(
    card.x + (cardWidth - (cellW * cols + pad * (cols - 1))) / 2 + (index % cols) * (cellW + pad),
    card.y + headerHeight + Math.floor(index / cols) * (cellHeight + pad), cellW, cellHeight));
  return { card, close, cells };
}

function bookPress(x, y) {
  const { close, card, cells } = bookLayout();
  if (hit(close, x, y) || !hit(card, x, y)) {
    changePanel("");
    return;
  }
  const index = cells.findIndex((cell) => hit(cell, x, y));
  if (index >= 0 && index < thumbs.length) {
    openSheet(index);
  } else if (marked && index === thumbs.length && thumbs.length < bookSheets) {
    changePanel("confirm");
  }
}

function fitThumbRect(cell) {
  const pad = 4 * layout.u;
  const innerW = cell.width - pad * 2;
  const innerH = cell.height - pad * 2;
  const ratio = Math.max(0.68, Math.min(1.5, layout.surface.width / layout.surface.height));
  let tw = innerW, th = innerW / ratio;
  if (th > innerH) { th = innerH; tw = innerH * ratio; }
  return box(cell.x + (cell.width - tw) / 2, cell.y + (cell.height - th) / 2, tw, th);
}

function drawBook() {
  const { w, h, u } = layout;
  const { card, close, cells } = bookLayout();
  draw.rect(0, 0, w, h, [0.16, 0.10, 0.24, 0.62]);
  round(box(card.x, card.y + 6 * u, card.width, card.height), 24 * u, "#a58abb");
  round(card, 24 * u, "#fff4e3");
  // A small open book as the title.
  const bx = card.x + card.width / 2;
  const by = card.y + close.height / 2 + 4 * u;
  round(box(bx - 28 * u, by - 18 * u, 56 * u, 36 * u), 6 * u, "#8852d4");
  round(box(bx - 24 * u, by - 14 * u, 22 * u, 28 * u), 3 * u, "#fff9ef");
  round(box(bx + 2 * u, by - 14 * u, 22 * u, 28 * u), 3 * u, "#fff9ef");
  round(close, 14 * u, "#eddef9");
  draw.line(close.x + close.width * 0.32, close.y + close.height * 0.32, close.x + close.width * 0.68, close.y + close.height * 0.68, ink, 3 * u);
  draw.line(close.x + close.width * 0.68, close.y + close.height * 0.32, close.x + close.width * 0.32, close.y + close.height * 0.68, ink, 3 * u);
  cells.forEach((cell, index) => {
    if (index < thumbs.length) {
      round(box(cell.x, cell.y + 3 * u, cell.width, cell.height), 10 * u, "#c6b3d9");
      round(cell, 10 * u, "#f3e7fb");
      const sheet = fitThumbRect(cell);
      round(sheet, 6 * u, "#fff9ef");
      draw.image(thumbs[index], sheet.x, sheet.y, sheet.width, sheet.height);
      if (bookPictures[index] > 0) drawOutline(sheet, null, bookPictures[index], true);
      draw.strokeRoundRect(sheet.x, sheet.y, sheet.width, sheet.height, 6 * u, "#ebdfd4", 1.5 * u);
      draw.strokeRoundRect(cell.x, cell.y, cell.width, cell.height, 10 * u, "#dfd0ea", 2 * u);
    } else if (marked && index === thumbs.length) {
      // Friendly "+" slot to save the current painting into the book and start a fresh sheet.
      round(cell, 10 * u, "#f9effd");
      draw.strokeRoundRect(cell.x, cell.y, cell.width, cell.height, 10 * u, "#b58be6", 2.2 * u);
      const cx = cell.x + cell.width / 2, cy = cell.y + cell.height / 2;
      const arm = Math.min(cell.width, cell.height) * 0.16;
      draw.circle(cx, cy, arm * 1.45, "#eddef9");
      draw.line(cx - arm, cy, cx + arm, cy, "#8852d4", 3.5 * u);
      draw.line(cx, cy - arm, cx, cy + arm, "#8852d4", 3.5 * u);
    } else {
      draw.strokeRoundRect(cell.x, cell.y, cell.width, cell.height, 10 * u, "#e1d3ee", 2 * u);
      if (index === 0 && thumbs.length === 0) {
        const cx = cell.x + cell.width / 2, cy = cell.y + cell.height / 2;
        const s = Math.min(cell.width, cell.height) * 0.24;
        star(cx, cy, s, "#eadcf4", 5, 0.48);
      }
    }
  });
}

function studio() {
  const { w, h, u, left, insets, menu, tray, buckets } = layout;
  draw.rect(0, 0, w, h, "#eee3fb");
  draw.ellipse(w * 0.23, h * 0.96, w * 0.46, h * 0.27, "#f4ddf3");
  draw.ellipse(w * 0.86, h * 0.10, w * 0.31, h * 0.38, "#f5eafb");
  brand(left, insets.top + 4 * u, u * 0.5);
  drawMenuButton(menu, u);
  round(box(tray.x, tray.y + 5 * u, tray.width, tray.height), 21 * u, "#ddabc7");
  round(tray, 21 * u, "#f9ccdf");
  buckets.forEach(bucket);
  layout.tools.forEach(drawTool);
}

function drawPaperGrain(x, y, w, h) {
  // The flat shader already skips per-pixel grain. Skip the sheet overlay too.
  if (shadeMode >= 2 || !grain) return;
  const gw = grain.width || width;
  const gh = grain.height || height;
  const targetRatio = w / h;
  const grainRatio = gw / gh;
  let sx = 0, sy = 0, sw = gw, sh = gh;
  if (targetRatio < grainRatio) {
    sw = gh * targetRatio;
    sx = (gw - sw) / 2;
  } else if (targetRatio > grainRatio) {
    sh = gw / targetRatio;
    sy = (gh - sh) / 2;
  }
  draw.image(grain, x, y, w, h, { source: box(sx, sy, sw, sh), tint: [1, 1, 1, 0.42] });
}

function drawSparkles(area, source, zoom) {
  if (!sparkles.length) return;
  const time = now();
  const u = layout.u;
  const sx0 = source ? source.x / width : 0;
  const sy0 = source ? source.y / height : 0;
  const sw = source ? source.width / width : 1;
  const sh = source ? source.height / height : 1;
  const tints = ["#ffffff", "#ffe066", "#ffadd6", "#bfeaff", "#fff5b8"];
  const count = sparkles.length / 3;
  // Stars are a polygon each. Weak devices draw a few dots instead.
  const cap = shadeMode >= 2 ? 32 : shadeMode === 1 ? 80 : count;
  const stride = Math.max(1, Math.ceil(count / cap));
  for (let n = 0; n < count; n += stride) {
    const i = n * 3;
    const nx = sparkles[i], ny = sparkles[i + 1], phase = sparkles[i + 2];
    const ux = (nx - sx0) / sw;
    const uy = (ny - sy0) / sh;
    if (ux < 0.01 || ux > 0.99 || uy < 0.01 || uy > 0.99) continue;
    const x = area.x + ux * area.width;
    const y = area.y + uy * area.height;
    const pulse = 0.5 + 0.5 * Math.sin(time * (2.6 + (phase % 0.6) * 2.5) + phase * 31.4);
    const r = (2.8 + 4.2 * pulse) * u * Math.min(1.35, zoom);
    const tint = tints[Math.floor(phase * 20) % tints.length];
    if (shadeMode >= 2) {
      draw.circle(x, y, r * 0.42, tint);
    } else if (shadeMode === 1) {
      draw.circle(x, y, r * 0.55, tint);
    } else {
      star(x, y, r, tint, 4, 0.25);
      if (pulse > 0.35) draw.circle(x, y, r * 0.28, "#ffffff");
    }
  }
}

function drawMirrorGuide(area, u) {
  const cx = area.x + area.width / 2;
  const color = [0.53, 0.32, 0.83, 0.32];
  if (shadeMode >= 1) {
    draw.line(cx, area.y + 8 * u, cx, area.y + area.height - 8 * u, color, 1.5 * u);
    return;
  }
  const step = 14 * u;
  const dash = 6 * u;
  for (let y = area.y + 10 * u; y < area.y + area.height - 10 * u; y += step) {
    draw.line(cx, y, cx, Math.min(y + dash, area.y + area.height - 10 * u), color, 1.5 * u);
  }
}

function painting(area, amount, seconds) {
  const { u } = layout;
  round(box(area.x - 3 * u, area.y + 7 * u, area.width + 6 * u, area.height), 14 * u, "#c6b3d9");
  round(box(area.x - 3 * u, area.y - 3 * u, area.width + 6 * u, area.height + 6 * u), 14 * u, "#fff9ef");
  const { x, y, width: w, height: h } = area;
  drawPaperGrain(x, y, w, h);
  let source = null;
  let zoom = 1;
  if (marked && amount === 0) {
    draw.image(paper, x, y, w, h);
  } else if (marked) {
    zoom = 1 + amount * (0.13 + 0.12 * Math.sin(seconds * 0.26) ** 2);
    const fx = lerp(wasm.focus_x(), 0.5 + Math.sin(seconds * 0.33) * 0.38, 0.46);
    const fy = lerp(wasm.focus_y(), 0.5 + Math.cos(seconds * 0.27) * 0.34, 0.42);
    source = box((width - width / zoom) * fx, (height - height / zoom) * fy, width / zoom, height / zoom);
    draw.image(paper, x, y, w, h, { source });
  }
  if (marked) drawSparkles(area, source, zoom);
  if (picture > 0) drawOutline(area, source, picture);
  if (mirror && amount === 0) drawMirrorGuide(area, u);
  draw.strokeRoundRect(x, y, w, h, 5 * u, "#ebdfd4", u);
}

function outlineCanvas(index, thumb = false) {
  const cache = thumb ? thumbOutlineCanvases : outlineCanvases;
  if (!cache[index]) {
    const scale = thumb ? 2 / 3 : 1.5;
    const canvas = new OffscreenCanvas(Math.round(width * scale), Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.strokeStyle = ink;
    ctx.lineWidth = thumb ? 8.5 : 6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke(new Path2D(outlines[index]));
    cache[index] = canvas;
  }
  return cache[index];
}

function drawOutline(area, source, picIndex = picture, thumb = false) {
  // Fit the 4:3 picture inside the sheet without stretching it; stays aligned during gallery pan/zoom.
  const canvas = outlineCanvas(picIndex - 1, thumb);
  const unit = Math.min(area.width / 4, area.height / 3);
  const ow = (4 * unit) / area.width;
  const oh = (3 * unit) / area.height;
  const ox0 = (1 - ow) / 2;
  const oy0 = (1 - oh) / 2;
  if (!source) {
    draw.image(canvas, area.x + ox0 * area.width, area.y + oy0 * area.height, ow * area.width, oh * area.height);
    return;
  }
  const vx0 = source.x / width;
  const vy0 = source.y / height;
  const vw = source.width / width;
  const vh = source.height / height;
  const ix0 = Math.max(ox0, vx0);
  const iy0 = Math.max(oy0, vy0);
  const ix1 = Math.min(ox0 + ow, vx0 + vw);
  const iy1 = Math.min(oy0 + oh, vy0 + vh);
  if (ix1 <= ix0 || iy1 <= iy0) return;
  const cw = canvas.width, ch = canvas.height;
  const src = box(
    (ix0 - ox0) / ow * cw,
    (iy0 - oy0) / oh * ch,
    (ix1 - ix0) / ow * cw,
    (iy1 - iy0) / oh * ch,
  );
  draw.image(
    canvas,
    area.x + (ix0 - vx0) / vw * area.width,
    area.y + (iy0 - vy0) / vh * area.height,
    (ix1 - ix0) / vw * area.width,
    (iy1 - iy0) / vh * area.height,
    { source: src },
  );
}

function syncSparkles() {
  const count = wasm.glitter_scan();
  if (count <= 0) {
    sparkles = new Float32Array(0);
    return;
  }
  sparkles = new Float32Array(wasm.memory.buffer, wasm.glitter_points(), count * 3).slice();
}

function flushPaint() {
  if (!paintChanged) return;
  const memory = wasm.memory.buffer;
  if (pixels?.buffer !== memory) pixels = new Uint8Array(memory, wasm.pixels(), tile * tile * 4);
  // The studio shader finishes a stroke in one frame. The cheaper shaders
  // shade a few tiles a frame, so dropping quality does not stall the tablet.
  const budget = shadeMode === 0 ? columns * rows : shadeMode === 1 ? 24 : 16;
  let shaded = 0;
  let index = wasm.shade_next(0);
  while (index >= 0 && shaded < budget) {
    pixelTile.data.set(pixels);
    context.putImageData(pixelTile, index % columns * tile, Math.floor(index / columns) * tile);
    shaded += 1;
    index = wasm.shade_next(index + 1);
  }
  if (index < 0) paintChanged = false;
  if (shaded) syncSparkles();
}

function colorWithAlpha(c, alpha) {
  if (Array.isArray(c)) return [c[0], c[1], c[2], alpha];
  const n = parseInt(c.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

function drawGhostSticker(cx, cy, radius, kind, tint, alpha) {
  const fill = colorWithAlpha(tint, alpha * 0.34);
  if (kind === 0) {
    star(cx, cy, radius, fill, 5, 0.44);
  } else if (kind === 1) {
    const s = radius * 1.15;
    draw.circle(cx - s * 0.24, cy - s * 0.14, s * 0.31, fill);
    draw.circle(cx + s * 0.24, cy - s * 0.14, s * 0.31, fill);
    draw.polygon([[cx - s * 0.52, cy - s * 0.02], [cx + s * 0.52, cy - s * 0.02], [cx, cy + s * 0.62]], fill);
  } else {
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + i * Math.PI * 0.4;
      draw.circle(cx + Math.cos(a) * radius * 0.56, cy + Math.sin(a) * radius * 0.56, radius * 0.36, fill);
    }
    draw.circle(cx, cy, radius * 0.27, colorWithAlpha("#ffd33e", alpha * 0.45));
  }
}

function drawBrushPreview(area, u) {
  if (panel || showingGallery || pointerX < 0 || now() - lastTouch < 1.0) return;
  if (!hit(area, pointerX, pointerY)) return;
  const paperR = armLift ? 11 : selected === smudgeIndex ? 26 : tip === 1 ? 36 : tip === 2 ? 19 : tip === 3 ? 26 : tip === 4 ? 62 : 20;
  const rx = paperR * area.width / width;
  const ry = paperR * area.height / height;
  const r = Math.sqrt(rx * ry);
  const drawCursorAt = (cx, cy, alpha) => {
    if (armLift) {
      draw.strokeCircle(cx, cy, r, [0.19, 0.14, 0.27, alpha], 2 * u);
      draw.circle(cx, cy, 2.5 * u, [0.53, 0.32, 0.83, alpha]);
    } else if (selected === smudgeIndex) {
      // Neutral clean-fingertip smudge preview ring (never adopts bucket color).
      draw.strokeCircle(cx, cy, r + u, [1, 1, 1, alpha * 0.85], 2.4 * u);
      draw.strokeCircle(cx, cy, r, [0.35, 0.28, 0.42, alpha * 0.55], 1.6 * u);
      draw.strokeArc(cx, cy, r * 0.45, Math.PI * 0.15, Math.PI * 0.85, [0.35, 0.28, 0.42, alpha * 0.5], 1.6 * u);
    } else if (tip === 3) {
      // Multicolor ring for rainbow spray
      for (let i = 0; i < colors.length; i++) {
        const a0 = -Math.PI / 2 + i * Math.PI / 3;
        draw.strokeArc(cx, cy, r, a0 + 0.06, a0 + Math.PI / 3 - 0.06, colorWithAlpha(colors[i], alpha), 2.4 * u);
      }
    } else if (tip === 4) {
      if (Math.hypot(pointerX - lastStampX, pointerY - lastStampY) > 14 * u) {
        drawGhostSticker(cx, cy, r, stickerKind, activePaintColor(), alpha);
      }
      draw.strokeCircle(cx, cy, 3 * u, [0.19, 0.14, 0.27, alpha * 0.5], 1.4 * u);
    } else {
      draw.strokeCircle(cx, cy, r + u, [1, 1, 1, alpha * 0.75], 2 * u);
      draw.strokeCircle(cx, cy, r, colorWithAlpha(activePaintColor(), alpha), 1.8 * u);
    }
  };
  drawCursorAt(pointerX, pointerY, 0.85);
  if (mirror && selected !== smudgeIndex && !armLift) {
    const mx = area.x + area.width - (pointerX - area.x);
    drawCursorAt(mx, pointerY, 0.5);
  }
}

function modal() {
  const { w, h, u } = layout;
  const { card, buttons } = panelLayout();
  draw.rect(0, 0, w, h, [0.16, 0.10, 0.24, 0.62]);
  round(box(card.x, card.y + 6 * u, card.width, card.height), 24 * u, "#a58abb");
  round(card, 24 * u, "#fff4e3");
  label(t(panel === "confirm" ? "confirm" : "menu"), w / 2, card.y + (panel === "confirm" && marked ? 12 : 17) * u, 21 * u,
    ink, "center", card.width - 28 * u);
  if (panel === "confirm" && marked) {
    // Visual cue: current sheet is safely kept in the Book before clearing.
    const cy = card.y + 54 * u;
    round(box(w / 2 - 38 * u, cy - 10 * u, 22 * u, 18 * u), 3 * u, "#fff9ef");
    draw.strokeRoundRect(w / 2 - 38 * u, cy - 10 * u, 22 * u, 18 * u, 3 * u, "#b58be6", 1.5 * u);
    draw.circle(w / 2 - 27 * u, cy - 1 * u, 4 * u, "#f74d6c");
    draw.line(w / 2 - 10 * u, cy - 1 * u, w / 2 + 6 * u, cy - 1 * u, "#8852d4", 2 * u);
    draw.polygon([[w / 2 + 4 * u, cy - 5 * u], [w / 2 + 10 * u, cy - 1 * u], [w / 2 + 4 * u, cy + 3 * u]], "#8852d4");
    round(box(w / 2 + 14 * u, cy - 10 * u, 24 * u, 18 * u), 3 * u, "#8852d4");
    round(box(w / 2 + 16 * u, cy - 8 * u, 9 * u, 14 * u), 1.5 * u, "#fff9ef");
    round(box(w / 2 + 27 * u, cy - 8 * u, 9 * u, 14 * u), 1.5 * u, "#fff9ef");
  }
  buttons.forEach(({ key, area }, i) => {
    round(area, 14 * u, i === 0 ? "#ffd365" : "#eddef9");
    label(t(key), w / 2, area.y + 12 * u, 17 * u);
  });
}

onRender((alpha) => {
  const { width: w, height: h, scale = 1, safeArea } = frame();
  if (w <= safeArea.left + safeArea.right || h <= safeArea.top + safeArea.bottom) return;
  const key = `${w}:${h}:${scale}:${safeArea.left}:${safeArea.top}:${safeArea.right}:${safeArea.bottom}`;
  if (!layout || layout.key !== key) {
    if (ready) cancelContacts();
    layout = getLayout(w, h, safeArea, scale, key);
  }
  const { u, surface, margin, gallery } = layout;
  if (!ready) {
    draw.rect(0, 0, w, h, "#eee3fb");
    brand(w / 2 - 92 * u, h / 2 - 80 * u, u);
    label(t(failed ? "failed" : "loading"), w / 2, h / 2 - 26 * u, 15 * u, ink, "center", w - margin * 2);
    if (!failed) {
      round(box(w / 2 - 105 * u, h / 2 + 12 * u, 210 * u, 14 * u), 7 * u, "#d9c7ec");
      if (loaded) round(box(w / 2 - 105 * u, h / 2 + 12 * u, 210 * u * loaded / total, 14 * u), 7 * u, "#a878ef");
    }
    return;
  }

  const seconds = wasm.show_time(alpha);
  showingGallery = seconds > 0;
  const amount = smooth(seconds / 1.8);
  const nextCursor = showingGallery
    ? "none"
    : (!panel && hit(surface, pointerX, pointerY) ? "paint" : "default");
  if (nextCursor !== cursorMode) {
    setCursor(nextCursor === "paint" ? cursor : nextCursor);
    cursorMode = nextCursor;
  }
  chooseShade();
  flushPaint();
  if (amount < 1) {
    draw.retain("studio", `${key}:${selected}:${lastPaint}:${tip}${stickerKind}${glitter}${mirror}${armLift}${picture}:${liftColor}:${wasm.book_count()}`, studio);
  }
  if (amount > 0) {
    draw.rect(0, 0, w, h, [0.19, 0.13, 0.27, amount]);
    const area = box(lerp(surface.x, gallery.x, amount), lerp(surface.y, gallery.y, amount),
      lerp(surface.width, gallery.width, amount), lerp(surface.height, gallery.height, amount));
    painting(area, amount, seconds);
  } else {
    painting(surface, 0, 0);
    drawBrushPreview(surface, u);
    drawUndoButton(layout.undo, u, wasm.can_undo());
  }
  if (menuHold && !showingGallery) drawMenuHold(layout.menu, u);
  else if (!showingGallery && !panel && now() < menuNudgeUntil) drawMenuNudge(layout.menu, u);
  if (panel === "book") drawBook();
  else if (panel) modal();
});
