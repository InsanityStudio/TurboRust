use js_sys::Float64Array;
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use wasm_bindgen::prelude::*;

mod blockly_layout;
mod blockly_render;
mod blockly_spatial;
mod frame_batch;
mod ir_opt;
mod jit;
mod paint;
mod pen;
mod spatial;
mod strings;
pub use blockly_layout::BlocklyLayoutEngine;
pub use blockly_render::BlocklyRenderPacker;
pub use blockly_spatial::{BlocklySpatialIndex, ConnectionGrid};
pub use frame_batch::SpriteBatchBuffer;
pub use ir_opt::{
    fold_numeric_op, jit_acos, jit_asin, jit_atan, jit_cos, jit_exp, jit_ln, jit_log10, jit_pow10,
    jit_sin, jit_tan,
};
pub use paint::{
    paint_diff_dirty_rect_rgba, paint_extract_svg_viewbox, paint_find_tight_bounds_rgba,
    paint_flood_fill_rgba, paint_hash_str_hex, paint_preprocess_svg, paint_simplify_polyline,
    paint_stamp_brush_rgba, PaintSpatialIndex,
};
pub use pen::{
    jit_pen_chg_x, jit_pen_chg_y, jit_pen_get_a, jit_pen_get_b, jit_pen_get_diam, jit_pen_get_g,
    jit_pen_get_r, jit_pen_get_x, jit_pen_get_y, jit_pen_set_color_num, jit_pen_set_down,
    jit_pen_set_size, jit_pen_set_x, jit_pen_set_xy, jit_pen_set_y, jit_pen_sync_xy,
    jit_pen_unbind, PenBuffer,
};
pub use spatial::{compute_transforms_batch, SpatialGrid};
pub use strings::{
    jit_slist_get, jit_slist_push, jit_slist_set, jit_str_contains, jit_str_eq, jit_str_from_f64,
    jit_str_gt, jit_str_join, jit_str_len, jit_str_letter, jit_str_lt, jit_str_to_bool,
    jit_str_to_f64, jit_vlist_contains_num, jit_vlist_contains_str, jit_vlist_delete,
    jit_vlist_delete_all, jit_vlist_get_num, jit_vlist_get_str, jit_vlist_index_of_num,
    jit_vlist_index_of_str, jit_vlist_insert_num, jit_vlist_insert_str, jit_vlist_len,
    jit_vlist_push_num, jit_vlist_push_str, jit_vlist_set_num, jit_vlist_set_str, StringPool,
};
use spatial::QuantizedColorMask;

/// Compile a TurboRust compact numeric IR stream into a valid WebAssembly 1.0 `.wasm` module
/// sharing `env.memory` with `FastListStore`.
#[wasm_bindgen]
pub fn compile_scratch_ir_to_wasm(ir: &[u8], f64_consts: &[f64]) -> Result<Vec<u8>, JsValue> {
    jit::compile_ir_to_wasm(ir, f64_consts).map_err(|e| JsValue::from_str(&e))
}

/// Compile a multi-procedure sprite IR bundle into ONE shared WebAssembly 1.0 `.wasm` module
/// so procedures call each other via native WASM `call` instructions with zero JS crossings.
#[wasm_bindgen]
pub fn compile_multi_scratch_ir_to_wasm(bundle: &[u8], f64_consts: &[f64]) -> Result<Vec<u8>, JsValue> {
    jit::compile_multi_ir_to_wasm(bundle, f64_consts).map_err(|e| JsValue::from_str(&e))
}

/// Fast non-cryptographic FxHash-style hasher for short Scratch list IDs.
#[derive(Default)]
struct FastStrHasher(u64);

impl Hasher for FastStrHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        const K: u64 = 0x517cc1b727220a95;
        let mut h = self.0;
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_ne_bytes(chunk.try_into().unwrap());
            h = (h.rotate_left(5) ^ word).wrapping_mul(K);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            let mut tail = 0u64;
            for (i, &b) in rem.iter().enumerate() {
                tail |= (b as u64) << (i * 8);
            }
            h = (h.rotate_left(5) ^ tail).wrapping_mul(K);
        }
        self.0 = h;
    }
}

type FastHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FastStrHasher>>;

#[inline]
fn canonical_f64_bits(v: f64) -> u64 {
    if v == 0.0 {
        0u64
    } else {
        v.to_bits()
    }
}

#[inline]
fn hash_u64_slot(bits: u64, mask: usize) -> usize {
    // SplitMix64 avalanche finalizer: completely eliminates clustering on sequential f64 mantissas
    let mut z = bits.wrapping_add(0x9e3779b97f4a7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
    ((z ^ (z >> 31)) as usize) & mask
}

#[inline]
fn find_f64_index(slice: &[f64], target: f64) -> i32 {
    if target.is_nan() {
        for (i, &v) in slice.iter().enumerate() {
            if v.is_nan() {
                return i as i32;
            }
        }
        return -1;
    }

    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        let len = slice.len();
        let ptr = slice.as_ptr();
        let needle = f64x2_splat(target);
        let mut i = 0usize;
        while i + 8 <= len {
            unsafe {
                let m0 = f64x2_eq(v128_load(ptr.add(i) as *const v128), needle);
                let m1 = f64x2_eq(v128_load(ptr.add(i + 2) as *const v128), needle);
                let m2 = f64x2_eq(v128_load(ptr.add(i + 4) as *const v128), needle);
                let m3 = f64x2_eq(v128_load(ptr.add(i + 6) as *const v128), needle);
                let any = v128_or(v128_or(m0, m1), v128_or(m2, m3));
                if v128_any_true(any) {
                    for k in 0..8 {
                        if *ptr.add(i + k) == target {
                            return (i + k) as i32;
                        }
                    }
                }
            }
            i += 8;
        }
        while i + 4 <= len {
            unsafe {
                let v0 = v128_load(ptr.add(i) as *const v128);
                let v1 = v128_load(ptr.add(i + 2) as *const v128);
                let m0 = f64x2_eq(v0, needle);
                let m1 = f64x2_eq(v1, needle);
                if v128_any_true(v128_or(m0, m1)) {
                    if *ptr.add(i) == target {
                        return i as i32;
                    }
                    if *ptr.add(i + 1) == target {
                        return (i + 1) as i32;
                    }
                    if *ptr.add(i + 2) == target {
                        return (i + 2) as i32;
                    }
                    return (i + 3) as i32;
                }
            }
            i += 4;
        }
        while i < len {
            if unsafe { *ptr.add(i) } == target {
                return i as i32;
            }
            i += 1;
        }
        return -1;
    }

    #[cfg(not(target_feature = "simd128"))]
    {
        let len = slice.len();
        let mut i = 0usize;
        while i + 4 <= len {
            let a = slice[i] == target;
            let b = slice[i + 1] == target;
            let c = slice[i + 2] == target;
            let d = slice[i + 3] == target;
            if a | b | c | d {
                if a {
                    return i as i32;
                }
                if b {
                    return (i + 1) as i32;
                }
                if c {
                    return (i + 2) as i32;
                }
                return (i + 3) as i32;
            }
            i += 4;
        }
        while i < len {
            if slice[i] == target {
                return i as i32;
            }
            i += 1;
        }
        -1
    }
}

struct FastList {
    data: Vec<f64>,
    // Adaptive open-addressing hash index for repeated O(1) lookups on unmodified lists.
    // `index_vals[slot] == 0` means empty; otherwise holds `(first_0based_index + 1)`.
    index_keys: Vec<u64>,
    index_vals: Vec<u32>,
    index_mask: usize,
    index_valid: bool,
    search_streak: u32,
}

impl FastList {
    #[inline]
    fn new(initial_cap: usize) -> Self {
        FastList {
            data: Vec::with_capacity(initial_cap),
            index_keys: Vec::new(),
            index_vals: Vec::new(),
            index_mask: 0,
            index_valid: false,
            search_streak: 0,
        }
    }

    #[inline]
    fn invalidate_index(&mut self) {
        self.index_valid = false;
        self.search_streak = 0;
    }

    #[inline]
    fn sync_len(&mut self, new_len: usize) {
        if new_len <= self.data.capacity() {
            // SAFETY: f64 has no drop glue and JS writes elements into `[0..new_len]`
            // directly in the linear-memory Float64Array view before incrementing length.
            unsafe {
                self.data.set_len(new_len);
            }
        }
    }

    fn build_index(&mut self) {
        let len = self.data.len();
        if len == 0 {
            self.index_valid = false;
            return;
        }
        let mut table_size = (len.saturating_mul(2)).next_power_of_two();
        if table_size < 32 {
            table_size = 32;
        }
        let mask = table_size - 1;
        self.index_keys.clear();
        self.index_keys.resize(table_size, 0);
        self.index_vals.clear();
        self.index_vals.resize(table_size, 0);
        self.index_mask = mask;

        for (i, &val) in self.data.iter().enumerate() {
            if val.is_nan() {
                continue;
            }
            let bits = canonical_f64_bits(val);
            let mut slot = hash_u64_slot(bits, mask);
            loop {
                let existing = self.index_vals[slot];
                if existing == 0 {
                    self.index_keys[slot] = bits;
                    self.index_vals[slot] = (i as u32) + 1;
                    break;
                }
                if self.index_keys[slot] == bits {
                    // Keep earliest index for Scratch `item # of` parity
                    break;
                }
                slot = (slot + 1) & mask;
            }
        }
        self.index_valid = true;
    }

    #[inline]
    fn lookup_indexed(&self, target: f64) -> i32 {
        let bits = canonical_f64_bits(target);
        let mask = self.index_mask;
        let mut slot = hash_u64_slot(bits, mask);
        loop {
            let val = self.index_vals[slot];
            if val == 0 {
                return -1;
            }
            if self.index_keys[slot] == bits {
                return (val - 1) as i32;
            }
            slot = (slot + 1) & mask;
        }
    }

    fn search_adaptive(&mut self, target: f64, mutated: bool) -> i32 {
        if mutated {
            self.invalidate_index();
        }
        if target.is_nan() {
            return find_f64_index(&self.data, target);
        }
        if self.index_valid {
            return self.lookup_indexed(target);
        }
        self.search_streak = self.search_streak.saturating_add(1);
        if self.search_streak >= 2 && self.data.len() >= 16 {
            self.build_index();
            if self.index_valid {
                return self.lookup_indexed(target);
            }
        }
        find_f64_index(&self.data, target)
    }
}

/// Contiguous numeric list store in WebAssembly linear memory, keyed by Scratch list ID,
/// with zero-copy `Float64Array` view pointers for V8 JIT inlining, SIMD128 scanning,
/// `bulk-memory` shifts, and adaptive O(1) hash indexing.
#[wasm_bindgen]
pub struct FastListStore {
    id_to_handle: FastHashMap<String, usize>,
    slots: Vec<Option<FastList>>,
    free_slots: Vec<usize>,
    /// Shared linear-memory scratchpad for JIT-compiled Scratch warp procedures.
    jit_vars: Vec<f64>,
    /// Shared `(ptr, len)` descriptor table for up to 64 lists accessed by JIT procedures.
    jit_lists: Vec<i32>,
    /// Maps JIT list slot index (0..63) -> FastListStore handle for direct WASM-to-WASM list ops.
    jit_slot_handles: Vec<u32>,
}

impl FastListStore {
    #[inline]
    fn get_or_insert_slot(&mut self, id: &str) -> usize {
        if let Some(&handle) = self.id_to_handle.get(id) {
            return handle;
        }
        let handle = if let Some(reused) = self.free_slots.pop() {
            self.slots[reused] = Some(FastList::new(64));
            reused
        } else {
            let idx = self.slots.len();
            self.slots.push(Some(FastList::new(64)));
            idx
        };
        self.id_to_handle.insert(id.to_owned(), handle);
        handle
    }

    #[inline]
    fn slot_ref(&self, handle: usize) -> Option<&FastList> {
        self.slots.get(handle).and_then(|s| s.as_ref())
    }

    #[inline]
    fn slot_mut(&mut self, handle: usize) -> Option<&mut FastList> {
        self.slots.get_mut(handle).and_then(|s| s.as_mut())
    }
}

#[wasm_bindgen]
impl FastListStore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> FastListStore {
        FastListStore {
            id_to_handle: FastHashMap::default(),
            slots: Vec::with_capacity(64),
            free_slots: Vec::new(),
            jit_vars: vec![0.0f64; 512],
            jit_lists: vec![0i32; 128],
            jit_slot_handles: vec![u32::MAX; 64],
        }
    }

    pub fn bind_for_jit(&mut self) {
        unsafe {
            ACTIVE_LIST_STORE_PTR = self as *mut FastListStore as usize;
            ACTIVE_LIST_STORE_DEPTH += 1;
        }
    }

    pub fn unbind_for_jit(&mut self) {
        unsafe {
            if ACTIVE_LIST_STORE_DEPTH > 0 {
                ACTIVE_LIST_STORE_DEPTH -= 1;
            }
            if ACTIVE_LIST_STORE_DEPTH == 0 {
                ACTIVE_LIST_STORE_PTR = 0;
            }
        }
    }

    pub fn jit_vars_ptr(&self) -> u32 {
        self.jit_vars.as_ptr() as u32
    }

    pub fn jit_lists_ptr(&self) -> u32 {
        self.jit_lists.as_ptr() as u32
    }

    pub fn sync_len_by_handle(&mut self, handle: u32, new_len: u32) {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.sync_len(new_len as usize);
        }
    }

    pub fn write_jit_list_meta(&mut self, slot: u32, handle: u32) {
        let slot_idx = slot as usize;
        let s = slot_idx * 2;
        if s + 1 >= self.jit_lists.len() {
            return;
        }
        if slot_idx < self.jit_slot_handles.len() {
            self.jit_slot_handles[slot_idx] = handle;
        }
        let (ptr, len) = match self.slot_ref(handle as usize) {
            Some(list) => (list.data.as_ptr() as i32, list.data.len() as i32),
            None => (0, 0),
        };
        self.jit_lists[s] = ptr;
        self.jit_lists[s + 1] = len;
    }

    pub fn write_jit_list_len(&mut self, slot: u32, len: u32) {
        let s = (slot as usize) * 2;
        if s + 1 < self.jit_lists.len() {
            self.jit_lists[s] = 0;
            self.jit_lists[s + 1] = len as i32;
        }
    }

    pub fn mark_dirty_by_handle(&mut self, handle: u32) {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.invalidate_index();
        }
    }

    /// Resolve or allocate a numeric handle for a Scratch list ID.
    pub fn get_or_create_handle(&mut self, id: &str) -> u32 {
        self.get_or_insert_slot(id) as u32
    }

    /// Raw byte offset of the backing `Vec<f64>` inside Wasm linear memory for zero-copy JS Float64Array views.
    pub fn get_data_ptr_by_handle(&self, handle: u32) -> usize {
        self.slot_ref(handle as usize)
            .map_or(0, |l| l.data.as_ptr() as usize)
    }

    /// Backing capacity (in f64 elements) of a list slot.
    pub fn get_capacity_by_handle(&self, handle: u32) -> usize {
        self.slot_ref(handle as usize)
            .map_or(0, |l| l.data.capacity())
    }

    /// Ensure at least `min_cap` f64 elements of capacity in linear memory and return new capacity.
    pub fn ensure_capacity_by_handle(&mut self, handle: u32, min_cap: usize) -> usize {
        if let Some(list) = self.slot_mut(handle as usize) {
            if list.data.capacity() < min_cap {
                let extra = min_cap - list.data.len();
                list.data.reserve(extra);
            }
            list.data.capacity()
        } else {
            0
        }
    }

    /// Sync length updated from JS direct linear-memory writes, grow capacity if needed, and append `value`.
    pub fn grow_and_push_by_handle(&mut self, handle: u32, current_len: usize, value: f64) -> usize {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.sync_len(current_len);
            list.invalidate_index();
            if list.data.len() == list.data.capacity() {
                let grow_by = list.data.capacity().max(64);
                list.data.reserve(grow_by);
            }
            list.data.push(value);
            list.data.len()
        } else {
            0
        }
    }

    /// Sync length from JS direct writes and perform adaptive SIMD128 / O(1) hash search.
    pub fn index_of_synced_by_handle(
        &mut self,
        handle: u32,
        current_len: usize,
        mutated: bool,
        value: f64,
    ) -> i32 {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.sync_len(current_len);
            list.search_adaptive(value, mutated)
        } else {
            -1
        }
    }

    /// Sync length from JS direct writes and insert at 0-based `index` using `bulk-memory`.
    pub fn insert_synced_by_handle(
        &mut self,
        handle: u32,
        current_len: usize,
        index: usize,
        value: f64,
    ) -> usize {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.sync_len(current_len);
            list.invalidate_index();
            let len = list.data.len();
            if index == len {
                list.data.push(value);
            } else if index < len {
                list.data.insert(index, value);
            }
            list.data.len()
        } else {
            0
        }
    }

    /// Sync length from JS direct writes and delete at 0-based `index` using `bulk-memory`.
    pub fn delete_synced_by_handle(
        &mut self,
        handle: u32,
        current_len: usize,
        index: usize,
    ) -> usize {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.sync_len(current_len);
            list.invalidate_index();
            let len = list.data.len();
            if index < len {
                if index + 1 == len {
                    list.data.pop();
                } else {
                    list.data.remove(index);
                }
            }
            list.data.len()
        } else {
            0
        }
    }

    /// Sync length from JS direct writes and bulk-export as a `Float64Array`.
    pub fn export_synced_by_handle(&mut self, handle: u32, current_len: usize) -> Float64Array {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.sync_len(current_len);
            Float64Array::from(list.data.as_slice())
        } else {
            Float64Array::new_with_length(0)
        }
    }

    /// Returns whether a list with the given ID currently exists in the store.
    pub fn has_list(&self, id: &str) -> bool {
        self.id_to_handle.contains_key(id)
    }

    /// Returns the number of active lists currently stored.
    pub fn list_count(&self) -> usize {
        self.id_to_handle.len()
    }

    /// Replace (or create) a list's contents from a contiguous `Float64Array` / f64 slice.
    pub fn set_list(&mut self, id: &str, values: &[f64]) {
        self.load_f64_slice(id, values);
    }

    /// Bulk-load a `Float64Array` into the list, reusing existing backing capacity.
    pub fn load_f64_slice(&mut self, id: &str, values: &[f64]) {
        let handle = self.get_or_insert_slot(id);
        self.load_f64_slice_by_handle(handle as u32, values);
    }

    /// Bulk-load a `Float64Array` by numeric handle, reusing existing capacity.
    pub fn load_f64_slice_by_handle(&mut self, handle: u32, values: &[f64]) -> bool {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.invalidate_index();
            list.data.clear();
            list.data.extend_from_slice(values);
            true
        } else {
            false
        }
    }

    /// Append a `Float64Array` to the end of a list in bulk.
    pub fn append_f64_slice(&mut self, id: &str, values: &[f64]) -> usize {
        let handle = self.get_or_insert_slot(id);
        if let Some(list) = self.slot_mut(handle) {
            list.invalidate_index();
            list.data.extend_from_slice(values);
            list.data.len()
        } else {
            0
        }
    }

    /// Bulk-export a list's contents as a new `Float64Array` copied from Wasm memory.
    pub fn export_f64_slice(&self, id: &str) -> Float64Array {
        match self
            .id_to_handle
            .get(id)
            .and_then(|&h| self.slot_ref(h))
        {
            Some(list) => Float64Array::from(list.data.as_slice()),
            None => Float64Array::new_with_length(0),
        }
    }

    /// Bulk-export a list's contents by numeric handle as a `Float64Array`.
    pub fn export_f64_slice_by_handle(&self, handle: u32) -> Float64Array {
        match self.slot_ref(handle as usize) {
            Some(list) => Float64Array::from(list.data.as_slice()),
            None => Float64Array::new_with_length(0),
        }
    }

    /// O(1) item read by 0-based index. Returns `undefined` in JS if out of bounds.
    pub fn get_item(&self, id: &str, index: usize) -> Option<f64> {
        let &handle = self.id_to_handle.get(id)?;
        let list = self.slot_ref(handle)?;
        list.data.get(index).copied()
    }

    /// O(1) handle-based read by 0-based index. Returns `NaN` if out of bounds.
    pub fn get_item_by_handle(&self, handle: u32, index: usize) -> f64 {
        match self.slot_ref(handle as usize) {
            Some(list) => list.data.get(index).copied().unwrap_or(f64::NAN),
            None => f64::NAN,
        }
    }

    /// O(1) item replacement by 0-based index. Returns `true` if updated.
    pub fn replace_item(&mut self, id: &str, index: usize, value: f64) -> bool {
        if let Some(&handle) = self.id_to_handle.get(id) {
            self.replace_item_by_handle(handle as u32, index, value)
        } else {
            false
        }
    }

    /// O(1) handle-based item replacement by 0-based index.
    pub fn replace_item_by_handle(&mut self, handle: u32, index: usize, value: f64) -> bool {
        if let Some(list) = self.slot_mut(handle as usize) {
            if let Some(slot) = list.data.get_mut(index) {
                *slot = value;
                list.invalidate_index();
                return true;
            }
        }
        false
    }

    /// Amortized O(1) append to the end of a list. Returns the new list length.
    pub fn push_item(&mut self, id: &str, value: f64) -> usize {
        let handle = self.get_or_insert_slot(id);
        self.push_item_by_handle(handle as u32, value)
    }

    /// Amortized O(1) handle-based append. Returns the new list length.
    pub fn push_item_by_handle(&mut self, handle: u32, value: f64) -> usize {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.invalidate_index();
            list.data.push(value);
            list.data.len()
        } else {
            0
        }
    }

    /// O(1) pop from the end of a list by handle. Returns `NaN` if empty.
    pub fn pop_item_by_handle(&mut self, handle: u32) -> f64 {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.invalidate_index();
            list.data.pop().unwrap_or(f64::NAN)
        } else {
            f64::NAN
        }
    }

    /// Delete item at 0-based `index`.
    pub fn delete_item(&mut self, id: &str, index: usize) -> bool {
        if let Some(&handle) = self.id_to_handle.get(id) {
            self.delete_item_by_handle(handle as u32, index)
        } else {
            false
        }
    }

    /// Handle-based delete at 0-based `index`.
    pub fn delete_item_by_handle(&mut self, handle: u32, index: usize) -> bool {
        if let Some(list) = self.slot_mut(handle as usize) {
            if index < list.data.len() {
                list.invalidate_index();
                if index + 1 == list.data.len() {
                    list.data.pop();
                } else {
                    list.data.remove(index);
                }
                return true;
            }
        }
        false
    }

    /// Insert `value` at 0-based `index` (`0..=len`).
    pub fn insert_item(&mut self, id: &str, index: usize, value: f64) -> bool {
        let handle = self.get_or_insert_slot(id);
        self.insert_item_by_handle(handle as u32, index, value)
    }

    /// Handle-based insert at 0-based `index` (`0..=len`).
    pub fn insert_item_by_handle(&mut self, handle: u32, index: usize, value: f64) -> bool {
        if let Some(list) = self.slot_mut(handle as usize) {
            let len = list.data.len();
            if index == len {
                list.invalidate_index();
                list.data.push(value);
                return true;
            }
            if index < len {
                list.invalidate_index();
                list.data.insert(index, value);
                return true;
            }
        }
        false
    }

    /// O(1) list length lookup.
    pub fn length(&self, id: &str) -> usize {
        match self.id_to_handle.get(id) {
            Some(&handle) => self.length_by_handle(handle as u32),
            None => 0,
        }
    }

    /// O(1) handle-based list length lookup.
    pub fn length_by_handle(&self, handle: u32) -> usize {
        self.slot_ref(handle as usize).map_or(0, |l| l.data.len())
    }

    /// High-speed contiguous SIMD128 scan for `value`. Returns 0-based index, or `-1` if not found.
    pub fn index_of(&self, id: &str, value: f64) -> i32 {
        match self.id_to_handle.get(id) {
            Some(&handle) => self.index_of_by_handle(handle as u32, value),
            None => -1,
        }
    }

    /// High-speed handle-based contiguous SIMD128 scan. Returns 0-based index, or `-1` if not found.
    pub fn index_of_by_handle(&self, handle: u32, value: f64) -> i32 {
        match self.slot_ref(handle as usize) {
            Some(list) => {
                if list.index_valid && !value.is_nan() {
                    list.lookup_indexed(value)
                } else {
                    find_f64_index(list.data.as_slice(), value)
                }
            }
            None => -1,
        }
    }

    /// High-speed containment check.
    pub fn contains(&self, id: &str, value: f64) -> bool {
        self.index_of(id, value) >= 0
    }

    /// High-speed handle-based containment check.
    pub fn contains_by_handle(&self, handle: u32, value: f64) -> bool {
        self.index_of_by_handle(handle, value) >= 0
    }

    /// Clear all items from a list while retaining its allocated capacity.
    pub fn clear_list(&mut self, id: &str) {
        if let Some(&handle) = self.id_to_handle.get(id) {
            self.clear_list_by_handle(handle as u32);
        }
    }

    /// Handle-based clear while retaining backing capacity.
    pub fn clear_list_by_handle(&mut self, handle: u32) {
        if let Some(list) = self.slot_mut(handle as usize) {
            list.invalidate_index();
            list.data.clear();
        }
    }

    /// Remove a list completely and reclaim its slot & memory.
    pub fn remove_list(&mut self, id: &str) -> bool {
        if let Some(handle) = self.id_to_handle.remove(id) {
            if handle < self.slots.len() {
                self.slots[handle] = None;
                self.free_slots.push(handle);
            }
            true
        } else {
            false
        }
    }

    /// Pre-allocate capacity for a list.
    pub fn reserve(&mut self, id: &str, additional: usize) {
        let handle = self.get_or_insert_slot(id);
        if let Some(list) = self.slot_mut(handle) {
            list.data.reserve(additional);
        }
    }

    /// Fast numeric sum of all elements in a list.
    pub fn sum_list(&self, id: &str) -> f64 {
        match self
            .id_to_handle
            .get(id)
            .and_then(|&h| self.slot_ref(h))
        {
            Some(list) => list.data.iter().copied().sum(),
            None => 0.0,
        }
    }
}

static mut ACTIVE_LIST_STORE_PTR: usize = 0;
static mut ACTIVE_LIST_STORE_DEPTH: u32 = 0;

#[inline]
unsafe fn active_store_mut() -> Option<&'static mut FastListStore> {
    if ACTIVE_LIST_STORE_PTR == 0 {
        None
    } else {
        Some(&mut *(ACTIVE_LIST_STORE_PTR as *mut FastListStore))
    }
}

#[wasm_bindgen]
pub fn jit_list_push(slot: i32, val: f64) {
    unsafe {
        let Some(store) = active_store_mut() else { return };
        let s = slot as usize;
        if s >= store.jit_slot_handles.len() {
            return;
        }
        let handle = store.jit_slot_handles[s];
        if handle == u32::MAX {
            return;
        }
        store.push_item_by_handle(handle, val);
        store.write_jit_list_meta(slot as u32, handle);
    }
}

#[wasm_bindgen]
pub fn jit_list_delete(slot: i32, idx1: f64) {
    unsafe {
        let Some(store) = active_store_mut() else { return };
        let s = slot as usize;
        if s >= store.jit_slot_handles.len() {
            return;
        }
        let handle = store.jit_slot_handles[s];
        if handle == u32::MAX {
            return;
        }
        let idx = (idx1.trunc() as isize) - 1;
        if idx >= 0 {
            store.delete_item_by_handle(handle, idx as usize);
            store.write_jit_list_meta(slot as u32, handle);
        }
    }
}

#[wasm_bindgen]
pub fn jit_list_insert(slot: i32, idx1: f64, val: f64) {
    unsafe {
        let Some(store) = active_store_mut() else { return };
        let s = slot as usize;
        if s >= store.jit_slot_handles.len() {
            return;
        }
        let handle = store.jit_slot_handles[s];
        if handle == u32::MAX {
            return;
        }
        let idx = (idx1.trunc() as isize) - 1;
        if idx >= 0 {
            store.insert_item_by_handle(handle, idx as usize, val);
            store.write_jit_list_meta(slot as u32, handle);
        }
    }
}

#[wasm_bindgen]
pub fn jit_list_delete_all(slot: i32) {
    unsafe {
        let Some(store) = active_store_mut() else { return };
        let s = slot as usize;
        if s >= store.jit_slot_handles.len() {
            return;
        }
        let handle = store.jit_slot_handles[s];
        if handle == u32::MAX {
            return;
        }
        store.clear_list_by_handle(handle);
        store.write_jit_list_meta(slot as u32, handle);
    }
}

#[wasm_bindgen]
pub fn jit_list_index_of(slot: i32, val: f64) -> f64 {
    unsafe {
        let Some(store) = active_store_mut() else { return 0.0 };
        let s = slot as usize;
        if s >= store.jit_slot_handles.len() {
            return 0.0;
        }
        let handle = store.jit_slot_handles[s];
        if handle == u32::MAX {
            return 0.0;
        }
        let len = store.length_by_handle(handle);
        let idx0 = store.index_of_synced_by_handle(handle, len, true, val);
        if idx0 >= 0 { (idx0 + 1) as f64 } else { 0.0 }
    }
}

#[wasm_bindgen]
pub fn jit_list_contains(slot: i32, val: f64) -> i32 {
    unsafe {
        let Some(store) = active_store_mut() else { return 0 };
        let s = slot as usize;
        if s >= store.jit_slot_handles.len() {
            return 0;
        }
        let handle = store.jit_slot_handles[s];
        if handle == u32::MAX {
            return 0;
        }
        let len = store.length_by_handle(handle);
        if store.index_of_synced_by_handle(handle, len, true, val) >= 0 { 1 } else { 0 }
    }
}

impl Default for FastListStore {
    fn default() -> Self {
        Self::new()
    }
}

// ============================================================================
// Pixel-Perfect Alpha Bitmask Collision Accelerator (1-bit-per-pixel + Linear)
// ============================================================================

struct AlphaMask {
    width: usize,
    height: usize,
    row_words: usize,
    /// Exact 1-bit-per-pixel opacity mask (`alpha > 0`) for nearest-neighbor touching
    nearest_bits: Vec<u64>,
    /// Pre-dilated 2x2 mask (`(x,y) | (x+1,y) | (x,y+1) | (x+1,y+1)`) for O(1) linear touching
    linear_bits: Vec<u64>,
}

impl AlphaMask {
    fn from_rgba(width: usize, height: usize, rgba: &[u8]) -> Option<Self> {
        if width == 0 || height == 0 || rgba.len() < width * height * 4 {
            return None;
        }
        let row_words = (width + 63) >> 6;
        let total_words = row_words * height;
        let mut nearest_bits = vec![0u64; total_words];

        for y in 0..height {
            let row_pixel_base = y * width;
            let row_word_base = y * row_words;
            let mut x = 0usize;
            while x < width {
                let mut word = 0u64;
                let end = (x + 64).min(width);
                let mut bit = 0u32;
                let mut px = x;
                while px < end {
                    let alpha = rgba[((row_pixel_base + px) << 2) + 3];
                    if alpha > 0 {
                        word |= 1u64 << bit;
                    }
                    px += 1;
                    bit += 1;
                }
                nearest_bits[row_word_base + (x >> 6)] = word;
                x += 64;
            }
        }

        // Pre-compute 2x2 dilated bitmask so linear touching is a single 1-bit check!
        let mut linear_bits = vec![0u64; total_words];
        for y in 0..height {
            let cur_row = y * row_words;
            let next_row = if y + 1 < height { (y + 1) * row_words } else { cur_row };
            for w in 0..row_words {
                let c0 = nearest_bits[cur_row + w];
                let c_next = if w + 1 < row_words {
                    nearest_bits[cur_row + w + 1]
                } else {
                    0
                };
                let horiz0 = c0 | (c0 >> 1) | (c_next << 63);

                let horiz1 = if y + 1 < height {
                    let n0 = nearest_bits[next_row + w];
                    let n_next = if w + 1 < row_words {
                        nearest_bits[next_row + w + 1]
                    } else {
                        0
                    };
                    n0 | (n0 >> 1) | (n_next << 63)
                } else {
                    0
                };

                linear_bits[cur_row + w] = horiz0 | horiz1;
            }
        }

        Some(AlphaMask {
            width,
            height,
            row_words,
            nearest_bits,
            linear_bits,
        })
    }

    #[inline]
    fn sample(&self, px: i32, py: i32, use_linear: bool) -> bool {
        if px < 0 || py < 0 {
            return false;
        }
        let ux = px as usize;
        let uy = py as usize;
        if ux >= self.width || uy >= self.height {
            return false;
        }
        let bits = if use_linear {
            &self.linear_bits
        } else {
            &self.nearest_bits
        };
        let word = unsafe { *bits.get_unchecked(uy * self.row_words + (ux >> 6)) };
        ((word >> (ux & 63)) & 1) != 0
    }
}

#[wasm_bindgen]
pub struct CollisionStore {
    masks: Vec<Option<AlphaMask>>,
    color_masks: Vec<Option<QuantizedColorMask>>,
}

#[wasm_bindgen]
impl CollisionStore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> CollisionStore {
        CollisionStore {
            masks: Vec::with_capacity(64),
            color_masks: Vec::with_capacity(64),
        }
    }

    /// Pack a skin's RGBA8 silhouette into 1-bit nearest & pre-dilated linear masks.
    pub fn register_mask(&mut self, skin_id: u32, width: u32, height: u32, rgba: &[u8]) -> bool {
        let idx = skin_id as usize;
        if idx >= self.masks.len() {
            self.masks.resize_with(idx + 1, || None);
        }
        if let Some(mask) = AlphaMask::from_rgba(width as usize, height as usize, rgba) {
            self.masks[idx] = Some(mask);
            true
        } else {
            self.masks[idx] = None;
            false
        }
    }

    /// Register both 1-bit alpha mask and quantized RGB554/RGB666 color mask for zero-readPixels
    /// `touching color?` and `color is touching color?` checks.
    pub fn register_color_mask(&mut self, skin_id: u32, width: u32, height: u32, rgba: &[u8]) -> bool {
        let ok = self.register_mask(skin_id, width, height, rgba);
        let idx = skin_id as usize;
        if idx >= self.color_masks.len() {
            self.color_masks.resize_with(idx + 1, || None);
        }
        if ok && width > 0 && height > 0 {
            self.color_masks[idx] = Some(QuantizedColorMask::from_rgba(width, height, rgba));
            true
        } else {
            self.color_masks[idx] = None;
            false
        }
    }

    pub fn remove_mask(&mut self, skin_id: u32) {
        let idx = skin_id as usize;
        if idx < self.masks.len() {
            self.masks[idx] = None;
        }
        if idx < self.color_masks.len() {
            self.color_masks[idx] = None;
        }
    }

    pub fn has_mask(&self, skin_id: u32) -> bool {
        let idx = skin_id as usize;
        idx < self.masks.len() && self.masks[idx].is_some()
    }

    pub fn has_color_mask(&self, skin_id: u32) -> bool {
        let idx = skin_id as usize;
        idx < self.color_masks.len() && self.color_masks[idx].is_some()
    }

    /// Fast WASM `touching color?` / `color is touching color?` check between two skins
    /// without stalling the GPU pipeline via `gl.readPixels`.
    #[allow(clippy::too_many_arguments)]
    pub fn test_touching_color_affine(
        &self,
        skin_a: u32,
        a_m0: f64,
        a_m1: f64,
        a_m4: f64,
        a_m5: f64,
        a_m12: f64,
        a_m13: f64,
        use_linear_a: bool,
        use_mask_color: bool,
        mask_r: u8,
        mask_g: u8,
        mask_b: u8,
        skin_b: u32,
        b_m0: f64,
        b_m1: f64,
        b_m4: f64,
        b_m5: f64,
        b_m12: f64,
        b_m13: f64,
        target_r: u8,
        target_g: u8,
        target_b: u8,
        left: i32,
        right: i32,
        bottom: i32,
        top: i32,
    ) -> bool {
        let mask_a = match self.masks.get(skin_a as usize).and_then(|m| m.as_ref()) {
            Some(m) => m,
            None => return false,
        };
        let color_a = if use_mask_color {
            match self.color_masks.get(skin_a as usize).and_then(|m| m.as_ref()) {
                Some(c) => Some(c),
                None => return false,
            }
        } else {
            None
        };
        let color_b = match self.color_masks.get(skin_b as usize).and_then(|m| m.as_ref()) {
            Some(c) => c,
            None => return false,
        };

        let wa = (mask_a.width.saturating_sub(1)) as f64;
        let ha = (mask_a.height.saturating_sub(1)) as f64;
        let wb = (color_b.width.saturating_sub(1)) as f64;
        let hb = (color_b.height.saturating_sub(1)) as f64;

        let target_q16 = QuantizedColorMask::pack_target(target_r, target_g, target_b);
        let mask_q18 = QuantizedColorMask::pack_mask(mask_r, mask_g, mask_b);

        let du_a_dy = -a_m4;
        let dv_a_dy = a_m5;
        let du_b_dy = -b_m4;
        let dv_b_dy = b_m5;
        const EPS: f64 = 1e-6;

        let mut x = left;
        while x <= right {
            let fx = x as f64;
            let fy0 = bottom as f64;
            let mut ua = 0.5 - (fx * a_m0 + fy0 * a_m4 + a_m12);
            let mut va = (fx * a_m1 + fy0 * a_m5 + a_m13) + 0.5;
            let mut ub = 0.5 - (fx * b_m0 + fy0 * b_m4 + b_m12);
            let mut vb = (fx * b_m1 + fy0 * b_m5 + b_m13) + 0.5;

            let mut y = bottom;
            while y <= top {
                let uaf = if ua.abs() < EPS { 0.0 } else { ua };
                let vaf = if va.abs() < EPS { 0.0 } else { va };
                if uaf >= 0.0 && uaf < 1.0 && vaf >= 0.0 && vaf < 1.0 {
                    let pxa = (uaf * wa).floor() as i32;
                    let pya = (vaf * ha).floor() as i32;
                    let a_hit = if let Some(ca) = color_a {
                        ca.matches_mask(pxa, pya, mask_q18)
                    } else {
                        mask_a.sample(pxa, pya, use_linear_a)
                    };
                    if a_hit {
                        let ubf = if ub.abs() < EPS { 0.0 } else { ub };
                        let vbf = if vb.abs() < EPS { 0.0 } else { vb };
                        if ubf >= 0.0 && ubf < 1.0 && vbf >= 0.0 && vbf < 1.0 {
                            let pxb = (ubf * wb).floor() as i32;
                            let pyb = (vbf * hb).floor() as i32;
                            if color_b.matches_target(pxb, pyb, target_q16) {
                                return true;
                            }
                        }
                    }
                }
                ua += du_a_dy;
                va += dv_a_dy;
                ub += du_b_dy;
                vb += dv_b_dy;
                y += 1;
            }
            x += 1;
        }
        false
    }

    /// Pixel-exact affine collision test between two skins over `[left..=right] x [bottom..=top]`.
    /// Uses incremental affine stepping and 1-bit L1-cached alpha masks.
    #[allow(clippy::too_many_arguments)]
    pub fn test_touching_affine(
        &self,
        skin_a: u32,
        a_m0: f64,
        a_m1: f64,
        a_m4: f64,
        a_m5: f64,
        a_m12: f64,
        a_m13: f64,
        use_linear_a: bool,
        skin_b: u32,
        b_m0: f64,
        b_m1: f64,
        b_m4: f64,
        b_m5: f64,
        b_m12: f64,
        b_m13: f64,
        use_linear_b: bool,
        left: i32,
        right: i32,
        bottom: i32,
        top: i32,
    ) -> bool {
        let mask_a = match self.masks.get(skin_a as usize).and_then(|m| m.as_ref()) {
            Some(m) => m,
            None => return false,
        };
        let mask_b = match self.masks.get(skin_b as usize).and_then(|m| m.as_ref()) {
            Some(m) => m,
            None => return false,
        };

        let wa = (mask_a.width.saturating_sub(1)) as f64;
        let ha = (mask_a.height.saturating_sub(1)) as f64;
        let wb = (mask_b.width.saturating_sub(1)) as f64;
        let hb = (mask_b.height.saturating_sub(1)) as f64;

        let du_a_dy = -a_m4;
        let dv_a_dy = a_m5;
        let du_b_dy = -b_m4;
        let dv_b_dy = b_m5;

        const EPS: f64 = 1e-6;

        let mut x = left;
        while x <= right {
            let fx = x as f64;
            let fy0 = bottom as f64;
            let mut ua = 0.5 - (fx * a_m0 + fy0 * a_m4 + a_m12);
            let mut va = (fx * a_m1 + fy0 * a_m5 + a_m13) + 0.5;
            let mut ub = 0.5 - (fx * b_m0 + fy0 * b_m4 + b_m12);
            let mut vb = (fx * b_m1 + fy0 * b_m5 + b_m13) + 0.5;

            let mut y = bottom;
            while y <= top {
                let uaf = if ua.abs() < EPS { 0.0 } else { ua };
                let vaf = if va.abs() < EPS { 0.0 } else { va };
                if uaf >= 0.0 && uaf < 1.0 && vaf >= 0.0 && vaf < 1.0 {
                    let pxa = (uaf * wa).floor() as i32;
                    let pya = (vaf * ha).floor() as i32;
                    if mask_a.sample(pxa, pya, use_linear_a) {
                        let ubf = if ub.abs() < EPS { 0.0 } else { ub };
                        let vbf = if vb.abs() < EPS { 0.0 } else { vb };
                        if ubf >= 0.0 && ubf < 1.0 && vbf >= 0.0 && vbf < 1.0 {
                            let pxb = (ubf * wb).floor() as i32;
                            let pyb = (vbf * hb).floor() as i32;
                            if mask_b.sample(pxb, pyb, use_linear_b) {
                                return true;
                            }
                        }
                    }
                }
                ua += du_a_dy;
                va += dv_a_dy;
                ub += du_b_dy;
                vb += dv_b_dy;
                y += 1;
            }
            x += 1;
        }

        false
    }
}

impl Default for CollisionStore {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_crud_and_adaptive_search() {
        let mut store = FastListStore::new();
        let h = store.get_or_create_handle("list1");
        assert_eq!(store.length("list1"), 0);
        for i in 0..32 {
            store.push_item_by_handle(h, (i as f64) * 2.5);
        }
        // First search: SIMD/scalar scan
        assert_eq!(store.index_of_synced_by_handle(h, 32, false, 25.0), 10);
        // Second search: builds O(1) hash index
        assert_eq!(store.index_of_synced_by_handle(h, 32, false, 0.0), 0);
        assert_eq!(store.index_of_synced_by_handle(h, 32, false, -0.0), 0);
        assert_eq!(store.index_of_synced_by_handle(h, 32, false, 999.0), -1);
        // After mutation flag, index rebuilds cleanly
        store.replace_item_by_handle(h, 10, 777.5);
        assert_eq!(store.index_of_synced_by_handle(h, 32, true, 25.0), -1);
        assert_eq!(store.index_of_synced_by_handle(h, 32, false, 777.5), 10);
    }

    #[test]
    fn wasm_jit_emits_valid_header_and_spatial_grid_works() {
        let ir = vec![
            0, 1, 0, 0, 0, 0,
            0x03, 0,
            0x01, 0, 0,
            0x04,
            0x40, 0,
        ];
        let wasm = jit::compile_ir_to_wasm(&ir, &[42.0]).expect("JIT compile should succeed");
        assert_eq!(&wasm[0..8], &[0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);

        let mut grid = SpatialGrid::new();
        grid.insert(1, -10.0, 10.0, -10.0, 10.0);
        grid.insert(2, 100.0, 120.0, 100.0, 120.0);
        let hits = grid.query(-5.0, 5.0, -5.0, 5.0, 99);
        assert_eq!(hits, vec![1]);
    }

    #[test]
    fn jit_math_and_v4_opcodes_and_batch_effects() {
        assert_eq!(jit_sin(90.0), 1.0);
        assert_eq!(jit_cos(90.0), 0.0);
        assert_eq!(jit_tan(90.0), f64::INFINITY);
        assert_eq!(jit_tan(270.0), f64::NEG_INFINITY);
        assert!((jit_asin(1.0) - 90.0).abs() < 1e-9);
        assert!((jit_pow10(3.0) - 1000.0).abs() < 1e-9);

        // v4 JIT opcodes: OP_CONST(0) -> OP_MOTION_STEP; OP_STR_CONST(0) -> OP_SENSING_DISTANCE -> OP_SET_VAR(0)
        // OP_STR_CONST(0) -> OP_SENSING_TOUCHING_OBJ -> OP_BOOL_TO_F64 -> OP_SET_VAR(0)
        // OP_CONST(0) -> OP_SENSING_TOUCHING_COLOR -> OP_BOOL_TO_F64 -> OP_SET_VAR(0)
        let ir = vec![
            0, 1, 0, 0, 0, 0,
            0x01, 0, 0, 0x6F,
            0x90, 0, 0, 0x8A, 0x40, 0,
            0x90, 0, 0, 0x8B, 0x1E, 0x40, 0,
            0x01, 0, 0, 0x8C, 0x1E, 0x40, 0,
        ];
        let wasm = jit::compile_ir_to_wasm(&ir, &[10.0]).expect("v4 JIT compile should succeed");
        assert_eq!(&wasm[0..8], &[0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);

        // SpatialGrid::insert_batch + compute_transforms_batch
        let params = [0.0f32, 0.0, 90.0, 100.0, 100.0, 10.0, 10.0, 20.0, 20.0];
        let mut mats = [0.0f32; 16];
        let mut aabbs = [0.0f32; 4];
        compute_transforms_batch(1, &params, &mut mats, &mut aabbs);
        let mut grid = SpatialGrid::new();
        grid.insert_batch(&[7], &aabbs);
        assert_eq!(grid.query(-1.0, 1.0, -1.0, 1.0, 99), vec![7]);

        // SpriteBatchBuffer 19-float stride with ghost, color, brightness
        let mut batch = SpriteBatchBuffer::new();
        let res = batch.push_mat4_culled(
            20.0, 0.0, 0.0, 0.0,
            0.0, 20.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
            0.8, 0.25, -0.1,
            -240.0, 240.0, -180.0, 180.0,
        );
        assert_eq!(res, 1);
        assert_eq!(batch.instance_count(), 1);
        assert_eq!(batch.float_len(), 19);
    }

    #[test]
    fn direct_wasm_to_wasm_list_string_and_pen_helpers() {
        // FastListStore direct WASM-to-WASM ops
        let mut store = FastListStore::new();
        let h = store.get_or_create_handle("l_test");
        store.write_jit_list_meta(0, h);
        store.bind_for_jit();
        jit_list_push(0, 10.0);
        jit_list_push(0, 20.0);
        jit_list_insert(0, 2.0, 15.0);
        assert_eq!(jit_list_index_of(0, 15.0), 2.0);
        assert_eq!(jit_list_contains(0, 20.0), 1);
        jit_list_delete(0, 1.0);
        assert_eq!(jit_list_index_of(0, 15.0), 1.0);
        jit_list_delete_all(0);
        assert_eq!(jit_list_contains(0, 15.0), 0);
        store.unbind_for_jit();

        // StringPool direct WASM-to-WASM ops
        let mut pool = StringPool::new();
        let a = pool.intern("Hello ");
        let b = pool.intern("Rust");
        pool.bind_for_jit();
        let joined = jit_str_join(a, b);
        assert_eq!(jit_str_len(joined), 10.0);
        assert_eq!(jit_str_contains(joined, b), 1);
        assert_eq!(jit_str_to_bool(joined), 1);
        let num_h = jit_str_from_f64(42.0);
        assert_eq!(jit_str_to_f64(num_h), 42.0);
        let n10 = pool.intern("10");
        let n2 = pool.intern("2");
        assert_eq!(jit_str_gt(n10, n2), 1); // numeric compare: 10 > 2
        assert_eq!(jit_str_lt(a, b), 1); // case-insensitive lex: "hello " < "rust"
        pool.unbind_for_jit();

        // v6 JIT opcodes: OP_SENSING_CURRENT(1) -> OP_SET_VAR(0), OP_STR_CONST(0) OP_STR_CONST(0) OP_STR_LT -> OP_BOOL_TO_F64 -> OP_SET_VAR(0)
        let ir_v6 = vec![
            0, 1, 0, 0, 0, 0,
            0x8D, 1, 0x40, 0,
            0x90, 0, 0, 0x90, 0, 0, 0xA0, 0x1E, 0x40, 0,
            0x90, 0, 0, 0x90, 0, 0, 0xA1, 0x1E, 0x40, 0,
        ];
        let wasm_v6 = jit::compile_ir_to_wasm(&ir_v6, &[]).expect("v6 JIT compile should succeed");
        assert_eq!(&wasm_v6[0..8], &[0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);

        // PenBuffer direct WASM-to-WASM ops
        let mut pen = PenBuffer::new();
        pen.bind_for_jit(0.0, 0.0, 1, 1.0, 0.0, 0.0, 1.0, 2.0, 1.0, 1, 240.0, 180.0);
        assert_eq!(jit_pen_set_xy(10.0, 20.0), 1);
        assert_eq!(jit_pen_chg_x(5.0), 1);
        assert_eq!(jit_pen_set_color_num(0x00FF80 as f64), 1);
        assert_eq!(jit_pen_set_size(4.0), 1);
        assert_eq!(jit_pen_get_x(), 15.0);
        assert_eq!(jit_pen_get_y(), 20.0);
        assert_eq!(pen.line_count(), 2);
        let dirty = jit_pen_unbind();
        assert_eq!(dirty & 0b111, 0b111);
        assert_eq!(jit_pen_set_xy(1.0, 2.0), 0);
    }

    #[test]
    fn nan_boxed_mixed_val_lists_and_v8_jit_opcodes() {
        let mut pool = StringPool::new();
        let h_list = pool.alloc_val_list();
        pool.bind_val_list_slot(0, h_list);
        let mark_before = pool.mark();
        let stone = pool.intern("stone");
        let forty_two = pool.intern("42");

        pool.bind_for_jit();
        // Push mixed numbers + strings into the same NaN-boxed list
        jit_vlist_push_num(0, 12.5);
        jit_vlist_push_str(0, stone as i32);
        jit_vlist_push_str(0, forty_two as i32);
        assert_eq!(jit_vlist_len(0), 3.0);

        // Read number as number and as string; read string as string and as number
        assert_eq!(jit_vlist_get_num(0, 1.0), 12.5);
        assert_eq!(jit_vlist_get_num(0, 3.0), 42.0);
        let h1 = jit_vlist_get_str(0, 1.0) as u32;
        assert_eq!(pool.get(h1), "12.5");
        let h2 = jit_vlist_get_str(0, 2.0) as u32;
        assert_eq!(pool.get(h2), "stone");

        // Insert, search (numeric + string), replace, delete
        jit_vlist_insert_num(0, 2.0, 99.0);
        assert_eq!(jit_vlist_len(0), 4.0);
        assert_eq!(jit_vlist_index_of_num(0, 99.0), 2.0);
        assert_eq!(jit_vlist_index_of_num(0, 42.0), 4.0);
        assert_eq!(jit_vlist_contains_str(0, stone as i32), 1);
        jit_vlist_set_num(0, 3.0, -7.0);
        assert_eq!(jit_vlist_get_num(0, 3.0), -7.0);
        jit_vlist_delete(0, 1.0);
        assert_eq!(jit_vlist_len(0), 3.0);
        pool.unbind_for_jit();

        // reset_to_mark must NOT evict strings referenced by persistent val_lists
        pool.reset_to_mark(mark_before);
        assert_eq!(pool.val_list_item_str(h_list, 2), "42");
        assert!(!pool.val_list_item_is_str(h_list, 0));
        assert_eq!(pool.val_list_item_num(h_list, 0), 99.0);

        // Compile v8 OP_VLIST_* opcodes into valid WASM module
        let ir_v8 = vec![
            0, 1, 1, 0, 0, 0, // 0 params, 1 var, 1 list, 0 repeat, void, 0 strVars
            0x01, 0, 0, 0xA5, 0, // push const[0] to vlist 0
            0x01, 0, 0, 0xA3, 0, 0x40, 0, // get_num(const[0]) -> var 0
            0xAA, 0, 0x40, 0, // vlist_len(0) -> var 0
            0xA9, 0, // vlist_delete_all(0)
        ];
        let wasm_v8 = jit::compile_ir_to_wasm(&ir_v8, &[1.0]).expect("v8 JIT compile should succeed");
        assert_eq!(&wasm_v8[0..8], &[0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);
    }

    #[test]
    fn multi_function_wasm_module_with_native_local_calls() {
        // fn0(p0): var0 = p0 + 1;
        let fn0: Vec<u8> = vec![
            1, 1, 0, 0, 0, 0, // 1 param, 1 var, 0 lists, 0 repeat, void, 0 strVars
            0x02, 0,          // OP_GET_PARAM 0
            0x01, 0, 0,       // OP_CONST 0 (1.0)
            0x10,             // OP_ADD
            0x40, 0,          // OP_SET_VAR 0
        ];
        // fn1(): call fn0(5.0) via OP_CALL_LOCAL_FN(0, 1)
        let fn1: Vec<u8> = vec![
            0, 1, 0, 0, 0, 0, // 0 params, 1 var, 0 lists, 0 repeat, void, 0 strVars
            0x01, 1, 0,       // OP_CONST 1 (5.0)
            0xAF, 0, 0, 1,    // OP_CALL_LOCAL_FN fn_idx=0, argc=1
        ];
        let mut bundle = Vec::new();
        bundle.extend_from_slice(&2u16.to_le_bytes());
        bundle.extend_from_slice(&(fn0.len() as u32).to_le_bytes());
        bundle.extend_from_slice(&fn0);
        bundle.extend_from_slice(&(fn1.len() as u32).to_le_bytes());
        bundle.extend_from_slice(&fn1);

        let wasm = jit::compile_multi_ir_to_wasm(&bundle, &[1.0, 5.0])
            .expect("multi-fn WASM compile should succeed");
        assert_eq!(&wasm[0..8], &[0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);
        assert!(wasm.len() > 100);
    }
}
