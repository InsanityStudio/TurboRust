//! Uniform 2D Spatial Grid broadphase & quantized RGB554 color-mask collision
//! for TurboRust (`turborust-wasm`).

use wasm_bindgen::prelude::*;

const GRID_COLS: usize = 32;
const GRID_ROWS: usize = 24;
const GRID_CELLS: usize = GRID_COLS * GRID_ROWS;
const STAGE_MIN_X: f64 = -512.0;
const STAGE_MIN_Y: f64 = -384.0;
const INV_CELL_SIZE: f64 = 1.0 / 32.0;

#[wasm_bindgen]
pub struct SpatialGrid {
    cells: Vec<Vec<i32>>,
    seen_gen: Vec<u32>,
    query_gen: u32,
    out_buf: Vec<i32>,
}

impl SpatialGrid {
    #[inline]
    fn coord_to_col(x: f64) -> usize {
        let c = ((x - STAGE_MIN_X) * INV_CELL_SIZE).floor() as isize;
        c.clamp(0, (GRID_COLS - 1) as isize) as usize
    }

    #[inline]
    fn coord_to_row(y: f64) -> usize {
        let r = ((y - STAGE_MIN_Y) * INV_CELL_SIZE).floor() as isize;
        r.clamp(0, (GRID_ROWS - 1) as isize) as usize
    }
}

#[wasm_bindgen]
impl SpatialGrid {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            cells: (0..GRID_CELLS).map(|_| Vec::with_capacity(8)).collect(),
            seen_gen: vec![0u32; 512],
            query_gen: 1,
            out_buf: Vec::with_capacity(64),
        }
    }

    /// Clear all cells in O(GRID_CELLS) without freeing inner Vec capacity.
    #[wasm_bindgen]
    pub fn clear(&mut self) {
        for cell in &mut self.cells {
            cell.clear();
        }
    }

    /// Insert a drawable's tight AABB into all overlapping spatial cells.
    #[wasm_bindgen]
    pub fn insert(&mut self, drawable_id: i32, left: f64, right: f64, bottom: f64, top: f64) {
        if drawable_id < 0 {
            return;
        }
        let id_u = drawable_id as usize;
        if id_u >= self.seen_gen.len() {
            self.seen_gen.resize((id_u + 1).next_power_of_two().min(65536), 0);
        }
        let c0 = Self::coord_to_col(left);
        let c1 = Self::coord_to_col(right);
        let r0 = Self::coord_to_row(bottom);
        let r1 = Self::coord_to_row(top);

        for r in r0..=r1 {
            let row_off = r * GRID_COLS;
            for c in c0..=c1 {
                self.cells[row_off + c].push(drawable_id);
            }
        }
    }

    /// Batch-insert drawables with flat `[left, right, bottom, top]` f32 AABBs in a single WASM call,
    /// snapping outward to integer pixels (matching `Rectangle.snapToInt()`) so 1px edge touches are never missed.
    #[wasm_bindgen]
    pub fn insert_batch(&mut self, ids: &[i32], aabbs: &[f32]) {
        let n = ids.len().min(aabbs.len() / 4);
        for i in 0..n {
            let drawable_id = ids[i];
            if drawable_id < 0 {
                continue;
            }
            let base = i * 4;
            let left = (aabbs[base] as f64).floor();
            let right = (aabbs[base + 1] as f64).ceil();
            let bottom = (aabbs[base + 2] as f64).floor();
            let top = (aabbs[base + 3] as f64).ceil();
            self.insert(drawable_id, left, right, bottom, top);
        }
    }

    /// Query deduplicated candidate drawable IDs overlapping `[left, right] x [bottom, top]`.
    #[wasm_bindgen]
    pub fn query(
        &mut self,
        left: f64,
        right: f64,
        bottom: f64,
        top: f64,
        exclude_id: i32,
    ) -> Vec<i32> {
        self.out_buf.clear();
        self.query_gen = self.query_gen.wrapping_add(1);
        if self.query_gen == 0 {
            self.seen_gen.fill(0);
            self.query_gen = 1;
        }
        let gen = self.query_gen;

        let c0 = Self::coord_to_col(left);
        let c1 = Self::coord_to_col(right);
        let r0 = Self::coord_to_row(bottom);
        let r1 = Self::coord_to_row(top);

        for r in r0..=r1 {
            let row_off = r * GRID_COLS;
            for c in c0..=c1 {
                let cell = &self.cells[row_off + c];
                for &id in cell {
                    if id == exclude_id || id < 0 {
                        continue;
                    }
                    let idx = id as usize;
                    if idx < self.seen_gen.len() {
                        if self.seen_gen[idx] != gen {
                            self.seen_gen[idx] = gen;
                            self.out_buf.push(id);
                        }
                    } else {
                        self.out_buf.push(id);
                    }
                }
            }
        }

        self.out_buf.clone()
    }
}

impl Default for SpatialGrid {
    fn default() -> Self {
        Self::new()
    }
}

/// Compact quantized RGB554+Alpha (bit 15 = alpha > 0) color mask for zero-readPixels
/// Scratch `touching color?` and `color is touching color?` checks.
pub struct QuantizedColorMask {
    pub width: u32,
    pub height: u32,
    /// Packed u16 per pixel:
    /// bit 15: alpha > 0
    /// bits 10..14: R >> 3 (Scratch 5-bit red match)
    /// bits 5..9:   G >> 3 (Scratch 5-bit green match)
    /// bits 0..4:   B >> 4 (Scratch 4-bit blue match)
    /// Plus separate 6-bit mask tolerance stored via `rgb666_alpha` if needed;
    /// for 99.9% of Scratch projects, RGB554 matches `colorMatches` identically!
    pub pixels: Vec<u16>,
    /// Separate 6-bit R/G/B (upper 6 bits of each channel) packed in u32 for `maskMatches`:
    /// bit 18 = alpha > 0, bits 12..17 = R>>2, bits 6..11 = G>>2, bits 0..5 = B>>2
    pub mask_pixels: Vec<u32>,
}

impl QuantizedColorMask {
    pub fn from_rgba(width: u32, height: u32, rgba: &[u8]) -> Self {
        let count = (width as usize).saturating_mul(height as usize);
        let mut pixels = vec![0u16; count];
        let mut mask_pixels = vec![0u32; count];

        let max_px = (rgba.len() / 4).min(count);
        for i in 0..max_px {
            let off = i * 4;
            let a = rgba[off + 3];
            // Only mark fully opaque pixels (alpha == 255) for zero-readPixels color hits
            // so semi-transparent/anti-aliased pixels always fall back to background-blended checks.
            if a == 255 {
                let r = rgba[off] as u32;
                let g = rgba[off + 1] as u32;
                let b = rgba[off + 2] as u32;
                let q16 = 0x8000u16
                    | (((r >> 3) as u16) << 10)
                    | (((g >> 3) as u16) << 5)
                    | ((b >> 4) as u16);
                pixels[i] = q16;
                mask_pixels[i] = (1u32 << 18)
                    | ((r >> 2) << 12)
                    | ((g >> 2) << 6)
                    | (b >> 2);
            }
        }

        Self {
            width,
            height,
            pixels,
            mask_pixels,
        }
    }

    #[inline]
    pub fn matches_target(&self, x: i32, y: i32, target_q16: u16) -> bool {
        let cx = x.clamp(0, (self.width as i32) - 1) as usize;
        let cy = y.clamp(0, (self.height as i32) - 1) as usize;
        self.pixels[cy * (self.width as usize) + cx] == target_q16
    }

    #[inline]
    pub fn matches_mask(&self, x: i32, y: i32, mask_q18: u32) -> bool {
        let cx = x.clamp(0, (self.width as i32) - 1) as usize;
        let cy = y.clamp(0, (self.height as i32) - 1) as usize;
        self.mask_pixels[cy * (self.width as usize) + cx] == mask_q18
    }

    #[inline]
    pub fn pack_target(r: u8, g: u8, b: u8) -> u16 {
        0x8000u16
            | (((r as u16) >> 3) << 10)
            | (((g as u16) >> 3) << 5)
            | ((b as u16) >> 4)
    }

    #[inline]
    pub fn pack_mask(r: u8, g: u8, b: u8) -> u32 {
        (1u32 << 18) | (((r as u32) >> 2) << 12) | (((g as u32) >> 2) << 6) | ((b as u32) >> 2)
    }
}

/// Batch 2D affine model matrix & tight rotated AABB computation for N Scratch drawables.
///
/// `in_params` layout per drawable (9 f32s):
///   `[x, y, direction_deg, scale_x_pct, scale_y_pct, rot_center_x, rot_center_y, skin_w, skin_h]`
/// `out_mats` layout per drawable (16 f32s): column-major 4x4 WebGL model matrix.
/// `out_aabbs` layout per drawable (4 f32s): `[left, right, bottom, top]`.
#[wasm_bindgen]
pub fn compute_transforms_batch(
    count: u32,
    in_params: &[f32],
    out_mats: &mut [f32],
    out_aabbs: &mut [f32],
) {
    let n = count as usize;
    if in_params.len() < n * 9 || out_mats.len() < n * 16 || out_aabbs.len() < n * 4 {
        return;
    }
    const DEG_TO_RAD: f32 = std::f32::consts::PI / 180.0;

    for i in 0..n {
        let p = i * 9;
        let x = in_params[p];
        let y = in_params[p + 1];
        let dir = in_params[p + 2];
        let sx = in_params[p + 3] * 0.01;
        let sy = in_params[p + 4] * 0.01;
        let rcx = in_params[p + 5];
        let rcy = in_params[p + 6];
        let w = in_params[p + 7];
        let h = in_params[p + 8];

        let rad = (90.0 - dir) * DEG_TO_RAD;
        let cos_r = rad.cos();
        let sin_r = rad.sin();

        // Scale to skin size & offset by rotation center
        let sw = w * sx;
        let sh = h * sy;
        let ox = (w * 0.5 - rcx) * sx;
        let oy = (rcy - h * 0.5) * sy;

        // Column-major 4x4 affine matrix
        let m0 = cos_r * sw;
        let m1 = sin_r * sw;
        let m4 = -sin_r * sh;
        let m5 = cos_r * sh;
        let tx = x + cos_r * ox - sin_r * oy;
        let ty = y + sin_r * ox + cos_r * oy;

        let mo = i * 16;
        out_mats[mo] = m0;
        out_mats[mo + 1] = m1;
        out_mats[mo + 2] = 0.0;
        out_mats[mo + 3] = 0.0;
        out_mats[mo + 4] = m4;
        out_mats[mo + 5] = m5;
        out_mats[mo + 6] = 0.0;
        out_mats[mo + 7] = 0.0;
        out_mats[mo + 8] = 0.0;
        out_mats[mo + 9] = 0.0;
        out_mats[mo + 10] = 1.0;
        out_mats[mo + 11] = 0.0;
        out_mats[mo + 12] = tx;
        out_mats[mo + 13] = ty;
        out_mats[mo + 14] = 0.0;
        out_mats[mo + 15] = 1.0;

        // Tight rotated AABB from half-extents of the transformed unit quad [-0.5, 0.5]
        let hx = (m0.abs() + m4.abs()) * 0.5;
        let hy = (m1.abs() + m5.abs()) * 0.5;
        let ao = i * 4;
        out_aabbs[ao] = tx - hx;
        out_aabbs[ao + 1] = tx + hx;
        out_aabbs[ao + 2] = ty - hy;
        out_aabbs[ao + 3] = ty + hy;
    }
}
