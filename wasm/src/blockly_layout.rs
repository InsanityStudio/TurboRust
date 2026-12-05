use wasm_bindgen::prelude::*;

/// Pure-Rust Scratch Block-Tree Layout Engine.
///
/// Computes accurate ScratchBlocks stack bounding boxes `(width, height, block_count)`
/// directly from block XML or compact tree opcodes — accounting for hat heights,
/// C-block mouths (`SUBSTACK`/`SUBSTACK2`), statement chains (`<next>`), and horizontal
/// reporter/input expansion (`<value>`) — without instantiating a single SVG DOM node.
#[wasm_bindgen]
pub struct BlocklyLayoutEngine {
    /// Output buffer: `[est_width, est_height, total_blocks, stmt_count]`
    out: [f32; 4],
}

#[wasm_bindgen]
impl BlocklyLayoutEngine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> BlocklyLayoutEngine {
        BlocklyLayoutEngine { out: [0.0; 4] }
    }

    pub fn out_ptr(&self) -> u32 {
        self.out.as_ptr() as u32
    }

    /// Parses a ScratchBlocks `<block>...</block>` XML fragment in a single zero-copy
    /// byte pass and writes `[est_width, est_height, total_blocks, stmt_count]` into `out`.
    pub fn estimate_xml_stack(&mut self, xml: &str) -> u32 {
        let bytes = xml.as_bytes();
        let len = bytes.len();
        let mut pos = 0usize;

        let mut total_blocks: u32 = 0;
        let mut stmt_blocks: u32 = 0;
        let mut total_h: f32 = 0.0;
        let mut max_w: f32 = 220.0;
        let mut value_depth: u32 = 0;
        let mut stmt_depth: u32 = 0;
        let mut cur_row_w: f32 = 0.0;

        while pos < len {
            // Find next '<'
            while pos < len && bytes[pos] != b'<' {
                pos += 1;
            }
            if pos >= len {
                break;
            }
            pos += 1;
            if pos >= len {
                break;
            }

            let is_close = bytes[pos] == b'/';
            if is_close {
                pos += 1;
            }

            // Read tag name
            let tag_start = pos;
            while pos < len && bytes[pos] != b' ' && bytes[pos] != b'>' && bytes[pos] != b'/' {
                pos += 1;
            }
            let tag = &bytes[tag_start..pos];

            // Find end of tag '>'
            let attr_start = pos;
            while pos < len && bytes[pos] != b'>' {
                pos += 1;
            }
            let self_closing = pos > attr_start && bytes[pos - 1] == b'/';
            let attrs = &bytes[attr_start..pos];
            if pos < len {
                pos += 1;
            }

            if !is_close {
                if tag == b"value" {
                    value_depth += 1;
                    if value_depth == 1 {
                        cur_row_w += 68.0;
                    } else {
                        cur_row_w += 42.0;
                    }
                    let w_with_indent = cur_row_w + (stmt_depth as f32) * 16.0;
                    if w_with_indent > max_w {
                        max_w = w_with_indent;
                    }
                    if self_closing {
                        value_depth = value_depth.saturating_sub(1);
                    }
                } else if tag == b"statement" {
                    stmt_depth += 1;
                    // Bottom bar of C-mouth / else arm
                    total_h += 28.0;
                    if self_closing {
                        stmt_depth = stmt_depth.saturating_sub(1);
                    }
                } else if tag == b"block" {
                    total_blocks += 1;
                    if value_depth == 0 {
                        stmt_blocks += 1;
                        cur_row_w = 190.0;
                        // Inspect `type="..."` for hat blocks
                        let is_hat = attrs_contains_hat(attrs);
                        let is_proc = attrs_contains(attrs, b"procedures_definition");
                        if is_proc {
                            total_h += 76.0;
                            cur_row_w = 320.0;
                        } else if is_hat {
                            total_h += 62.0;
                            cur_row_w = 240.0;
                        } else {
                            total_h += 48.0;
                        }
                        let w_with_indent = cur_row_w + (stmt_depth as f32) * 16.0;
                        if w_with_indent > max_w {
                            max_w = w_with_indent;
                        }
                    } else {
                        // Nested reporter block inside <value> widens horizontally
                        cur_row_w += 64.0;
                        let w_with_indent = cur_row_w + (stmt_depth as f32) * 16.0;
                        if w_with_indent > max_w {
                            max_w = w_with_indent;
                        }
                    }
                }
            } else if tag == b"value" {
                value_depth = value_depth.saturating_sub(1);
            } else if tag == b"statement" {
                stmt_depth = stmt_depth.saturating_sub(1);
            }
        }

        let final_w = max_w.clamp(180.0, 2600.0);
        let final_h = total_h.max(48.0);
        self.out[0] = final_w;
        self.out[1] = final_h;
        self.out[2] = total_blocks as f32;
        self.out[3] = stmt_blocks as f32;
        total_blocks
    }

    /// Computes exact stack layout from compact tree opcodes emitted by a fast DOM walk
    /// (zero XML string serialization!).
    ///
    /// Opcode stream:
    /// - `1`: statement block (normal 48px)
    /// - `2`: hat block (62px)
    /// - `3`: procedure definition hat (76px, 320px base width)
    /// - `4`: enter `<statement>` C-mouth (adds 28px bottom bar + 16px indent)
    /// - `5`: exit `<statement>` C-mouth
    /// - `6`: enter `<value>` input (widens current row horizontally)
    /// - `7`: exit `<value>` input
    /// - `8`: reporter block inside `<value>`
    pub fn compute_tree_layout(&mut self, ops: &[u8]) -> u32 {
        let mut total_blocks: u32 = 0;
        let mut stmt_blocks: u32 = 0;
        let mut total_h: f32 = 0.0;
        let mut max_w: f32 = 200.0;
        let mut value_depth: u32 = 0;
        let mut stmt_depth: u32 = 0;
        let mut cur_row_w: f32 = 180.0;

        for &op in ops {
            match op {
                1 => {
                    total_blocks += 1;
                    if value_depth == 0 {
                        stmt_blocks += 1;
                        total_h += 48.0;
                        cur_row_w = 190.0;
                        let w = cur_row_w + (stmt_depth as f32) * 16.0;
                        if w > max_w { max_w = w; }
                    }
                }
                2 => {
                    total_blocks += 1;
                    if value_depth == 0 {
                        stmt_blocks += 1;
                        total_h += 62.0;
                        cur_row_w = 240.0;
                        let w = cur_row_w + (stmt_depth as f32) * 16.0;
                        if w > max_w { max_w = w; }
                    }
                }
                3 => {
                    total_blocks += 1;
                    if value_depth == 0 {
                        stmt_blocks += 1;
                        total_h += 76.0;
                        cur_row_w = 320.0;
                        let w = cur_row_w + (stmt_depth as f32) * 16.0;
                        if w > max_w { max_w = w; }
                    }
                }
                4 => {
                    stmt_depth += 1;
                    total_h += 28.0;
                }
                5 => {
                    stmt_depth = stmt_depth.saturating_sub(1);
                }
                6 => {
                    value_depth += 1;
                    cur_row_w += if value_depth == 1 { 64.0 } else { 40.0 };
                    let w = cur_row_w + (stmt_depth as f32) * 16.0;
                    if w > max_w { max_w = w; }
                }
                7 => {
                    value_depth = value_depth.saturating_sub(1);
                }
                8 => {
                    total_blocks += 1;
                    cur_row_w += 58.0;
                    let w = cur_row_w + (stmt_depth as f32) * 16.0;
                    if w > max_w { max_w = w; }
                }
                _ => {}
            }
        }

        self.out[0] = max_w.clamp(180.0, 2600.0);
        self.out[1] = total_h.max(48.0);
        self.out[2] = total_blocks as f32;
        self.out[3] = stmt_blocks as f32;
        total_blocks
    }
}

#[inline]
fn attrs_contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[inline]
fn attrs_contains_hat(attrs: &[u8]) -> bool {
    attrs_contains(attrs, b"type=\"event_")
        || attrs_contains(attrs, b"control_start_as_clone")
        || attrs_contains(attrs, b"procedures_definition")
}
