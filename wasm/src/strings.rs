use std::collections::HashMap;
use wasm_bindgen::prelude::*;

/// Scratch-compatible numeric string parser (mirrors `Cast.toNumber`).
#[inline]
pub fn scratch_str_to_f64(s: &str) -> f64 {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).map(|v| v as f64).unwrap_or(0.0);
    }
    if let Some(bin) = trimmed.strip_prefix("0b").or_else(|| trimmed.strip_prefix("0B")) {
        return u64::from_str_radix(bin, 2).map(|v| v as f64).unwrap_or(0.0);
    }
    if let Some(oct) = trimmed.strip_prefix("0o").or_else(|| trimmed.strip_prefix("0O")) {
        return u64::from_str_radix(oct, 8).map(|v| v as f64).unwrap_or(0.0);
    }
    match trimmed.parse::<f64>() {
        Ok(v) if !v.is_nan() => v,
        _ => 0.0,
    }
}

#[inline]
fn try_parse_scratch_num(s: &str) -> Option<f64> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).ok().map(|v| v as f64);
    }
    if let Some(bin) = trimmed.strip_prefix("0b").or_else(|| trimmed.strip_prefix("0B")) {
        return u64::from_str_radix(bin, 2).ok().map(|v| v as f64);
    }
    if let Some(oct) = trimmed.strip_prefix("0o").or_else(|| trimmed.strip_prefix("0O")) {
        return u64::from_str_radix(oct, 8).ok().map(|v| v as f64);
    }
    match trimmed.parse::<f64>() {
        Ok(v) if !v.is_nan() => Some(v),
        _ => None,
    }
}

/// Rust WASM String Interning Pool for Scratch string operations inside WASM JIT.
///
/// Handle `0` is always the empty string `""`. Strings can be interned persistently
/// (compile-time constants) or ephemerally per procedure invocation and reclaimed
/// via `mark()` / `reset_to_mark()` in O(delta) with zero JS GC churn.
#[wasm_bindgen]
pub struct StringPool {
    strings: Vec<String>,
    index: HashMap<String, u32>,
    /// Scratchpad buffer of `i32` string handles for WASM JIT string variables (up to 64 vars).
    jit_str_vars: Vec<i32>,
    /// Direct WASM-to-WASM string list slots (up to 64 lists), each storing `StringPool` handles.
    str_lists: Vec<Vec<u32>>,
}

const MAX_POOL_STRINGS: usize = 65_536;

#[wasm_bindgen]
impl StringPool {
    #[wasm_bindgen(constructor)]
    pub fn new() -> StringPool {
        let mut strings = Vec::with_capacity(256);
        let mut index = HashMap::with_capacity(256);
        strings.push(String::new());
        index.insert(String::new(), 0);
        StringPool {
            strings,
            index,
            jit_str_vars: vec![0; 64],
            str_lists: (0..64).map(|_| Vec::new()).collect(),
        }
    }

    pub fn jit_str_vars_ptr(&self) -> u32 {
        self.jit_str_vars.as_ptr() as u32
    }

    pub fn len(&self) -> u32 {
        self.strings.len() as u32
    }

    pub fn mark(&self) -> u32 {
        self.strings.len() as u32
    }

    pub fn reset_to_mark(&mut self, mark: u32) {
        let target = (mark as usize).max(1);
        while self.strings.len() > target {
            if let Some(removed) = self.strings.pop() {
                self.index.remove(&removed);
            }
        }
    }

    pub fn intern(&mut self, s: &str) -> u32 {
        if s.is_empty() {
            return 0;
        }
        if let Some(&id) = self.index.get(s) {
            return id;
        }
        if self.strings.len() >= MAX_POOL_STRINGS {
            // Soft-evict transient tail past the first 4096 constant slots
            self.reset_to_mark(4096);
        }
        let id = self.strings.len() as u32;
        let owned = s.to_owned();
        self.index.insert(owned.clone(), id);
        self.strings.push(owned);
        id
    }

    pub fn get(&self, handle: u32) -> String {
        self.strings
            .get(handle as usize)
            .cloned()
            .unwrap_or_default()
    }

    pub fn join(&mut self, a: u32, b: u32) -> u32 {
        let sa = self.strings.get(a as usize).map(|s| s.as_str()).unwrap_or("");
        let sb = self.strings.get(b as usize).map(|s| s.as_str()).unwrap_or("");
        if sa.is_empty() {
            return b;
        }
        if sb.is_empty() {
            return a;
        }
        let mut out = String::with_capacity(sa.len() + sb.len());
        out.push_str(sa);
        out.push_str(sb);
        self.intern(&out)
    }

    pub fn letter_of(&mut self, handle: u32, index_1based: f64) -> u32 {
        if !index_1based.is_finite() {
            return 0;
        }
        let idx = index_1based.trunc() as i64 - 1;
        if idx < 0 {
            return 0;
        }
        let s = match self.strings.get(handle as usize) {
            Some(v) => v.as_str(),
            None => return 0,
        };
        // Match JS `str[idx]` UTF-16 code unit indexing (fast path for ASCII!)
        if s.is_ascii() {
            let bytes = s.as_bytes();
            let u = idx as usize;
            if u >= bytes.len() {
                return 0;
            }
            let ch = [bytes[u]];
            let slice = unsafe { std::str::from_utf8_unchecked(&ch) };
            return self.intern(slice);
        }
        let target = idx as usize;
        let mut pos = 0usize;
        for ch in s.chars() {
            let u16_len = ch.len_utf16();
            if target >= pos && target < pos + u16_len {
                let mut buf = [0u8; 4];
                let slice = ch.encode_utf8(&mut buf);
                return self.intern(slice);
            }
            pos += u16_len;
        }
        0
    }

    pub fn length_of(&self, handle: u32) -> f64 {
        let s = match self.strings.get(handle as usize) {
            Some(v) => v.as_str(),
            None => return 0.0,
        };
        if s.is_ascii() {
            return s.len() as f64;
        }
        s.encode_utf16().count() as f64
    }

    pub fn equals_ci(&self, a: u32, b: u32) -> i32 {
        if a == b {
            return 1;
        }
        let sa = self.strings.get(a as usize).map(|s| s.as_str()).unwrap_or("");
        let sb = self.strings.get(b as usize).map(|s| s.as_str()).unwrap_or("");
        if sa == sb {
            return 1;
        }
        // Scratch equality: if both parse as finite numbers, compare numerically
        if let (Some(na), Some(nb)) = (try_parse_scratch_num(sa), try_parse_scratch_num(sb)) {
            return if na == nb { 1 } else { 0 };
        }
        if sa.is_ascii() && sb.is_ascii() {
            return if sa.eq_ignore_ascii_case(sb) { 1 } else { 0 };
        }
        if sa.to_lowercase() == sb.to_lowercase() {
            1
        } else {
            0
        }
    }

    pub fn contains_ci(&self, haystack: u32, needle: u32) -> i32 {
        let sh = self.strings.get(haystack as usize).map(|s| s.as_str()).unwrap_or("");
        let sn = self.strings.get(needle as usize).map(|s| s.as_str()).unwrap_or("");
        if sn.is_empty() {
            return 1;
        }
        if sh.len() < sn.len() && sh.is_ascii() && sn.is_ascii() {
            return 0;
        }
        if sh.is_ascii() && sn.is_ascii() {
            let hb = sh.as_bytes();
            let nb = sn.as_bytes();
            let end = hb.len() - nb.len();
            for i in 0..=end {
                if hb[i..i + nb.len()].eq_ignore_ascii_case(nb) {
                    return 1;
                }
            }
            return 0;
        }
        if sh.to_lowercase().contains(&sn.to_lowercase()) {
            1
        } else {
            0
        }
    }

    pub fn from_f64(&mut self, n: f64) -> u32 {
        if n == 0.0 {
            return self.intern("0");
        }
        if n.is_nan() {
            return self.intern("NaN");
        }
        if n.is_infinite() {
            return self.intern(if n.is_sign_positive() { "Infinity" } else { "-Infinity" });
        }
        // Integer fast path
        if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
            let iv = n as i64;
            let s = iv.to_string();
            return self.intern(&s);
        }
        let s = n.to_string();
        self.intern(&s)
    }

    pub fn to_f64(&self, handle: u32) -> f64 {
        let s = match self.strings.get(handle as usize) {
            Some(v) => v.as_str(),
            None => return 0.0,
        };
        scratch_str_to_f64(s)
    }

    pub fn to_bool(&self, handle: u32) -> i32 {
        let s = match self.strings.get(handle as usize) {
            Some(v) => v.as_str(),
            None => return 0,
        };
        if s.is_empty() || s == "0" || s.eq_ignore_ascii_case("false") {
            0
        } else {
            1
        }
    }

    pub fn clear_str_list(&mut self, slot: u32) {
        if let Some(list) = self.str_lists.get_mut(slot as usize) {
            list.clear();
        }
    }

    pub fn push_str_list_str(&mut self, slot: u32, s: &str) {
        let h = self.intern(s);
        if let Some(list) = self.str_lists.get_mut(slot as usize) {
            list.push(h);
        }
    }

    pub fn len_str_list(&self, slot: u32) -> u32 {
        self.str_lists.get(slot as usize).map(|v| v.len() as u32).unwrap_or(0)
    }

    pub fn get_str_list_item(&self, slot: u32, idx0: u32) -> String {
        let h = self
            .str_lists
            .get(slot as usize)
            .and_then(|v| v.get(idx0 as usize))
            .copied()
            .unwrap_or(0);
        self.get(h)
    }

    pub fn bind_for_jit(&mut self) {
        unsafe {
            ACTIVE_STR_POOL_PTR = self as *mut StringPool as usize;
            ACTIVE_STR_POOL_DEPTH += 1;
        }
    }

    pub fn unbind_for_jit(&mut self) {
        unsafe {
            if ACTIVE_STR_POOL_DEPTH > 0 {
                ACTIVE_STR_POOL_DEPTH -= 1;
            }
            if ACTIVE_STR_POOL_DEPTH == 0 {
                ACTIVE_STR_POOL_PTR = 0;
            }
        }
    }
}

static mut ACTIVE_STR_POOL_PTR: usize = 0;
static mut ACTIVE_STR_POOL_DEPTH: u32 = 0;

#[wasm_bindgen]
pub fn jit_str_join(a: u32, b: u32) -> u32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        (&mut *(ACTIVE_STR_POOL_PTR as *mut StringPool)).join(a, b)
    }
}

#[wasm_bindgen]
pub fn jit_str_letter(h: u32, idx1: f64) -> u32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        (&mut *(ACTIVE_STR_POOL_PTR as *mut StringPool)).letter_of(h, idx1)
    }
}

#[wasm_bindgen]
pub fn jit_str_len(h: u32) -> f64 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0.0;
        }
        (&*(ACTIVE_STR_POOL_PTR as *const StringPool)).length_of(h)
    }
}

#[wasm_bindgen]
pub fn jit_str_eq(a: u32, b: u32) -> i32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        (&*(ACTIVE_STR_POOL_PTR as *const StringPool)).equals_ci(a, b)
    }
}

#[wasm_bindgen]
pub fn jit_str_contains(hay: u32, needle: u32) -> i32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        (&*(ACTIVE_STR_POOL_PTR as *const StringPool)).contains_ci(hay, needle)
    }
}

#[wasm_bindgen]
pub fn jit_str_from_f64(n: f64) -> u32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        (&mut *(ACTIVE_STR_POOL_PTR as *mut StringPool)).from_f64(n)
    }
}

#[wasm_bindgen]
pub fn jit_str_to_f64(h: u32) -> f64 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0.0;
        }
        (&*(ACTIVE_STR_POOL_PTR as *const StringPool)).to_f64(h)
    }
}

#[wasm_bindgen]
pub fn jit_str_to_bool(h: u32) -> i32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        (&*(ACTIVE_STR_POOL_PTR as *const StringPool)).to_bool(h)
    }
}

/// Scratch-accurate `<` / `>` comparison helper:
/// If both strings parse as finite non-whitespace numbers, compare numerically;
/// otherwise compare case-insensitively (matching Scratch 3.0 `Cast.compare`).
fn scratch_compare_str(a: &str, b: &str) -> std::cmp::Ordering {
    let at = a.trim();
    let bt = b.trim();
    if !at.is_empty() && !bt.is_empty() {
        if let (Ok(na), Ok(nb)) = (at.parse::<f64>(), bt.parse::<f64>()) {
            if !na.is_nan() && !nb.is_nan() {
                return na.partial_cmp(&nb).unwrap_or(std::cmp::Ordering::Equal);
            }
        }
    }
    let mut ia = a.chars().flat_map(|c| c.to_lowercase());
    let mut ib = b.chars().flat_map(|c| c.to_lowercase());
    loop {
        match (ia.next(), ib.next()) {
            (Some(ca), Some(cb)) if ca == cb => continue,
            (Some(ca), Some(cb)) => return ca.cmp(&cb),
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, None) => return std::cmp::Ordering::Equal,
        }
    }
}

#[wasm_bindgen]
pub fn jit_str_lt(a: u32, b: u32) -> i32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        let pool = &*(ACTIVE_STR_POOL_PTR as *const StringPool);
        let sa = pool.strings.get(a as usize).map(String::as_str).unwrap_or("");
        let sb = pool.strings.get(b as usize).map(String::as_str).unwrap_or("");
        if scratch_compare_str(sa, sb) == std::cmp::Ordering::Less { 1 } else { 0 }
    }
}

#[wasm_bindgen]
pub fn jit_str_gt(a: u32, b: u32) -> i32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 {
            return 0;
        }
        let pool = &*(ACTIVE_STR_POOL_PTR as *const StringPool);
        let sa = pool.strings.get(a as usize).map(String::as_str).unwrap_or("");
        let sb = pool.strings.get(b as usize).map(String::as_str).unwrap_or("");
        if scratch_compare_str(sa, sb) == std::cmp::Ordering::Greater { 1 } else { 0 }
    }
}

/// Direct WASM-to-WASM string list read: `item (idx1) of [slot]` -> `StringPool` handle.
#[wasm_bindgen]
pub fn jit_slist_get(slot: i32, idx1: f64) -> i32 {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 || slot < 0 {
            return 0;
        }
        let pool = &*(ACTIVE_STR_POOL_PTR as *const StringPool);
        let Some(list) = pool.str_lists.get(slot as usize) else {
            return 0;
        };
        let idx = (idx1.trunc() as isize) - 1;
        if idx < 0 || (idx as usize) >= list.len() {
            return 0;
        }
        list[idx as usize] as i32
    }
}

/// Direct WASM-to-WASM string list push: `add (handle) to [slot]`.
#[wasm_bindgen]
pub fn jit_slist_push(slot: i32, handle: i32) {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 || slot < 0 {
            return;
        }
        let pool = &mut *(ACTIVE_STR_POOL_PTR as *mut StringPool);
        if let Some(list) = pool.str_lists.get_mut(slot as usize) {
            list.push(handle as u32);
        }
    }
}

/// Direct WASM-to-WASM string list replace: `replace item (idx1) of [slot] with (handle)`.
#[wasm_bindgen]
pub fn jit_slist_set(slot: i32, idx1: f64, handle: i32) {
    unsafe {
        if ACTIVE_STR_POOL_PTR == 0 || slot < 0 {
            return;
        }
        let pool = &mut *(ACTIVE_STR_POOL_PTR as *mut StringPool);
        let Some(list) = pool.str_lists.get_mut(slot as usize) else {
            return;
        };
        let idx = (idx1.trunc() as isize) - 1;
        if idx >= 0 && (idx as usize) < list.len() {
            list[idx as usize] = handle as u32;
        }
    }
}
