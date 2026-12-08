use wasm_bindgen::prelude::*;

/// Fast non-recursive scanline flood fill on an RGBA8 pixel buffer.
///
/// Modifies `rgba` in place and returns `true` if at least one pixel changed.
/// Uses an exact 32-bit word fast-path when `tolerance == 0`, and a visited
/// bitset when `tolerance > 0` so tolerant fills can never infinite-loop.
#[wasm_bindgen]
pub fn paint_flood_fill_rgba(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    start_x: i32,
    start_y: i32,
    fill_r: u8,
    fill_g: u8,
    fill_b: u8,
    fill_a: u8,
    tolerance: u8,
) -> bool {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || start_x < 0 || start_y < 0 {
        return false;
    }
    let sx = start_x as usize;
    let sy = start_y as usize;
    if sx >= w || sy >= h {
        return false;
    }
    let pixel_count = match w.checked_mul(h) {
        Some(n) => n,
        None => return false,
    };
    let required_bytes = match pixel_count.checked_mul(4) {
        Some(n) => n,
        None => return false,
    };
    if rgba.len() < required_bytes {
        return false;
    }

    let seed_off = (sy * w + sx) * 4;
    let sr = rgba[seed_off];
    let sg = rgba[seed_off + 1];
    let sb = rgba[seed_off + 2];
    let sa = rgba[seed_off + 3];

    if tolerance == 0 && sr == fill_r && sg == fill_g && sb == fill_b && sa == fill_a {
        return false;
    }

    let fill_pixel = [fill_r, fill_g, fill_b, fill_a];
    let seed_pixel = [sr, sg, sb, sa];
    let tol = tolerance;

    let mut visited = vec![0u8; (pixel_count + 7) >> 3];
    let mut stack: Vec<(usize, usize)> = Vec::with_capacity(256);
    stack.push((sx, sy));

    let mut changed = false;

    #[inline(always)]
    fn is_visited(visited: &[u8], idx: usize) -> bool {
        (visited[idx >> 3] & (1u8 << (idx & 7))) != 0
    }

    #[inline(always)]
    fn mark_visited(visited: &mut [u8], idx: usize) {
        visited[idx >> 3] |= 1u8 << (idx & 7);
    }

    #[inline(always)]
    fn matches_seed(rgba: &[u8], idx: usize, seed: [u8; 4], tol: u8) -> bool {
        let off = idx * 4;
        if tol == 0 {
            rgba[off] == seed[0]
                && rgba[off + 1] == seed[1]
                && rgba[off + 2] == seed[2]
                && rgba[off + 3] == seed[3]
        } else {
            rgba[off].abs_diff(seed[0]) <= tol
                && rgba[off + 1].abs_diff(seed[1]) <= tol
                && rgba[off + 2].abs_diff(seed[2]) <= tol
                && rgba[off + 3].abs_diff(seed[3]) <= tol
        }
    }

    while let Some((x, y)) = stack.pop() {
        let row_start = y * w;
        let idx = row_start + x;
        if is_visited(&visited, idx) || !matches_seed(rgba, idx, seed_pixel, tol) {
            continue;
        }

        // Expand left along scanline.
        let mut left = x;
        while left > 0 {
            let l_idx = row_start + left - 1;
            if is_visited(&visited, l_idx) || !matches_seed(rgba, l_idx, seed_pixel, tol) {
                break;
            }
            left -= 1;
        }

        // Expand right along scanline.
        let mut right = x;
        while right + 1 < w {
            let r_idx = row_start + right + 1;
            if is_visited(&visited, r_idx) || !matches_seed(rgba, r_idx, seed_pixel, tol) {
                break;
            }
            right += 1;
        }

        // Paint scanline [left..=right] and enqueue contiguous spans above/below.
        let mut span_above = false;
        let mut span_below = false;
        for cx in left..=right {
            let c_idx = row_start + cx;
            mark_visited(&mut visited, c_idx);
            let off = c_idx * 4;
            if rgba[off] != fill_pixel[0]
                || rgba[off + 1] != fill_pixel[1]
                || rgba[off + 2] != fill_pixel[2]
                || rgba[off + 3] != fill_pixel[3]
            {
                rgba[off] = fill_pixel[0];
                rgba[off + 1] = fill_pixel[1];
                rgba[off + 2] = fill_pixel[2];
                rgba[off + 3] = fill_pixel[3];
                changed = true;
            }

            if y > 0 {
                let up_idx = (y - 1) * w + cx;
                let up_match =
                    !is_visited(&visited, up_idx) && matches_seed(rgba, up_idx, seed_pixel, tol);
                if up_match && !span_above {
                    stack.push((cx, y - 1));
                    span_above = true;
                } else if !up_match {
                    span_above = false;
                }
            }

            if y + 1 < h {
                let dn_idx = (y + 1) * w + cx;
                let dn_match =
                    !is_visited(&visited, dn_idx) && matches_seed(rgba, dn_idx, seed_pixel, tol);
                if dn_match && !span_below {
                    stack.push((cx, y + 1));
                    span_below = true;
                } else if !dn_match {
                    span_below = false;
                }
            }
        }
    }

    changed
}

/// Find the tight bounding box `[min_x, min_y, max_x, max_y]` (inclusive) of all pixels
/// with `alpha > alpha_threshold`. Returns an empty `Vec` if no pixel matches.
#[wasm_bindgen]
pub fn paint_find_tight_bounds_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    alpha_threshold: u8,
) -> Vec<i32> {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let required = match w.checked_mul(h).and_then(|n| n.checked_mul(4)) {
        Some(n) => n,
        None => return Vec::new(),
    };
    if rgba.len() < required {
        return Vec::new();
    }

    let mut min_x = w;
    let mut min_y = h;
    let mut max_x: usize = 0;
    let mut max_y: usize = 0;
    let mut found = false;

    for y in 0..h {
        let row_off = y * w * 4;
        let row = &rgba[row_off..row_off + w * 4];
        for x in 0..w {
            let a = row[x * 4 + 3];
            if a > alpha_threshold {
                if !found {
                    found = true;
                    min_x = x;
                    max_x = x;
                    min_y = y;
                    max_y = y;
                } else {
                    if x < min_x {
                        min_x = x;
                    }
                    if x > max_x {
                        max_x = x;
                    }
                    max_y = y;
                }
            }
        }
    }

    if !found {
        Vec::new()
    } else {
        vec![min_x as i32, min_y as i32, max_x as i32, max_y as i32]
    }
}

/// Stamp a circular brush or eraser along segment `(x0, y0) -> (x1, y1)` directly onto `rgba`.
/// Returns the inclusive dirty rectangle `[min_x, min_y, max_x, max_y]`, or empty if out of bounds.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn paint_stamp_brush_rgba(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    radius: f32,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
    erase: bool,
) -> Vec<i32> {
    let w = width as i32;
    let h = height as i32;
    if w <= 0 || h <= 0 {
        return Vec::new();
    }
    let required = match (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
    {
        Some(n) => n,
        None => return Vec::new(),
    };
    if rgba.len() < required {
        return Vec::new();
    }

    let rad = radius.max(0.5);
    let rad_sq = rad * rad;
    let rad_i = rad.ceil() as i32;

    let dx = x1 - x0;
    let dy = y1 - y0;
    let dist = (dx * dx + dy * dy).sqrt();
    let step = (rad * 0.25).clamp(0.5, 4.0);
    let steps = (dist / step).ceil().max(1.0) as i32;

    let mut dirty_min_x = w;
    let mut dirty_min_y = h;
    let mut dirty_max_x = -1i32;
    let mut dirty_max_y = -1i32;

    let src_a = (a as u32) as f32 / 255.0;
    let inv_a = 1.0 - src_a;
    let w_usize = width as usize;

    for s in 0..=steps {
        let t = if steps == 0 { 0.0 } else { s as f32 / steps as f32 };
        let cx = x0 + dx * t;
        let cy = y0 + dy * t;
        let min_x = ((cx.floor() as i32) - rad_i).max(0);
        let max_x = ((cx.ceil() as i32) + rad_i).min(w - 1);
        let min_y = ((cy.floor() as i32) - rad_i).max(0);
        let max_y = ((cy.ceil() as i32) + rad_i).min(h - 1);

        if min_x > max_x || min_y > max_y {
            continue;
        }

        if min_x < dirty_min_x {
            dirty_min_x = min_x;
        }
        if min_y < dirty_min_y {
            dirty_min_y = min_y;
        }
        if max_x > dirty_max_x {
            dirty_max_x = max_x;
        }
        if max_y > dirty_max_y {
            dirty_max_y = max_y;
        }

        for py in min_y..=max_y {
            let fy = py as f32 + 0.5 - cy;
            let fy2 = fy * fy;
            let row_base = (py as usize) * w_usize;
            for px in min_x..=max_x {
                let fx = px as f32 + 0.5 - cx;
                if fx * fx + fy2 <= rad_sq {
                    let off = (row_base + px as usize) * 4;
                    if erase {
                        rgba[off] = 0;
                        rgba[off + 1] = 0;
                        rgba[off + 2] = 0;
                        rgba[off + 3] = 0;
                    } else if a == 255 {
                        rgba[off] = r;
                        rgba[off + 1] = g;
                        rgba[off + 2] = b;
                        rgba[off + 3] = 255;
                    } else if a > 0 {
                        let dst_a = rgba[off + 3] as f32 / 255.0;
                        let out_a = src_a + dst_a * inv_a;
                        if out_a > 0.0 {
                            let inv_out = 1.0 / out_a;
                            rgba[off] =
                                ((r as f32 * src_a + rgba[off] as f32 * dst_a * inv_a) * inv_out)
                                    .round()
                                    .clamp(0.0, 255.0) as u8;
                            rgba[off + 1] = ((g as f32 * src_a
                                + rgba[off + 1] as f32 * dst_a * inv_a)
                                * inv_out)
                                .round()
                                .clamp(0.0, 255.0) as u8;
                            rgba[off + 2] = ((b as f32 * src_a
                                + rgba[off + 2] as f32 * dst_a * inv_a)
                                * inv_out)
                                .round()
                                .clamp(0.0, 255.0) as u8;
                            rgba[off + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                        }
                    }
                }
            }
        }
    }

    if dirty_max_x < dirty_min_x || dirty_max_y < dirty_min_y {
        Vec::new()
    } else {
        vec![dirty_min_x, dirty_min_y, dirty_max_x, dirty_max_y]
    }
}

/// Compare two RGBA8 frames of the same dimensions and return the inclusive dirty bounding
/// rectangle `[min_x, min_y, max_x, max_y]`. Returns an empty `Vec` if identical.
#[wasm_bindgen]
pub fn paint_diff_dirty_rect_rgba(prev: &[u8], curr: &[u8], width: u32, height: u32) -> Vec<i32> {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 {
        return Vec::new();
    }
    let required = match w.checked_mul(h).and_then(|n| n.checked_mul(4)) {
        Some(n) => n,
        None => return Vec::new(),
    };
    if prev.len() < required || curr.len() < required {
        return Vec::new();
    }

    let mut min_x = w;
    let mut min_y = h;
    let mut max_x: usize = 0;
    let mut max_y: usize = 0;
    let mut found = false;

    for y in 0..h {
        let row_start = y * w * 4;
        let row_end = row_start + w * 4;
        let prev_row = &prev[row_start..row_end];
        let curr_row = &curr[row_start..row_end];
        // Fast slice equality skip for unchanged scanlines.
        if prev_row == curr_row {
            continue;
        }
        for x in 0..w {
            let off = x * 4;
            if prev_row[off..off + 4] != curr_row[off..off + 4] {
                if !found {
                    found = true;
                    min_x = x;
                    max_x = x;
                    min_y = y;
                    max_y = y;
                } else {
                    if x < min_x {
                        min_x = x;
                    }
                    if x > max_x {
                        max_x = x;
                    }
                    max_y = y;
                }
            }
        }
    }

    if !found {
        Vec::new()
    } else {
        vec![min_x as i32, min_y as i32, max_x as i32, max_y as i32]
    }
}

/// Iterative Ramer-Douglas-Peucker polyline simplification on flat `[x0, y0, x1, y1, ...]` points.
/// Returns a simplified flat coordinate list preserving the start and end points.
#[wasm_bindgen]
pub fn paint_simplify_polyline(points: &[f64], tolerance: f64) -> Vec<f64> {
    let n = points.len() / 2;
    if n <= 2 || tolerance <= 0.0 || !tolerance.is_finite() {
        return points[..n * 2].to_vec();
    }

    let tol_sq = tolerance * tolerance;
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;

    let mut stack: Vec<(usize, usize)> = Vec::with_capacity(64);
    stack.push((0, n - 1));

    while let Some((first, last)) = stack.pop() {
        if last <= first + 1 {
            continue;
        }
        let ax = points[first * 2];
        let ay = points[first * 2 + 1];
        let bx = points[last * 2];
        let by = points[last * 2 + 1];
        let dx = bx - ax;
        let dy = by - ay;
        let seg_len_sq = dx * dx + dy * dy;

        let mut max_dist_sq = -1.0_f64;
        let mut max_idx = first;

        for i in (first + 1)..last {
            let px = points[i * 2];
            let py = points[i * 2 + 1];
            let dist_sq = if seg_len_sq <= 1e-18 {
                let ex = px - ax;
                let ey = py - ay;
                ex * ex + ey * ey
            } else {
                let t = (((px - ax) * dx + (py - ay) * dy) / seg_len_sq).clamp(0.0, 1.0);
                let proj_x = ax + t * dx;
                let proj_y = ay + t * dy;
                let ex = px - proj_x;
                let ey = py - proj_y;
                ex * ex + ey * ey
            };
            if dist_sq > max_dist_sq {
                max_dist_sq = dist_sq;
                max_idx = i;
            }
        }

        if max_dist_sq > tol_sq {
            keep[max_idx] = true;
            stack.push((first, max_idx));
            stack.push((max_idx, last));
        }
    }

    let mut out = Vec::with_capacity(n * 2);
    for (i, &k) in keep.iter().enumerate() {
        if k {
            out.push(points[i * 2]);
            out.push(points[i * 2 + 1]);
        }
    }
    out
}

/// Single-pass SVG preprocessing for `scratch-paint`:
/// 1. Strips `svg:` namespace prefixes from open/close tags (`<\s*svg:` -> `<`, `</\s*svg:` -> `</`).
/// 2. Ensures the root `<svg ...>` tag declares `xmlns="http://www.w3.org/2000/svg"`.
#[wasm_bindgen]
pub fn paint_preprocess_svg(svg: &str) -> String {
    let bytes = svg.as_bytes();
    let len = bytes.len();

    // Fast scan to check if any `svg:` prefix exists at all.
    let has_svg_prefix = svg.contains("svg:");

    let mut cleaned = if !has_svg_prefix {
        String::new()
    } else {
        let mut out = String::with_capacity(len + 36);
        let mut i = 0;
        let mut copy_start = 0;
        while i < len {
            if bytes[i] == b'<' {
                let mut j = i + 1;
                let is_close = j < len && bytes[j] == b'/';
                if is_close {
                    j += 1;
                }
                while j < len && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j + 4 <= len && &bytes[j..j + 4] == b"svg:" {
                    out.push_str(&svg[copy_start..i]);
                    if is_close {
                        out.push_str("</");
                    } else {
                        out.push('<');
                    }
                    i = j + 4;
                    copy_start = i;
                    continue;
                }
            }
            i += 1;
        }
        out.push_str(&svg[copy_start..]);
        out
    };

    let src: &str = if has_svg_prefix { &cleaned } else { svg };

    // Ensure root `<svg ` has `xmlns=`.
    if let Some(tag_start) = src.find("<svg ") {
        if let Some(rel_end) = src[tag_start..].find('>') {
            let tag = &src[tag_start..tag_start + rel_end + 1];
            if !tag.contains("xmlns=") {
                const NS: &str = "xmlns=\"http://www.w3.org/2000/svg\" ";
                let mut with_ns = String::with_capacity(src.len() + NS.len());
                with_ns.push_str(&src[..tag_start + 5]);
                with_ns.push_str(NS);
                with_ns.push_str(&src[tag_start + 5..]);
                return with_ns;
            }
        }
    }

    if has_svg_prefix {
        std::mem::take(&mut cleaned)
    } else {
        svg.to_owned()
    }
}

/// Extract `[min_x, min_y, width, height]` from the root `<svg ...>` tag's `viewBox` attribute
/// in a single linear scan (no DOMParser, no regex allocations). Returns empty `Vec` if absent.
#[wasm_bindgen]
pub fn paint_extract_svg_viewbox(svg: &str) -> Vec<f64> {
    let bytes = svg.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    // Locate `<svg` (case-insensitive) followed by whitespace or `>`.
    let mut tag_start = None;
    while i + 4 <= len {
        if bytes[i] == b'<'
            && bytes[i + 1].eq_ignore_ascii_case(&b's')
            && bytes[i + 2].eq_ignore_ascii_case(&b'v')
            && bytes[i + 3].eq_ignore_ascii_case(&b'g')
            && (i + 4 == len || bytes[i + 4].is_ascii_whitespace() || bytes[i + 4] == b'>')
        {
            tag_start = Some(i);
            break;
        }
        i += 1;
    }
    let start = match tag_start {
        Some(s) => s + 4,
        None => return Vec::new(),
    };

    // Find the closing `>` of the opening `<svg ...>` tag.
    let mut end = start;
    while end < len && bytes[end] != b'>' {
        end += 1;
    }
    let tag = &svg[start..end];
    let tag_bytes = tag.as_bytes();
    let tlen = tag_bytes.len();

    // Search for `viewBox` (case-insensitive) at an attribute boundary.
    let mut p = 0;
    while p + 7 <= tlen {
        let prev_ok = p == 0 || tag_bytes[p - 1].is_ascii_whitespace();
        if prev_ok && tag_bytes[p..p + 7].eq_ignore_ascii_case(b"viewbox") {
            let mut q = p + 7;
            while q < tlen && tag_bytes[q].is_ascii_whitespace() {
                q += 1;
            }
            if q < tlen && tag_bytes[q] == b'=' {
                q += 1;
                while q < tlen && tag_bytes[q].is_ascii_whitespace() {
                    q += 1;
                }
                if q < tlen && (tag_bytes[q] == b'"' || tag_bytes[q] == b'\'') {
                    let quote = tag_bytes[q];
                    q += 1;
                    let val_start = q;
                    while q < tlen && tag_bytes[q] != quote {
                        q += 1;
                    }
                    let val = &tag[val_start..q];
                    let nums: Vec<f64> = val
                        .split(|c: char| c.is_ascii_whitespace() || c == ',')
                        .filter(|s| !s.is_empty())
                        .filter_map(|s| s.parse::<f64>().ok())
                        .collect();
                    if nums.len() >= 4 {
                        return nums;
                    }
                }
            }
        }
        p += 1;
    }

    Vec::new()
}

/// Fast 64-bit FNV-1a + SplitMix64 hash of an arbitrary string (e.g. SVG source),
/// formatted as `<16-hex>:<byte_len>` for O(1) cache-key lookups.
#[wasm_bindgen]
pub fn paint_hash_str_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in s.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    // SplitMix64 finalizer for strong avalanche.
    h = (h ^ (h >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    h = (h ^ (h >> 27)).wrapping_mul(0x94d049bb133111eb);
    h ^= h >> 31;
    format!("{:016x}:{}", h, s.len())
}

/// Cache-friendly AABB spatial index for fast vector costume hit-testing and marquee selection.
#[wasm_bindgen]
pub struct PaintSpatialIndex {
    ids: Vec<u32>,
    /// Flat `[min_x, min_y, max_x, max_y]` per item in draw order.
    bounds: Vec<f32>,
}

#[wasm_bindgen]
impl PaintSpatialIndex {
    #[wasm_bindgen(constructor)]
    pub fn new() -> PaintSpatialIndex {
        PaintSpatialIndex {
            ids: Vec::new(),
            bounds: Vec::new(),
        }
    }

    pub fn clear(&mut self) {
        self.ids.clear();
        self.bounds.clear();
    }

    pub fn len(&self) -> usize {
        self.ids.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }

    /// Replace all indexed items in bulk. `bounds` must have length `ids.len() * 4`.
    pub fn set_items(&mut self, ids: &[u32], bounds: &[f32]) {
        let count = ids.len().min(bounds.len() / 4);
        self.ids.clear();
        self.bounds.clear();
        self.ids.extend_from_slice(&ids[..count]);
        self.bounds.extend_from_slice(&bounds[..count * 4]);
    }

    /// Insert or update a single vector item's AABB.
    pub fn upsert(&mut self, id: u32, min_x: f32, min_y: f32, max_x: f32, max_y: f32) {
        if let Some(pos) = self.ids.iter().position(|&x| x == id) {
            let off = pos * 4;
            self.bounds[off] = min_x;
            self.bounds[off + 1] = min_y;
            self.bounds[off + 2] = max_x;
            self.bounds[off + 3] = max_y;
        } else {
            self.ids.push(id);
            self.bounds.extend_from_slice(&[min_x, min_y, max_x, max_y]);
        }
    }

    /// Return all item IDs whose expanded AABB contains `(x, y)` in reverse draw order (topmost first).
    pub fn hit_test_point(&self, x: f32, y: f32, tolerance: f32) -> Vec<u32> {
        let tol = tolerance.max(0.0);
        let mut hits = Vec::new();
        for i in (0..self.ids.len()).rev() {
            let off = i * 4;
            if x >= self.bounds[off] - tol
                && x <= self.bounds[off + 2] + tol
                && y >= self.bounds[off + 1] - tol
                && y <= self.bounds[off + 3] + tol
            {
                hits.push(self.ids[i]);
            }
        }
        hits
    }

    /// Return all item IDs whose AABB intersects the selection rectangle `[min_x, min_y, max_x, max_y]`.
    pub fn query_rect(&self, min_x: f32, min_y: f32, max_x: f32, max_y: f32) -> Vec<u32> {
        let rx0 = min_x.min(max_x);
        let rx1 = min_x.max(max_x);
        let ry0 = min_y.min(max_y);
        let ry1 = min_y.max(max_y);
        let mut hits = Vec::new();
        for i in 0..self.ids.len() {
            let off = i * 4;
            if self.bounds[off + 2] >= rx0
                && self.bounds[off] <= rx1
                && self.bounds[off + 3] >= ry0
                && self.bounds[off + 1] <= ry1
            {
                hits.push(self.ids[i]);
            }
        }
        hits
    }
}

impl Default for PaintSpatialIndex {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_flood_fill_enclosed_region() {
        // 5x5 canvas with a red border at x=2 dividing left and right halves.
        let mut rgba = vec![0u8; 5 * 5 * 4];
        for y in 0..5 {
            let off = (y * 5 + 2) * 4;
            rgba[off] = 255;
            rgba[off + 3] = 255;
        }
        let changed = paint_flood_fill_rgba(&mut rgba, 5, 5, 0, 0, 10, 20, 30, 255, 0);
        assert!(changed);
        // Left side filled
        assert_eq!(&rgba[0..4], &[10, 20, 30, 255]);
        assert_eq!(&rgba[(4 * 5 + 1) * 4..(4 * 5 + 1) * 4 + 4], &[10, 20, 30, 255]);
        // Border untouched
        assert_eq!(&rgba[2 * 4..2 * 4 + 4], &[255, 0, 0, 255]);
        // Right side untouched
        assert_eq!(&rgba[3 * 4..3 * 4 + 4], &[0, 0, 0, 0]);
        // Repeating with same fill color is a no-op
        assert!(!paint_flood_fill_rgba(&mut rgba, 5, 5, 0, 0, 10, 20, 30, 255, 0));
    }

    #[test]
    fn test_tight_bounds_and_diff() {
        let prev = vec![0u8; 10 * 10 * 4];
        let mut curr = prev.clone();
        // Stamp a small brush at (3, 4) -> (6, 4) with radius 1.0
        let dirty = paint_stamp_brush_rgba(&mut curr, 10, 10, 3.0, 4.0, 6.0, 4.0, 1.0, 255, 0, 0, 255, false);
        assert_eq!(dirty.len(), 4);
        let bounds = paint_find_tight_bounds_rgba(&curr, 10, 10, 0);
        assert_eq!(bounds.len(), 4);
        assert!(bounds[0] >= 2 && bounds[2] <= 7);
        assert!(bounds[1] >= 3 && bounds[3] <= 5);
        let diff = paint_diff_dirty_rect_rgba(&prev, &curr, 10, 10);
        assert_eq!(diff, bounds);
        assert!(paint_diff_dirty_rect_rgba(&curr, &curr, 10, 10).is_empty());
    }

    #[test]
    fn test_simplify_polyline() {
        // Collinear points along y = x with a small bump below tolerance
        let pts = vec![0.0, 0.0, 1.0, 1.05, 2.0, 2.0, 3.0, 2.95, 4.0, 4.0];
        let simp = paint_simplify_polyline(&pts, 0.2);
        assert_eq!(simp, vec![0.0, 0.0, 4.0, 4.0]);

        // Sharp corner should be preserved
        let corner = vec![0.0, 0.0, 5.0, 0.0, 5.0, 5.0];
        let simp_corner = paint_simplify_polyline(&corner, 0.5);
        assert_eq!(simp_corner, corner);
    }

    #[test]
    fn test_svg_preprocess_and_viewbox() {
        let raw = r#"<svg width="100" height="50" viewBox="-10, -20 100 50"><svg:g><svg:path d="M0 0"/></svg:g></svg>"#;
        let processed = paint_preprocess_svg(raw);
        assert!(processed.contains(r#"xmlns="http://www.w3.org/2000/svg""#));
        assert!(!processed.contains("svg:"));
        assert!(processed.contains("<g><path d=\"M0 0\"/></g>"));

        let vb = paint_extract_svg_viewbox(&processed);
        assert_eq!(vb, vec![-10.0, -20.0, 100.0, 50.0]);

        let h1 = paint_hash_str_hex(&processed);
        let h2 = paint_hash_str_hex(&processed);
        assert_eq!(h1, h2);
        assert_ne!(h1, paint_hash_str_hex(raw));
    }

    #[test]
    fn test_spatial_index() {
        let mut idx = PaintSpatialIndex::new();
        idx.set_items(
            &[10, 20, 30],
            &[
                0.0, 0.0, 10.0, 10.0, // id 10
                5.0, 5.0, 15.0, 15.0, // id 20 (on top of 10)
                50.0, 50.0, 60.0, 60.0, // id 30
            ],
        );
        assert_eq!(idx.hit_test_point(7.0, 7.0, 0.0), vec![20, 10]);
        assert_eq!(idx.query_rect(12.0, 12.0, 55.0, 55.0), vec![20, 30]);
    }
}
