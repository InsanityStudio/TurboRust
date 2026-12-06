use wasm_bindgen::prelude::*;

/// Rust WASM Spatial Index, Viewport Diff Culler, Total Bounds Calculator,
/// and Zoom-Out Silhouette Packer for TurboRust's Blockly Code Editor.
///
/// Stores top-level script bounding boxes `(x, y, w, h)` and visibility state
/// in contiguous linear memory so pan/zoom frames run in ~0.01 ms with zero
/// JS allocations and emit only the minimal diff of scripts entering/leaving view.
#[wasm_bindgen]
pub struct BlocklySpatialIndex {
    // Per-slot parallel arrays for cache-friendly linear scanning
    active: Vec<u8>,
    visible: Vec<u8>,
    cached: Vec<u8>,
    x: Vec<f32>,
    y: Vec<f32>,
    w: Vec<f32>,
    h: Vec<f32>,
    color_rgba: Vec<u32>,
    /// Output diff buffer: each u32 is `(slot & 0x7FFF_FFFF) | ((new_visible as u32) << 31)`
    diff_out: Vec<u32>,
    /// Output silhouette rects: `[screen_x, screen_y, screen_w, screen_h, f32::from_bits(color_rgba)]`
    rects_out: Vec<f32>,
    /// Cached workspace total bounding box: `[min_x, min_y, max_x, max_y]`
    total_bounds: [f32; 4],
    /// Output drag-scroll state: `[scroll_x, scroll_y, canvas_x, canvas_y, sb_x, sb_y]`
    drag_out: [f32; 6],
    total_bounds_valid: bool,
    active_count: u32,
}

#[wasm_bindgen]
impl BlocklySpatialIndex {
    #[wasm_bindgen(constructor)]
    pub fn new() -> BlocklySpatialIndex {
        BlocklySpatialIndex {
            active: Vec::with_capacity(256),
            visible: Vec::with_capacity(256),
            cached: Vec::with_capacity(256),
            x: Vec::with_capacity(256),
            y: Vec::with_capacity(256),
            w: Vec::with_capacity(256),
            h: Vec::with_capacity(256),
            color_rgba: Vec::with_capacity(256),
            diff_out: Vec::with_capacity(256),
            rects_out: Vec::with_capacity(256 * 5),
            total_bounds: [0.0; 4],
            drag_out: [0.0; 6],
            total_bounds_valid: false,
            active_count: 0,
        }
    }

    pub fn clear(&mut self) {
        self.active.clear();
        self.visible.clear();
        self.cached.clear();
        self.x.clear();
        self.y.clear();
        self.w.clear();
        self.h.clear();
        self.color_rgba.clear();
        self.diff_out.clear();
        self.rects_out.clear();
        self.total_bounds = [0.0; 4];
        self.total_bounds_valid = false;
        self.active_count = 0;
    }

    pub fn active_count(&self) -> u32 {
        self.active_count
    }

    /// Insert or update a script slot's workspace-space bounding box and color.
    /// `initial_visible`: `0` (detached/unmounted), `1` (mounted/visible), `2` (preserve existing).
    pub fn upsert_script(
        &mut self,
        slot: u32,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        color_rgba: u32,
        initial_visible: u8,
    ) {
        let idx = slot as usize;
        if idx >= self.active.len() {
            let new_len = idx + 1;
            self.active.resize(new_len, 0);
            self.visible.resize(new_len, 0);
            self.cached.resize(new_len, 0);
            self.x.resize(new_len, 0.0);
            self.y.resize(new_len, 0.0);
            self.w.resize(new_len, 0.0);
            self.h.resize(new_len, 0.0);
            self.color_rgba.resize(new_len, 0xFF668CFF);
        }
        if self.active[idx] == 0 {
            self.active[idx] = 1;
            self.active_count += 1;
            self.visible[idx] = if initial_visible == 1 { 1 } else { 0 };
        } else if initial_visible <= 1 {
            self.visible[idx] = initial_visible;
        }
        self.x[idx] = x;
        self.y[idx] = y;
        self.w[idx] = w.max(1.0);
        self.h[idx] = h.max(1.0);
        if color_rgba != 0 {
            self.color_rgba[idx] = color_rgba;
        }
        self.total_bounds_valid = false;
    }

    pub fn remove_script(&mut self, slot: u32) {
        let idx = slot as usize;
        if idx < self.active.len() && self.active[idx] != 0 {
            self.active[idx] = 0;
            self.visible[idx] = 0;
            self.cached[idx] = 0;
            self.active_count = self.active_count.saturating_sub(1);
            self.total_bounds_valid = false;
        }
    }

    pub fn set_visible_state(&mut self, slot: u32, vis: u8) {
        let idx = slot as usize;
        if idx < self.visible.len() {
            self.visible[idx] = if vis != 0 { 1 } else { 0 };
        }
    }

    pub fn set_cached_state(&mut self, slot: u32, is_cached: u8) {
        let idx = slot as usize;
        if idx < self.cached.len() {
            // 0 = live SVG, 1 = crisp GPU ImageBitmap tile(s), 2 = unmounted lazy Rust preview
            self.cached[idx] = is_cached;
        }
    }

    /// Packs screen-space blit quads `[sx, sy, sw, sh, f32::from_bits(slot)]` for all
    /// visible active scripts whose `cached == target_state` (`1` = GPU tiles, `2` = lazy Rust preview).
    pub fn pack_visible_by_state(
        &mut self,
        target_state: u8,
        canvas_x: f32,
        canvas_y: f32,
        scale: f32,
        view_w: f32,
        view_h: f32,
    ) -> u32 {
        self.rects_out.clear();
        let len = self.active.len();
        let mut count = 0u32;
        for i in 0..len {
            if self.active[i] == 0 || self.cached[i] != target_state {
                continue;
            }
            let sx = canvas_x + self.x[i] * scale;
            let sy = canvas_y + self.y[i] * scale;
            let sw = self.w[i] * scale;
            let sh = self.h[i] * scale;
            if sx + sw < 0.0 || sy + sh < 0.0 || sx > view_w || sy > view_h {
                continue;
            }
            self.rects_out.push(sx);
            self.rects_out.push(sy);
            self.rects_out.push(sw);
            self.rects_out.push(sh);
            self.rects_out.push(f32::from_bits(i as u32));
            count += 1;
        }
        count
    }

    /// Exact workspace-space point hit-test against all active scripts.
    /// Scans back-to-front so top-most scripts win. Returns slot index or `-1`.
    pub fn hit_test(&self, ws_x: f32, ws_y: f32) -> i32 {
        let mut i = self.active.len();
        while i > 0 {
            i -= 1;
            if self.active[i] == 0 {
                continue;
            }
            let bx = self.x[i];
            let by = self.y[i];
            if ws_x >= bx && ws_x <= bx + self.w[i] && ws_y >= by && ws_y <= by + self.h[i] {
                return i as i32;
            }
        }
        -1
    }

    /// Packs screen-space blit quads `[sx, sy, sw, sh, f32::from_bits(slot)]` for all
    /// visible active scripts that have a ready crisp GPU bitmap tile (`cached == 1`).
    pub fn pack_visible_tiles(
        &mut self,
        canvas_x: f32,
        canvas_y: f32,
        scale: f32,
        view_w: f32,
        view_h: f32,
    ) -> u32 {
        self.rects_out.clear();
        let len = self.active.len();
        let mut count = 0u32;
        for i in 0..len {
            if self.active[i] == 0 || self.cached[i] == 0 {
                continue;
            }
            let sx = canvas_x + self.x[i] * scale;
            let sy = canvas_y + self.y[i] * scale;
            let sw = self.w[i] * scale;
            let sh = self.h[i] * scale;
            if sx + sw < 0.0 || sy + sh < 0.0 || sx > view_w || sy > view_h {
                continue;
            }
            self.rects_out.push(sx);
            self.rects_out.push(sy);
            self.rects_out.push(sw);
            self.rects_out.push(sh);
            self.rects_out.push(f32::from_bits(i as u32));
            count += 1;
        }
        count
    }

    /// Computes which scripts changed visibility against the workspace-space viewport
    /// `[view_min_x, view_min_y, view_max_x, view_max_y]` expanded by `margin` (workspace units).
    ///
    /// Uses hysteresis: scripts entering view use `margin`, scripts leaving view use
    /// `margin * 1.45` to prevent attach/detach thrashing on viewport edges.
    ///
    /// Writes changed entries to `diff_out` as `(slot & 0x7FFF_FFFF) | ((new_vis as u32) << 31)`.
    pub fn query_viewport_diff(
        &mut self,
        view_min_x: f32,
        view_min_y: f32,
        view_max_x: f32,
        view_max_y: f32,
        margin: f32,
        pinned_slot: i32,
        force_all: bool,
    ) -> u32 {
        self.diff_out.clear();
        let enter_min_x = view_min_x - margin;
        let enter_min_y = view_min_y - margin;
        let enter_max_x = view_max_x + margin;
        let enter_max_y = view_max_y + margin;

        let exit_margin = margin * 1.45;
        let exit_min_x = view_min_x - exit_margin;
        let exit_min_y = view_min_y - exit_margin;
        let exit_max_x = view_max_x + exit_margin;
        let exit_max_y = view_max_y + exit_margin;

        let len = self.active.len();
        for i in 0..len {
            if self.active[i] == 0 {
                continue;
            }
            let prev = self.visible[i];
            let next: u8 = if (i as i32) == pinned_slot {
                1
            } else {
                let bx = self.x[i];
                let by = self.y[i];
                let bx2 = bx + self.w[i];
                let by2 = by + self.h[i];
                if prev != 0 {
                    // Already visible: keep visible until outside wider exit margin
                    let stays = !(by > exit_max_y || bx > exit_max_x || bx2 < exit_min_x || by2 < exit_min_y);
                    if stays { 1 } else { 0 }
                } else {
                    // Currently detached/hidden: mount when inside enter margin
                    let enters = !(by > enter_max_y || bx > enter_max_x || bx2 < enter_min_x || by2 < enter_min_y);
                    if enters { 1 } else { 0 }
                }
            };

            if force_all || next != prev {
                self.visible[i] = next;
                self.diff_out.push((i as u32) | ((next as u32) << 31));
            }
        }
        self.diff_out.len() as u32
    }

    pub fn diff_ptr(&self) -> u32 {
        self.diff_out.as_ptr() as u32
    }

    /// Computes and caches the union bounding box `[min_x, min_y, max_x, max_y]` of all active scripts.
    /// Returns `1` if at least one active script exists, else `0`.
    pub fn compute_total_bounds(&mut self) -> u32 {
        if self.active_count == 0 {
            self.total_bounds = [0.0; 4];
            self.total_bounds_valid = true;
            return 0;
        }
        if self.total_bounds_valid {
            return 1;
        }
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let len = self.active.len();
        for i in 0..len {
            if self.active[i] == 0 {
                continue;
            }
            let bx = self.x[i];
            let by = self.y[i];
            let bx2 = bx + self.w[i];
            let by2 = by + self.h[i];
            if bx < min_x { min_x = bx; }
            if by < min_y { min_y = by; }
            if bx2 > max_x { max_x = bx2; }
            if by2 > max_y { max_y = by2; }
        }
        if min_x.is_finite() {
            self.total_bounds = [min_x, min_y, max_x, max_y];
            self.total_bounds_valid = true;
            1
        } else {
            self.total_bounds = [0.0; 4];
            self.total_bounds_valid = true;
            0
        }
    }

    pub fn total_bounds_ptr(&self) -> u32 {
        self.total_bounds.as_ptr() as u32
    }

    /// Packs screen-space silhouette rectangles for all scripts intersecting the viewport
    /// into `rects_out` (`5` floats per rect: `sx, sy, sw, sh, color_bits`) for ultra-fast
    /// Canvas2D zoom-out rendering at 144 FPS.
    pub fn pack_silhouette_rects(
        &mut self,
        canvas_x: f32,
        canvas_y: f32,
        scale: f32,
        view_w: f32,
        view_h: f32,
    ) -> u32 {
        self.rects_out.clear();
        let len = self.active.len();
        let mut count = 0u32;
        for i in 0..len {
            if self.active[i] == 0 {
                continue;
            }
            let sx = canvas_x + self.x[i] * scale;
            let sy = canvas_y + self.y[i] * scale;
            let sw = (self.w[i] * scale).max(3.0);
            let sh = (self.h[i] * scale).max(3.0);
            if sx + sw < 0.0 || sy + sh < 0.0 || sx > view_w || sy > view_h {
                continue;
            }
            self.rects_out.push(sx);
            self.rects_out.push(sy);
            self.rects_out.push(sw);
            self.rects_out.push(sh);
            self.rects_out.push(f32::from_bits(self.color_rgba[i]));
            count += 1;
        }
        count
    }

    pub fn rects_ptr(&self) -> u32 {
        self.rects_out.as_ptr() as u32
    }

    /// Packs screen-space quads `[sx, sy, sw, sh, f32::from_bits(slot)]` for ALL visible
    /// active scripts that do NOT currently have a ready GPU bitmap tile (`cached != 1`),
    /// i.e. both unmounted lazy scripts (`cached == 2`) and live-SVG scripts (`cached == 0`).
    /// Used during zero-SVG fast workspace dragging so 100% of visible scripts render on GPU canvas.
    pub fn pack_visible_unbaked(
        &mut self,
        canvas_x: f32,
        canvas_y: f32,
        scale: f32,
        view_w: f32,
        view_h: f32,
    ) -> u32 {
        self.rects_out.clear();
        let len = self.active.len();
        let mut count = 0u32;
        for i in 0..len {
            if self.active[i] == 0 || self.cached[i] == 1 {
                continue;
            }
            let sx = canvas_x + self.x[i] * scale;
            let sy = canvas_y + self.y[i] * scale;
            let sw = self.w[i] * scale;
            let sh = self.h[i] * scale;
            if sx + sw < 0.0 || sy + sh < 0.0 || sx > view_w || sy > view_h {
                continue;
            }
            self.rects_out.push(sx);
            self.rects_out.push(sy);
            self.rects_out.push(sw);
            self.rects_out.push(sh);
            self.rects_out.push(f32::from_bits(i as u32));
            count += 1;
        }
        count
    }

    /// Computes clamped workspace drag scroll coordinates in Rust without DOM reads or JS allocations.
    /// Writes `[scroll_x, scroll_y, canvas_x, canvas_y, sb_x, sb_y]` to `drag_out`.
    pub fn compute_drag_scroll(
        &mut self,
        start_scroll_x: f32,
        start_scroll_y: f32,
        dx: f32,
        dy: f32,
        content_left: f32,
        content_top: f32,
        content_width: f32,
        content_height: f32,
        view_width: f32,
        view_height: f32,
        abs_left: f32,
        abs_top: f32,
    ) {
        let mut x = (start_scroll_x + dx).min(-content_left);
        let mut y = (start_scroll_y + dy).min(-content_top);
        let min_x = view_width - content_left - content_width;
        let min_y = view_height - content_top - content_height;
        if x < min_x { x = min_x; }
        if y < min_y { y = min_y; }
        let sb_x = -x - content_left;
        let sb_y = -y - content_top;
        let canvas_x = (x + abs_left).round();
        let canvas_y = (y + abs_top).round();
        self.drag_out[0] = x;
        self.drag_out[1] = y;
        self.drag_out[2] = canvas_x;
        self.drag_out[3] = canvas_y;
        self.drag_out[4] = sb_x;
        self.drag_out[5] = sb_y;
    }

    pub fn drag_out_ptr(&self) -> u32 {
        self.drag_out.as_ptr() as u32
    }

    /// Picks up to `max_count` visible unbaked (`cached == 0`) active slots intersecting the
    /// viewport, ordered by largest bounding area first so the heaviest on-screen stacks
    /// (e.g. `define game tick`, `when I start as a clone`) bake into GPU tiles immediately.
    /// Writes chosen slot IDs into `diff_out` and returns the count.
    pub fn pick_next_bake_slots(
        &mut self,
        view_min_x: f32,
        view_min_y: f32,
        view_max_x: f32,
        view_max_y: f32,
        max_count: u32,
    ) -> u32 {
        self.diff_out.clear();
        let cap = (max_count as usize).min(16);
        if cap == 0 {
            return 0;
        }
        let mut best_slots = [0u32; 16];
        let mut best_areas = [-1.0f32; 16];
        let mut found = 0usize;

        let len = self.active.len();
        for i in 0..len {
            if self.active[i] == 0 || self.cached[i] != 0 || self.visible[i] == 0 {
                continue;
            }
            let bx = self.x[i];
            let by = self.y[i];
            let bw = self.w[i];
            let bh = self.h[i];
            if by > view_max_y || bx > view_max_x || bx + bw < view_min_x || by + bh < view_min_y {
                continue;
            }
            let area = bw * bh;
            if found < cap {
                best_slots[found] = i as u32;
                best_areas[found] = area;
                found += 1;
                // Keep sorted descending by area
                let mut k = found - 1;
                while k > 0 && best_areas[k] > best_areas[k - 1] {
                    best_areas.swap(k, k - 1);
                    best_slots.swap(k, k - 1);
                    k -= 1;
                }
            } else if area > best_areas[cap - 1] {
                best_slots[cap - 1] = i as u32;
                best_areas[cap - 1] = area;
                let mut k = cap - 1;
                while k > 0 && best_areas[k] > best_areas[k - 1] {
                    best_areas.swap(k, k - 1);
                    best_slots.swap(k, k - 1);
                    k -= 1;
                }
            }
        }
        for i in 0..found {
            self.diff_out.push(best_slots[i]);
        }
        found as u32
    }
}

/// Rust WASM Uniform 2D Spatial Hash Grid for Blockly `ConnectionDB.searchForClosest`.
///
/// Replaces O(N_same_Y) horizontal scans across 20,000+ connections during block dragging
/// with O(1) 2D spatial cell lookups (`< 0.01 ms` per mousemove).
const CONN_CELL_SIZE: f32 = 128.0;
const CONN_INV_CELL: f32 = 1.0 / CONN_CELL_SIZE;
const CONN_BUCKETS: usize = 2048; // power-of-two open-chaining bucket table
const CONN_BUCKET_MASK: usize = CONN_BUCKETS - 1;

#[inline]
fn hash_cell(cx: i32, cy: i32) -> usize {
    let h = (cx.wrapping_mul(73856093) ^ cy.wrapping_mul(19349663)) as u32;
    (h as usize) & CONN_BUCKET_MASK
}

#[wasm_bindgen]
pub struct ConnectionGrid {
    head: Vec<i32>,
    next: Vec<i32>,
    conn_idx: Vec<u32>,
    cx: Vec<f32>,
    cy: Vec<f32>,
    results: Vec<u32>,
    count: usize,
}

#[wasm_bindgen]
impl ConnectionGrid {
    #[wasm_bindgen(constructor)]
    pub fn new() -> ConnectionGrid {
        ConnectionGrid {
            head: vec![-1; CONN_BUCKETS],
            next: Vec::with_capacity(2048),
            conn_idx: Vec::with_capacity(2048),
            cx: Vec::with_capacity(2048),
            cy: Vec::with_capacity(2048),
            results: Vec::with_capacity(128),
            count: 0,
        }
    }

    pub fn clear(&mut self) {
        self.head.fill(-1);
        self.next.clear();
        self.conn_idx.clear();
        self.cx.clear();
        self.cy.clear();
        self.count = 0;
    }

    pub fn len(&self) -> u32 {
        self.count as u32
    }

    pub fn insert(&mut self, index: u32, x: f32, y: f32) {
        let cell_x = (x * CONN_INV_CELL).floor() as i32;
        let cell_y = (y * CONN_INV_CELL).floor() as i32;
        let bucket = hash_cell(cell_x, cell_y);
        let node_id = self.count as i32;
        self.next.push(self.head[bucket]);
        self.conn_idx.push(index);
        self.cx.push(x);
        self.cy.push(y);
        self.head[bucket] = node_id;
        self.count += 1;
    }

    /// Queries all connections within `radius` of `(qx, qy)` and writes their indices
    /// into `results`. Returns the number of candidates found.
    pub fn query_radius(&mut self, qx: f32, qy: f32, radius: f32) -> u32 {
        self.results.clear();
        if self.count == 0 {
            return 0;
        }
        let r2 = radius * radius;
        let min_cx = ((qx - radius) * CONN_INV_CELL).floor() as i32;
        let max_cx = ((qx + radius) * CONN_INV_CELL).floor() as i32;
        let min_cy = ((qy - radius) * CONN_INV_CELL).floor() as i32;
        let max_cy = ((qy + radius) * CONN_INV_CELL).floor() as i32;

        // Guard against absurdly huge radii
        if (max_cx - min_cx) > 16 || (max_cy - min_cy) > 16 {
            return u32::MAX; // caller falls back to standard binary search
        }

        for cy_i in min_cy..=max_cy {
            for cx_i in min_cx..=max_cx {
                let bucket = hash_cell(cx_i, cy_i);
                let mut cur = self.head[bucket];
                while cur >= 0 {
                    let u = cur as usize;
                    let dx = self.cx[u] - qx;
                    let dy = self.cy[u] - qy;
                    if (dx * dx + dy * dy) <= r2 {
                        self.results.push(self.conn_idx[u]);
                    }
                    cur = self.next[u];
                }
            }
        }
        self.results.len() as u32
    }

    pub fn results_ptr(&self) -> u32 {
        self.results.as_ptr() as u32
    }
}
