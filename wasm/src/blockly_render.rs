use wasm_bindgen::prelude::*;

/// Pure-Rust Scratch Block Structural Geometry Packer for unmounted lazy stacks.
///
/// Converts a stack's compact block-tree opcode stream into exact Scratch-shaped
/// visual primitives in contiguous WASM linear memory (`f32` quad stream) so that
/// dragging rapidly across unmounted stacks in 20,000-block sprites renders real
/// Scratch hats, statement bars, C-mouth spines/caps, and reporter pills at 120 FPS
/// on GPU Canvas2D with ZERO `domToBlock()` or SVG DOM creation mid-drag!
///
/// Primitive record layout (6 f32s = 24 bytes per primitive):
/// `[local_x, local_y, width, height, f32::from_bits(color_rgba), f32::from_bits(kind)]`
/// where `kind`:
/// - `0` = normal statement block (rounded rect + notch)
/// - `1` = hat block (curved top cap)
/// - `2` = C-mouth left spine bar
/// - `3` = C-mouth bottom cap
/// - `4` = inline reporter pill (oval/hex capsule)
#[wasm_bindgen]
pub struct BlocklyRenderPacker {
    /// All packed primitives across all registered stacks: 6 f32s per primitive
    prims: Vec<f32>,
    /// Per-slot `(start_prim_idx, prim_count)` range into `prims`
    slot_start: Vec<u32>,
    slot_count: Vec<u32>,
    /// Output screen-space draw list for the current frame (6 f32s per visible primitive):
    /// `[sx, sy, sw, sh, f32::from_bits(color_rgba), f32::from_bits(kind)]`
    frame_out: Vec<f32>,
}

const PRIM_STRIDE: usize = 6;
const MAX_PRIMS_PER_STACK: usize = 256;

#[derive(Clone, Copy)]
struct CMouthOpen {
    indent_x: f32,
    start_y: f32,
    color: u32,
}

#[wasm_bindgen]
impl BlocklyRenderPacker {
    #[wasm_bindgen(constructor)]
    pub fn new() -> BlocklyRenderPacker {
        BlocklyRenderPacker {
            prims: Vec::with_capacity(4096 * PRIM_STRIDE),
            slot_start: Vec::with_capacity(256),
            slot_count: Vec::with_capacity(256),
            frame_out: Vec::with_capacity(1024 * PRIM_STRIDE),
        }
    }

    pub fn clear(&mut self) {
        self.prims.clear();
        self.slot_start.clear();
        self.slot_count.clear();
        self.frame_out.clear();
    }

    pub fn frame_out_ptr(&self) -> u32 {
        self.frame_out.as_ptr() as u32
    }

    /// Compiles a stack's compact opcode + color stream into local Scratch-block
    /// primitives stored for `slot`.
    ///
    /// Stream format (pairs of bytes `[op, cat_id]`):
    /// - `op = 1`: statement block (`48px` height)
    /// - `op = 2`: hat block (`62px` height)
    /// - `op = 3`: procedure definition hat (`76px` height)
    /// - `op = 4`: enter `<statement>` C-mouth
    /// - `op = 5`: exit `<statement>` C-mouth
    /// - `op = 6`: enter `<value>` input slot
    /// - `op = 7`: exit `<value>` input slot
    /// - `op = 8`: inline reporter block inside `<value>`
    ///
    /// Returns the number of primitives packed for `slot`.
    pub fn pack_stack_ops(&mut self, slot: u32, ops_and_cats: &[u8]) -> u32 {
        let s = slot as usize;
        if s >= self.slot_start.len() {
            let new_len = s + 1;
            self.slot_start.resize(new_len, 0);
            self.slot_count.resize(new_len, 0);
        }

        let start_prim = (self.prims.len() / PRIM_STRIDE) as u32;
        let mut count: usize = 0;

        let mut cursor_y: f32 = 0.0;
        let mut stmt_depth: u32 = 0;
        let mut value_depth: u32 = 0;
        let mut cur_block_x: f32 = 0.0;
        let mut cur_block_y: f32 = 0.0;
        let mut cur_pill_x: f32 = 72.0;
        let mut cur_block_color: u32 = 0xFF19ABFF;
        let mut c_stack: Vec<CMouthOpen> = Vec::with_capacity(16);

        let mut push_prim = |prims: &mut Vec<f32>, x: f32, y: f32, w: f32, h: f32, col: u32, kind: u32| {
            if count >= MAX_PRIMS_PER_STACK {
                return;
            }
            prims.push(x);
            prims.push(y);
            prims.push(w);
            prims.push(h);
            prims.push(f32::from_bits(col));
            prims.push(f32::from_bits(kind));
            count += 1;
        };

        let mut i = 0usize;
        while i + 1 < ops_and_cats.len() {
            let op = ops_and_cats[i];
            let cat = ops_and_cats[i + 1];
            i += 2;
            let color = category_color(cat);

            match op {
                1 => {
                    if value_depth == 0 {
                        let indent = (stmt_depth as f32) * 16.0;
                        cur_block_x = indent;
                        cur_block_y = cursor_y;
                        cur_pill_x = indent + 68.0;
                        cur_block_color = color;
                        push_prim(&mut self.prims, indent, cursor_y, 200.0, 44.0, color, 0);
                        cursor_y += 48.0;
                    }
                }
                2 => {
                    if value_depth == 0 {
                        cur_block_x = 0.0;
                        cur_block_y = cursor_y;
                        cur_pill_x = 84.0;
                        cur_block_color = color;
                        push_prim(&mut self.prims, 0.0, cursor_y, 224.0, 58.0, color, 1);
                        cursor_y += 62.0;
                    }
                }
                3 => {
                    if value_depth == 0 {
                        cur_block_x = 0.0;
                        cur_block_y = cursor_y;
                        cur_pill_x = 96.0;
                        cur_block_color = color;
                        push_prim(&mut self.prims, 0.0, cursor_y, 290.0, 72.0, color, 1);
                        cursor_y += 76.0;
                    }
                }
                4 => {
                    let indent = (stmt_depth as f32) * 16.0;
                    c_stack.push(CMouthOpen {
                        indent_x: indent,
                        start_y: cursor_y - 4.0,
                        color: cur_block_color,
                    });
                    stmt_depth += 1;
                }
                5 => {
                    stmt_depth = stmt_depth.saturating_sub(1);
                    if let Some(open) = c_stack.pop() {
                        let spine_h = (cursor_y - open.start_y).max(20.0);
                        // Left vertical spine of C-mouth
                        push_prim(&mut self.prims, open.indent_x, open.start_y, 16.0, spine_h, open.color, 2);
                        // Bottom cap of C-mouth
                        push_prim(&mut self.prims, open.indent_x, cursor_y, 148.0, 24.0, open.color, 3);
                        cursor_y += 28.0;
                    }
                }
                6 => {
                    value_depth += 1;
                }
                7 => {
                    value_depth = value_depth.saturating_sub(1);
                }
                8 => {
                    // Inline reporter pill inside the current statement row
                    if value_depth == 1 {
                        let pw = 76.0;
                        push_prim(&mut self.prims, cur_pill_x, cur_block_y + 8.0, pw, 28.0, color, 4);
                        cur_pill_x += pw + 8.0;
                        // Stretch the parent statement bar width if pills extend past it
                        let needed_w = (cur_pill_x - cur_block_x) + 18.0;
                        let total_len = self.prims.len();
                        // Walk back a few prims to widen parent row bar
                        let mut back = 1usize;
                        while back <= 8 && total_len >= back * PRIM_STRIDE {
                            let base = total_len - back * PRIM_STRIDE;
                            let k = self.prims[base + 5].to_bits();
                            if k == 0 || k == 1 {
                                if needed_w > self.prims[base + 2] {
                                    self.prims[base + 2] = needed_w.min(1800.0);
                                }
                                break;
                            }
                            back += 1;
                        }
                    }
                }
                _ => {}
            }
        }

        // Close any unclosed C-mouths defensively
        while let Some(open) = c_stack.pop() {
            let spine_h = (cursor_y - open.start_y).max(20.0);
            push_prim(&mut self.prims, open.indent_x, open.start_y, 16.0, spine_h, open.color, 2);
            push_prim(&mut self.prims, open.indent_x, cursor_y, 148.0, 24.0, open.color, 3);
            cursor_y += 28.0;
        }

        self.slot_start[s] = start_prim;
        self.slot_count[s] = count as u32;
        count as u32
    }

    /// Emits screen-space visible primitives for a list of unmounted lazy stack slots
    /// currently inside the viewport (`slot_ids`, `slot_xs`, `slot_ys`).
    ///
    /// Returns number of primitives written to `frame_out` (6 f32s each).
    pub fn emit_visible_lazy_prims(
        &mut self,
        slot_ids: &[u32],
        slot_xs: &[f32],
        slot_ys: &[f32],
        canvas_x: f32,
        canvas_y: f32,
        scale: f32,
        view_w: f32,
        view_h: f32,
    ) -> u32 {
        self.frame_out.clear();
        let n = slot_ids.len().min(slot_xs.len()).min(slot_ys.len());
        let mut emitted: u32 = 0;

        for idx in 0..n {
            let slot = slot_ids[idx] as usize;
            if slot >= self.slot_start.len() {
                continue;
            }
            let start = self.slot_start[slot] as usize;
            let cnt = self.slot_count[slot] as usize;
            if cnt == 0 {
                continue;
            }
            let ox = canvas_x + slot_xs[idx] * scale;
            let oy = canvas_y + slot_ys[idx] * scale;

            for p in 0..cnt {
                let base = (start + p) * PRIM_STRIDE;
                let sx = ox + self.prims[base] * scale;
                let sy = oy + self.prims[base + 1] * scale;
                let sw = self.prims[base + 2] * scale;
                let sh = self.prims[base + 3] * scale;
                if sx + sw < 0.0 || sy + sh < 0.0 || sx > view_w || sy > view_h {
                    continue;
                }
                self.frame_out.push(sx);
                self.frame_out.push(sy);
                self.frame_out.push(sw);
                self.frame_out.push(sh);
                self.frame_out.push(self.prims[base + 4]);
                self.frame_out.push(self.prims[base + 5]);
                emitted += 1;
            }
        }
        emitted
    }
}

/// Packed 0xAABBGGRR Scratch 3.0 block category palette
#[inline]
fn category_color(cat: u8) -> u32 {
    match cat {
        1 => 0xFFFF974C, // Motion   #4C97FF
        2 => 0xFFFF6699, // Looks    #9966FF
        3 => 0xFFCF63CF, // Sound    #CF63CF
        4 => 0xFF00BFFF, // Events   #FFBF00
        5 => 0xFF19ABFF, // Control  #FFAB19
        6 => 0xFFD6B15C, // Sensing  #5CB1D6
        7 => 0xFF59BF59, // Operator #59C059
        8 => 0xFF1A8CFF, // Data/Var #FF8C1A
        9 => 0xFF8066FF, // MyBlocks #FF6680
        10 => 0xFF8CBE0F, // Pen     #0FBD8C
        11 => 0xFF1A66FF, // Lists   #FF661A
        _ => 0xFFFF4C70, // TurboRust #704CFF
    }
}
