//! Zero-copy Rust WebAssembly Pen Geometry & Instanced Vertex Buffer Builder.
//!
//! Packs Scratch pen lines directly into contiguous WASM linear memory matching
//! `PenSkin`'s exact 10-float instanced attribute layout:
//! `[r*a, g*a, b*a, a, thickness, length, x0, -y0, dx, -dy]`.
//! Reusable directly by both WebGL2 `PenSkin` today and a native `wgpu` renderer later.

use wasm_bindgen::prelude::*;

pub const PEN_STRIDE: usize = 10;
pub const MAX_PEN_LINES: usize = 65536;
pub const PEN_BUFFER_FLOATS: usize = MAX_PEN_LINES * PEN_STRIDE;

#[wasm_bindgen]
pub struct PenBuffer {
    data: Vec<f32>,
    float_len: usize,
}

#[wasm_bindgen]
impl PenBuffer {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            data: vec![0.0f32; PEN_BUFFER_FLOATS],
            float_len: 0,
        }
    }

    /// Raw byte offset into WASM linear memory for zero-copy `Float32Array` GPU upload.
    pub fn data_ptr(&self) -> u32 {
        self.data.as_ptr() as u32
    }

    /// Total capacity in `f32` elements.
    pub fn capacity_floats(&self) -> u32 {
        PEN_BUFFER_FLOATS as u32
    }

    /// Current active float count (`line_count * 10`).
    pub fn float_len(&self) -> u32 {
        self.float_len as u32
    }

    /// Current active instanced line count.
    pub fn line_count(&self) -> u32 {
        (self.float_len / PEN_STRIDE) as u32
    }

    /// Reset active count without deallocating backing linear memory.
    pub fn clear(&mut self) {
        self.float_len = 0;
    }

    /// Push a single Scratch pen line segment (with Scratch 2.0 pixel-alignment offset
    /// for widths 1 & 3 and premultiplied RGBA). Returns `false` if buffer is full
    /// (caller should flush to GPU and retry).
    #[allow(clippy::too_many_arguments)]
    pub fn push_line(
        &mut self,
        x0_in: f32,
        y0_in: f32,
        x1_in: f32,
        y1_in: f32,
        r: f32,
        g: f32,
        b: f32,
        a: f32,
        diameter: f32,
        quality: f32,
    ) -> bool {
        if self.float_len + PEN_STRIDE > PEN_BUFFER_FLOATS {
            return false;
        }
        let offset = if diameter == 1.0 || diameter == 3.0 {
            0.5f32
        } else {
            0.0f32
        };
        let x0 = (x0_in + offset) * quality;
        let y0 = (y0_in + offset) * quality;
        let x1 = (x1_in + offset) * quality;
        let y1 = (y1_in + offset) * quality;

        let dx = x1 - x0;
        let dy = y1 - y0;
        let len = if dx == 0.0 && dy == 0.0 {
            0.0
        } else {
            (dx * dx + dy * dy).sqrt()
        };

        let thickness = diameter * quality;
        let idx = self.float_len;
        unsafe {
            let ptr = self.data.as_mut_ptr().add(idx);
            *ptr = r * a;
            *ptr.add(1) = g * a;
            *ptr.add(2) = b * a;
            *ptr.add(3) = a;
            *ptr.add(4) = thickness;
            *ptr.add(5) = len;
            *ptr.add(6) = x0;
            *ptr.add(7) = -y0;
            *ptr.add(8) = dx;
            *ptr.add(9) = -dy;
        }
        self.float_len = idx + PEN_STRIDE;
        true
    }

    /// Push a single Scratch pen dot (`x, y`).
    #[allow(clippy::too_many_arguments)]
    pub fn push_point(
        &mut self,
        x: f32,
        y: f32,
        r: f32,
        g: f32,
        b: f32,
        a: f32,
        diameter: f32,
        quality: f32,
    ) -> bool {
        self.push_line(x, y, x, y, r, g, b, a, diameter, quality)
    }

    /// Bind this `PenBuffer` as the active target for direct WASM-to-WASM JIT pen writes.
    #[allow(clippy::too_many_arguments)]
    pub fn bind_for_jit(
        &mut self,
        x: f64,
        y: f64,
        pen_down: u32,
        r: f32,
        g: f32,
        b: f32,
        a: f32,
        diameter: f32,
        quality: f32,
        fencing: u32,
        half_w: f64,
        half_h: f64,
    ) {
        unsafe {
            ACTIVE_PEN_BUF_PTR = self as *mut PenBuffer as usize;
            JIT_PEN_X = x;
            JIT_PEN_Y = y;
            JIT_PEN_DOWN = pen_down;
            JIT_PEN_R = r;
            JIT_PEN_G = g;
            JIT_PEN_B = b;
            JIT_PEN_A = a;
            JIT_PEN_DIAM = diameter;
            JIT_PEN_QUALITY = quality;
            JIT_PEN_FENCING = fencing;
            JIT_PEN_HALF_W = half_w;
            JIT_PEN_HALF_H = half_h;
            JIT_PEN_DIRTY = 0;
        }
    }
}

impl Default for PenBuffer {
    fn default() -> Self {
        Self::new()
    }
}

// Single-threaded WASM32 active JIT pen fast-path state (zero JS crossings per line).
static mut ACTIVE_PEN_BUF_PTR: usize = 0;
static mut JIT_PEN_X: f64 = 0.0;
static mut JIT_PEN_Y: f64 = 0.0;
static mut JIT_PEN_DOWN: u32 = 0;
static mut JIT_PEN_R: f32 = 0.0;
static mut JIT_PEN_G: f32 = 0.0;
static mut JIT_PEN_B: f32 = 1.0;
static mut JIT_PEN_A: f32 = 1.0;
static mut JIT_PEN_DIAM: f32 = 1.0;
static mut JIT_PEN_QUALITY: f32 = 1.0;
static mut JIT_PEN_FENCING: u32 = 0;
static mut JIT_PEN_HALF_W: f64 = 240.0;
static mut JIT_PEN_HALF_H: f64 = 180.0;
/// Bit 0: position dirty, Bit 1: pen lines pushed, Bit 2: color/size changed
static mut JIT_PEN_DIRTY: u32 = 0;

#[wasm_bindgen]
pub fn jit_pen_unbind() -> u32 {
    unsafe {
        ACTIVE_PEN_BUF_PTR = 0;
        let dirty = JIT_PEN_DIRTY;
        JIT_PEN_DIRTY = 0;
        dirty
    }
}

#[wasm_bindgen]
pub fn jit_pen_get_x() -> f64 {
    unsafe { JIT_PEN_X }
}

#[wasm_bindgen]
pub fn jit_pen_get_y() -> f64 {
    unsafe { JIT_PEN_Y }
}

#[wasm_bindgen]
pub fn jit_pen_get_r() -> f32 {
    unsafe { JIT_PEN_R }
}

#[wasm_bindgen]
pub fn jit_pen_get_g() -> f32 {
    unsafe { JIT_PEN_G }
}

#[wasm_bindgen]
pub fn jit_pen_get_b() -> f32 {
    unsafe { JIT_PEN_B }
}

#[wasm_bindgen]
pub fn jit_pen_get_a() -> f32 {
    unsafe { JIT_PEN_A }
}

#[wasm_bindgen]
pub fn jit_pen_get_diam() -> f32 {
    unsafe { JIT_PEN_DIAM }
}

#[wasm_bindgen]
pub fn jit_pen_sync_xy(x: f64, y: f64) {
    unsafe {
        JIT_PEN_X = x;
        JIT_PEN_Y = y;
    }
}

#[wasm_bindgen]
pub fn jit_pen_set_down(down: u32) {
    unsafe {
        JIT_PEN_DOWN = down;
    }
}

/// Direct WASM-to-WASM pen move (`go to x y`).
/// Returns `1` if handled completely in WASM, `0` if caller must fall back to JS.
#[wasm_bindgen]
pub fn jit_pen_set_xy(nx_in: f64, ny_in: f64) -> i32 {
    unsafe {
        let ptr = ACTIVE_PEN_BUF_PTR;
        if ptr == 0 || JIT_PEN_DOWN == 0 {
            return 0;
        }
        let nx = if nx_in.is_nan() { 0.0 } else { nx_in };
        let ny = if ny_in.is_nan() { 0.0 } else { ny_in };
        if JIT_PEN_FENCING != 0
            && (nx < -JIT_PEN_HALF_W
                || nx > JIT_PEN_HALF_W
                || ny < -JIT_PEN_HALF_H
                || ny > JIT_PEN_HALF_H)
        {
            return 0;
        }
        let buf = &mut *(ptr as *mut PenBuffer);
        if !buf.push_line(
            JIT_PEN_X as f32,
            JIT_PEN_Y as f32,
            nx as f32,
            ny as f32,
            JIT_PEN_R,
            JIT_PEN_G,
            JIT_PEN_B,
            JIT_PEN_A,
            JIT_PEN_DIAM,
            JIT_PEN_QUALITY,
        ) {
            return 0;
        }
        JIT_PEN_X = nx;
        JIT_PEN_Y = ny;
        JIT_PEN_DIRTY |= 0b11;
        1
    }
}

#[wasm_bindgen]
pub fn jit_pen_set_x(nx: f64) -> i32 {
    unsafe { jit_pen_set_xy(nx, JIT_PEN_Y) }
}

#[wasm_bindgen]
pub fn jit_pen_set_y(ny: f64) -> i32 {
    unsafe { jit_pen_set_xy(JIT_PEN_X, ny) }
}

#[wasm_bindgen]
pub fn jit_pen_chg_x(dx: f64) -> i32 {
    unsafe { jit_pen_set_xy(JIT_PEN_X + dx, JIT_PEN_Y) }
}

#[wasm_bindgen]
pub fn jit_pen_chg_y(dy: f64) -> i32 {
    unsafe { jit_pen_set_xy(JIT_PEN_X, JIT_PEN_Y + dy) }
}

/// Direct WASM-to-WASM `set pen color to (numeric ARGB/RGB)`.
#[wasm_bindgen]
pub fn jit_pen_set_color_num(color: f64) -> i32 {
    unsafe {
        if ACTIVE_PEN_BUF_PTR == 0 {
            return 0;
        }
        let n = (color as i64) as u32;
        let a_byte = (n >> 24) & 0xFF;
        let r_byte = (n >> 16) & 0xFF;
        let g_byte = (n >> 8) & 0xFF;
        let b_byte = n & 0xFF;
        JIT_PEN_R = (r_byte as f32) / 255.0;
        JIT_PEN_G = (g_byte as f32) / 255.0;
        JIT_PEN_B = (b_byte as f32) / 255.0;
        JIT_PEN_A = if a_byte == 0 { 1.0 } else { (a_byte as f32) / 255.0 };
        JIT_PEN_DIRTY |= 0b100;
        1
    }
}

/// Direct WASM-to-WASM `set pen size to (num)`.
#[wasm_bindgen]
pub fn jit_pen_set_size(sz: f64) -> i32 {
    unsafe {
        if ACTIVE_PEN_BUF_PTR == 0 {
            return 0;
        }
        let clamped = if sz.is_nan() { 1.0 } else { sz.clamp(1.0, 1200.0) };
        JIT_PEN_DIAM = clamped as f32;
        JIT_PEN_DIRTY |= 0b100;
        1
    }
}
