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
}

impl Default for PenBuffer {
    fn default() -> Self {
        Self::new()
    }
}
