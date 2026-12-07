use wasm_bindgen::prelude::*;

/// Floats per sprite instance for TurboRust WebGL2 `InstancedSpriteBatcher`:
/// `[m0..m15 (column-major mat4), ghost, color, brightness]` = 19 f32 values (76 bytes).
pub const SPRITE_INSTANCE_STRIDE: usize = 19;
pub const MAX_BATCH_SPRITES: usize = 4096;

/// Rust WASM Frame Instance Packer & Frustum Culler for `RenderWebGL`.
///
/// Performs exact 2D affine AABB frustum culling against the Scratch stage bounds
/// and packs visible sprites directly into WASM linear memory so WebGL2 can upload
/// a single zero-copy `Float32Array` slice with `STREAM_DRAW` VBO orphaning.
#[wasm_bindgen]
pub struct SpriteBatchBuffer {
    data: Vec<f32>,
    instance_count: usize,
    culled_count: u32,
}

#[wasm_bindgen]
impl SpriteBatchBuffer {
    #[wasm_bindgen(constructor)]
    pub fn new() -> SpriteBatchBuffer {
        SpriteBatchBuffer {
            data: vec![0.0; MAX_BATCH_SPRITES * SPRITE_INSTANCE_STRIDE],
            instance_count: 0,
            culled_count: 0,
        }
    }

    pub fn clear(&mut self) {
        self.instance_count = 0;
        self.culled_count = 0;
    }

    pub fn capacity(&self) -> u32 {
        MAX_BATCH_SPRITES as u32
    }

    pub fn instance_count(&self) -> u32 {
        self.instance_count as u32
    }

    pub fn culled_count(&self) -> u32 {
        self.culled_count
    }

    pub fn float_len(&self) -> u32 {
        (self.instance_count * SPRITE_INSTANCE_STRIDE) as u32
    }

    pub fn data_ptr(&self) -> u32 {
        self.data.as_ptr() as u32
    }

    /// Frustum-culls a Scratch drawable's 4x4 model matrix against the stage bounds
    /// and packs its 19 floats (`mat4` + `ghost` + `color` + `brightness`) directly
    /// into WASM linear memory.
    ///
    /// Returns:
    /// - `1` if visible and packed
    /// - `0` if culled (completely outside stage bounds or fully transparent)
    /// - `2` if the batch buffer is full (caller should flush & retry)
    #[allow(clippy::too_many_arguments)]
    pub fn push_mat4_culled(
        &mut self,
        m0: f32, m1: f32, m2: f32, m3: f32,
        m4: f32, m5: f32, m6: f32, m7: f32,
        m8: f32, m9: f32, m10: f32, m11: f32,
        m12: f32, m13: f32, m14: f32, m15: f32,
        ghost: f32,
        color: f32,
        brightness: f32,
        stage_left: f32,
        stage_right: f32,
        stage_bottom: f32,
        stage_top: f32,
    ) -> u32 {
        // Fully invisible ghost sprite -> cull immediately
        if ghost <= 0.0 {
            self.culled_count += 1;
            return 0;
        }

        // Exact tight AABB of unit quad [-0.5, +0.5]^2 under column-major 2D affine mat4:
        // center = (m12, m13), half-extents = 0.5 * (|m0| + |m4|, |m1| + |m5|).
        let hx = 0.5 * (m0.abs() + m4.abs());
        let hy = 0.5 * (m1.abs() + m5.abs());
        if (m12 + hx) < stage_left
            || (m12 - hx) > stage_right
            || (m13 + hy) < stage_bottom
            || (m13 - hy) > stage_top
        {
            self.culled_count += 1;
            return 0;
        }

        if self.instance_count >= MAX_BATCH_SPRITES {
            return 2;
        }

        let off = self.instance_count * SPRITE_INSTANCE_STRIDE;
        let dst = &mut self.data[off..off + SPRITE_INSTANCE_STRIDE];
        dst[0] = m0;
        dst[1] = m1;
        dst[2] = m2;
        dst[3] = m3;
        dst[4] = m4;
        dst[5] = m5;
        dst[6] = m6;
        dst[7] = m7;
        dst[8] = m8;
        dst[9] = m9;
        dst[10] = m10;
        dst[11] = m11;
        dst[12] = m12;
        dst[13] = m13;
        dst[14] = m14;
        dst[15] = m15;
        dst[16] = ghost;
        dst[17] = color;
        dst[18] = brightness;
        self.instance_count += 1;
        1
    }

    /// Computes a Scratch sprite's exact column-major 4x4 model matrix in Rust,
    /// performs stage frustum culling, and packs all 19 floats into linear memory.
    #[allow(clippy::too_many_arguments)]
    pub fn push_transform_culled(
        &mut self,
        x: f32,
        y: f32,
        scale_x_pct: f32,
        scale_y_pct: f32,
        direction_deg: f32,
        skin_w: f32,
        skin_h: f32,
        rot_cx: f32,
        rot_cy: f32,
        ghost: f32,
        color: f32,
        brightness: f32,
        stage_left: f32,
        stage_right: f32,
        stage_bottom: f32,
        stage_top: f32,
    ) -> u32 {
        if ghost <= 0.0 || skin_w <= 0.0 || skin_h <= 0.0 {
            self.culled_count += 1;
            return 0;
        }
        let rad = (90.0 - direction_deg).to_radians();
        let c = rad.cos();
        let s = rad.sin();
        let sx = scale_x_pct * 0.01;
        let sy = scale_y_pct * 0.01;

        // Rotation center offset in local pixels (matches Scratch Drawable._calculateTransform)
        let adj_x = (0.5 * skin_w - rot_cx) * sx;
        let adj_y = (rot_cy - 0.5 * skin_h) * sy;

        let tx = x + adj_x * c - adj_y * s;
        let ty = y + adj_x * s + adj_y * c;

        let w = skin_w * sx;
        let h = skin_h * sy;

        let m0 = c * w;
        let m1 = s * w;
        let m4 = -s * h;
        let m5 = c * h;

        self.push_mat4_culled(
            m0, m1, 0.0, 0.0,
            m4, m5, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            tx, ty, 0.0, 1.0,
            ghost, color, brightness,
            stage_left, stage_right, stage_bottom, stage_top,
        )
    }
}
