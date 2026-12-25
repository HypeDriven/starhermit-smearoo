use std::cell::RefCell;

const TILE: usize = 48;
const COLS: usize = 16;
const ROWS: usize = 12;
const WIDTH: usize = TILE * COLS;
const HEIGHT: usize = TILE * ROWS;
const TILE_COUNT: usize = COLS * ROWS;
const PALETTE: [[f32; 6]; 6] = [
    [1., 0., 0., 0., 0., 0.],
    [0., 1., 0., 0., 0., 0.],
    [0., 0., 1., 0., 0., 0.],
    [0., 0., 0., 1., 0., 0.],
    [0., 0., 0., 0., 1., 0.],
    [0., 0., 0., 0., 0., 1.],
];
const RGB: [[f32; 3]; 6] = [
    [247., 77., 108.],
    [255., 151., 66.],
    [255., 211., 62.],
    [72., 196., 133.],
    [65., 156., 246.],
    [155., 113., 240.],
];
// Secondary pigments for adjacent primary pairs on a red/yellow/blue wheel.
const MIXES: [(usize, usize, usize); 3] = [(0, 2, 1), (2, 4, 3), (4, 0, 5)];
// Tool index after the six buckets: a clean finger that only blends existing paint.
const SMUDGE: usize = 6;
// Color index of the mixed dab most recently lifted from the sheet.
const LIFT: usize = 7;
// Tips (finger is 0), packed into the low three bits of a stroke's mode; glitter and mirror are flags.
const MARKER: u32 = 1;
const STIPPLE: u32 = 2;
const SPRAY: u32 = 3;
const STICKER: u32 = 4;
const GLITTER: u32 = 8;
const MIRROR: u32 = 16;
const STICKER_RADIUS: f32 = 62.;
const BOOK_SHEETS: usize = 8;
const MAX_UNDO: usize = 12;
const MAX_SPARKLES: usize = 420;
const THUMB_W: usize = 256;
const THUMB_H: usize = 192;
/// Paint shaders, cheapest last. Full is the studio lamp. Simple is relief
/// without a specular pow. Flat is the pigment alone.
const SHADE_FULL: u32 = 0;
const SHADE_SIMPLE: u32 = 1;
const SHADE_FLAT: u32 = 2;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Cell {
    pigment: [f32; 6],
    depth: f32,
    glint: f32,
    height: f32,
    gloss: f32,
}

impl Cell {
    fn blend(&mut self, incoming: [f32; 6], amount: f32) {
        // Higher pressure replenishes opacity while keeping the old pigment wet.
        let weight = amount / (amount + self.depth).max(0.001);
        for (component, source) in self.pigment.iter_mut().zip(incoming) {
            *component += (source - *component) * weight;
        }
        self.depth += (1. - self.depth) * amount.min(1.);
        // Fresh paint covers glitter that was already on the sheet.
        self.glint *= (1. - weight).max(0.);
    }

    /// Covers existing paint cleanly (used by opaque paint stamps/stickers).
    fn cover(&mut self, incoming: [f32; 6], weight: f32) {
        let w = weight.clamp(0., 1.);
        // On blank paper, always load 100% pure incoming pigment so feathered edges never darken.
        let mix = if self.depth <= 0.001 {
            1.
        } else {
            (w / (w + self.depth * (1. - w)).max(0.001)).clamp(0., 1.)
        };
        for (component, source) in self.pigment.iter_mut().zip(incoming) {
            *component += (source - *component) * mix;
        }
        self.depth = self.depth.max(w);
        self.glint *= (1. - w).max(0.);
    }

    fn base_rgb(self) -> [f32; 3] {
        let mut paints = self.pigment;
        for (first, second, mixed) in MIXES {
            let reaction = paints[first].min(paints[second]);
            paints[first] -= reaction;
            paints[second] -= reaction;
            paints[mixed] += 2. * reaction;
        }

        let mut rgb = [0.; 3];
        for (paint, color) in paints.into_iter().zip(RGB) {
            for channel in 0..3 {
                rgb[channel] += paint * color[channel];
            }
        }
        // Keep complementary mixes cheerful and painterly instead of turning flat grey-brown.
        let max_c = rgb[0].max(rgb[1]).max(rgb[2]);
        let min_c = rgb[0].min(rgb[1]).min(rgb[2]);
        let spread = max_c - min_c;
        if spread < 95. && max_c > 1. {
            let avg = (rgb[0] + rgb[1] + rgb[2]) / 3.;
            let boost = 1. + (95. - spread) / 95. * 0.42;
            let lift = (95. - spread) / 95. * 22.;
            for channel in &mut rgb {
                *channel = (avg + (*channel - avg) * boost + lift).clamp(0., 255.);
            }
        }
        rgb
    }

    fn rgba(self, relief: f32, grain: f32) -> [u8; 4] {
        let rgb = self.base_rgb();
        let shadow = 1. + relief.min(0.) * 0.45 + grain * 0.02;
        let sheen = (relief.clamp(0., 0.55) * 0.55 + self.glint * 0.38).min(1.);
        let color = rgb.map(|channel| ((channel + (255. - channel) * sheen) * shadow).clamp(0., 255.));
        [
            color[0] as u8,
            color[1] as u8,
            color[2] as u8,
            (self.depth * 255.) as u8,
        ]
    }

    /// Flat pigment. No lamp, no specular, no neighbor samples. The shader
    /// very weak devices use (a kids tablet at quantum, or a device whose
    /// frames stay over the budget).
    fn flat(self) -> [u8; 4] {
        let rgb = self.base_rgb();
        [
            rgb[0] as u8,
            rgb[1] as u8,
            rgb[2] as u8,
            (self.depth * 255.) as u8,
        ]
    }

    /// Directional studio lamp + wet-tempera specular sheen from the paint thickness field.
    fn shade(self, nx: f32, ny: f32, grain: f32) -> [u8; 4] {
        let rgb = self.base_rgb();
        let inv_len = (nx * nx + ny * ny + 1.).sqrt().recip();
        let (nnx, nny, nnz) = (nx * inv_len, ny * inv_len, inv_len);
        // Studio lamp from upper-left (-0.55, -0.68, 0.85 normalized).
        let ndotl = (nnx * -0.450 + nny * -0.557 + nnz * 0.696).clamp(0., 1.);
        // Half-vector between view (0,0,1) and studio lamp.
        let ndoth = (nnx * -0.254 + nny * -0.314 + nnz * 0.915).clamp(0., 1.);
        let diffuse = 0.88 + 0.20 * ndotl + grain * 0.015;
        let spec_broad = ndoth.powi(10) * 0.30 * self.gloss;
        let spec_sharp = ndoth.powi(28) * 0.52 * self.gloss;
        let sheen = (spec_broad + spec_sharp + self.glint * 0.35).min(0.88);
        let color = rgb.map(|c| {
            let lit = c * diffuse;
            (lit + (255. - lit) * sheen).clamp(0., 255.)
        });
        [
            color[0] as u8,
            color[1] as u8,
            color[2] as u8,
            (self.depth * 255.) as u8,
        ]
    }
}

#[derive(Clone, Copy)]
struct Stroke {
    x: f32,
    y: f32,
    load: [f32; 6],
    source: [f32; 6],
    aspect: f32,
    next_splatter: f32,
    // A smudge finger lays down nothing; `loaded` turns true once it has lifted paint.
    smudge: bool,
    loaded: bool,
    smudge_wetness: f32,
    mload: [f32; 6],
    tip: u32,
    glitter: bool,
    mirror: bool,
    travelled: f32,
    dir: (f32, f32),
}

enum PaintInput {
    Begin { x: f32, y: f32, color: usize, rapid: bool, aspect: f32, mode: u32, lift: [f32; 6] },
    Drag { x: f32, y: f32, seconds: f32 },
}

struct PaintEvent {
    stroke: usize,
    slot: usize,
    seed: u32,
    input: PaintInput,
}

struct UndoSnapshot {
    entries: Vec<(u32, [u8; 10])>,
    focal: Option<(f32, f32)>,
}

impl UndoSnapshot {
    fn from_cells(cells: &[Cell], focal: Option<(f32, f32)>) -> Self {
        let mut entries = Vec::new();
        for (index, cell) in cells.iter().enumerate() {
            if cell.depth > 0. {
                let mut bytes = [0u8; 10];
                for (b, &p) in bytes[..6].iter_mut().zip(&cell.pigment) {
                    *b = (p * 255.).round().clamp(0., 255.) as u8;
                }
                bytes[6] = (cell.depth * 255.).round().clamp(0., 255.) as u8;
                bytes[7] = (cell.glint * 255.).round().clamp(0., 255.) as u8;
                bytes[8] = (cell.height * 100.).round().clamp(0., 255.) as u8;
                bytes[9] = (cell.gloss * 255.).round().clamp(0., 255.) as u8;
                entries.push((index as u32, bytes));
            }
        }
        Self { entries, focal }
    }

    fn apply(&self, cells: &mut [Cell]) {
        cells.fill(Cell::default());
        for &(index, bytes) in &self.entries {
            let cell = &mut cells[index as usize];
            for (p, &b) in cell.pigment.iter_mut().zip(&bytes[..6]) {
                *p = b as f32 / 255.;
            }
            cell.depth = bytes[6] as f32 / 255.;
            cell.glint = bytes[7] as f32 / 255.;
            cell.height = bytes[8] as f32 / 100.;
            cell.gloss = bytes[9] as f32 / 255.;
        }
    }
}

#[derive(Default)]
struct Undo {
    cells: Vec<Cell>,
    focal: Option<(f32, f32)>,
    events: Vec<PaintEvent>,
    active: [Option<usize>; 10],
    last_finished: Option<usize>,
    history: Vec<UndoSnapshot>,
}

struct Paper {
    cells: Vec<Cell>,
    pixels: Vec<u8>,
    dirty: [bool; TILE_COUNT],
    strokes: [Option<Stroke>; 10],
    seed: u32,
    focal: Option<(f32, f32)>,
    idle: f32,
    previous_show: f32,
    show: f32,
    undo: Undo,
    lifted: [f32; 6],
    book: Vec<Sheet>,
    thumb: Vec<u8>,
    sparkles: Vec<f32>,
    /// Which paint shader `shade_tile` runs. See `SHADE_FULL`.
    shade: u32,
}

struct Sheet {
    data: Vec<u8>,
    focal: Option<(f32, f32)>,
}

impl Paper {
    fn new() -> Self {
        Self {
            cells: vec![Cell::default(); WIDTH * HEIGHT],
            pixels: vec![0; TILE * TILE * 4],
            dirty: [false; TILE_COUNT],
            strokes: [None; 10],
            seed: 1288293,
            focal: None,
            idle: 0.,
            previous_show: 0.,
            show: 0.,
            undo: Undo::default(),
            lifted: [0.; 6],
            book: Vec::new(),
            thumb: vec![0; THUMB_W * THUMB_H * 4],
            sparkles: Vec::new(),
            shade: SHADE_FULL,
        }
    }

    /// Switches the paint shader. A change re-shades paint already on the sheet.
    fn set_shade(&mut self, mode: u32) -> bool {
        let mode = mode.min(SHADE_FLAT);
        if mode == self.shade {
            return false;
        }
        self.shade = mode;
        if self.focal.is_some() {
            self.dirty.fill(true);
        }
        true
    }

    fn push_undo_history(history: &mut Vec<UndoSnapshot>, cells: &[Cell], focal: Option<(f32, f32)>) {
        history.push(UndoSnapshot::from_cells(cells, focal));
        if history.len() > MAX_UNDO - 1 {
            history.remove(0);
        }
    }

    fn start_stroke(&mut self, slot: usize, x: f32, y: f32, color: usize, rapid: bool, aspect: f32, mode: u32) {
        if self.undo.active.iter().all(Option::is_none) {
            if self.undo.last_finished.is_some() && !self.undo.cells.is_empty() {
                Self::push_undo_history(&mut self.undo.history, &self.undo.cells, self.undo.focal);
            }
            self.undo.cells.clone_from(&self.cells);
            self.undo.focal = self.focal;
            self.undo.events.clear();
            self.undo.last_finished = None;
        }
        let stroke = self.undo.events.len();
        self.undo.active[slot] = Some(stroke);
        self.undo.events.push(PaintEvent {
            stroke,
            slot,
            seed: self.seed,
            input: PaintInput::Begin { x, y, color, rapid, aspect, mode, lift: self.lifted },
        });
        self.begin(slot, x, y, color, rapid, aspect, mode);
    }

    fn move_stroke(&mut self, slot: usize, x: f32, y: f32, seconds: f32) -> bool {
        if let Some(stroke) = self.undo.active[slot] {
            self.undo.events.push(PaintEvent {
                stroke,
                slot,
                seed: self.seed,
                input: PaintInput::Drag { x, y, seconds },
            });
        }
        self.drag(slot, x, y, seconds)
    }

    fn finish_stroke(&mut self, slot: usize) {
        if let Some(stroke) = self.undo.active[slot].take() {
            self.undo.last_finished = Some(stroke);
        }
        self.strokes[slot] = None;
    }

    fn undo_stroke(&mut self) -> bool {
        if self.undo.active.iter().any(Option::is_some) {
            return false;
        }
        if let Some(last) = self.undo.last_finished.take() {
            self.cells.copy_from_slice(&self.undo.cells);
            self.focal = self.undo.focal;
            self.dirty.fill(true);
            self.activity();
            let seed_after_painting = self.seed;
            let lifted_now = self.lifted;
            let mut events = std::mem::take(&mut self.undo.events);
            let mut replayed = false;
            // Rebuild any overlapping fingers in input order so wet pigment is mixed again.
            for event in events.drain(..).filter(|event| event.stroke != last) {
                replayed = true;
                self.seed = event.seed;
                match event.input {
                    PaintInput::Begin { x, y, color, rapid, aspect, mode, lift } => {
                        self.lifted = lift;
                        self.begin(event.slot, x, y, color, rapid, aspect, mode);
                    }
                    PaintInput::Drag { x, y, seconds } => {
                        self.drag(event.slot, x, y, seconds);
                    }
                }
            }
            self.undo.events = events;
            if replayed {
                Self::push_undo_history(&mut self.undo.history, &self.undo.cells, self.undo.focal);
            }
            self.seed = seed_after_painting;
            self.lifted = lifted_now;
            self.strokes.fill(None);
            return true;
        }
        let Some(snapshot) = self.undo.history.pop() else {
            return false;
        };
        snapshot.apply(&mut self.cells);
        self.focal = snapshot.focal;
        self.dirty.fill(true);
        self.strokes.fill(None);
        self.activity();
        true
    }

    fn clear(&mut self) {
        self.cells.fill(Cell::default());
        self.strokes.fill(None);
        self.focal = None;
        self.dirty.fill(false);
        self.undo.active.fill(None);
        self.undo.last_finished = None;
        self.undo.events.clear();
        self.undo.history.clear();
        self.sparkles.clear();
        self.activity();
    }

    fn activity(&mut self) {
        self.idle = 0.;
        self.previous_show = 0.;
        self.show = 0.;
    }

    fn random(&mut self) -> f32 {
        self.seed ^= self.seed << 13;
        self.seed ^= self.seed >> 17;
        self.seed ^= self.seed << 5;
        (self.seed >> 8) as f32 / 16_777_216.
    }

    fn smoothstep(t: f32) -> f32 {
        let x = t.clamp(0., 1.);
        x * x * (3. - 2. * x)
    }

    fn dab(
        &mut self,
        center: (f32, f32),
        radius: f32,
        aspect: f32,
        amount: f32,
        carry_rate: f32,
        dir: (f32, f32),
        gloss: f32,
        impasto: bool,
        load: &mut [f32; 6],
    ) {
        let (x, y) = center;
        let left = ((x - radius * aspect - 1.) as i32).clamp(0, WIDTH as i32) as usize;
        let right = ((x + radius * aspect + 2.) as i32).clamp(0, WIDTH as i32) as usize;
        let top = ((y - radius / aspect - 1.) as i32).clamp(0, HEIGHT as i32) as usize;
        let bottom = ((y + radius / aspect + 2.) as i32).clamp(0, HEIGHT as i32) as usize;
        if left >= right || top >= bottom {
            return;
        }

        let mut picked = [0.; 6];
        let mut picked_weight = 0.;
        let mut touched_weight = 0.;
        let radius_squared = radius * radius;
        let inv_r = radius.recip();
        let fade = (radius * 0.22 + 0.8).recip();
        // The flat shader never reads height or gloss, so a weak device skips
        // the ridge and specular shaping while the finger is down.
        let shade = self.shade;
        // Perpendicular to drag direction for natural finger-track ridges along the stroke.
        let (perp_x, perp_y) = (-dir.1, dir.0);
        for row in top..bottom {
            let dy = (row as f32 - y) * aspect;
            for col in left..right {
                let dx = (col as f32 - x) / aspect;
                let distance_squared = dx * dx + dy * dy;
                if distance_squared >= radius_squared {
                    continue;
                }
                let dist = distance_squared.sqrt();
                let t = dist * inv_r;
                let edge = Self::smoothstep((radius - dist) * fade);
                let cell = &mut self.cells[row * WIDTH + col];
                let pickup = cell.depth * edge;
                touched_weight += edge;
                picked_weight += pickup;
                for (channel, previous) in picked.iter_mut().zip(cell.pigment) {
                    *channel += previous * pickup;
                }
                cell.blend(*load, amount * edge);
                if shade == SHADE_FLAT {
                    continue;
                }
                let target_h = if shade == SHADE_FULL && impasto {
                    // Thick glossy wet fingerpaint: pushed-out side rims only along |across| (zero circular ribbing!).
                    let across = (dx * perp_x + dy * perp_y) * inv_r;
                    let side = across.abs();
                    let rim = (1. - ((side - 0.62) / 0.36).powi(2)).max(0.);
                    let groove = (across * 4.2).sin() * 0.08 * (1. - side * side).max(0.);
                    (0.76 + rim * 0.42 + groove) * edge
                } else if shade == SHADE_FULL && gloss > 0.5 {
                    // Plump glossy paint bead / droplet dome.
                    (1. - t * t).max(0.).sqrt() * 1.15 * edge
                } else if shade == SHADE_SIMPLE && gloss > 0.5 {
                    // A cone, so the simple shader still has a little relief.
                    (1. - t) * edge
                } else {
                    // Smooth velvety matte fat marker.
                    0.22 * edge
                };
                if impasto && shade == SHADE_FULL {
                    // Continuous ribbon height envelope: max() along stroke prevents any circular washboard ribbing.
                    cell.height = cell.height.max(target_h).min(2.2);
                    if edge >= 0.99 {
                        cell.height += (target_h - cell.height) * (amount * 0.14).clamp(0., 0.2);
                    }
                } else {
                    let h_mix = (amount * edge * 0.65).clamp(0., 1.);
                    cell.height = (cell.height + (target_h - cell.height) * h_mix).clamp(0., 2.2);
                }
                cell.gloss += (gloss - cell.gloss) * (amount * edge).clamp(0., 1.);
            }
        }
        if picked_weight > 0. && carry_rate > 0. {
            let carry = carry_rate * picked_weight / touched_weight;
            for (channel, previous) in load.iter_mut().zip(picked) {
                *channel += (previous / picked_weight - *channel) * carry;
            }
        }
        self.mark_dirty(left, right, top, bottom);
    }

    fn mark_dirty(&mut self, left: usize, right: usize, top: usize, bottom: usize) {
        let left_tile = left.saturating_sub(1) / TILE;
        let top_tile = top.saturating_sub(1) / TILE;
        for row in top_tile..=(bottom.min(HEIGHT - 1) / TILE) {
            for col in left_tile..=(right.min(WIDTH - 1) / TILE) {
                self.dirty[row * COLS + col] = true;
            }
        }
    }

    /// Drags existing paint along with directional marbled advection: never adds depth to blank paper.
    fn smudge_dab(&mut self, center: (f32, f32), radius: f32, aspect: f32, dir: (f32, f32), stroke: &mut Stroke) {
        let (x, y) = center;
        let left = ((x - radius * aspect - 1.) as i32).clamp(0, WIDTH as i32) as usize;
        let right = ((x + radius * aspect + 2.) as i32).clamp(0, WIDTH as i32) as usize;
        let top = ((y - radius / aspect - 1.) as i32).clamp(0, HEIGHT as i32) as usize;
        let bottom = ((y + radius / aspect + 2.) as i32).clamp(0, HEIGHT as i32) as usize;
        if left >= right || top >= bottom {
            return;
        }
        let bw = right - left;
        let bh = bottom - top;
        let mut snap = Vec::with_capacity(bw * bh);
        for row in top..bottom {
            snap.extend_from_slice(&self.cells[row * WIDTH + left..row * WIDTH + right]);
        }
        let mut picked = [0.; 6];
        let mut picked_weight = 0.;
        let mut touched_weight = 0.;
        let mut touched = false;
        let (perp_x, perp_y) = (-dir.1, dir.0);
        for row in top..bottom {
            let dy = (row as f32 - y) * aspect;
            for col in left..right {
                let dx = (col as f32 - x) / aspect;
                let distance = (dx * dx + dy * dy).sqrt();
                if distance >= radius {
                    continue;
                }
                let r_norm = (1. - distance / radius).max(0.);
                let weight = r_norm * r_norm * (3. - 2. * r_norm);
                let cell = &mut self.cells[row * WIDTH + col];
                touched_weight += weight;
                if cell.depth <= 0. {
                    continue;
                }
                let pickup = cell.depth * weight;
                picked_weight += pickup;
                for (channel, previous) in picked.iter_mut().zip(cell.pigment) {
                    *channel += previous * pickup;
                }
                // Advect marbled pigment streaks with per-ridge pull variation so colors visibly swirl.
                let across = (dx * perp_x + dy * perp_y) / radius;
                let streak = 0.72 + 0.56 * (across * 5.2).sin().abs();
                let pull = 7.5 * weight * streak;
                let sx = (col as f32 - dir.0 * pull * aspect - left as f32).clamp(0., (bw - 1) as f32) as usize;
                let sy = (row as f32 - dir.1 * pull / aspect - top as f32).clamp(0., (bh - 1) as f32) as usize;
                let behind = snap[sy * bw + sx];
                if behind.depth > 0.05 {
                    let adv = 0.76 * weight;
                    for (component, src) in cell.pigment.iter_mut().zip(behind.pigment) {
                        *component += (src - *component) * adv;
                    }
                    touched = true;
                }
                if stroke.loaded && stroke.smudge_wetness > 0.05 {
                    let carry_in = 0.16 * weight * stroke.smudge_wetness;
                    for (component, source) in cell.pigment.iter_mut().zip(stroke.load) {
                        *component += (source - *component) * carry_in;
                    }
                    touched = true;
                }
                // Keep smudged paint glossy with subtle marbled sheen ridges.
                let groove = 0.88 + (across * 4.4).sin() * 0.13 * r_norm;
                cell.height += (groove - cell.height) * 0.36 * weight;
                cell.gloss += (0.95 - cell.gloss) * 0.55 * weight;
            }
        }
        let coverage = if touched_weight > 0. { picked_weight / touched_weight } else { 0. };
        if coverage > 0.12 {
            let average = picked.map(|channel| channel / picked_weight);
            stroke.smudge_wetness = (stroke.smudge_wetness + 0.45).min(1.);
            if stroke.loaded {
                let carry = (0.38 * coverage).min(0.38);
                for (channel, previous) in stroke.load.iter_mut().zip(average) {
                    *channel += (previous - *channel) * carry;
                }
            } else {
                stroke.load = average;
                stroke.loaded = true;
            }
        } else {
            // Dragging across dry blank paper wipes the smudge finger clean instead of teleporting color.
            stroke.smudge_wetness *= 0.68;
            if stroke.smudge_wetness < 0.05 {
                stroke.smudge_wetness = 0.;
                stroke.loaded = false;
            }
        }
        if touched || picked_weight > 0. {
            self.mark_dirty(left, right, top, bottom);
        }
    }

    fn mirrored(point: (f32, f32)) -> (f32, f32) {
        (WIDTH as f32 - point.0, point.1)
    }

    /// Lays one dab for a stroke's tip: carried (finger) or fresh (marker, dots),
    /// repeated on the mirrored half and topped with glitter when those are on.
    fn lay(&mut self, stroke: &mut Stroke, point: (f32, f32), radius: f32, amount: f32, carry_rate: f32) {
        let aspect = stroke.aspect;
        let dir = stroke.dir;
        let mdir = (-dir.0, dir.1);
        let impasto = stroke.tip == 0;
        let gloss = match stroke.tip {
            MARKER => 0.06,
            0 => 0.88,
            _ => 0.92,
        };
        if carry_rate > 0. {
            self.dab(point, radius, aspect, amount, carry_rate, dir, gloss, impasto, &mut stroke.load);
            if stroke.mirror {
                self.dab(Self::mirrored(point), radius, aspect, amount, carry_rate, mdir, gloss, impasto, &mut stroke.mload);
            }
        } else {
            let mut load = stroke.load;
            self.dab(point, radius, aspect, amount, 0., dir, gloss, impasto, &mut load);
            if stroke.mirror {
                let mut load = stroke.mload;
                self.dab(Self::mirrored(point), radius, aspect, amount, 0., mdir, gloss, impasto, &mut load);
            }
        }
        if stroke.glitter {
            self.sparkle_pair(point, radius, stroke.mirror);
        }
    }

    /// Scatters glitter sparkle seeds over paint (symmetrically when mirror is active).
    fn sparkle_pair(&mut self, center: (f32, f32), radius: f32, mirror: bool) {
        let count = ((radius * radius * 0.005) as usize).max(1);
        for _ in 0..count {
            let angle = self.random() * std::f32::consts::TAU;
            let distance = self.random().sqrt() * radius * 0.85;
            let dx = angle.cos() * distance;
            let dy = angle.sin() * distance;
            self.place_glint((center.0 + dx) as i32, (center.1 + dy) as i32);
            if mirror {
                let mc = Self::mirrored(center);
                self.place_glint((mc.0 - dx) as i32, (mc.1 + dy) as i32);
            }
        }
    }

    fn place_glint(&mut self, x: i32, y: i32) {
        if x < 0 || y < 0 || x >= WIDTH as i32 || y >= HEIGHT as i32 {
            return;
        }
        let cell = &mut self.cells[y as usize * WIDTH + x as usize];
        if cell.depth > 0.15 {
            cell.glint = 1.;
            self.mark_dirty(
                x as usize,
                (x + 1).min(WIDTH as i32) as usize,
                y as usize,
                (y + 1).min(HEIGHT as i32) as usize,
            );
        }
    }

    fn dots(&mut self, stroke: &mut Stroke, center: (f32, f32), count: usize, spread: f32, rainbow: bool) {
        for _ in 0..count {
            let angle = self.random() * std::f32::consts::TAU;
            let distance = self.random().sqrt() * spread;
            let radius = 2.4 + self.random() * 2.6;
            if rainbow {
                let color = (self.random() * 6.) as usize % 6;
                stroke.load = PALETTE[color];
                stroke.mload = PALETTE[color];
            }
            let point = (center.0 + angle.cos() * distance, center.1 + angle.sin() * distance);
            self.lay(stroke, point, radius, 0.92, 0.);
        }
    }

    fn stamp(&mut self, stroke: &mut Stroke, kind: usize) {
        let center = (stroke.x, stroke.y);
        self.stamp_at(center, stroke.load, stroke.aspect, kind);
        if stroke.mirror {
            self.stamp_at(Self::mirrored(center), stroke.mload, stroke.aspect, kind);
        }
        if stroke.glitter {
            for _ in 0..5 {
                self.sparkle_pair(center, STICKER_RADIUS * 0.85, stroke.mirror);
            }
        }
    }

    /// Exact analytic signed distance to a plump, symmetrical heart (IQ sdHeart, y-up).
    fn sd_heart(px: f32, py: f32) -> f32 {
        let x = px.abs();
        let y = py;
        if y + x > 1.0 {
            (x - 0.25).hypot(y - 0.75) - std::f32::consts::FRAC_1_SQRT_2 * 0.5
        } else {
            let d1 = x.hypot(y - 1.0);
            let m = 0.5 * (x + y).max(0.0);
            let d2 = (x - m).hypot(y - m);
            d1.min(d2) * (x - y).signum()
        }
    }

    /// A big soft-edged pillowy paint stamp (star, heart or flower) painted in one tap.
    fn stamp_at(&mut self, center: (f32, f32), load: [f32; 6], aspect: f32, kind: usize) {
        let (x, y) = center;
        let radius = STICKER_RADIUS;
        let left = ((x - radius * aspect - 2.) as i32).clamp(0, WIDTH as i32) as usize;
        let right = ((x + radius * aspect + 3.) as i32).clamp(0, WIDTH as i32) as usize;
        let top = ((y - radius / aspect - 2.) as i32).clamp(0, HEIGHT as i32) as usize;
        let bottom = ((y + radius / aspect + 3.) as i32).clamp(0, HEIGHT as i32) as usize;
        if left >= right || top >= bottom {
            return;
        }
        let centre_paint = if load[2] > 0.5 { PALETTE[1] } else { PALETTE[2] };
        for row in top..bottom {
            for col in left..right {
                let u = (col as f32 - x) / aspect / radius;
                let v = (row as f32 - y) * aspect / radius;
                let r = u.hypot(v);
                if r > 1.25 {
                    continue;
                }
                let around = u.atan2(-v);
                let (weight, dome, paint) = match kind {
                    0 => {
                        let fifth = std::f32::consts::TAU / 5.;
                        let from_point = (around.rem_euclid(fifth) - fifth / 2.).abs();
                        let from_point = fifth / 2. - from_point;
                        let (px, py) = (0.44 * (fifth / 2.).cos(), 0.44 * (fifth / 2.).sin());
                        let reach = py / (py * from_point.cos() + (1. - px) * from_point.sin());
                        let inside = (reach - r).max(0.);
                        (Self::smoothstep(inside * radius * 0.11), (inside / reach.max(0.1)).min(1.).sqrt(), load)
                    }
                    1 => {
                        let sd = Self::sd_heart(u * 0.68, 0.54 - v * 0.68);
                        let w = Self::smoothstep((-sd) * radius * 0.21 + 0.35);
                        (w, ((-sd) * 2.4).clamp(0., 1.).sqrt(), load)
                    }
                    _ => {
                        let petal = 0.64 + 0.36 * (5. * around).cos();
                        let centre = Self::smoothstep((0.27 - r) * radius * 0.14);
                        if centre > 0. {
                            (centre, (1. - (r / 0.27).powi(2)).max(0.).sqrt(), centre_paint)
                        } else {
                            let inside = (petal - r).max(0.);
                            (Self::smoothstep(inside * radius * 0.11), (inside / petal.max(0.1)).min(1.).sqrt(), load)
                        }
                    }
                };
                if weight > 0. {
                    let cell = &mut self.cells[row * WIDTH + col];
                    cell.cover(paint, weight);
                    let target_h = (0.45 + 0.72 * dome) * weight;
                    cell.height += (target_h - cell.height) * weight;
                    cell.gloss += (0.76 - cell.gloss) * weight;
                }
            }
        }
        self.mark_dirty(left, right, top, bottom);
    }

    fn begin(&mut self, slot: usize, x: f32, y: f32, color: usize, rapid: bool, aspect: f32, mode: u32) {
        self.activity();
        let tip = mode & 7;
        let mut stroke = Stroke {
            x,
            y,
            load: [0.; 6],
            source: [0.; 6],
            aspect,
            next_splatter: 0.,
            smudge: false,
            loaded: true,
            smudge_wetness: 0.,
            mload: [0.; 6],
            tip,
            glitter: mode & GLITTER != 0,
            mirror: mode & MIRROR != 0,
            travelled: 0.,
            dir: (1., 0.),
        };
        if color == SMUDGE {
            stroke.smudge = true;
            stroke.loaded = false;
            stroke.glitter = false;
            stroke.mirror = false;
            self.smudge_dab((x, y), 26., aspect, (0., 1.), &mut stroke);
            self.strokes[slot] = Some(stroke);
            return;
        }
        let load = if color == LIFT {
            self.lifted
        } else {
            let Some(load) = PALETTE.get(color).copied() else {
                return;
            };
            load
        };
        stroke.load = load;
        stroke.source = load;
        stroke.mload = load;
        self.focal = Some((x, y));
        match tip {
            STICKER => {
                self.stamp(&mut stroke, ((mode >> 5) & 3) as usize);
                return;
            }
            MARKER => self.lay(&mut stroke, (x, y), 36., 0.92, 0.),
            STIPPLE => self.dots(&mut stroke, (x, y), 7, 20., false),
            SPRAY => self.dots(&mut stroke, (x, y), 16, 26., true),
            _ => {
                self.lay(&mut stroke, (x, y), 19., 0.97, 0.14);
                let angle = self.random() * std::f32::consts::TAU;
                let count = if rapid { 9 } else { 3 };
                self.splash_both(&stroke, (x, y), (angle.cos(), angle.sin()), count);
            }
        }
        self.strokes[slot] = Some(stroke);
    }

    /// Scatters glossy paint droplets symmetrically when mirror is active.
    fn splash_both(&mut self, stroke: &Stroke, center: (f32, f32), direction: (f32, f32), count: usize) {
        let aspect = stroke.aspect;
        for _ in 0..count {
            let spread = 12. + self.random() * 34.;
            let across = (self.random() - 0.5) * 1.7;
            let radius = 2.2 + self.random() * 5.6;
            let ox = spread * (direction.0 - direction.1 * across);
            let oy = spread * (direction.1 + direction.0 * across);
            let mut droplet = stroke.load;
            self.dab((center.0 + ox, center.1 + oy), radius, aspect, 0.9, 0., direction, 0.94, false, &mut droplet);
            if stroke.mirror {
                let mc = Self::mirrored(center);
                let mut mdroplet = stroke.mload;
                self.dab((mc.0 - ox, mc.1 + oy), radius, aspect, 0.9, 0., (-direction.0, direction.1), 0.94, false, &mut mdroplet);
            }
        }
    }

    fn drag(&mut self, slot: usize, x: f32, y: f32, seconds: f32) -> bool {
        self.activity();
        let Some(mut stroke) = self.strokes[slot] else {
            return false;
        };
        let dx = x - stroke.x;
        let dy = y - stroke.y;
        let distance = dx.hypot(dy);
        if distance < 1.5 {
            return false;
        }
        let dir = (dx / distance, dy / distance);
        stroke.dir = dir;
        let speed = distance / seconds.max(1. / 120.);
        if stroke.smudge {
            let steps = (distance / 3.).ceil().max(1.) as usize;
            let radius = (27. - speed * 0.004).clamp(19., 27.);
            for step in 1..=steps {
                let t = step as f32 / steps as f32;
                self.smudge_dab((stroke.x + dx * t, stroke.y + dy * t), radius, stroke.aspect, dir, &mut stroke);
            }
            self.strokes[slot] = Some(Stroke { x, y, ..stroke });
            return false;
        }
        let (from_x, from_y) = (stroke.x, stroke.y);
        let mut splatter = false;
        match stroke.tip {
            MARKER => {
                let steps = (distance / 5.).ceil().max(1.) as usize;
                for step in 1..=steps {
                    let t = step as f32 / steps as f32;
                    self.lay(&mut stroke, (from_x + dx * t, from_y + dy * t), 36., 0.92, 0.);
                }
            }
            STIPPLE => {
                stroke.travelled += distance;
                while stroke.travelled >= 16. {
                    stroke.travelled -= 16.;
                    self.dots(&mut stroke, (x, y), 4, 18., false);
                }
            }
            SPRAY => {
                let steps = (distance / 7.).ceil().max(1.) as usize;
                for step in 1..=steps {
                    let t = step as f32 / steps as f32;
                    self.dots(&mut stroke, (from_x + dx * t, from_y + dy * t), 5, 26., true);
                }
            }
            _ => {
                let steps = (distance / 1.8).ceil().max(1.) as usize;
                let radius = (20. - speed * 0.002).clamp(16., 20.);
                for step in 1..=steps {
                    let t = step as f32 / steps as f32;
                    self.lay(&mut stroke, (from_x + dx * t, from_y + dy * t), radius, 0.26, 0.042);
                    // Gently replenish fresh bucket pigment so strokes stay lush after crossings.
                    for (channel, &orig) in stroke.load.iter_mut().zip(&stroke.source) {
                        *channel += (orig - *channel) * 0.016;
                    }
                    if stroke.mirror {
                        for (channel, &orig) in stroke.mload.iter_mut().zip(&stroke.source) {
                            *channel += (orig - *channel) * 0.016;
                        }
                    }
                }
                stroke.next_splatter -= seconds;
                splatter = speed > 1250. && distance > 19. && stroke.next_splatter <= 0.;
                if splatter {
                    self.splash_both(&stroke, (x, y), (dx / distance, dy / distance), 8);
                    stroke.next_splatter = 0.19;
                }
            }
        }
        self.strokes[slot] = Some(Stroke { x, y, ..stroke });
        self.focal = Some(
            self.focal
                .map_or((x, y), |(a, b)| (a * 0.90 + x * 0.10, b * 0.90 + y * 0.10)),
        );
        splatter
    }

    /// Averages the paint under a fingertip into the color the next strokes carry.
    fn lift(&mut self, x: f32, y: f32) -> bool {
        let (mut total, mut sum) = (0., [0.; 6]);
        let (cx, cy) = (x as i32, y as i32);
        for row in (cy - 9).max(0)..(cy + 10).min(HEIGHT as i32) {
            for col in (cx - 9).max(0)..(cx + 10).min(WIDTH as i32) {
                if (row - cy).pow(2) + (col - cx).pow(2) > 81 {
                    continue;
                }
                let cell = self.cells[row as usize * WIDTH + col as usize];
                total += cell.depth;
                for (channel, pigment) in sum.iter_mut().zip(cell.pigment) {
                    *channel += pigment * cell.depth;
                }
            }
        }
        if total < 8. {
            return false;
        }
        self.lifted = sum.map(|channel| channel / total);
        self.activity();
        true
    }

    fn lift_color(&self) -> u32 {
        let [r, g, b, _] = Cell { pigment: self.lifted, depth: 1., ..Cell::default() }.rgba(0., 0.);
        r as u32 | (g as u32) << 8 | (b as u32) << 16
    }

    fn snapshot(&self) -> Sheet {
        let mut data = Vec::with_capacity(self.cells.len() * 10);
        for cell in &self.cells {
            data.extend(cell.pigment.iter().map(|&p| (p * 255.).round().clamp(0., 255.) as u8));
            data.push((cell.depth * 255.).round().clamp(0., 255.) as u8);
            data.push((cell.glint * 255.).round().clamp(0., 255.) as u8);
            data.push((cell.height * 100.).round().clamp(0., 255.) as u8);
            data.push((cell.gloss * 255.).round().clamp(0., 255.) as u8);
        }
        Sheet { data, focal: self.focal }
    }

    fn book_save(&mut self) -> bool {
        if self.focal.is_none() {
            return false;
        }
        let sheet = self.snapshot();
        self.book.push(sheet);
        if self.book.len() > BOOK_SHEETS {
            self.book.remove(0);
        }
        true
    }

    /// Brings a book sheet back onto the table; the sheet on the table goes into the book.
    fn book_open(&mut self, index: usize) -> bool {
        if index >= self.book.len() {
            return false;
        }
        let sheet = self.book.remove(index);
        self.book_save();
        for (cell, bytes) in self.cells.iter_mut().zip(sheet.data.chunks_exact(10)) {
            for (pigment, &byte) in cell.pigment.iter_mut().zip(&bytes[..6]) {
                *pigment = byte as f32 / 255.;
            }
            cell.depth = bytes[6] as f32 / 255.;
            cell.glint = bytes[7] as f32 / 255.;
            cell.height = bytes[8] as f32 / 100.;
            cell.gloss = bytes[9] as f32 / 255.;
        }
        self.focal = sheet.focal;
        self.strokes.fill(None);
        self.undo.active.fill(None);
        self.undo.last_finished = None;
        self.undo.events.clear();
        self.undo.history.clear();
        self.dirty.fill(true);
        self.activity();
        true
    }

    fn build_thumb(&mut self, index: usize) -> bool {
        let Some(sheet) = self.book.get(index) else {
            return false;
        };
        let scale = WIDTH / THUMB_W;
        for ty in 0..THUMB_H {
            for tx in 0..THUMB_W {
                let mut sum = [0f32; 4];
                for sy in 0..scale {
                    for sx in 0..scale {
                        let at = ((ty * scale + sy) * WIDTH + tx * scale + sx) * 10;
                        let bytes = &sheet.data[at..at + 10];
                        let depth = bytes[6] as f32 / 255.;
                        if depth > 0. {
                            let cell = Cell {
                                pigment: std::array::from_fn(|i| bytes[i] as f32 / 255.),
                                depth,
                                glint: bytes[7] as f32 / 255.,
                                height: bytes[8] as f32 / 100.,
                                gloss: bytes[9] as f32 / 255.,
                            };
                            let rgba = cell.rgba(0., 0.);
                            let a = rgba[3] as f32 / 255.;
                            sum[0] += rgba[0] as f32 * a;
                            sum[1] += rgba[1] as f32 * a;
                            sum[2] += rgba[2] as f32 * a;
                            sum[3] += a;
                        }
                    }
                }
                let denom = (scale * scale) as f32;
                let pixel = if sum[3] > 0.01 {
                    [
                        (sum[0] / sum[3]).clamp(0., 255.) as u8,
                        (sum[1] / sum[3]).clamp(0., 255.) as u8,
                        (sum[2] / sum[3]).clamp(0., 255.) as u8,
                        (sum[3] / denom * 255.).clamp(0., 255.) as u8,
                    ]
                } else {
                    [0; 4]
                };
                let offset = (ty * THUMB_W + tx) * 4;
                self.thumb[offset..offset + 4].copy_from_slice(&pixel);
            }
        }
        true
    }

    /// Extracts spaced normalized sparkle positions (x, y, phase) for animated star glints.
    fn scan_sparkles(&mut self) -> usize {
        self.sparkles.clear();
        let cell_step = 8usize;
        let gx = WIDTH / cell_step;
        let gy = HEIGHT / cell_step;
        let mut found = Vec::new();
        for by in 0..gy {
            for bx in 0..gx {
                let y0 = by * cell_step;
                let x0 = bx * cell_step;
                'cell: for dy in 0..cell_step {
                    let y = y0 + dy;
                    let row = y * WIDTH;
                    for dx in 0..cell_step {
                        let x = x0 + dx;
                        let cell = self.cells[row + x];
                        if cell.glint > 0.5 && cell.depth > 0.15 {
                            let hash = ((x.wrapping_mul(374761393) ^ y.wrapping_mul(668265263)) & 0xffff) as f32 / 65535.;
                            found.push((
                                (x as f32 + 0.5) / WIDTH as f32,
                                (y as f32 + 0.5) / HEIGHT as f32,
                                hash,
                            ));
                            break 'cell;
                        }
                    }
                }
            }
        }
        let stride = (found.len() / MAX_SPARKLES).max(1);
        for (i, &(nx, ny, phase)) in found.iter().enumerate() {
            if i % stride != 0 {
                continue;
            }
            if self.sparkles.len() >= MAX_SPARKLES * 3 {
                break;
            }
            self.sparkles.push(nx);
            self.sparkles.push(ny);
            self.sparkles.push(phase);
        }
        self.sparkles.len() / 3
    }

    fn tick(&mut self, dt: f32) -> bool {
        self.previous_show = self.show;
        if self.focal.is_none() || self.strokes.iter().any(Option::is_some) {
            self.activity();
            return false;
        }
        self.idle += dt;
        let started = self.idle >= 10. && self.idle - dt < 10.;
        self.show = (self.idle - 10.).max(0.);
        started
    }

    fn shade_tile(&mut self, tile: usize) -> bool {
        if !std::mem::take(&mut self.dirty[tile]) {
            return false;
        }
        let origin_x = tile % COLS * TILE;
        let origin_y = tile / COLS * TILE;
        let shade = self.shade;
        for row in 0..TILE {
            let y = row + origin_y;
            for col in 0..TILE {
                let x = col + origin_x;
                let index = y * WIDTH + x;
                let cell = self.cells[index];
                let offset = (row * TILE + col) * 4;
                let pixel = if cell.depth <= 0. {
                    [0; 4]
                } else if shade == SHADE_FLAT {
                    cell.flat()
                } else if shade == SHADE_SIMPLE {
                    let xl = x.saturating_sub(1);
                    let xr = (x + 1).min(WIDTH - 1);
                    let yu = y.saturating_sub(1);
                    let yd = (y + 1).min(HEIGHT - 1);
                    let relief = (self.cells[y * WIDTH + xl].height - self.cells[y * WIDTH + xr].height
                        + self.cells[yu * WIDTH + x].height
                        - self.cells[yd * WIDTH + x].height)
                        * 1.2;
                    cell.rgba(relief, 0.)
                } else {
                    let xl = x.saturating_sub(1);
                    let xr = (x + 1).min(WIDTH - 1);
                    let yu = y.saturating_sub(1);
                    let yd = (y + 1).min(HEIGHT - 1);
                    let c_l = self.cells[y * WIDTH + xl];
                    let c_r = self.cells[y * WIDTH + xr];
                    let c_u = self.cells[yu * WIDTH + x];
                    let c_d = self.cells[yd * WIDTH + x];
                    let d_min = cell.depth.min(c_l.depth).min(c_r.depth).min(c_u.depth).min(c_d.depth);
                    let interior = (d_min * 1.4).min(1.);
                    let nx = (c_l.height - c_r.height) * 2.4 * interior;
                    let ny = (c_u.height - c_d.height) * 2.4 * interior;
                    let noise = (((x * 1337) ^ (y * 6971)) % 31) as f32 / 15. - 1.;
                    cell.shade(nx, ny, noise)
                };
                self.pixels[offset..offset + 4].copy_from_slice(&pixel);
            }
        }
        true
    }
}

thread_local! {
    static PAPER: RefCell<Paper> = RefCell::new(Paper::new());
}

#[no_mangle]
pub extern "C" fn activity() {
    PAPER.with_borrow_mut(Paper::activity);
}
#[no_mangle]
pub extern "C" fn begin(slot: usize, x: f32, y: f32, color: usize, rapid: bool, aspect: f32, mode: u32) {
    PAPER.with_borrow_mut(|paper| paper.start_stroke(slot, x, y, color, rapid, aspect.clamp(0.5, 2.), mode));
}
#[no_mangle]
pub extern "C" fn drag(slot: usize, x: f32, y: f32, dt: f32) -> bool {
    PAPER.with_borrow_mut(|paper| paper.move_stroke(slot, x, y, dt))
}
#[no_mangle]
pub extern "C" fn end(slot: usize) {
    PAPER.with_borrow_mut(|paper| paper.finish_stroke(slot));
}
#[no_mangle]
pub extern "C" fn can_undo() -> bool {
    PAPER.with_borrow(|paper| {
        paper.undo.active.iter().all(Option::is_none)
            && (paper.undo.last_finished.is_some() || !paper.undo.history.is_empty())
    })
}
#[no_mangle]
pub extern "C" fn undo_stroke() -> bool {
    PAPER.with_borrow_mut(Paper::undo_stroke)
}
#[no_mangle]
pub extern "C" fn lift(x: f32, y: f32) -> bool {
    PAPER.with_borrow_mut(|paper| paper.lift(x, y))
}
#[no_mangle]
pub extern "C" fn lift_color() -> u32 {
    PAPER.with_borrow(Paper::lift_color)
}
#[no_mangle]
pub extern "C" fn book_count() -> usize {
    PAPER.with_borrow(|paper| paper.book.len())
}
#[no_mangle]
pub extern "C" fn book_save() -> bool {
    PAPER.with_borrow_mut(Paper::book_save)
}
#[no_mangle]
pub extern "C" fn book_open(index: usize) -> bool {
    PAPER.with_borrow_mut(|paper| paper.book_open(index))
}
#[no_mangle]
pub extern "C" fn thumb_build(index: usize) -> bool {
    PAPER.with_borrow_mut(|paper| paper.build_thumb(index))
}
#[no_mangle]
pub extern "C" fn thumb_pixels() -> *const u8 {
    PAPER.with_borrow(|paper| paper.thumb.as_ptr())
}
#[no_mangle]
pub extern "C" fn has_paint() -> bool {
    PAPER.with_borrow(|paper| paper.focal.is_some())
}
#[no_mangle]
pub extern "C" fn clear() {
    PAPER.with_borrow_mut(Paper::clear);
}
#[no_mangle]
pub extern "C" fn tick(dt: f32) -> bool {
    PAPER.with_borrow_mut(|paper| paper.tick(dt))
}
#[no_mangle]
pub extern "C" fn show_time(alpha: f32) -> f32 {
    PAPER.with_borrow(|paper| paper.previous_show + (paper.show - paper.previous_show) * alpha)
}
#[no_mangle]
pub extern "C" fn focus_x() -> f32 {
    PAPER.with_borrow(|paper| paper.focal.map_or(0.5, |p| p.0 / WIDTH as f32))
}
#[no_mangle]
pub extern "C" fn focus_y() -> f32 {
    PAPER.with_borrow(|paper| paper.focal.map_or(0.5, |p| p.1 / HEIGHT as f32))
}
#[no_mangle]
pub extern "C" fn set_shade(mode: u32) -> bool {
    PAPER.with_borrow_mut(|paper| paper.set_shade(mode))
}
#[no_mangle]
pub extern "C" fn shade_mode() -> u32 {
    PAPER.with_borrow(|paper| paper.shade)
}
#[no_mangle]
pub extern "C" fn shade_next(start: usize) -> i32 {
    PAPER.with_borrow_mut(|paper| {
        let Some(index) = (start..TILE_COUNT).find(|&index| paper.dirty[index]) else {
            return -1;
        };
        paper.shade_tile(index);
        index as i32
    })
}
#[no_mangle]
pub extern "C" fn pixels() -> *const u8 {
    PAPER.with_borrow(|paper| paper.pixels.as_ptr())
}
#[no_mangle]
pub extern "C" fn glitter_scan() -> usize {
    PAPER.with_borrow_mut(Paper::scan_sparkles)
}
#[no_mangle]
pub extern "C" fn glitter_points() -> *const f32 {
    PAPER.with_borrow(|paper| paper.sparkles.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primary_pairs_mix_to_secondary_pigments() {
        for (a, b, mixed) in MIXES {
            let mut cell = Cell {
                pigment: PALETTE[a],
                depth: 1.,
                ..Cell::default()
            };
            cell.blend(PALETTE[b], 1.);
            assert_eq!(
                cell.rgba(0., 0.),
                Cell {
                    pigment: PALETTE[mixed],
                    depth: 1.,
                    ..Cell::default()
                }
                .rgba(0., 0.)
            );
        }
    }

    #[test]
    fn drag_picks_up_color_and_fills_the_gap() {
        let mut paper = Paper::new();
        paper.begin(0, 99., 105., 2, false, 1., 0);
        paper.begin(1, 50., 105., 4, false, 1., 0);
        assert!(paper.drag(1, 250., 105., 0.08));
        let carried = paper.cells[105 * WIDTH + 130];
        assert!(carried.depth > 0.7);
        assert!(carried.pigment[2] > 0.04 && carried.pigment[4] > 0.04);
        assert!(paper.cells[105 * WIDTH + 240].depth > 0.7);
        assert!(paper.shade_tile(2 * COLS + 2));
        assert!(!paper.shade_tile(2 * COLS + 2));
    }

    #[test]
    fn undo_restores_pigment_and_removes_the_whole_stroke() {
        let mut paper = Paper::new();
        paper.start_stroke(0, 180., 250., 2, false, 1., 0);
        paper.finish_stroke(0);
        let before = paper.cells.clone();
        paper.start_stroke(0, 115., 250., 4, true, 1., 0);
        assert!(paper.move_stroke(0, 330., 250., 0.08));
        assert!(!paper.undo_stroke());
        paper.finish_stroke(0);
        assert!(paper.cells != before);
        assert!(paper.undo_stroke());
        assert!(paper.cells == before);
        // Multi-step undo also removes the first stroke back to blank paper.
        assert!(paper.undo_stroke());
        assert!(paper.focal.is_none());
        assert!(paper.cells.iter().all(|cell| cell.depth == 0.));
        assert!(!paper.undo_stroke());
        paper.clear();
        paper.start_stroke(0, 100., 100., 0, false, 1., 0);
        paper.finish_stroke(0);
        assert!(paper.undo_stroke());
        assert!(paper.focal.is_none());
        assert!(paper.cells.iter().all(|cell| cell.depth == 0.));
        paper.start_stroke(0, 105., 105., 0, false, 1., 0);
        paper.finish_stroke(0);
        paper.clear();
        assert!(!paper.undo_stroke());
    }

    #[test]
    fn multi_step_undo_and_glitter_scan_work() {
        let mut paper = Paper::new();
        for i in 0..5 {
            paper.start_stroke(0, 100. + i as f32 * 80., 200., i % 6, false, 1., MARKER | GLITTER);
            paper.move_stroke(0, 140. + i as f32 * 80., 240., 0.1);
            paper.finish_stroke(0);
        }
        assert!(paper.scan_sparkles() > 5);
        for _ in 0..5 {
            assert!(paper.undo_stroke());
        }
        assert!(!paper.undo_stroke());
        assert_eq!(paper.scan_sparkles(), 0);
        assert!(paper.cells.iter().all(|c| c.depth == 0.));
    }

    #[test]
    fn undo_keeps_other_fingers_and_recomputes_their_pigment() {
        let mut paper = Paper::new();
        let mut retained = Paper::new();
        paper.start_stroke(0, 160., 215., 4, false, 1., 0);
        retained.seed = paper.seed;
        paper.start_stroke(1, 100., 215., 2, false, 1., 0);
        retained.begin(1, 100., 215., 2, false, 1., 0);
        paper.finish_stroke(1);
        // Slot 1 is reused while slot 0 is still down.
        retained.seed = paper.seed;
        paper.start_stroke(1, 108., 215., 2, true, 1., 0);
        retained.begin(1, 108., 215., 2, true, 1., 0);
        retained.seed = paper.seed;
        assert!(paper.move_stroke(1, 230., 215., 0.04));
        assert!(retained.drag(1, 230., 215., 0.04));
        paper.finish_stroke(1);
        paper.finish_stroke(0);
        assert!(paper.cells != retained.cells);
        assert!(paper.undo_stroke());
        assert!(paper.cells == retained.cells);
    }

    #[test]
    fn smudge_finger_blends_paint_and_lays_down_nothing() {
        let mut paper = Paper::new();
        // Blank paper stays blank and is not counted as painted.
        paper.start_stroke(0, 100., 300., SMUDGE, false, 1., 0);
        assert!(!paper.move_stroke(0, 300., 300., 0.1));
        paper.finish_stroke(0);
        assert!(paper.cells.iter().all(|cell| cell.depth == 0.));
        assert!(paper.focal.is_none());

        // Two touching dabs of yellow and blue, then a clean finger across the seam.
        paper.begin(0, 150., 100., 2, false, 1., 0);
        paper.begin(1, 210., 100., 4, false, 1., 0);
        let blue_before = paper.cells[100 * WIDTH + 215].pigment[4];
        let covered = |paper: &Paper| paper.cells.iter().filter(|c| c.depth > 0.).count();
        let area = covered(&paper);
        let before = paper.cells.clone();
        paper.start_stroke(2, 140., 100., SMUDGE, false, 1., 0);
        assert!(!paper.move_stroke(2, 260., 100., 0.1));
        paper.finish_stroke(2);
        assert!(paper.cells != before);
        assert!(paper.cells[100 * WIDTH + 215].pigment[4] != blue_before);
        let dragged = paper.cells[100 * WIDTH + 220];
        assert!(dragged.pigment[2] > 0.01, "yellow was carried into the blue");
        // It moved existing paint only: nothing was added to uncovered cells.
        for (old, new) in before.iter().zip(&paper.cells) {
            if old.depth == 0. {
                assert_eq!(new.depth, 0.);
            }
        }
        assert!(covered(&paper) == area);
        assert!(paper.undo_stroke());
        assert!(paper.cells == before);
    }

    #[test]
    fn idle_show_waits_for_paint_and_restarts_on_activity() {
        let mut paper = Paper::new();
        assert!(!paper.tick(30.));
        paper.begin(0, 10., 10., 1, false, 1., 0);
        assert!(!paper.tick(15.));
        paper.strokes[0] = None;
        assert!(!paper.tick(9.9));
        assert!(paper.tick(0.2));
        assert!(paper.show > 0.);
        assert!(!paper.tick(1.));
        paper.activity();
        assert_eq!(paper.show, 0.);
    }

    fn covered(paper: &Paper) -> usize {
        paper.cells.iter().filter(|c| c.depth > 0.).count()
    }

    #[test]
    fn marker_lays_a_broad_stroke_without_splatter_or_carry() {
        let mut finger = Paper::new();
        finger.begin(0, 100., 200., 0, false, 1., 0);
        finger.drag(0, 300., 200., 0.2);
        let mut marker = Paper::new();
        marker.begin(0, 100., 200., 0, false, 1., MARKER);
        assert!(!marker.drag(0, 300., 200., 0.001));
        assert!(marker.cells[(200 - 30) * WIDTH + 200].depth > 0.5, "marker reaches 30px off the line");
        assert!(marker.cells[(200 - 30) * WIDTH + 200].depth > finger.cells[(200 - 30) * WIDTH + 200].depth);
        // Everything it painted is the bucket color: nothing was picked up.
        assert!(marker.cells.iter().all(|c| c.depth == 0. || c.pigment[1..].iter().all(|&p| p < 0.001)));
    }

    #[test]
    fn stipple_leaves_gaps_and_spray_mixes_colors() {
        let mut solid = Paper::new();
        solid.begin(0, 60., 100., 4, false, 1., 0);
        solid.drag(0, 400., 100., 0.2);
        let mut dotted = Paper::new();
        dotted.begin(0, 60., 100., 4, false, 1., STIPPLE);
        dotted.drag(0, 400., 100., 0.2);
        assert!(covered(&dotted) > 200);
        assert!(covered(&dotted) < covered(&solid) / 2, "dots cover less than a smear");
        let mut spray = Paper::new();
        spray.begin(0, 60., 100., 4, false, 1., SPRAY);
        spray.drag(0, 400., 100., 0.2);
        let used = (0..6).filter(|&i| spray.cells.iter().any(|c| c.depth > 0.5 && c.pigment[i] > 0.9)).count();
        assert!(used >= 5, "spray uses {used} colors");
    }

    #[test]
    fn glitter_sits_on_paint_only_and_new_paint_covers_it() {
        let mut paper = Paper::new();
        paper.begin(0, 200., 200., 1, false, 1., MARKER | GLITTER);
        paper.drag(0, 320., 200., 0.1);
        let sparkles = |paper: &Paper| paper.cells.iter().filter(|c| c.glint > 0.5).count();
        assert!(sparkles(&paper) > 10);
        assert!(paper.cells.iter().all(|c| c.glint == 0. || c.depth > 0.15));
        paper.strokes[0] = None;
        let before = sparkles(&paper);
        paper.begin(0, 260., 200., 4, false, 1., MARKER);
        assert!(sparkles(&paper) < before);
        let bright = Cell { glint: 1., ..paper.cells[200 * WIDTH + 220] };
        assert!(bright.rgba(0., 0.)[0] >= Cell { glint: 0., ..bright }.rgba(0., 0.)[0]);
    }

    #[test]
    fn mirror_repeats_every_mark_on_the_other_half() {
        let mut paper = Paper::new();
        paper.begin(0, 120., 150., 2, false, 1., MARKER | MIRROR);
        paper.drag(0, 300., 260., 0.1);
        paper.begin(1, 90., 400., 0, false, 1., MIRROR | STICKER);
        let mut mismatches = 0;
        for row in 0..HEIGHT {
            for col in 1..WIDTH / 2 {
                let a = paper.cells[row * WIDTH + col].depth > 0.3;
                let b = paper.cells[row * WIDTH + (WIDTH - col)].depth > 0.3;
                if a != b {
                    mismatches += 1;
                }
            }
        }
        assert!(covered(&paper) > 2000);
        assert!(mismatches < covered(&paper) / 25, "{mismatches} mismatches");
        assert!(paper.cells[150 * WIDTH + WIDTH - 120].depth > 0.5);
    }

    #[test]
    fn lift_takes_the_mixed_color_under_the_finger() {
        let mut paper = Paper::new();
        assert!(!paper.lift(100., 100.), "blank paper has nothing to lift");
        paper.begin(0, 200., 200., 2, false, 1., MARKER);
        paper.begin(1, 200., 200., 4, false, 1., MARKER);
        assert!(paper.lift(200., 200.));
        let mixed = paper.lifted;
        assert!(mixed[2] > 0.1 && mixed[4] > 0.1, "{mixed:?}");
        let before = paper.cells.clone();
        paper.start_stroke(0, 400., 400., LIFT, false, 1., MARKER);
        paper.finish_stroke(0);
        assert!(paper.cells[400 * WIDTH + 400].pigment[4] > 0.1);
        paper.lifted = [0.; 6];
        assert!(paper.undo_stroke());
        assert_eq!(paper.lifted, [0.; 6]);
        assert!(paper.cells == before);
        assert_eq!(paper.lift_color(), 0);
        paper.lifted = mixed;
        assert!(paper.lift_color() > 0);
    }

    #[test]
    fn stickers_stamp_a_picture_in_one_tap_and_undo() {
        for kind in 0..3u32 {
            let mut paper = Paper::new();
            paper.start_stroke(0, 300., 250., 5, false, 1., STICKER | kind << 5);
            paper.finish_stroke(0);
            let area = covered(&paper);
            assert!(area > 2500 && area < 9500, "sticker {kind} covers {area}");
            assert!(paper.focal.is_some());
            assert!(paper.undo_stroke());
            assert_eq!(covered(&paper), 0);
        }
    }

    #[test]
    fn book_keeps_sheets_and_opens_them_again() {
        let mut paper = Paper::new();
        assert!(!paper.book_save(), "an empty sheet is not kept");
        paper.begin(0, 150., 150., 0, false, 1., MARKER | GLITTER);
        paper.drag(0, 300., 200., 0.1);
        let first = paper.cells.clone();
        assert!(paper.book_save());
        paper.clear();
        paper.begin(0, 500., 400., 4, false, 1., STICKER);
        assert!(paper.build_thumb(0));
        assert!(paper.thumb.chunks(4).any(|p| p[3] > 0));
        assert!(paper.book_open(0));
        assert_eq!(paper.book.len(), 1, "the sheet that was on the table goes into the book");
        for (a, b) in first.iter().zip(&paper.cells) {
            assert!((a.depth - b.depth).abs() < 0.01 && (a.glint - b.glint).abs() < 0.01);
        }
        assert!(!paper.undo_stroke());
        for _ in 0..12 {
            paper.begin(0, 100., 100., 1, false, 1., MARKER);
            paper.book_save();
        }
        assert_eq!(paper.book.len(), BOOK_SHEETS);
        assert!(!paper.book_open(BOOK_SHEETS));
    }

    #[test]
    fn weak_shaders_keep_the_pigment_and_skip_the_lamp() {
        let glossy = Cell {
            pigment: PALETTE[0],
            depth: 1.,
            height: 1.2,
            gloss: 1.,
            glint: 0.4,
            ..Cell::default()
        };
        let flat = glossy.flat();
        let lit = glossy.shade(0.8, -0.4, 0.5);
        assert_eq!(flat[3], 255);
        assert!(flat[0] > 200, "red pigment stays red");
        assert_ne!(flat, lit, "the flat shader is not the studio lamp");
        assert_ne!(glossy.shade(0.9, 0.2, 0.), glossy.shade(-0.8, -0.5, 1.));
        // Neighbor height never reaches the flat shader.
        let mut dim = glossy;
        dim.height = 0.;
        assert_eq!(glossy.flat(), dim.flat());

        let mut paper = Paper::new();
        assert!(!paper.set_shade(SHADE_FULL));
        paper.begin(0, 100., 100., 0, false, 1., 0);
        assert!(paper.focal.is_some());
        assert!(paper.set_shade(SHADE_FLAT));
        assert!(paper.dirty.iter().any(|dirty| *dirty));
        let tile = (100 / TILE) * COLS + 100 / TILE;
        assert!(paper.shade_tile(tile));
        let cell = paper.cells[100 * WIDTH + 100];
        assert!(cell.depth > 0.5);
        let offset = ((100 % TILE) * TILE + 100 % TILE) * 4;
        assert_eq!(&paper.pixels[offset..offset + 4], &cell.flat());
        // A second call with the same mode does not repaint the sheet.
        paper.dirty.fill(false);
        assert!(!paper.set_shade(SHADE_FLAT));
        assert!(paper.dirty.iter().all(|dirty| !*dirty));
        // The simple shader still runs, and it is not the flat color.
        assert!(paper.set_shade(SHADE_SIMPLE));
        assert!(paper.shade_tile(tile));
        assert_eq!(paper.pixels[offset + 3], cell.flat()[3]);
    }
}
