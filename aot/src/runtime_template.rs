//! Zero-dependency native Rust Scratch runtime embedded into every AOT-compiled project.

pub const RUNTIME_RS: &str = r#"// ============================================================================
// TurboRust AOT Native Runtime (Zero-GC, Exact Scratch 3.0 Semantics)
// ============================================================================

const QNAN_CANON: u64 = 0x7FF8_0000_0000_0000;
const TAG_PREFIX: u64 = 0xFFF8_0000_0000_0000;
const TAG_MASK: u64   = 0xFFFF_0000_0000_0000;
const TAG_BOOL: u64   = 0xFFF9_0000_0000_0000;
const TAG_STR: u64    = 0xFFFA_0000_0000_0000;

struct PoolEntry {
    text: String,
    num_val: f64,
    strict_num: Option<f64>,
    bool_val: bool,
}

struct StringPool {
    entries: Vec<PoolEntry>,
    map: std::collections::HashMap<String, u32>,
}

impl StringPool {
    fn new() -> Self {
        let mut entries = Vec::with_capacity(256);
        let map = std::collections::HashMap::with_capacity(256);
        // ID 0 = ""
        entries.push(PoolEntry {
            text: String::new(),
            num_val: 0.0,
            strict_num: None,
            bool_val: false,
        });
        // IDs 1..=128 = single ASCII bytes 0..=127 (O(1) intern without HashMap!)
        for b in 0u8..128u8 {
            let s = (b as char).to_string();
            let t = s.trim();
            let num_val = if t.is_empty() { 0.0 } else { parse_scratch_num(t).unwrap_or(0.0) };
            let strict_num = str_as_strict_num(&s);
            let bool_val = !(s.is_empty() || s == "0");
            entries.push(PoolEntry { text: s, num_val, strict_num, bool_val });
        }
        Self { entries, map }
    }

    #[inline]
    fn intern(&mut self, s: &str) -> u32 {
        if s.is_empty() {
            return 0;
        }
        let bytes = s.as_bytes();
        if bytes.len() == 1 && bytes[0] < 128 {
            return (bytes[0] as u32) + 1;
        }
        if let Some(&id) = self.map.get(s) {
            return id;
        }
        let id = self.entries.len() as u32;
        let t = s.trim();
        let num_val = if t.is_empty() { 0.0 } else { parse_scratch_num(t).unwrap_or(0.0) };
        let strict_num = str_as_strict_num(s);
        let bool_val = !(s.is_empty() || s == "0" || s.eq_ignore_ascii_case("false"));
        let owned = s.to_string();
        self.map.insert(owned.clone(), id);
        self.entries.push(PoolEntry { text: owned, num_val, strict_num, bool_val });
        id
    }
}

thread_local! {
    static STR_POOL: std::cell::UnsafeCell<StringPool> = std::cell::UnsafeCell::new(StringPool::new());
}

#[inline]
pub fn pool_intern(s: &str) -> u32 {
    if s.is_empty() {
        return 0;
    }
    let bytes = s.as_bytes();
    if bytes.len() == 1 && bytes[0] < 128 {
        return (bytes[0] as u32) + 1;
    }
    STR_POOL.with(|cell| unsafe { (&mut *cell.get()).intern(s) })
}

#[inline]
pub fn pool_num(id: u32) -> f64 {
    STR_POOL.with(|cell| unsafe { (&*cell.get()).entries[id as usize].num_val })
}

#[inline]
pub fn pool_strict_num(id: u32) -> Option<f64> {
    STR_POOL.with(|cell| unsafe { (&*cell.get()).entries[id as usize].strict_num })
}

#[inline]
pub fn pool_bool(id: u32) -> bool {
    STR_POOL.with(|cell| unsafe { (&*cell.get()).entries[id as usize].bool_val })
}

#[inline]
pub fn pool_with_str<R>(id: u32, f: impl FnOnce(&str) -> R) -> R {
    STR_POOL.with(|cell| unsafe { f(&(&*cell.get()).entries[id as usize].text) })
}

/// 8-byte Copy NaN-boxed Scratch Value (zero Drop, zero heap clone, 1 CPU register).
#[derive(Debug, Clone, Copy)]
pub struct Value(pub u64);

impl Default for Value {
    #[inline(always)]
    fn default() -> Self {
        Value(0) // +0.0_f64
    }
}

#[inline]
pub fn is_not_actually_zero(s: &str) -> bool {
    for b in s.bytes() {
        if (b'0'..=b'9').contains(&b) || b == b'\t' {
            return false;
        }
    }
    true
}

#[inline]
pub fn parse_scratch_num(t: &str) -> Option<f64> {
    let b = t.as_bytes();
    if b.len() >= 3 && b[0] == b'0' {
        match b[1] {
            b'x' | b'X' => return u64::from_str_radix(&t[2..], 16).ok().map(|v| v as f64),
            b'b' | b'B' => return u64::from_str_radix(&t[2..], 2).ok().map(|v| v as f64),
            b'o' | b'O' => return u64::from_str_radix(&t[2..], 8).ok().map(|v| v as f64),
            _ => {}
        }
    }
    match t.parse::<f64>() {
        Ok(n) if !n.is_nan() => Some(n),
        _ => None,
    }
}

#[inline]
pub fn str_as_strict_num(s: &str) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    let first = t.as_bytes()[0];
    if !matches!(first, b'0'..=b'9' | b'+' | b'-' | b'.' | b'I' | b'i' | b'N' | b'n') {
        return None;
    }
    match parse_scratch_num(t) {
        Some(n) => {
            if n == 0.0 && is_not_actually_zero(s) {
                None
            } else {
                Some(n)
            }
        }
        None => None,
    }
}

#[inline]
pub fn scratch_str_eq_ci(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() {
        a.eq_ignore_ascii_case(b)
    } else {
        a.to_lowercase() == b.to_lowercase()
    }
}

#[inline]
pub fn scratch_str_cmp_ci(a: &str, b: &str) -> std::cmp::Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.bytes()
            .map(|c| c.to_ascii_lowercase())
            .cmp(b.bytes().map(|c| c.to_ascii_lowercase()))
    } else {
        a.to_lowercase().cmp(&b.to_lowercase())
    }
}

impl Value {
    #[allow(non_snake_case)]
    #[inline(always)]
    pub fn Num(n: f64) -> Self {
        if n.is_nan() {
            Value(QNAN_CANON)
        } else {
            Value(n.to_bits())
        }
    }

    #[allow(non_snake_case)]
    #[inline(always)]
    pub const fn Bool(b: bool) -> Self {
        Value(TAG_BOOL | (b as u64))
    }

    #[inline(always)]
    pub const fn empty_str() -> Self {
        Value(TAG_STR)
    }

    #[inline(always)]
    pub fn from_str(s: &str) -> Self {
        Value(TAG_STR | (pool_intern(s) as u64))
    }

    #[inline(always)]
    pub fn from_string(s: String) -> Self {
        Value(TAG_STR | (pool_intern(&s) as u64))
    }

    #[inline(always)]
    pub const fn is_tagged(self) -> bool {
        (self.0 & TAG_PREFIX) == TAG_PREFIX
    }

    #[inline(always)]
    pub const fn is_str(self) -> bool {
        (self.0 & TAG_MASK) == TAG_STR
    }

    #[inline(always)]
    pub const fn is_bool(self) -> bool {
        (self.0 & TAG_MASK) == TAG_BOOL
    }

    #[inline(always)]
    pub fn to_num(&self) -> f64 {
        if !self.is_tagged() {
            let n = f64::from_bits(self.0);
            return if n.is_nan() { 0.0 } else { n };
        }
        if self.is_bool() {
            return if (self.0 & 1) != 0 { 1.0 } else { 0.0 };
        }
        pool_num(self.0 as u32)
    }

    #[inline]
    pub fn to_str(&self) -> String {
        if !self.is_tagged() {
            let n = f64::from_bits(self.0);
            if n.is_nan() {
                return "NaN".to_string();
            } else if n == 0.0 {
                return "0".to_string();
            } else if n.is_infinite() {
                return if n > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() };
            } else {
                return format!("{n}");
            }
        }
        if self.is_bool() {
            return if (self.0 & 1) != 0 { "true".to_string() } else { "false".to_string() };
        }
        pool_with_str(self.0 as u32, |s| s.to_string())
    }

    #[inline(always)]
    pub fn to_bool(&self) -> bool {
        if !self.is_tagged() {
            let n = f64::from_bits(self.0);
            return n != 0.0 && !n.is_nan();
        }
        if self.is_bool() {
            return (self.0 & 1) != 0;
        }
        pool_bool(self.0 as u32)
    }

    #[inline(always)]
    pub fn as_strict_num(&self) -> Option<f64> {
        if !self.is_tagged() {
            let n = f64::from_bits(self.0);
            return if n.is_nan() { None } else { Some(n) };
        }
        if self.is_bool() {
            return Some(if (self.0 & 1) != 0 { 1.0 } else { 0.0 });
        }
        pool_strict_num(self.0 as u32)
    }
}

#[cold]
fn scratch_eq_slow(a: Value, b: Value) -> bool {
    if let (Some(x), Some(y)) = (a.as_strict_num(), b.as_strict_num()) {
        return x == y;
    }
    if a.is_str() && b.is_str() {
        return pool_with_str(a.0 as u32, |sa| pool_with_str(b.0 as u32, |sb| scratch_str_eq_ci(sa, sb)));
    }
    scratch_str_eq_ci(&a.to_str(), &b.to_str())
}

#[inline(always)]
pub fn scratch_eq(a: &Value, b: &Value) -> bool {
    if !a.is_tagged() && !b.is_tagged() {
        return f64::from_bits(a.0) == f64::from_bits(b.0);
    }
    if a.0 == b.0 {
        return true;
    }
    scratch_eq_slow(*a, *b)
}

#[cold]
fn scratch_lt_slow(a: Value, b: Value) -> bool {
    if let (Some(x), Some(y)) = (a.as_strict_num(), b.as_strict_num()) {
        return x < y;
    }
    if a.is_str() && b.is_str() {
        return pool_with_str(a.0 as u32, |sa| {
            pool_with_str(b.0 as u32, |sb| scratch_str_cmp_ci(sa, sb) == std::cmp::Ordering::Less)
        });
    }
    scratch_str_cmp_ci(&a.to_str(), &b.to_str()) == std::cmp::Ordering::Less
}

#[inline(always)]
pub fn scratch_lt(a: &Value, b: &Value) -> bool {
    if !a.is_tagged() && !b.is_tagged() {
        return f64::from_bits(a.0) < f64::from_bits(b.0);
    }
    if a.0 == b.0 {
        return false;
    }
    scratch_lt_slow(*a, *b)
}

#[cold]
fn scratch_gt_slow(a: Value, b: Value) -> bool {
    if let (Some(x), Some(y)) = (a.as_strict_num(), b.as_strict_num()) {
        return x > y;
    }
    if a.is_str() && b.is_str() {
        return pool_with_str(a.0 as u32, |sa| {
            pool_with_str(b.0 as u32, |sb| scratch_str_cmp_ci(sa, sb) == std::cmp::Ordering::Greater)
        });
    }
    scratch_str_cmp_ci(&a.to_str(), &b.to_str()) == std::cmp::Ordering::Greater
}

#[inline(always)]
pub fn scratch_gt(a: &Value, b: &Value) -> bool {
    if !a.is_tagged() && !b.is_tagged() {
        return f64::from_bits(a.0) > f64::from_bits(b.0);
    }
    if a.0 == b.0 {
        return false;
    }
    scratch_gt_slow(*a, *b)
}

#[inline(always)]
pub fn scratch_mod(a: f64, b: f64) -> f64 {
    if b == 0.0 || !a.is_finite() || !b.is_finite() {
        return f64::NAN;
    }
    let r = a - (a / b).floor() * b;
    if r == b { 0.0 } else { r }
}

#[inline]
pub fn scratch_letter_of(s: &str, idx_1based: f64) -> String {
    let i = idx_1based.floor() as isize;
    if i < 1 {
        return String::new();
    }
    let idx = (i - 1) as usize;
    if s.is_ascii() {
        let bytes = s.as_bytes();
        if idx < bytes.len() {
            return (bytes[idx] as char).to_string();
        }
        return String::new();
    }
    s.chars().nth(idx).map(|c| c.to_string()).unwrap_or_default()
}

#[inline]
pub fn scratch_contains(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    if haystack.is_ascii() && needle.is_ascii() {
        let hb = haystack.as_bytes();
        let nb = needle.as_bytes();
        if nb.len() > hb.len() {
            return false;
        }
        return hb.windows(nb.len()).any(|w| w.eq_ignore_ascii_case(nb));
    }
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

#[inline]
pub fn scratch_join(mut a: String, b: &str) -> String {
    a.push_str(b);
    a
}

#[inline]
pub fn scratch_days_since_2000() -> f64 {
    const SECS_1970_TO_2000: f64 = 946_684_800.0;
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(SECS_1970_TO_2000);
    (secs - SECS_1970_TO_2000) / 86_400.0
}

#[inline]
pub fn scratch_current(menu: &str) -> f64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    match menu.to_lowercase().as_str() {
        "second" => (secs % 60) as f64,
        "minute" => ((secs / 60) % 60) as f64,
        "hour" => ((secs / 3600) % 24) as f64,
        "dayofweek" => (((secs / 86400) + 4) % 7 + 1) as f64,
        "date" => (((secs / 86400) % 30) + 1) as f64,
        "month" => (((secs / (86400 * 30)) % 12) + 1) as f64,
        "year" => (1970 + secs / 31_557_600) as f64,
        _ => 0.0,
    }
}

#[inline]
pub fn scratch_math_op(op: &str, n: f64) -> f64 {
    match op {
        "abs" => n.abs(),
        "floor" => n.floor(),
        "ceiling" => n.ceil(),
        "sqrt" => n.sqrt(),
        "sin" => ((n * std::f64::consts::PI / 180.0).sin() * 1e10).round() / 1e10,
        "cos" => ((n * std::f64::consts::PI / 180.0).cos() * 1e10).round() / 1e10,
        "tan" => {
            let m = scratch_mod(n, 360.0);
            if m == 90.0 { f64::INFINITY }
            else if m == 270.0 { f64::NEG_INFINITY }
            else { ((n * std::f64::consts::PI / 180.0).tan() * 1e10).round() / 1e10 }
        }
        "asin" => n.asin() * 180.0 / std::f64::consts::PI,
        "acos" => n.acos() * 180.0 / std::f64::consts::PI,
        "atan" => n.atan() * 180.0 / std::f64::consts::PI,
        "ln" => n.ln(),
        "log" => n.log10(),
        "e ^" => n.exp(),
        "10 ^" => 10.0_f64.powf(n),
        _ => 0.0,
    }
}

#[inline(always)]
pub fn list_f64_get(list: &[f64], idx_1based: f64) -> f64 {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            return list[i];
        }
    }
    0.0
}

#[inline(always)]
pub fn list_f64_replace(list: &mut [f64], idx_1based: f64, val: f64) {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            list[i] = val;
        }
    }
}

#[inline]
pub fn list_f64_delete(list: &mut Vec<f64>, idx_1based: f64) {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            list.remove(i);
        }
    }
}

#[inline]
pub fn list_f64_insert(list: &mut Vec<f64>, idx_1based: f64, val: f64) {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i <= list.len() {
            list.insert(i, val);
        }
    }
}

#[inline]
pub fn list_f64_find(list: &[f64], val: f64) -> f64 {
    for (i, &x) in list.iter().enumerate() {
        if x == val {
            return (i + 1) as f64;
        }
    }
    0.0
}

#[inline(always)]
pub fn list_val_get(list: &[Value], idx_1based: f64) -> Value {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            return list[i];
        }
    }
    Value::empty_str()
}

#[inline(always)]
pub fn list_val_get_num(list: &[Value], idx_1based: f64) -> f64 {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            return list[i].to_num();
        }
    }
    0.0
}

#[inline(always)]
pub fn list_val_replace(list: &mut [Value], idx_1based: f64, val: Value) {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            list[i] = val;
        }
    }
}

#[inline]
pub fn list_val_delete(list: &mut Vec<Value>, idx_1based: f64) {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i < list.len() {
            list.remove(i);
        }
    }
}

#[inline]
pub fn list_val_insert(list: &mut Vec<Value>, idx_1based: f64, val: Value) {
    if idx_1based >= 1.0 {
        let i = (idx_1based as usize) - 1;
        if i <= list.len() {
            list.insert(i, val);
        }
    }
}

#[inline]
pub fn list_val_find(list: &[Value], val: &Value) -> f64 {
    for (i, x) in list.iter().enumerate() {
        if scratch_eq(x, val) {
            return (i + 1) as f64;
        }
    }
    0.0
}

#[derive(Debug, Clone, Copy)]
pub struct PenLine {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
    pub rgba: [u8; 4],
    pub diameter: f32,
}

#[derive(Debug, Clone)]
pub struct PenBuffer {
    pub lines: Vec<PenLine>,
    pub total_lines_ever: u64,
}

impl PenBuffer {
    pub fn new() -> Self {
        Self {
            lines: Vec::with_capacity(65536),
            total_lines_ever: 0,
        }
    }

    #[inline]
    pub fn clear(&mut self) {
        self.lines.clear();
    }

    #[inline]
    pub fn push_line(&mut self, x0: f64, y0: f64, x1: f64, y1: f64, rgba: [u8; 4], diameter: f64) {
        self.lines.push(PenLine {
            x0: x0 as f32,
            y0: y0 as f32,
            x1: x1 as f32,
            y1: y1 as f32,
            rgba,
            diameter: diameter.clamp(1.0, 1200.0) as f32,
        });
        self.total_lines_ever += 1;
    }

    /// Fast software rasterizer into a 480x360 BGRA (0x00RRGGBB) framebuffer for native window blitting.
    pub fn rasterize_bgra(&self, fb: &mut [u32]) {
        const W: i32 = 480;
        const H: i32 = 360;
        if fb.len() < (W * H) as usize { return; }
        fb[..(W * H) as usize].fill(0x00FF_FFFF);
        for l in &self.lines {
            let a = l.rgba[3] as u32;
            if a == 0 { continue; }
            let col = ((l.rgba[0] as u32) << 16) | ((l.rgba[1] as u32) << 8) | (l.rgba[2] as u32);
            let x0 = l.x0 + 240.0;
            let y0 = 180.0 - l.y0;
            let x1 = l.x1 + 240.0;
            let y1 = 180.0 - l.y1;
            let dx = x1 - x0;
            let dy = y1 - y0;
            let dist = dx.abs().max(dy.abs());
            let steps = dist.ceil().max(1.0) as usize;
            let inv_steps = 1.0 / (steps as f32);
            let r = (l.diameter * 0.5).floor() as i32;
            if r <= 0 && a == 255 {
                let step_x = dx * inv_steps;
                let step_y = dy * inv_steps;
                let mut fx = x0;
                let mut fy = y0;
                for _ in 0..=steps {
                    let px = fx.round() as i32;
                    let py = fy.round() as i32;
                    if px >= 0 && px < W && py >= 0 && py < H {
                        fb[(py * W + px) as usize] = col;
                    }
                    fx += step_x;
                    fy += step_y;
                }
            } else {
                let r2 = r * r + 1;
                let step_x = dx * inv_steps;
                let step_y = dy * inv_steps;
                let mut fx = x0;
                let mut fy = y0;
                for _ in 0..=steps {
                    let cx = fx.round() as i32;
                    let cy = fy.round() as i32;
                    let y_lo = (cy - r).max(0);
                    let y_hi = (cy + r).min(H - 1);
                    let x_lo = (cx - r).max(0);
                    let x_hi = (cx + r).min(W - 1);
                    if a == 255 {
                        for py in y_lo..=y_hi {
                            let oy = py - cy;
                            let oy2 = oy * oy;
                            let row = (py * W) as usize;
                            for px in x_lo..=x_hi {
                                let ox = px - cx;
                                if ox * ox + oy2 <= r2 {
                                    fb[row + px as usize] = col;
                                }
                            }
                        }
                    } else {
                        let inv_a = 255 - a;
                        let sr = l.rgba[0] as u32 * a;
                        let sg = l.rgba[1] as u32 * a;
                        let sb = l.rgba[2] as u32 * a;
                        for py in y_lo..=y_hi {
                            let oy = py - cy;
                            let oy2 = oy * oy;
                            let row = (py * W) as usize;
                            for px in x_lo..=x_hi {
                                let ox = px - cx;
                                if ox * ox + oy2 <= r2 {
                                    let dst = fb[row + px as usize];
                                    let dr = (((dst >> 16) & 0xFF) * inv_a + sr) >> 8;
                                    let dg = (((dst >> 8) & 0xFF) * inv_a + sg) >> 8;
                                    let db = ((dst & 0xFF) * inv_a + sb) >> 8;
                                    fb[row + px as usize] = (dr << 16) | (dg << 8) | db;
                                }
                            }
                        }
                    }
                    fx += step_x;
                    fy += step_y;
                }
            }
        }
    }

    /// Rasterize current pen lines onto a 480x360 RGB PPM image for visual verification.
    pub fn write_ppm(&self, path: &str) -> std::io::Result<()> {
        const W: usize = 480;
        const H: usize = 360;
        let mut bgra = vec![0x00FF_FFFFu32; W * H];
        self.rasterize_bgra(&mut bgra);
        let mut fb = vec![0u8; W * H * 3];
        for (i, &px) in bgra.iter().enumerate() {
            fb[i * 3] = ((px >> 16) & 0xFF) as u8;
            fb[i * 3 + 1] = ((px >> 8) & 0xFF) as u8;
            fb[i * 3 + 2] = (px & 0xFF) as u8;
        }
        use std::io::Write;
        let mut f = std::fs::File::create(path)?;
        write!(f, "P6\n{W} {H}\n255\n")?;
        f.write_all(&fb)?;
        Ok(())
    }

    /// Stamp a single ASCII glyph onto the pen buffer using a crisp built-in 5x7 bitmap font.
    pub fn stamp_char(&mut self, cx: f64, cy: f64, ch: u8, size_pct: f64, brightness: f64, ghost: f64) {
        let rows = glyph_5x7(ch);
        if rows == [0u8; 7] {
            return;
        }
        let scale = (size_pct / 100.0).clamp(0.15, 6.0);
        let step = 1.6 * scale;
        let lum = if brightness < -50.0 {
            30u8
        } else {
            ((255.0 + brightness * 2.55).clamp(0.0, 255.0)) as u8
        };
        let alpha = ((1.0 - ghost.clamp(0.0, 100.0) / 100.0) * 255.0).round() as u8;
        if alpha == 0 { return; }
        let rgba = [lum, lum, lum, alpha];
        let diam = (step * 1.15).max(1.0);
        let x_origin = cx - 2.0 * step;
        let y_origin = cy + 3.0 * step;
        for (ry, &bits) in rows.iter().enumerate() {
            if bits == 0 { continue; }
            let py = y_origin - (ry as f64) * step;
            let mut rx = 0usize;
            while rx < 5 {
                if (bits & (1 << (4 - rx))) != 0 {
                    let start = rx;
                    while rx + 1 < 5 && (bits & (1 << (4 - (rx + 1)))) != 0 {
                        rx += 1;
                    }
                    let x0 = x_origin + (start as f64) * step;
                    let x1 = x_origin + (rx as f64) * step;
                    self.push_line(x0, py, x1, py, rgba, diam);
                }
                rx += 1;
            }
        }
    }
}

#[inline]
fn glyph_5x7(ch: u8) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        b'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        b'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        b'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        b'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        b'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        b'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        b'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        b'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        b'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        b'J' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
        b'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        b'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        b'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        b'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        b'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        b'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        b'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        b'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        b'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        b'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        b'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        b'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        b'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        b'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        b'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        b'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        b'0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        b'1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        b'2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        b'3' => [0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E],
        b'4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        b'5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        b'6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        b'7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        b'8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        b'9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        b'.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        b',' => [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
        b':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        b'-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        b'+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        b'!' => [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
        b'?' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
        b'/' => [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
        b'(' => [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
        b')' => [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
        b'%' => [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
        b'_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        _ => [0u8; 7],
    }
}

#[derive(Debug, Clone)]
pub struct TargetState {
    pub x: f64,
    pub y: f64,
    pub direction: f64,
    pub size: f64,
    pub visible: bool,
    pub costume_idx: usize,
    pub pen_down: bool,
    pub pen_rgba: [u8; 4],
    pub pen_hsva: [f64; 4], // color(0..100), sat(0..100), bri(0..100), trans(0..100)
    pub pen_size: f64,
    pub brightness: f64,
    pub ghost: f64,
}

impl TargetState {
    pub fn new(x: f64, y: f64, direction: f64, size: f64, visible: bool, costume_idx: usize) -> Self {
        Self {
            x,
            y,
            direction,
            size,
            visible,
            costume_idx,
            pen_down: false,
            pen_rgba: [0, 0, 255, 255],
            pen_hsva: [66.66, 100.0, 100.0, 0.0],
            pen_size: 1.0,
            brightness: 0.0,
            ghost: 0.0,
        }
    }

    #[inline]
    pub fn switch_costume(&mut self, val: &Value, names: &[&str]) {
        let n = names.len().max(1);
        if val.is_str() {
            if let Some(pos) = pool_with_str(val.0 as u32, |s| names.iter().position(|&nm| nm == s)) {
                self.costume_idx = pos;
                return;
            }
        }
        let num = val.to_num();
        self.costume_idx = (scratch_mod(num.round() - 1.0, n as f64) as usize) % n;
    }

    #[inline]
    pub fn set_xy(&mut self, nx: f64, ny: f64, pen: &mut PenBuffer) {
        let nx = if nx.is_nan() { 0.0 } else { nx };
        let ny = if ny.is_nan() { 0.0 } else { ny };
        if self.pen_down {
            pen.push_line(self.x, self.y, nx, ny, self.pen_rgba, self.pen_size);
        }
        self.x = nx;
        self.y = ny;
    }

    #[inline]
    pub fn set_pen_color_num(&mut self, col: f64) {
        let c = col as i64 as u32;
        let a = ((c >> 24) & 0xFF) as u8;
        let r = ((c >> 16) & 0xFF) as u8;
        let g = ((c >> 8) & 0xFF) as u8;
        let b = (c & 0xFF) as u8;
        let alpha = if a == 0 { 255 } else { a };
        self.pen_rgba = [r, g, b, alpha];
        let rf = r as f64 / 255.0;
        let gf = g as f64 / 255.0;
        let bf = b as f64 / 255.0;
        let max = rf.max(gf).max(bf);
        let min = rf.min(gf).min(bf);
        let d = max - min;
        let h = if d == 0.0 {
            0.0
        } else if max == rf {
            60.0 * (((gf - bf) / d).rem_euclid(6.0))
        } else if max == gf {
            60.0 * (((bf - rf) / d) + 2.0)
        } else {
            60.0 * (((rf - gf) / d) + 4.0)
        };
        let s = if max == 0.0 { 0.0 } else { d / max };
        self.pen_hsva = [
            h / 3.6,
            s * 100.0,
            max * 100.0,
            (1.0 - (alpha as f64 / 255.0)) * 100.0,
        ];
    }

    #[inline]
    fn sync_rgba_from_hsva(&mut self) {
        let h = scratch_mod(self.pen_hsva[0], 100.0) / 100.0 * 6.0;
        let s = self.pen_hsva[1].clamp(0.0, 100.0) / 100.0;
        let v = self.pen_hsva[2].clamp(0.0, 100.0) / 100.0;
        let a = (1.0 - self.pen_hsva[3].clamp(0.0, 100.0) / 100.0).clamp(0.0, 1.0);
        let c = v * s;
        let x = c * (1.0 - ((h % 2.0) - 1.0).abs());
        let m = v - c;
        let (rf, gf, bf) = match h.floor() as i32 {
            0 => (c, x, 0.0),
            1 => (x, c, 0.0),
            2 => (0.0, c, x),
            3 => (0.0, x, c),
            4 => (x, 0.0, c),
            _ => (c, 0.0, x),
        };
        self.pen_rgba = [
            ((rf + m) * 255.0).round() as u8,
            ((gf + m) * 255.0).round() as u8,
            ((bf + m) * 255.0).round() as u8,
            (a * 255.0).round() as u8,
        ];
    }

    #[inline]
    pub fn set_pen_param(&mut self, param: &str, val: f64) {
        match param.to_lowercase().as_str() {
            "color" => self.pen_hsva[0] = scratch_mod(val, 100.0),
            "saturation" => self.pen_hsva[1] = val.clamp(0.0, 100.0),
            "brightness" => self.pen_hsva[2] = val.clamp(0.0, 100.0),
            "transparency" => self.pen_hsva[3] = val.clamp(0.0, 100.0),
            _ => return,
        }
        self.sync_rgba_from_hsva();
    }

    #[inline]
    pub fn change_pen_param(&mut self, param: &str, delta: f64) {
        match param.to_lowercase().as_str() {
            "color" => self.pen_hsva[0] = scratch_mod(self.pen_hsva[0] + delta, 100.0),
            "saturation" => self.pen_hsva[1] = (self.pen_hsva[1] + delta).clamp(0.0, 100.0),
            "brightness" => self.pen_hsva[2] = (self.pen_hsva[2] + delta).clamp(0.0, 100.0),
            "transparency" => self.pen_hsva[3] = (self.pen_hsva[3] + delta).clamp(0.0, 100.0),
            _ => return,
        }
        self.sync_rgba_from_hsva();
    }
}

pub struct Rng(std::cell::Cell<u64>);
impl Rng {
    pub fn new() -> Self { Self(std::cell::Cell::new(0x9E3779B97F4A7C15)) }
    #[inline]
    pub fn next_f64(&self) -> f64 {
        let mut x = self.0.get();
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0.set(x);
        (x >> 11) as f64 * (1.0 / ((1u64 << 53) as f64))
    }
    #[inline]
    pub fn random_range(&self, a: f64, b: f64) -> f64 {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        if lo.fract() == 0.0 && hi.fract() == 0.0 {
            lo + (self.next_f64() * (hi - lo + 1.0)).floor()
        } else {
            lo + self.next_f64() * (hi - lo)
        }
    }
}

pub struct BlobReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BlobReader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    #[inline]
    fn read_u32(&mut self) -> u32 {
        let b = &self.data[self.pos..self.pos + 4];
        self.pos += 4;
        u32::from_le_bytes([b[0], b[1], b[2], b[3]])
    }

    #[inline]
    fn read_f64(&mut self) -> f64 {
        let b = &self.data[self.pos..self.pos + 8];
        self.pos += 8;
        f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
    }

    pub fn read_f64_list(&mut self) -> Vec<f64> {
        let len = self.read_u32() as usize;
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            out.push(self.read_f64());
        }
        out
    }

    pub fn read_val_list(&mut self) -> Vec<Value> {
        let len = self.read_u32() as usize;
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            let tag = self.data[self.pos];
            self.pos += 1;
            match tag {
                0 => out.push(Value::Num(self.read_f64())),
                1 => {
                    let b = self.data[self.pos] != 0;
                    self.pos += 1;
                    out.push(Value::Bool(b));
                }
                _ => {
                    let slen = self.read_u32() as usize;
                    let s = std::str::from_utf8(&self.data[self.pos..self.pos + slen])
                        .unwrap_or("");
                    self.pos += slen;
                    out.push(Value::from_str(s));
                }
            }
        }
        out
    }
}

#[inline]
pub fn scratch_key_to_vk(key: &str) -> Option<u8> {
    let k = key.trim();
    if k.len() == 1 {
        let b = k.as_bytes()[0].to_ascii_uppercase();
        if (b'A'..=b'Z').contains(&b) || (b'0'..=b'9').contains(&b) {
            return Some(b);
        }
        return match b {
            b' ' => Some(0x20),
            b'-' => Some(0xBD),
            b'=' => Some(0xBB),
            b'[' => Some(0xDB),
            b']' => Some(0xDD),
            b';' => Some(0xBA),
            b'\'' => Some(0xDE),
            b',' => Some(0xBC),
            b'.' => Some(0xBE),
            b'/' => Some(0xBF),
            b'`' => Some(0xC0),
            _ => None,
        };
    }
    match k.to_ascii_lowercase().as_str() {
        "space" => Some(0x20),
        "left arrow" => Some(0x25),
        "up arrow" => Some(0x26),
        "right arrow" => Some(0x27),
        "down arrow" => Some(0x28),
        "enter" => Some(0x0D),
        "escape" | "esc" => Some(0x1B),
        "backspace" => Some(0x08),
        "tab" => Some(0x09),
        "shift" => Some(0x10),
        "control" | "ctrl" => Some(0x11),
        "alt" => Some(0x12),
        _ => None,
    }
}

#[inline]
pub fn vk_to_scratch_key(vk: u8) -> &'static str {
    match vk {
        0x20 => "space",
        0x25 => "left arrow",
        0x26 => "up arrow",
        0x27 => "right arrow",
        0x28 => "down arrow",
        0x0D => "enter",
        0x1B => "escape",
        0x08 => "backspace",
        0x09 => "tab",
        0x10 => "shift",
        0x11 => "control",
        0x12 => "alt",
        b'0' => "0", b'1' => "1", b'2' => "2", b'3' => "3", b'4' => "4",
        b'5' => "5", b'6' => "6", b'7' => "7", b'8' => "8", b'9' => "9",
        b'A' => "a", b'B' => "b", b'C' => "c", b'D' => "d", b'E' => "e",
        b'F' => "f", b'G' => "g", b'H' => "h", b'I' => "i", b'J' => "j",
        b'K' => "k", b'L' => "l", b'M' => "m", b'N' => "n", b'O' => "o",
        b'P' => "p", b'Q' => "q", b'R' => "r", b'S' => "s", b'T' => "t",
        b'U' => "u", b'V' => "v", b'W' => "w", b'X' => "x", b'Y' => "y",
        b'Z' => "z",
        _ => "",
    }
}

#[cfg(windows)]
pub mod win32_window {
    use std::ffi::c_void;

    const WS_OVERLAPPEDWINDOW: u32 = 0x00CF_0000;
    const WS_VISIBLE: u32 = 0x1000_0000;
    const CW_USEDEFAULT: i32 = -2147483648;
    const PM_REMOVE: u32 = 0x0001;
    const WM_DESTROY: u32 = 0x0002;
    const WM_CLOSE: u32 = 0x0010;
    const WM_QUIT: u32 = 0x0012;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_KEYUP: u32 = 0x0101;
    const WM_SYSKEYDOWN: u32 = 0x0104;
    const WM_SYSKEYUP: u32 = 0x0105;
    const WM_MOUSEMOVE: u32 = 0x0200;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_MOUSEWHEEL: u32 = 0x020A;
    const DIB_RGB_COLORS: u32 = 0;
    const SRCCOPY: u32 = 0x00CC_0020;
    const IDC_ARROW: usize = 32512;

    #[repr(C)]
    struct WNDCLASSW {
        style: u32,
        lpfn_wnd_proc: unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: isize,
        h_icon: isize,
        h_cursor: isize,
        h_br_background: isize,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
    }

    #[repr(C)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct MSG {
        hwnd: isize,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: POINT,
    }

    #[repr(C)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct BITMAPINFOHEADER {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BITMAPINFO {
        bmi_header: BITMAPINFOHEADER,
        bmi_colors: [u32; 1],
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassW(wc: *const WNDCLASSW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            w: i32,
            h: i32,
            parent: isize,
            menu: isize,
            instance: isize,
            param: *mut c_void,
        ) -> isize;
        fn DefWindowProcW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn PeekMessageW(msg: *mut MSG, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(msg: *const MSG) -> i32;
        fn DispatchMessageW(msg: *const MSG) -> isize;
        fn PostQuitMessage(code: i32);
        fn GetDC(hwnd: isize) -> isize;
        fn ReleaseDC(hwnd: isize, hdc: isize) -> i32;
        fn GetClientRect(hwnd: isize, rect: *mut RECT) -> i32;
        fn AdjustWindowRect(rect: *mut RECT, style: u32, menu: i32) -> i32;
        fn SetWindowTextW(hwnd: isize, text: *const u16) -> i32;
        fn LoadCursorW(instance: isize, name: *const u16) -> isize;
        fn SetCapture(hwnd: isize) -> isize;
        fn ReleaseCapture() -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn StretchDIBits(
            hdc: isize,
            x_dest: i32,
            y_dest: i32,
            dest_w: i32,
            dest_h: i32,
            x_src: i32,
            y_src: i32,
            src_w: i32,
            src_h: i32,
            bits: *const c_void,
            bmi: *const BITMAPINFO,
            usage: u32,
            rop: u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> isize;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn wnd_proc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize {
        match msg {
            WM_CLOSE | WM_DESTROY => {
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub struct Win32Window {
        hwnd: isize,
        hdc: isize,
        bmi: BITMAPINFO,
        phys_mouse_down: bool,
    }

    impl Win32Window {
        pub fn create(title: &str, client_w: i32, client_h: i32) -> Option<Self> {
            unsafe {
                let h_instance = GetModuleHandleW(std::ptr::null());
                let class_name = to_wide("TurboRustNativeWindow");
                let title_w = to_wide(title);
                let wc = WNDCLASSW {
                    style: 0,
                    lpfn_wnd_proc: wnd_proc,
                    cb_cls_extra: 0,
                    cb_wnd_extra: 0,
                    h_instance,
                    h_icon: 0,
                    h_cursor: LoadCursorW(0, IDC_ARROW as *const u16),
                    h_br_background: 0,
                    lpsz_menu_name: std::ptr::null(),
                    lpsz_class_name: class_name.as_ptr(),
                };
                RegisterClassW(&wc);
                let mut rect = RECT { left: 0, top: 0, right: client_w, bottom: client_h };
                AdjustWindowRect(&mut rect, WS_OVERLAPPEDWINDOW, 0);
                let hwnd = CreateWindowExW(
                    0,
                    class_name.as_ptr(),
                    title_w.as_ptr(),
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    CW_USEDEFAULT,
                    CW_USEDEFAULT,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    0,
                    0,
                    h_instance,
                    std::ptr::null_mut(),
                );
                if hwnd == 0 {
                    return None;
                }
                let hdc = GetDC(hwnd);
                let bmi = BITMAPINFO {
                    bmi_header: BITMAPINFOHEADER {
                        bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        bi_width: 480,
                        bi_height: -360, // top-down DIB
                        bi_planes: 1,
                        bi_bit_count: 32,
                        bi_compression: 0,
                        bi_size_image: 0,
                        bi_x_pels_per_meter: 0,
                        bi_y_pels_per_meter: 0,
                        bi_clr_used: 0,
                        bi_clr_important: 0,
                    },
                    bmi_colors: [0],
                };
                Some(Self { hwnd, hdc, bmi, phys_mouse_down: false })
            }
        }

        pub fn set_title(&self, title: &str) {
            let w = to_wide(title);
            unsafe {
                SetWindowTextW(self.hwnd, w.as_ptr());
            }
        }

        fn map_mouse(&self, lparam: isize, mouse_x: &mut f64, mouse_y: &mut f64) {
            let px = (lparam & 0xFFFF) as i16 as f64;
            let py = ((lparam >> 16) & 0xFFFF) as i16 as f64;
            let mut rect = RECT { left: 0, top: 0, right: 960, bottom: 720 };
            unsafe { GetClientRect(self.hwnd, &mut rect); }
            let cw = (rect.right - rect.left).max(1) as f64;
            let ch = (rect.bottom - rect.top).max(1) as f64;
            *mouse_x = ((px / cw) * 480.0 - 240.0).clamp(-240.0, 240.0);
            *mouse_y = (180.0 - (py / ch) * 360.0).clamp(-180.0, 180.0);
        }

        pub fn poll_events(
            &mut self,
            mouse_x: &mut f64,
            mouse_y: &mut f64,
            mouse_down: &mut bool,
            keys_down: &mut [bool; 256],
            pressed_vks: &mut Vec<u8>,
        ) -> bool {
            let mut latched_click = false;
            unsafe {
                let mut msg: MSG = std::mem::zeroed();
                while PeekMessageW(&mut msg, 0, 0, 0, PM_REMOVE) != 0 {
                    if msg.message == WM_QUIT {
                        return false;
                    }
                    match msg.message {
                        WM_MOUSEMOVE => self.map_mouse(msg.l_param, mouse_x, mouse_y),
                        WM_LBUTTONDOWN => {
                            self.map_mouse(msg.l_param, mouse_x, mouse_y);
                            self.phys_mouse_down = true;
                            latched_click = true;
                            SetCapture(self.hwnd);
                        }
                        WM_LBUTTONUP => {
                            self.map_mouse(msg.l_param, mouse_x, mouse_y);
                            self.phys_mouse_down = false;
                            ReleaseCapture();
                        }
                        WM_KEYDOWN | WM_SYSKEYDOWN => {
                            let vk = (msg.w_param & 0xFF) as usize;
                            keys_down[vk] = true;
                            pressed_vks.push(vk as u8);
                        }
                        WM_KEYUP | WM_SYSKEYUP => {
                            let vk = (msg.w_param & 0xFF) as usize;
                            keys_down[vk] = false;
                        }
                        WM_MOUSEWHEEL => {
                            let delta = ((msg.w_param >> 16) & 0xFFFF) as i16;
                            if delta > 0 {
                                pressed_vks.push(0x26); // up arrow
                            } else if delta < 0 {
                                pressed_vks.push(0x28); // down arrow
                            }
                        }
                        _ => {}
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            *mouse_down = self.phys_mouse_down || latched_click;
            true
        }

        pub fn present(&mut self, fb: &[u32]) {
            unsafe {
                let mut rect = RECT { left: 0, top: 0, right: 960, bottom: 720 };
                GetClientRect(self.hwnd, &mut rect);
                let cw = (rect.right - rect.left).max(1);
                let ch = (rect.bottom - rect.top).max(1);
                StretchDIBits(
                    self.hdc,
                    0,
                    0,
                    cw,
                    ch,
                    0,
                    0,
                    480,
                    360,
                    fb.as_ptr() as *const c_void,
                    &self.bmi,
                    DIB_RGB_COLORS,
                    SRCCOPY,
                );
            }
        }
    }

    impl Drop for Win32Window {
        fn drop(&mut self) {
            unsafe {
                if self.hdc != 0 {
                    ReleaseDC(self.hwnd, self.hdc);
                }
            }
        }
    }
}
"#;
