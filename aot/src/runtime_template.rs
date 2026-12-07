//! Zero-dependency native Rust Scratch runtime embedded into every AOT-compiled project.

pub const RUNTIME_RS: &str = r#"// ============================================================================
// TurboRust AOT Native Runtime (Zero-GC, Exact Scratch 3.0 Semantics)
// ============================================================================

#[derive(Debug, Clone)]
pub enum Value {
    Num(f64),
    Bool(bool),
    InlineStr { len: u8, buf: [u8; 15] },
    HeapStr(std::rc::Rc<str>),
}

impl Default for Value {
    #[inline]
    fn default() -> Self {
        Value::Num(0.0)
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
    match t.parse::<f64>() {
        Ok(n) if !n.is_nan() => {
            if n == 0.0 && is_not_actually_zero(s) {
                None
            } else {
                Some(n)
            }
        }
        _ => None,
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
    #[inline]
    pub const fn empty_str() -> Self {
        Value::InlineStr { len: 0, buf: [0u8; 15] }
    }

    #[inline]
    pub fn from_str(s: &str) -> Self {
        let bytes = s.as_bytes();
        if bytes.len() <= 15 {
            let mut buf = [0u8; 15];
            buf[..bytes.len()].copy_from_slice(bytes);
            Value::InlineStr { len: bytes.len() as u8, buf }
        } else {
            Value::HeapStr(std::rc::Rc::from(s))
        }
    }

    #[inline]
    pub fn from_string(s: String) -> Self {
        if s.len() <= 15 {
            Self::from_str(&s)
        } else {
            Value::HeapStr(std::rc::Rc::from(s))
        }
    }

    #[inline]
    pub fn as_str_opt(&self) -> Option<&str> {
        match self {
            Value::InlineStr { len, buf } => {
                std::str::from_utf8(&buf[..*len as usize]).ok()
            }
            Value::HeapStr(s) => Some(s.as_ref()),
            _ => None,
        }
    }

    #[inline]
    pub fn to_num(&self) -> f64 {
        match self {
            Value::Num(n) => if n.is_nan() { 0.0 } else { *n },
            Value::Bool(b) => if *b { 1.0 } else { 0.0 },
            Value::InlineStr { .. } | Value::HeapStr(_) => {
                let s = self.as_str_opt().unwrap_or("");
                let t = s.trim();
                if t.is_empty() {
                    0.0
                } else {
                    match t.parse::<f64>() {
                        Ok(n) if !n.is_nan() => n,
                        _ => 0.0,
                    }
                }
            }
        }
    }

    #[inline]
    pub fn to_str(&self) -> String {
        match self {
            Value::InlineStr { .. } | Value::HeapStr(_) => {
                self.as_str_opt().unwrap_or("").to_string()
            }
            Value::Bool(b) => if *b { "true".to_string() } else { "false".to_string() },
            Value::Num(n) => {
                if n.is_nan() {
                    "NaN".to_string()
                } else if *n == 0.0 {
                    "0".to_string()
                } else if n.is_infinite() {
                    if *n > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() }
                } else {
                    format!("{n}")
                }
            }
        }
    }

    #[inline]
    pub fn to_bool(&self) -> bool {
        match self {
            Value::Bool(b) => *b,
            Value::Num(n) => *n != 0.0 && !n.is_nan(),
            Value::InlineStr { .. } | Value::HeapStr(_) => {
                let s = self.as_str_opt().unwrap_or("");
                !(s.is_empty() || s == "0" || s.eq_ignore_ascii_case("false"))
            }
        }
    }

    #[inline]
    pub fn as_strict_num(&self) -> Option<f64> {
        match self {
            Value::Num(n) => if n.is_nan() { None } else { Some(*n) },
            Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
            Value::InlineStr { .. } | Value::HeapStr(_) => {
                str_as_strict_num(self.as_str_opt().unwrap_or(""))
            }
        }
    }
}

#[inline]
pub fn scratch_eq(a: &Value, b: &Value) -> bool {
    if let (Value::Num(x), Value::Num(y)) = (a, b) {
        return *x == *y;
    }
    if let (Some(sa), Some(sb)) = (a.as_str_opt(), b.as_str_opt()) {
        if let (Some(x), Some(y)) = (str_as_strict_num(sa), str_as_strict_num(sb)) {
            return x == y;
        }
        return scratch_str_eq_ci(sa, sb);
    }
    if let (Some(x), Some(y)) = (a.as_strict_num(), b.as_strict_num()) {
        return x == y;
    }
    match (a.as_str_opt(), b.as_str_opt()) {
        (Some(sa), Some(sb)) => scratch_str_eq_ci(sa, sb),
        (Some(sa), None) => scratch_str_eq_ci(sa, &b.to_str()),
        (None, Some(sb)) => scratch_str_eq_ci(&a.to_str(), sb),
        (None, None) => scratch_str_eq_ci(&a.to_str(), &b.to_str()),
    }
}

#[inline]
pub fn scratch_lt(a: &Value, b: &Value) -> bool {
    if let (Value::Num(x), Value::Num(y)) = (a, b) {
        return *x < *y;
    }
    if let (Some(sa), Some(sb)) = (a.as_str_opt(), b.as_str_opt()) {
        if let (Some(x), Some(y)) = (str_as_strict_num(sa), str_as_strict_num(sb)) {
            return x < y;
        }
        return scratch_str_cmp_ci(sa, sb) == std::cmp::Ordering::Less;
    }
    if let (Some(x), Some(y)) = (a.as_strict_num(), b.as_strict_num()) {
        return x < y;
    }
    match (a.as_str_opt(), b.as_str_opt()) {
        (Some(sa), Some(sb)) => scratch_str_cmp_ci(sa, sb) == std::cmp::Ordering::Less,
        (Some(sa), None) => scratch_str_cmp_ci(sa, &b.to_str()) == std::cmp::Ordering::Less,
        (None, Some(sb)) => scratch_str_cmp_ci(&a.to_str(), sb) == std::cmp::Ordering::Less,
        (None, None) => scratch_str_cmp_ci(&a.to_str(), &b.to_str()) == std::cmp::Ordering::Less,
    }
}

#[inline]
pub fn scratch_gt(a: &Value, b: &Value) -> bool {
    if let (Value::Num(x), Value::Num(y)) = (a, b) {
        return *x > *y;
    }
    if let (Some(sa), Some(sb)) = (a.as_str_opt(), b.as_str_opt()) {
        if let (Some(x), Some(y)) = (str_as_strict_num(sa), str_as_strict_num(sb)) {
            return x > y;
        }
        return scratch_str_cmp_ci(sa, sb) == std::cmp::Ordering::Greater;
    }
    if let (Some(x), Some(y)) = (a.as_strict_num(), b.as_strict_num()) {
        return x > y;
    }
    match (a.as_str_opt(), b.as_str_opt()) {
        (Some(sa), Some(sb)) => scratch_str_cmp_ci(sa, sb) == std::cmp::Ordering::Greater,
        (Some(sa), None) => scratch_str_cmp_ci(sa, &b.to_str()) == std::cmp::Ordering::Greater,
        (None, Some(sb)) => scratch_str_cmp_ci(&a.to_str(), sb) == std::cmp::Ordering::Greater,
        (None, None) => scratch_str_cmp_ci(&a.to_str(), &b.to_str()) == std::cmp::Ordering::Greater,
    }
}

#[inline]
pub fn scratch_mod(a: f64, b: f64) -> f64 {
    let mut r = a % b;
    if r != 0.0 && !r.is_nan() && ((r < 0.0) != (b < 0.0)) {
        r += b;
    }
    r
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

#[inline]
pub fn list_f64_get(list: &[f64], idx_1based: f64) -> f64 {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list[(i - 1) as usize]
    } else {
        0.0
    }
}

#[inline]
pub fn list_f64_replace(list: &mut [f64], idx_1based: f64, val: f64) {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list[(i - 1) as usize] = val;
    }
}

#[inline]
pub fn list_f64_delete(list: &mut Vec<f64>, idx_1based: f64) {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list.remove((i - 1) as usize);
    }
}

#[inline]
pub fn list_f64_insert(list: &mut Vec<f64>, idx_1based: f64, val: f64) {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() + 1 {
        list.insert((i - 1) as usize, val);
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

#[inline]
pub fn list_val_get(list: &[Value], idx_1based: f64) -> Value {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list[(i - 1) as usize].clone()
    } else {
        Value::empty_str()
    }
}

#[inline]
pub fn list_val_get_num(list: &[Value], idx_1based: f64) -> f64 {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list[(i - 1) as usize].to_num()
    } else {
        0.0
    }
}

#[inline]
pub fn list_val_replace(list: &mut [Value], idx_1based: f64, val: Value) {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list[(i - 1) as usize] = val;
    }
}

#[inline]
pub fn list_val_delete(list: &mut Vec<Value>, idx_1based: f64) {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() {
        list.remove((i - 1) as usize);
    }
}

#[inline]
pub fn list_val_insert(list: &mut Vec<Value>, idx_1based: f64, val: Value) {
    let i = idx_1based.floor() as isize;
    if i >= 1 && (i as usize) <= list.len() + 1 {
        list.insert((i - 1) as usize, val);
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

    /// Rasterize current pen lines onto a 480x360 RGB PPM image for visual verification.
    pub fn write_ppm(&self, path: &str) -> std::io::Result<()> {
        const W: usize = 480;
        const H: usize = 360;
        let mut fb = vec![255u8; W * H * 3];
        for l in &self.lines {
            let x0 = l.x0 + 240.0;
            let y0 = 180.0 - l.y0;
            let x1 = l.x1 + 240.0;
            let y1 = 180.0 - l.y1;
            let dx = x1 - x0;
            let dy = y1 - y0;
            let steps = dx.abs().max(dy.abs()).ceil().max(1.0) as usize;
            let r = (l.diameter * 0.5).max(0.5) as i32;
            for s in 0..=steps {
                let t = s as f32 / steps as f32;
                let cx = (x0 + dx * t).round() as i32;
                let cy = (y0 + dy * t).round() as i32;
                for oy in -r..=r {
                    let py = cy + oy;
                    if py < 0 || py >= H as i32 { continue; }
                    for ox in -r..=r {
                        if ox * ox + oy * oy > r * r + 1 { continue; }
                        let px = cx + ox;
                        if px < 0 || px >= W as i32 { continue; }
                        let idx = (py as usize * W + px as usize) * 3;
                        fb[idx] = l.rgba[0];
                        fb[idx + 1] = l.rgba[1];
                        fb[idx + 2] = l.rgba[2];
                    }
                }
            }
        }
        use std::io::Write;
        let mut f = std::fs::File::create(path)?;
        write!(f, "P6\n{W} {H}\n255\n")?;
        f.write_all(&fb)?;
        Ok(())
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
        }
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
        self.pen_rgba = [r, g, b, if a == 0 { 255 } else { a }];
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
"#;
