//! Zero-dependency Rust -> WebAssembly 1.0 JIT bytecode compiler for pure numeric
//! Scratch warp procedures and loops.
//!
//! Compiles a compact TurboRust IR stream directly into a valid `.wasm` module
//! that imports `env.memory` (shared with `FastListStore`) and executes Scratch
//! arithmetic, control flow, and direct `f64.load`/`f64.store` list operations
//! at native WebAssembly speed.

// --- Compact IR Opcodes ---
const OP_CONST: u8 = 0x01;
const OP_GET_PARAM: u8 = 0x02;
const OP_GET_VAR: u8 = 0x03;
const OP_ADD: u8 = 0x04;
const OP_SUB: u8 = 0x05;
const OP_MUL: u8 = 0x06;
const OP_DIV: u8 = 0x07;
const OP_MOD: u8 = 0x08;
const OP_ABS: u8 = 0x09;
const OP_FLOOR: u8 = 0x0A;
const OP_CEIL: u8 = 0x0B;
const OP_SQRT: u8 = 0x0C;
const OP_ROUND: u8 = 0x0D;
const OP_SIN: u8 = 0x0E;
const OP_COS: u8 = 0x0F;
const OP_TAN: u8 = 0x10;
const OP_ASIN: u8 = 0x11;
const OP_ACOS: u8 = 0x12;
const OP_ATAN: u8 = 0x13;
const OP_LN: u8 = 0x14;
const OP_LOG10: u8 = 0x15;
const OP_EXP: u8 = 0x16;
const OP_POW10: u8 = 0x17;
const OP_RAND_INT: u8 = 0x18;
const OP_RAND_FLOAT: u8 = 0x19;
const OP_LIST_GET: u8 = 0x1A;
const OP_LIST_LEN: u8 = 0x1B;
const OP_LIST_INDEX_OF: u8 = 0x1C;
const OP_LIST_CONTAINS: u8 = 0x1D;
const OP_BOOL_TO_F64: u8 = 0x1E;
const OP_F64_TO_BOOL: u8 = 0x1F;

const OP_LT: u8 = 0x20;
const OP_GT: u8 = 0x21;
const OP_EQ: u8 = 0x22;
const OP_LE: u8 = 0x23;
const OP_GE: u8 = 0x24;
const OP_NE: u8 = 0x25;
const OP_AND: u8 = 0x26;
const OP_OR: u8 = 0x27;
const OP_NOT: u8 = 0x28;
const OP_BOOL_CONST: u8 = 0x29;

const OP_SET_VAR: u8 = 0x40;
const OP_LIST_REPLACE: u8 = 0x41;
const OP_LIST_PUSH: u8 = 0x42;
const OP_LIST_DELETE: u8 = 0x43;
const OP_LIST_INSERT: u8 = 0x44;
const OP_LIST_DELETE_ALL: u8 = 0x45;

const OP_IF: u8 = 0x50;
const OP_ELSE: u8 = 0x51;
const OP_END: u8 = 0x52;
const OP_REPEAT_BEGIN: u8 = 0x53;
const OP_REPEAT_END: u8 = 0x54;
const OP_WHILE_BEGIN: u8 = 0x55;
const OP_WHILE_COND: u8 = 0x56;
const OP_WHILE_END: u8 = 0x57;
const OP_RETURN_VOID: u8 = 0x58;
const OP_RETURN_F64: u8 = 0x59;

// Expanded Motion / Pen / Child-Procedure opcodes (Full Hybrid TurboRust v2)
const OP_MOTION_GET_X: u8 = 0x60;
const OP_MOTION_GET_Y: u8 = 0x61;
const OP_MOTION_GET_DIR: u8 = 0x62;
const OP_MOTION_SET_X: u8 = 0x63;
const OP_MOTION_SET_Y: u8 = 0x64;
const OP_MOTION_SET_XY: u8 = 0x65;
const OP_MOTION_CHANGE_X: u8 = 0x66;
const OP_MOTION_CHANGE_Y: u8 = 0x67;
const OP_MOTION_SET_DIR: u8 = 0x68;
const OP_PEN_DOWN: u8 = 0x69;
const OP_PEN_UP: u8 = 0x6A;
const OP_PEN_CLEAR: u8 = 0x6B;
const OP_PEN_STAMP: u8 = 0x6C;
const OP_PEN_SET_SIZE: u8 = 0x6D;
const OP_CALL_PROC: u8 = 0x6E;
const OP_MOTION_STEP: u8 = 0x6F;

// Looks opcodes (Full Hybrid TurboRust v3)
const OP_LOOKS_SHOW: u8 = 0x70;
const OP_LOOKS_HIDE: u8 = 0x71;
const OP_LOOKS_SET_SIZE: u8 = 0x72;
const OP_LOOKS_CHANGE_SIZE: u8 = 0x73;
const OP_LOOKS_GET_SIZE: u8 = 0x74;
const OP_LOOKS_COSTUME_NUM: u8 = 0x75;
const OP_LOOKS_COSTUME_STR: u8 = 0x76;
const OP_LOOKS_NEXT_COSTUME: u8 = 0x77;
const OP_LOOKS_GET_COSTUME_NUM: u8 = 0x78;
const OP_LOOKS_CLEAR_EFFECTS: u8 = 0x79;
const OP_LOOKS_SET_EFFECT: u8 = 0x7A;
const OP_LOOKS_CHANGE_EFFECT: u8 = 0x7B;

// Sensing & Pen Color opcodes (v3/v4)
const OP_SENSING_MOUSE_X: u8 = 0x80;
const OP_SENSING_MOUSE_Y: u8 = 0x81;
const OP_SENSING_MOUSE_DOWN: u8 = 0x82;
const OP_SENSING_TIMER: u8 = 0x83;
const OP_SENSING_DAYS_2000: u8 = 0x84;
const OP_SENSING_KEY_PRESSED: u8 = 0x85;
const OP_PEN_CHANGE_SIZE: u8 = 0x86;
const OP_PEN_SET_COLOR_NUM: u8 = 0x87;
const OP_PEN_SET_PARAM: u8 = 0x88;
const OP_PEN_CHANGE_PARAM: u8 = 0x89;
const OP_SENSING_DISTANCE: u8 = 0x8A;
const OP_SENSING_TOUCHING_OBJ: u8 = 0x8B;
const OP_SENSING_TOUCHING_COLOR: u8 = 0x8C;
const OP_SENSING_CURRENT: u8 = 0x8D;
const OP_SENSING_OF_VAR_NUM: u8 = 0x8E;
const OP_SENSING_OF_VAR_STR: u8 = 0x8F;

// Rust StringPool & Mixed String/List opcodes (v3/v6/v7)
const OP_STR_CONST: u8 = 0x90;
const OP_STR_GET_VAR: u8 = 0x91;
const OP_STR_SET_VAR: u8 = 0x92;
const OP_STR_JOIN: u8 = 0x93;
const OP_STR_LETTER: u8 = 0x94;
const OP_STR_LEN: u8 = 0x95;
const OP_STR_EQ: u8 = 0x96;
const OP_STR_CONTAINS: u8 = 0x97;
const OP_NUM_TO_STR: u8 = 0x98;
const OP_STR_TO_NUM: u8 = 0x99;
const OP_LIST_GET_STR: u8 = 0x9A;
const OP_LIST_PUSH_STR: u8 = 0x9B;
const OP_LIST_REPLACE_STR: u8 = 0x9C;
const OP_STR_TO_BOOL: u8 = 0x9D;
const OP_LOOKS_GET_COSTUME_NAME: u8 = 0x9E;
const OP_SENSING_KEY_PRESSED_STR: u8 = 0x9F;
const OP_STR_LT: u8 = 0xA0;
const OP_STR_GT: u8 = 0xA1;
const OP_EVENT_BROADCAST: u8 = 0xA2;
// v8 Unified NaN-boxed mixed/string list opcodes
const OP_VLIST_GET_NUM: u8 = 0xA3;
const OP_VLIST_SET_NUM: u8 = 0xA4;
const OP_VLIST_PUSH_NUM: u8 = 0xA5;
const OP_VLIST_INSERT_NUM: u8 = 0xA6;
const OP_VLIST_INSERT_STR: u8 = 0xA7;
const OP_VLIST_DELETE: u8 = 0xA8;
const OP_VLIST_DELETE_ALL: u8 = 0xA9;
const OP_VLIST_LEN: u8 = 0xAA;
const OP_VLIST_INDEX_OF_NUM: u8 = 0xAB;
const OP_VLIST_INDEX_OF_STR: u8 = 0xAC;
const OP_VLIST_CONTAINS_NUM: u8 = 0xAD;
const OP_VLIST_CONTAINS_STR: u8 = 0xAE;
// v10 Native intra-module WASM-to-WASM procedure call (zero JS crossing!)
const OP_CALL_LOCAL_FN: u8 = 0xAF;

// --- WASM Binary Constants ---
const VAL_I32: u8 = 0x7F;
const VAL_F64: u8 = 0x7C;
const BLOCK_VOID: u8 = 0x40;

// Imported function indices (fixed order):
const FN_SIN: u32 = 0;
const FN_COS: u32 = 1;
const FN_TAN: u32 = 2;
const FN_ASIN: u32 = 3;
const FN_ACOS: u32 = 4;
const FN_ATAN: u32 = 5;
const FN_LN: u32 = 6;
const FN_LOG10: u32 = 7;
const FN_EXP: u32 = 8;
const FN_POW10: u32 = 9;
const FN_RAND: u32 = 10;
const FN_LIST_PUSH: u32 = 11;
const FN_LIST_DELETE: u32 = 12;
const FN_LIST_INSERT: u32 = 13;
const FN_LIST_DELETE_ALL: u32 = 14;
const FN_LIST_INDEX_OF: u32 = 15;
const FN_LIST_CONTAINS: u32 = 16;
const FN_CHECK_STUCK: u32 = 17;
const FN_GET_X: u32 = 18;
const FN_GET_Y: u32 = 19;
const FN_GET_DIR: u32 = 20;
const FN_SET_X: u32 = 21;
const FN_SET_Y: u32 = 22;
const FN_SET_XY: u32 = 23;
const FN_CHG_X: u32 = 24;
const FN_CHG_Y: u32 = 25;
const FN_SET_DIR: u32 = 26;
const FN_PEN_DOWN: u32 = 27;
const FN_PEN_UP: u32 = 28;
const FN_PEN_CLEAR: u32 = 29;
const FN_PEN_STAMP: u32 = 30;
const FN_PEN_SIZE: u32 = 31;
const FN_CALL_PROC: u32 = 32;
// v3 Looks / Sensing / Pen Color / StringPool host imports:
const FN_LSHOW: u32 = 33;
const FN_LHIDE: u32 = 34;
const FN_LSIZE: u32 = 35;
const FN_LCHGSIZE: u32 = 36;
const FN_LGETSIZE: u32 = 37;
const FN_LCOSTNUM: u32 = 38;
const FN_LCOSTSTR: u32 = 39;
const FN_LNEXTCOST: u32 = 40;
const FN_LGETCOST: u32 = 41;
const FN_LCLRFX: u32 = 42;
const FN_LSETFX: u32 = 43;
const FN_LCHGFX: u32 = 44;
const FN_SMX: u32 = 45;
const FN_SMY: u32 = 46;
const FN_SMDOWN: u32 = 47;
const FN_STIMER: u32 = 48;
const FN_SDAYS: u32 = 49;
const FN_SKEY: u32 = 50;
const FN_PCHGSIZE: u32 = 51;
const FN_PCOLOR: u32 = 52;
const FN_PSETPARAM: u32 = 53;
const FN_PCHGPARAM: u32 = 54;
const FN_SCONST: u32 = 55;
const FN_SGETVAR: u32 = 56;
const FN_SSETVAR: u32 = 57;
const FN_SJOIN: u32 = 58;
const FN_SLETTER: u32 = 59;
const FN_SLEN: u32 = 60;
const FN_SEQ: u32 = 61;
const FN_SCONT: u32 = 62;
const FN_N2S: u32 = 63;
const FN_S2N: u32 = 64;
const FN_LGETSTR: u32 = 65;
const FN_LPUSHSTR: u32 = 66;
const FN_LSETSTR: u32 = 67;
const FN_S2B: u32 = 68;
const FN_LCOSTNAME: u32 = 69;
const FN_SKEYSTR: u32 = 70;
// v4 Motion/Sensing expansion (71..74):
const FN_MSTEP: u32 = 71;
const FN_SDIST: u32 = 72;
const FN_STOUCHOBJ: u32 = 73;
const FN_STOUCHCOL: u32 = 74;
// v5 Direct WASM-to-WASM Pen fast-path imports (75..81):
const FN_JSETXY: u32 = 75;
const FN_JSETX: u32 = 76;
const FN_JSETY: u32 = 77;
const FN_JCHGX: u32 = 78;
const FN_JCHGY: u32 = 79;
const FN_JPCOLOR: u32 = 80;
const FN_JPSIZE: u32 = 81;
// v6 String comparison & sensing_current time imports (82..84):
const FN_SLT: u32 = 82;
const FN_SGT: u32 = 83;
const FN_SCURRENT: u32 = 84;
// v7 Sensing-of-var & broadcast imports (85..87):
const FN_SOFVAR_NUM: u32 = 85;
const FN_SOFVAR_STR: u32 = 86;
const FN_BROADCAST: u32 = 87;
// v8 Unified NaN-boxed mixed/string list imports (88..99):
const FN_VL_GET_NUM: u32 = 88;
const FN_VL_SET_NUM: u32 = 89;
const FN_VL_PUSH_NUM: u32 = 90;
const FN_VL_INS_NUM: u32 = 91;
const FN_VL_INS_STR: u32 = 92;
const FN_VL_DEL: u32 = 93;
const FN_VL_DEL_ALL: u32 = 94;
const FN_VL_LEN: u32 = 95;
const FN_VL_IDX_NUM: u32 = 96;
const FN_VL_IDX_STR: u32 = 97;
const FN_VL_CONT_NUM: u32 = 98;
const FN_VL_CONT_STR: u32 = 99;

fn write_uleb(out: &mut Vec<u8>, mut val: u32) {
    loop {
        let mut byte = (val & 0x7F) as u8;
        val >>= 7;
        if val != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if val == 0 {
            break;
        }
    }
}

fn write_sleb(out: &mut Vec<u8>, mut val: i32) {
    loop {
        let byte = (val & 0x7F) as u8;
        val >>= 7;
        let done = (val == 0 && (byte & 0x40) == 0) || (val == -1 && (byte & 0x40) != 0);
        out.push(if done { byte } else { byte | 0x80 });
        if done {
            break;
        }
    }
}

fn write_str(out: &mut Vec<u8>, s: &str) {
    write_uleb(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}

fn write_section(module: &mut Vec<u8>, id: u8, payload: &[u8]) {
    module.push(id);
    write_uleb(module, payload.len() as u32);
    module.extend_from_slice(payload);
}

fn emit_local_get(code: &mut Vec<u8>, idx: u32) {
    code.push(0x20);
    write_uleb(code, idx);
}

fn emit_local_set(code: &mut Vec<u8>, idx: u32) {
    code.push(0x21);
    write_uleb(code, idx);
}

fn emit_local_tee(code: &mut Vec<u8>, idx: u32) {
    code.push(0x22);
    write_uleb(code, idx);
}

fn emit_i32_const(code: &mut Vec<u8>, val: i32) {
    code.push(0x41);
    write_sleb(code, val);
}

fn emit_f64_const(code: &mut Vec<u8>, val: f64) {
    code.push(0x44);
    code.extend_from_slice(&val.to_le_bytes());
}

fn emit_call(code: &mut Vec<u8>, fn_idx: u32) {
    code.push(0x10);
    write_uleb(code, fn_idx);
}

fn emit_i32_load(code: &mut Vec<u8>, offset: u32) {
    code.push(0x28);
    write_uleb(code, 2); // align 4
    write_uleb(code, offset);
}

fn emit_f64_load(code: &mut Vec<u8>, offset: u32) {
    code.push(0x2B);
    write_uleb(code, 3); // align 8
    write_uleb(code, offset);
}

fn emit_f64_store(code: &mut Vec<u8>, offset: u32) {
    code.push(0x39);
    write_uleb(code, 3); // align 8
    write_uleb(code, offset);
}

fn emit_reload_list_meta(code: &mut Vec<u8>, lists_ptr_local: u32, list_base_local: u32, list_idx: u32) {
    let ptr_loc = list_base_local + list_idx * 2;
    let len_loc = ptr_loc + 1;
    let byte_off = list_idx * 8;
    emit_local_get(code, lists_ptr_local);
    emit_i32_load(code, byte_off);
    emit_local_set(code, ptr_loc);
    emit_local_get(code, lists_ptr_local);
    emit_i32_load(code, byte_off + 4);
    emit_local_set(code, len_loc);
}

fn emit_flush_vars_masked(
    code: &mut Vec<u8>,
    vars_ptr_local: u32,
    var_base_local: u32,
    num_vars: u32,
    mask: &[bool; 256],
) {
    for i in 0..num_vars {
        if mask[i as usize] {
            emit_local_get(code, vars_ptr_local);
            emit_local_get(code, var_base_local + i);
            emit_f64_store(code, i * 8);
        }
    }
}

const NUM_HOST_IMPORTS: u32 = 100;

fn emit_load_vars_masked(
    code: &mut Vec<u8>,
    vars_ptr_local: u32,
    var_base_local: u32,
    num_vars: u32,
    mask: &[bool; 256],
) {
    for i in 0..num_vars {
        if mask[i as usize] {
            emit_local_get(code, vars_ptr_local);
            emit_f64_load(code, i * 8);
            emit_local_set(code, var_base_local + i);
        }
    }
}

/// Pre-scan IR stream to identify which variables are read/written and which lists are
/// touched by this function, so multi-function sprite modules only flush/reload the
/// exact sparse subset of variables & lists used by each procedure.
fn scan_used_vars_and_lists(
    ir: &[u8],
    num_vars: u32,
    num_lists: u32,
) -> ([bool; 256], [bool; 256], [bool; 64]) {
    let mut var_used = [false; 256];
    let mut var_written = [false; 256];
    let mut list_used = [false; 64];
    let mut pc = 6usize;
    let mut ok = true;

    while pc < ir.len() {
        let op = ir[pc];
        pc += 1;
        match op {
            OP_CONST | OP_STR_CONST | OP_SENSING_KEY_PRESSED => {
                if pc + 2 > ir.len() { ok = false; break; }
                pc += 2;
            }
            OP_GET_VAR => {
                if pc >= ir.len() { ok = false; break; }
                var_used[ir[pc] as usize] = true;
                pc += 1;
            }
            OP_SET_VAR => {
                if pc >= ir.len() { ok = false; break; }
                let idx = ir[pc] as usize;
                var_used[idx] = true;
                var_written[idx] = true;
                pc += 1;
            }
            OP_LIST_GET | OP_LIST_LEN | OP_LIST_INDEX_OF | OP_LIST_CONTAINS |
            OP_LIST_REPLACE | OP_LIST_PUSH | OP_LIST_DELETE | OP_LIST_INSERT |
            OP_LIST_DELETE_ALL => {
                if pc >= ir.len() { ok = false; break; }
                let li = ir[pc] as usize;
                if li < 64 { list_used[li] = true; }
                pc += 1;
            }
            OP_GET_PARAM | OP_BOOL_CONST | OP_REPEAT_BEGIN | OP_REPEAT_END |
            OP_LOOKS_SET_EFFECT | OP_LOOKS_CHANGE_EFFECT | OP_PEN_SET_PARAM |
            OP_PEN_CHANGE_PARAM | OP_SENSING_CURRENT | OP_STR_GET_VAR |
            OP_STR_SET_VAR | OP_LIST_GET_STR | OP_LIST_PUSH_STR |
            OP_LIST_REPLACE_STR | OP_VLIST_GET_NUM | OP_VLIST_SET_NUM |
            OP_VLIST_PUSH_NUM | OP_VLIST_INSERT_NUM | OP_VLIST_INSERT_STR |
            OP_VLIST_DELETE | OP_VLIST_DELETE_ALL | OP_VLIST_LEN |
            OP_VLIST_INDEX_OF_NUM | OP_VLIST_INDEX_OF_STR |
            OP_VLIST_CONTAINS_NUM | OP_VLIST_CONTAINS_STR => {
                if pc >= ir.len() { ok = false; break; }
                pc += 1;
            }
            OP_CALL_PROC => {
                if pc + 2 > ir.len() { ok = false; break; }
                pc += 2;
            }
            OP_CALL_LOCAL_FN => {
                if pc + 3 > ir.len() { ok = false; break; }
                pc += 3;
            }
            // All 0-operand opcodes
            0x10..=0x28 | 0x50..=0x52 | 0x55..=0x59 | 0x60..=0x6D | 0x6F |
            0x70..=0x79 | 0x80..=0x84 | 0x86..=0x87 | 0x8A..=0x8C |
            0x8E..=0x8F | 0x93..=0x99 | 0x9D..=0xA2 => {}
            _ => {
                ok = false;
                break;
            }
        }
    }

    if !ok {
        for i in 0..(num_vars as usize).min(256) {
            var_used[i] = true;
            var_written[i] = true;
        }
        for i in 0..(num_lists as usize).min(64) {
            list_used[i] = true;
        }
    }
    (var_used, var_written, list_used)
}

/// Compile a single procedure's IR stream into a WASM Code-section function body.
/// Supports `OP_CALL_LOCAL_FN` when `local_fn_sigs` is non-empty (multi-function sprite modules).
fn compile_fn_body(
    ir: &[u8],
    f64_consts: &[f64],
    local_fn_sigs: &[(u32, bool)],
) -> Result<(u32, bool, Vec<u8>), String> {
    if ir.len() < 6 {
        return Err("IR stream too short (missing 6-byte header)".to_string());
    }
    let num_params = ir[0] as u32;
    let num_vars = ir[1] as u32;
    let num_lists = ir[2] as u32;
    let num_repeat_slots = ir[3] as u32;
    let has_return = ir[4] != 0;

    if num_params > 64 || num_vars > 255 || num_lists > 64 || num_repeat_slots > 64 {
        return Err("IR header counts exceed JIT limits".to_string());
    }

    let (var_used, var_written, list_used) = scan_used_vars_and_lists(ir, num_vars, num_lists);
    let has_local_calls = !local_fn_sigs.is_empty();
    let call_arg_slots = if has_local_calls { 32u32 } else { 0u32 };

    let vars_ptr_local = 0u32;
    let lists_ptr_local = 1u32;
    let param_base_local = 2u32;

    let var_base_local = 2 + num_params;
    let tmp_f64_a = var_base_local + num_vars;
    let tmp_f64_b = tmp_f64_a + 1;
    let tmp_ret = tmp_f64_b + 1;
    let call_arg_base = tmp_ret + 1;
    let total_f64_locals = num_vars + 3 + call_arg_slots;

    let list_base_local = call_arg_base + call_arg_slots;
    let repeat_base_local = list_base_local + num_lists * 2;
    let tmp_i32_idx = repeat_base_local + num_repeat_slots * 2;
    let while_ctr_local = tmp_i32_idx + 1;
    let total_i32_locals = num_lists * 2 + num_repeat_slots * 2 + 2;

    // --- Build function body instructions ---
    let mut body = Vec::with_capacity(ir.len() * 4 + 256);

    // Local declarations: 2 groups (f64 group, i32 group)
    write_uleb(&mut body, 2);
    write_uleb(&mut body, total_f64_locals);
    body.push(VAL_F64);
    write_uleb(&mut body, total_i32_locals);
    body.push(VAL_I32);

    // Prologue: sparsely load only the Scratch variables & lists touched by this function
    emit_load_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_used);
    for i in 0..num_lists {
        if list_used[i as usize] {
            emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, i);
        }
    }

    // Translate IR stream
    let mut pc = 6usize;
    let mut control_depth: i32 = 0;

    while pc < ir.len() {
        let op = ir[pc];
        pc += 1;

        match op {
            OP_CONST => {
                if pc + 2 > ir.len() {
                    return Err("Truncated OP_CONST".to_string());
                }
                let idx = u16::from_le_bytes([ir[pc], ir[pc + 1]]) as usize;
                pc += 2;
                let val = *f64_consts
                    .get(idx)
                    .ok_or_else(|| format!("Const index {idx} out of range"))?;
                emit_f64_const(&mut body, val);
            }
            OP_GET_PARAM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_GET_PARAM".to_string());
                }
                let idx = ir[pc] as u32;
                pc += 1;
                if idx >= num_params {
                    return Err("Param index out of range".to_string());
                }
                emit_local_get(&mut body, param_base_local + idx);
            }
            OP_GET_VAR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_GET_VAR".to_string());
                }
                let idx = ir[pc] as u32;
                pc += 1;
                if idx >= num_vars {
                    return Err("Var index out of range".to_string());
                }
                emit_local_get(&mut body, var_base_local + idx);
            }
            OP_SET_VAR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_SET_VAR".to_string());
                }
                let idx = ir[pc] as u32;
                pc += 1;
                if idx >= num_vars {
                    return Err("Var index out of range".to_string());
                }
                emit_local_set(&mut body, var_base_local + idx);
            }
            OP_ADD => body.push(0xA0),
            OP_SUB => body.push(0xA1),
            OP_MUL => body.push(0xA2),
            OP_DIV => body.push(0xA3),
            OP_MOD => {
                // Scratch positive Euclidean modulo: a - floor(a / b) * b
                emit_local_set(&mut body, tmp_f64_b);
                emit_local_set(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_b);
                body.push(0xA3); // f64.div
                body.push(0x9C); // f64.floor
                emit_local_get(&mut body, tmp_f64_b);
                body.push(0xA2); // f64.mul
                body.push(0xA1); // f64.sub
            }
            OP_ABS => body.push(0x99),
            OP_FLOOR => body.push(0x9C),
            OP_CEIL => body.push(0x9B),
            OP_SQRT => body.push(0x9F),
            OP_ROUND => {
                // Scratch Math.round(x) == floor(x + 0.5)
                emit_f64_const(&mut body, 0.5);
                body.push(0xA0); // f64.add
                body.push(0x9C); // f64.floor
            }
            OP_SIN => emit_call(&mut body, FN_SIN),
            OP_COS => emit_call(&mut body, FN_COS),
            OP_TAN => emit_call(&mut body, FN_TAN),
            OP_ASIN => emit_call(&mut body, FN_ASIN),
            OP_ACOS => emit_call(&mut body, FN_ACOS),
            OP_ATAN => emit_call(&mut body, FN_ATAN),
            OP_LN => emit_call(&mut body, FN_LN),
            OP_LOG10 => emit_call(&mut body, FN_LOG10),
            OP_EXP => emit_call(&mut body, FN_EXP),
            OP_POW10 => emit_call(&mut body, FN_POW10),
            OP_RAND_INT => {
                emit_i32_const(&mut body, 1);
                emit_call(&mut body, FN_RAND);
            }
            OP_RAND_FLOAT => {
                emit_i32_const(&mut body, 0);
                emit_call(&mut body, FN_RAND);
            }
            OP_LIST_GET => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_GET".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                let ptr_loc = list_base_local + list_idx * 2;
                let len_loc = ptr_loc + 1;
                // Stack: [index_f64] -> safe 0-based i32 index
                // Guard NaN/Inf by checking index_f64 >= 1.0 && index_f64 <= len_f64
                emit_local_set(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_a);
                emit_f64_const(&mut body, 1.0);
                body.push(0x66); // f64.ge (>= 1.0, false for NaN)
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, len_loc);
                body.push(0xB7); // f64.convert_i32_s
                body.push(0x65); // f64.le (<= len)
                body.push(0x71); // i32.and
                body.push(0x04); // if (result f64)
                body.push(VAL_F64);
                // idx = (i32.trunc_f64_s(tmp_f64_a) - 1) << 3 + ptr
                emit_local_get(&mut body, tmp_f64_a);
                body.push(0xAA); // i32.trunc_f64_s
                emit_i32_const(&mut body, 1);
                body.push(0x6B); // i32.sub
                emit_i32_const(&mut body, 3);
                body.push(0x74); // i32.shl (* 8)
                emit_local_get(&mut body, ptr_loc);
                body.push(0x6A); // i32.add
                emit_f64_load(&mut body, 0);
                body.push(0x05); // else
                emit_f64_const(&mut body, 0.0);
                body.push(0x0B); // end
            }
            OP_LIST_LEN => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_LEN".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                let len_loc = list_base_local + list_idx * 2 + 1;
                emit_local_get(&mut body, len_loc);
                body.push(0xB7); // f64.convert_i32_s
            }
            OP_LIST_INDEX_OF => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_INDEX_OF".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                // Stack has [val_f64]; import expects (list_idx: i32, val: f64)
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_idx as i32);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LIST_INDEX_OF);
            }
            OP_LIST_CONTAINS => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_CONTAINS".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_idx as i32);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LIST_CONTAINS);
            }
            OP_BOOL_TO_F64 => {
                body.push(0xB8); // f64.convert_i32_u
            }
            OP_F64_TO_BOOL => {
                // true iff x != 0.0 && x == x (false for 0, -0, NaN)
                emit_local_tee(&mut body, tmp_f64_a);
                emit_f64_const(&mut body, 0.0);
                body.push(0x62); // f64.ne (true for NaN too, so AND with x == x)
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_a);
                body.push(0x61); // f64.eq (false for NaN)
                body.push(0x71); // i32.and
            }
            OP_LT => body.push(0x63),
            OP_GT => body.push(0x64),
            OP_EQ => body.push(0x61),
            OP_LE => body.push(0x65),
            OP_GE => body.push(0x66),
            OP_NE => body.push(0x62),
            OP_AND => body.push(0x71),
            OP_OR => body.push(0x72),
            OP_NOT => body.push(0x45),
            OP_BOOL_CONST => {
                if pc >= ir.len() {
                    return Err("Truncated OP_BOOL_CONST".to_string());
                }
                let b = if ir[pc] != 0 { 1 } else { 0 };
                pc += 1;
                emit_i32_const(&mut body, b);
            }
            OP_LIST_REPLACE => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_REPLACE".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                let ptr_loc = list_base_local + list_idx * 2;
                let len_loc = ptr_loc + 1;
                // Stack: [index_f64, value_f64]
                emit_local_set(&mut body, tmp_f64_b); // value
                emit_local_set(&mut body, tmp_f64_a); // index
                emit_local_get(&mut body, tmp_f64_a);
                emit_f64_const(&mut body, 1.0);
                body.push(0x66); // >= 1.0
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, len_loc);
                body.push(0xB7); // f64.convert_i32_s
                body.push(0x65); // <= len
                body.push(0x71); // i32.and
                body.push(0x04); // if void
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                body.push(0xAA); // i32.trunc_f64_s
                emit_i32_const(&mut body, 1);
                body.push(0x6B);
                emit_i32_const(&mut body, 3);
                body.push(0x74);
                emit_local_get(&mut body, ptr_loc);
                body.push(0x6A);
                emit_local_get(&mut body, tmp_f64_b);
                emit_f64_store(&mut body, 0);
                body.push(0x0B); // end
            }
            OP_LIST_PUSH => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_PUSH".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_idx as i32);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LIST_PUSH);
                // Refresh (ptr, len) in case Vec reallocated
                emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, list_idx);
            }
            OP_LIST_DELETE => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_DELETE".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_idx as i32);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LIST_DELETE);
                emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, list_idx);
            }
            OP_LIST_INSERT => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_INSERT".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                // Stack: [index_f64, value_f64]
                emit_local_set(&mut body, tmp_f64_b);
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_idx as i32);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_b);
                emit_call(&mut body, FN_LIST_INSERT);
                emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, list_idx);
            }
            OP_LIST_DELETE_ALL => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_DELETE_ALL".to_string());
                }
                let list_idx = ir[pc] as u32;
                pc += 1;
                if list_idx >= num_lists {
                    return Err("List index out of range".to_string());
                }
                emit_i32_const(&mut body, list_idx as i32);
                emit_call(&mut body, FN_LIST_DELETE_ALL);
                emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, list_idx);
            }
            OP_IF => {
                control_depth += 1;
                body.push(0x04);
                body.push(BLOCK_VOID);
            }
            OP_ELSE => {
                body.push(0x05);
            }
            OP_END => {
                control_depth -= 1;
                if control_depth < 0 {
                    return Err("Unbalanced OP_END".to_string());
                }
                body.push(0x0B);
            }
            OP_REPEAT_BEGIN => {
                if pc >= ir.len() {
                    return Err("Truncated OP_REPEAT_BEGIN".to_string());
                }
                let slot = ir[pc] as u32;
                pc += 1;
                if slot >= num_repeat_slots {
                    return Err("Repeat slot out of range".to_string());
                }
                let ctr_loc = repeat_base_local + slot * 2;
                let limit_loc = ctr_loc + 1;
                // Stack: [count_f64]
                // Safe limit = (count >= 0.5 && count <= 2147483647.0) ? trunc(floor(count + 0.5)) : 0
                emit_local_set(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_a);
                emit_f64_const(&mut body, 0.5);
                body.push(0x66); // >= 0.5
                emit_local_get(&mut body, tmp_f64_a);
                emit_f64_const(&mut body, 2147483647.0);
                body.push(0x65); // <= i32::MAX
                body.push(0x71); // i32.and
                body.push(0x04); // if (result i32)
                body.push(VAL_I32);
                emit_local_get(&mut body, tmp_f64_a);
                emit_f64_const(&mut body, 0.5);
                body.push(0xA0); // + 0.5
                body.push(0x9C); // floor
                body.push(0xAA); // i32.trunc_f64_s
                body.push(0x05); // else
                emit_i32_const(&mut body, 0);
                body.push(0x0B); // end
                emit_local_set(&mut body, limit_loc);

                emit_i32_const(&mut body, 0);
                emit_local_set(&mut body, ctr_loc);

                control_depth += 2;
                body.push(0x02); // block void
                body.push(BLOCK_VOID);
                body.push(0x03); // loop void
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, ctr_loc);
                emit_local_get(&mut body, limit_loc);
                body.push(0x4E); // i32.ge_s
                body.push(0x0D); // br_if 1 (exit block)
                write_uleb(&mut body, 1);
            }
            OP_REPEAT_END => {
                if pc >= ir.len() {
                    return Err("Truncated OP_REPEAT_END".to_string());
                }
                let slot = ir[pc] as u32;
                pc += 1;
                if slot >= num_repeat_slots {
                    return Err("Repeat slot out of range".to_string());
                }
                let ctr_loc = repeat_base_local + slot * 2;
                emit_local_get(&mut body, ctr_loc);
                emit_i32_const(&mut body, 1);
                body.push(0x6A); // i32.add
                emit_local_set(&mut body, ctr_loc);
                body.push(0x0C); // br 0 (continue loop)
                write_uleb(&mut body, 0);
                body.push(0x0B); // end loop
                body.push(0x0B); // end block
                control_depth -= 2;
                if control_depth < 0 {
                    return Err("Unbalanced OP_REPEAT_END".to_string());
                }
            }
            OP_WHILE_BEGIN => {
                control_depth += 2;
                body.push(0x02); // block void
                body.push(BLOCK_VOID);
                body.push(0x03); // loop void
                body.push(BLOCK_VOID);
            }
            OP_WHILE_COND => {
                // Stack: [cond_i32]; break if 0
                body.push(0x45); // i32.eqz
                body.push(0x0D); // br_if 1
                write_uleb(&mut body, 1);
            }
            OP_WHILE_END => {
                // Built-in warp-timer guard: check env.stuck() every 4,096 iterations so
                // no while/repeat-until loop can ever freeze the browser thread!
                emit_local_get(&mut body, while_ctr_local);
                emit_i32_const(&mut body, 1);
                body.push(0x6A); // i32.add
                emit_local_tee(&mut body, while_ctr_local);
                emit_i32_const(&mut body, 4095);
                body.push(0x71); // i32.and
                body.push(0x45); // i32.eqz
                body.push(0x04); // if void
                body.push(BLOCK_VOID);
                emit_call(&mut body, FN_CHECK_STUCK);
                body.push(0x0D); // br_if 2 (exit outer while block)
                write_uleb(&mut body, 2);
                body.push(0x0B); // end if

                body.push(0x0C); // br 0
                write_uleb(&mut body, 0);
                body.push(0x0B); // end loop
                body.push(0x0B); // end block
                control_depth -= 2;
                if control_depth < 0 {
                    return Err("Unbalanced OP_WHILE_END".to_string());
                }
            }
            OP_MOTION_GET_X => emit_call(&mut body, FN_GET_X),
            OP_MOTION_GET_Y => emit_call(&mut body, FN_GET_Y),
            OP_MOTION_GET_DIR => emit_call(&mut body, FN_GET_DIR),
            OP_MOTION_SET_X => {
                emit_local_tee(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_JSETX);
                body.push(0x45); // i32.eqz
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_SET_X);
                body.push(0x0B);
            }
            OP_MOTION_SET_Y => {
                emit_local_tee(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_JSETY);
                body.push(0x45);
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_SET_Y);
                body.push(0x0B);
            }
            OP_MOTION_SET_XY => {
                emit_local_set(&mut body, tmp_f64_b);
                emit_local_set(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_b);
                emit_call(&mut body, FN_JSETXY);
                body.push(0x45);
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_b);
                emit_call(&mut body, FN_SET_XY);
                body.push(0x0B);
            }
            OP_MOTION_CHANGE_X => {
                emit_local_tee(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_JCHGX);
                body.push(0x45);
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_CHG_X);
                body.push(0x0B);
            }
            OP_MOTION_CHANGE_Y => {
                emit_local_tee(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_JCHGY);
                body.push(0x45);
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_CHG_Y);
                body.push(0x0B);
            }
            OP_MOTION_SET_DIR => emit_call(&mut body, FN_SET_DIR),
            OP_PEN_DOWN => emit_call(&mut body, FN_PEN_DOWN),
            OP_PEN_UP => emit_call(&mut body, FN_PEN_UP),
            OP_PEN_CLEAR => emit_call(&mut body, FN_PEN_CLEAR),
            OP_PEN_STAMP => emit_call(&mut body, FN_PEN_STAMP),
            OP_PEN_SET_SIZE => {
                emit_local_tee(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_JPSIZE);
                body.push(0x45);
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_PEN_SIZE);
                body.push(0x0B);
            }
            OP_CALL_PROC => {
                // Format: OP_CALL_PROC, slot(u8), argc(u8) — stack has [arg0..arg{argc-1}] (up to 8 f64s)
                if pc + 2 > ir.len() {
                    return Err("Truncated OP_CALL_PROC".to_string());
                }
                let call_slot = ir[pc] as i32;
                let argc = ir[pc + 1] as usize;
                pc += 2;
                if argc > 32 {
                    return Err("OP_CALL_PROC supports up to 32 args".to_string());
                }
                // Spill args into scratchpad at vars_ptr + (num_vars + k)*8 (safe up to 256 f64s!)
                for k in (0..argc).rev() {
                    emit_local_set(&mut body, tmp_f64_a);
                    emit_local_get(&mut body, vars_ptr_local);
                    emit_local_get(&mut body, tmp_f64_a);
                    emit_f64_store(&mut body, (num_vars + k as u32) * 8);
                }
                // Flush only variables written by this function before calling child procedure
                emit_flush_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_written);
                emit_i32_const(&mut body, call_slot);
                emit_i32_const(&mut body, argc as i32);
                emit_call(&mut body, FN_CALL_PROC);
                // Reload only variables and list metadata used by this function after child procedure returns
                emit_load_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_used);
                for i in 0..num_lists {
                    if list_used[i as usize] {
                        emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, i);
                    }
                }
            }
            // --- v3 Looks opcodes ---
            OP_LOOKS_SHOW => emit_call(&mut body, FN_LSHOW),
            OP_LOOKS_HIDE => emit_call(&mut body, FN_LHIDE),
            OP_LOOKS_SET_SIZE => emit_call(&mut body, FN_LSIZE),
            OP_LOOKS_CHANGE_SIZE => emit_call(&mut body, FN_LCHGSIZE),
            OP_LOOKS_GET_SIZE => emit_call(&mut body, FN_LGETSIZE),
            OP_LOOKS_COSTUME_NUM => emit_call(&mut body, FN_LCOSTNUM),
            OP_LOOKS_COSTUME_STR => emit_call(&mut body, FN_LCOSTSTR),
            OP_LOOKS_NEXT_COSTUME => emit_call(&mut body, FN_LNEXTCOST),
            OP_LOOKS_GET_COSTUME_NUM => emit_call(&mut body, FN_LGETCOST),
            OP_LOOKS_CLEAR_EFFECTS => emit_call(&mut body, FN_LCLRFX),
            OP_LOOKS_SET_EFFECT => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LOOKS_SET_EFFECT".to_string());
                }
                let fx_id = ir[pc] as i32;
                pc += 1;
                // Stack: [val_f64] -> call lsetfx(fx_id, val_f64)
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, fx_id);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LSETFX);
            }
            OP_LOOKS_CHANGE_EFFECT => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LOOKS_CHANGE_EFFECT".to_string());
                }
                let fx_id = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, fx_id);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LCHGFX);
            }
            // --- v3 Sensing & Pen Color opcodes ---
            OP_SENSING_MOUSE_X => emit_call(&mut body, FN_SMX),
            OP_SENSING_MOUSE_Y => emit_call(&mut body, FN_SMY),
            OP_SENSING_MOUSE_DOWN => emit_call(&mut body, FN_SMDOWN),
            OP_SENSING_TIMER => emit_call(&mut body, FN_STIMER),
            OP_SENSING_DAYS_2000 => emit_call(&mut body, FN_SDAYS),
            OP_SENSING_KEY_PRESSED => {
                if pc >= ir.len() {
                    return Err("Truncated OP_SENSING_KEY_PRESSED".to_string());
                }
                let key_slot = ir[pc] as i32;
                pc += 1;
                emit_i32_const(&mut body, key_slot);
                emit_call(&mut body, FN_SKEY);
            }
            OP_PEN_CHANGE_SIZE => emit_call(&mut body, FN_PCHGSIZE),
            OP_PEN_SET_COLOR_NUM => {
                emit_local_tee(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_JPCOLOR);
                body.push(0x45);
                body.push(0x04);
                body.push(BLOCK_VOID);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_PCOLOR);
                body.push(0x0B);
            }
            OP_PEN_SET_PARAM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_PEN_SET_PARAM".to_string());
                }
                let param_id = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, param_id);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_PSETPARAM);
            }
            OP_PEN_CHANGE_PARAM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_PEN_CHANGE_PARAM".to_string());
                }
                let param_id = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, param_id);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_PCHGPARAM);
            }
            // --- v3 Rust StringPool opcodes ---
            OP_STR_CONST => {
                if pc + 2 > ir.len() {
                    return Err("Truncated OP_STR_CONST".to_string());
                }
                let idx = u16::from_le_bytes([ir[pc], ir[pc + 1]]) as i32;
                pc += 2;
                emit_i32_const(&mut body, idx);
                emit_call(&mut body, FN_SCONST);
            }
            OP_STR_GET_VAR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_STR_GET_VAR".to_string());
                }
                let slot = ir[pc] as i32;
                pc += 1;
                emit_i32_const(&mut body, slot);
                emit_call(&mut body, FN_SGETVAR);
            }
            OP_STR_SET_VAR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_STR_SET_VAR".to_string());
                }
                let slot = ir[pc] as i32;
                pc += 1;
                // Stack: [handle_i32] -> call ssetvar(slot, handle)
                emit_local_set(&mut body, tmp_i32_idx);
                emit_i32_const(&mut body, slot);
                emit_local_get(&mut body, tmp_i32_idx);
                emit_call(&mut body, FN_SSETVAR);
            }
            OP_STR_JOIN => emit_call(&mut body, FN_SJOIN),
            OP_STR_LETTER => emit_call(&mut body, FN_SLETTER),
            OP_STR_LEN => emit_call(&mut body, FN_SLEN),
            OP_STR_EQ => emit_call(&mut body, FN_SEQ),
            OP_STR_CONTAINS => emit_call(&mut body, FN_SCONT),
            OP_NUM_TO_STR => emit_call(&mut body, FN_N2S),
            OP_STR_TO_NUM => emit_call(&mut body, FN_S2N),
            OP_LIST_GET_STR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_GET_STR".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                // Stack: [idx1_f64] -> call lgetstr(list_slot, idx1_f64) -> i32
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_LGETSTR);
            }
            OP_LIST_PUSH_STR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_PUSH_STR".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                // Stack: [handle_i32] -> call lpushstr(list_slot, handle_i32)
                emit_local_set(&mut body, tmp_i32_idx);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_i32_idx);
                emit_call(&mut body, FN_LPUSHSTR);
            }
            OP_LIST_REPLACE_STR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_LIST_REPLACE_STR".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                // Stack: [idx1_f64, handle_i32] -> call lsetstr(list_slot, idx1_f64, handle_i32)
                emit_local_set(&mut body, tmp_i32_idx);
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_i32_idx);
                emit_call(&mut body, FN_LSETSTR);
            }
            OP_STR_TO_BOOL => emit_call(&mut body, FN_S2B),
            OP_LOOKS_GET_COSTUME_NAME => emit_call(&mut body, FN_LCOSTNAME),
            OP_SENSING_KEY_PRESSED_STR => emit_call(&mut body, FN_SKEYSTR),
            // --- v4 Motion & Sensing expansion ---
            OP_MOTION_STEP => emit_call(&mut body, FN_MSTEP),
            OP_SENSING_DISTANCE => emit_call(&mut body, FN_SDIST),
            OP_SENSING_TOUCHING_OBJ => emit_call(&mut body, FN_STOUCHOBJ),
            OP_SENSING_TOUCHING_COLOR => emit_call(&mut body, FN_STOUCHCOL),
            // --- v6 String comparison & sensing_current time ---
            OP_STR_LT => emit_call(&mut body, FN_SLT),
            OP_STR_GT => emit_call(&mut body, FN_SGT),
            OP_SENSING_CURRENT => {
                if pc >= ir.len() {
                    return Err("Truncated OP_SENSING_CURRENT".to_string());
                }
                let unit_id = ir[pc] as i32;
                pc += 1;
                emit_i32_const(&mut body, unit_id);
                emit_call(&mut body, FN_SCURRENT);
            }
            // --- v7 Sensing-of-var & broadcast ---
            OP_SENSING_OF_VAR_NUM => emit_call(&mut body, FN_SOFVAR_NUM),
            OP_SENSING_OF_VAR_STR => emit_call(&mut body, FN_SOFVAR_STR),
            OP_EVENT_BROADCAST => emit_call(&mut body, FN_BROADCAST),
            // --- v8 Unified NaN-boxed mixed/string lists ---
            OP_VLIST_GET_NUM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_GET_NUM".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_VL_GET_NUM);
            }
            OP_VLIST_SET_NUM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_SET_NUM".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                // Stack: [idx1_f64, val_f64]
                emit_local_set(&mut body, tmp_f64_b);
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_b);
                emit_call(&mut body, FN_VL_SET_NUM);
            }
            OP_VLIST_PUSH_NUM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_PUSH_NUM".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_VL_PUSH_NUM);
            }
            OP_VLIST_INSERT_NUM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_INSERT_NUM".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                // Stack: [idx1_f64, val_f64]
                emit_local_set(&mut body, tmp_f64_b);
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_f64_b);
                emit_call(&mut body, FN_VL_INS_NUM);
            }
            OP_VLIST_INSERT_STR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_INSERT_STR".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                // Stack: [idx1_f64, handle_i32]
                emit_local_set(&mut body, tmp_i32_idx);
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_local_get(&mut body, tmp_i32_idx);
                emit_call(&mut body, FN_VL_INS_STR);
            }
            OP_VLIST_DELETE => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_DELETE".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_VL_DEL);
            }
            OP_VLIST_DELETE_ALL => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_DELETE_ALL".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_i32_const(&mut body, list_slot);
                emit_call(&mut body, FN_VL_DEL_ALL);
            }
            OP_VLIST_LEN => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_LEN".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_i32_const(&mut body, list_slot);
                emit_call(&mut body, FN_VL_LEN);
            }
            OP_VLIST_INDEX_OF_NUM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_INDEX_OF_NUM".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_VL_IDX_NUM);
            }
            OP_VLIST_INDEX_OF_STR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_INDEX_OF_STR".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_i32_idx);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_i32_idx);
                emit_call(&mut body, FN_VL_IDX_STR);
            }
            OP_VLIST_CONTAINS_NUM => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_CONTAINS_NUM".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_f64_a);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_f64_a);
                emit_call(&mut body, FN_VL_CONT_NUM);
            }
            OP_VLIST_CONTAINS_STR => {
                if pc >= ir.len() {
                    return Err("Truncated OP_VLIST_CONTAINS_STR".to_string());
                }
                let list_slot = ir[pc] as i32;
                pc += 1;
                emit_local_set(&mut body, tmp_i32_idx);
                emit_i32_const(&mut body, list_slot);
                emit_local_get(&mut body, tmp_i32_idx);
                emit_call(&mut body, FN_VL_CONT_STR);
            }
            OP_CALL_LOCAL_FN => {
                if pc + 2 >= ir.len() {
                    return Err("Truncated OP_CALL_LOCAL_FN".to_string());
                }
                let fn_idx = (ir[pc] as u32) | ((ir[pc + 1] as u32) << 8);
                let argc = ir[pc + 2] as u32;
                pc += 3;
                if (fn_idx as usize) >= local_fn_sigs.len() {
                    return Err("Local function index out of range".to_string());
                }
                let (callee_params, callee_has_ret) = local_fn_sigs[fn_idx as usize];
                if argc != callee_params || argc > call_arg_slots {
                    return Err("OP_CALL_LOCAL_FN arity mismatch".to_string());
                }
                // Pop argc evaluated f64 args into re-entrant call_arg_base scratch locals
                for j in (0..argc).rev() {
                    emit_local_set(&mut body, call_arg_base + j);
                }
                // Flush only written vars to linear memory before native intra-module call
                emit_flush_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_written);
                emit_local_get(&mut body, vars_ptr_local);
                emit_local_get(&mut body, lists_ptr_local);
                for j in 0..argc {
                    emit_local_get(&mut body, call_arg_base + j);
                }
                emit_call(&mut body, NUM_HOST_IMPORTS + fn_idx);
                if callee_has_ret {
                    body.push(0x1A); // drop unused return value
                }
                // Reload only used vars and list metadata after callee returns
                emit_load_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_used);
                for li in 0..num_lists {
                    if list_used[li as usize] {
                        emit_reload_list_meta(&mut body, lists_ptr_local, list_base_local, li);
                    }
                }
            }
            OP_RETURN_VOID => {
                emit_flush_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_written);
                if has_return {
                    emit_f64_const(&mut body, 0.0);
                }
                body.push(0x0F); // return
            }
            OP_RETURN_F64 => {
                emit_local_set(&mut body, tmp_ret);
                emit_flush_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_written);
                if has_return {
                    emit_local_get(&mut body, tmp_ret);
                }
                body.push(0x0F); // return
            }
            other => {
                return Err(format!("Unsupported IR opcode 0x{other:02X}"));
            }
        }
    }

    if control_depth != 0 {
        return Err(format!("Unclosed control blocks (depth={control_depth})"));
    }

    // Epilogue: flush only written variables back to linear memory
    let _ = tmp_i32_idx;
    emit_flush_vars_masked(&mut body, vars_ptr_local, var_base_local, num_vars, &var_written);
    if has_return {
        emit_f64_const(&mut body, 0.0);
    }
    body.push(0x0B); // end function
    Ok((num_params, has_return, body))
}

fn assemble_wasm_module(fns: &[(u32, bool, Vec<u8>)], export_names: &[String]) -> Vec<u8> {
    let total_body: usize = fns.iter().map(|(_, _, b)| b.len()).sum();
    // --- Assemble WASM 1.0 Module ---
    let mut module = Vec::with_capacity(total_body + 1024);
    // Magic + Version 1
    module.extend_from_slice(&[0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);

    // Section 1: Type Section
    // Types:
    //   0: (f64) -> (f64)                  [math unary]
    //   1: (f64, f64, i32) -> (f64)        [math_rand]
    //   2: (i32, f64) -> ()                [list_push, list_delete]
    //   3: (i32, f64, f64) -> ()           [list_insert]
    //   4: (i32) -> ()                     [list_delete_all]
    //   5: (i32, f64) -> (f64)             [list_index_of]
    //   6: (i32, f64) -> (i32)             [list_contains]
    //   7: (i32, i32, f64*N) -> (void|f64) [exported run()]
    //   8: () -> (i32)                     [stuck]
    //   9: () -> (f64)                     [getx, gety, getdir]
    //  10: (f64) -> ()                     [setx, sety, chgx, chgy, setdir, psize]
    //  11: (f64, f64) -> ()                [setxy]
    //  12: () -> ()                        [pdown, pup, pclear, pstamp]
    //  13: (i32, i32) -> ()                [callp(slot, argc), ssetvar, lpushstr]
    //  14: (i32) -> (i32)                  [skey, sconst, sgetvar, s2b, skeystr]
    //  15: (i32, i32) -> (i32)             [sjoin, seq, scont]
    //  16: (i32) -> (f64)                  [slen, s2n]
    //  17: (f64) -> (i32)                  [n2s]
    //  18: (i32, f64, i32) -> ()           [lsetstr]
    let mut type_sec = Vec::new();
    let base_types = 21u32;
    let extra_types = if fns.len() > 1 { (fns.len() - 1) as u32 } else { 0u32 };
    write_uleb(&mut type_sec, base_types + extra_types);
    // 0: (f64) -> (f64)
    type_sec.extend_from_slice(&[0x60, 1, VAL_F64, 1, VAL_F64]);
    // 1: (f64, f64, i32) -> (f64)
    type_sec.extend_from_slice(&[0x60, 3, VAL_F64, VAL_F64, VAL_I32, 1, VAL_F64]);
    // 2: (i32, f64) -> ()
    type_sec.extend_from_slice(&[0x60, 2, VAL_I32, VAL_F64, 0]);
    // 3: (i32, f64, f64) -> ()
    type_sec.extend_from_slice(&[0x60, 3, VAL_I32, VAL_F64, VAL_F64, 0]);
    // 4: (i32) -> ()
    type_sec.extend_from_slice(&[0x60, 1, VAL_I32, 0]);
    // 5: (i32, f64) -> (f64)
    type_sec.extend_from_slice(&[0x60, 2, VAL_I32, VAL_F64, 1, VAL_F64]);
    // 6: (i32, f64) -> (i32)
    type_sec.extend_from_slice(&[0x60, 2, VAL_I32, VAL_F64, 1, VAL_I32]);
    // 7: fn0(i32, i32, f64 * num_params) -> (void | f64)
    let (fn0_params, fn0_ret, _) = &fns[0];
    type_sec.push(0x60);
    write_uleb(&mut type_sec, 2 + *fn0_params);
    type_sec.push(VAL_I32);
    type_sec.push(VAL_I32);
    for _ in 0..*fn0_params {
        type_sec.push(VAL_F64);
    }
    if *fn0_ret {
        type_sec.extend_from_slice(&[1, VAL_F64]);
    } else {
        type_sec.push(0);
    }
    // 8: () -> (i32)
    type_sec.extend_from_slice(&[0x60, 0, 1, VAL_I32]);
    // 9: () -> (f64)
    type_sec.extend_from_slice(&[0x60, 0, 1, VAL_F64]);
    // 10: (f64) -> ()
    type_sec.extend_from_slice(&[0x60, 1, VAL_F64, 0]);
    // 11: (f64, f64) -> ()
    type_sec.extend_from_slice(&[0x60, 2, VAL_F64, VAL_F64, 0]);
    // 12: () -> ()
    type_sec.extend_from_slice(&[0x60, 0, 0]);
    // 13: (i32, i32) -> ()
    type_sec.extend_from_slice(&[0x60, 2, VAL_I32, VAL_I32, 0]);
    // 14: (i32) -> (i32)
    type_sec.extend_from_slice(&[0x60, 1, VAL_I32, 1, VAL_I32]);
    // 15: (i32, i32) -> (i32)
    type_sec.extend_from_slice(&[0x60, 2, VAL_I32, VAL_I32, 1, VAL_I32]);
    // 16: (i32) -> (f64)
    type_sec.extend_from_slice(&[0x60, 1, VAL_I32, 1, VAL_F64]);
    // 17: (f64) -> (i32)
    type_sec.extend_from_slice(&[0x60, 1, VAL_F64, 1, VAL_I32]);
    // 18: (i32, f64, i32) -> ()
    type_sec.extend_from_slice(&[0x60, 3, VAL_I32, VAL_F64, VAL_I32, 0]);
    // 19: (f64, f64) -> (i32) [jsetxy]
    type_sec.extend_from_slice(&[0x60, 2, VAL_F64, VAL_F64, 1, VAL_I32]);
    // 20: (i32, i32) -> (f64) [sofvarn]
    type_sec.extend_from_slice(&[0x60, 2, VAL_I32, VAL_I32, 1, VAL_F64]);
    // 21..: fn1..fn{N-1} signatures
    for (p_cnt, has_r, _) in fns.iter().skip(1) {
        type_sec.push(0x60);
        write_uleb(&mut type_sec, 2 + *p_cnt);
        type_sec.push(VAL_I32);
        type_sec.push(VAL_I32);
        for _ in 0..*p_cnt {
            type_sec.push(VAL_F64);
        }
        if *has_r {
            type_sec.extend_from_slice(&[1, VAL_F64]);
        } else {
            type_sec.push(0);
        }
    }
    write_section(&mut module, 1, &type_sec);

    // Section 2: Import Section (1 memory + 88 host functions)
    let imports: &[(&str, u32)] = &[
        ("sin", 0),
        ("cos", 0),
        ("tan", 0),
        ("asin", 0),
        ("acos", 0),
        ("atan", 0),
        ("ln", 0),
        ("log10", 0),
        ("exp", 0),
        ("pow10", 0),
        ("rand", 1),
        ("lpush", 2),
        ("ldel", 2),
        ("lins", 3),
        ("ldelall", 4),
        ("lidx", 5),
        ("lcont", 6),
        ("stuck", 8),
        ("getx", 9),
        ("gety", 9),
        ("getdir", 9),
        ("setx", 10),
        ("sety", 10),
        ("setxy", 11),
        ("chgx", 10),
        ("chgy", 10),
        ("setdir", 10),
        ("pdown", 12),
        ("pup", 12),
        ("pclear", 12),
        ("pstamp", 12),
        ("psize", 10),
        ("callp", 13),
        // v3 Looks (33..44)
        ("lshow", 12),
        ("lhide", 12),
        ("lsize", 10),
        ("lchgsize", 10),
        ("lgetsize", 9),
        ("lcostnum", 10),
        ("lcoststr", 4),
        ("lnextcost", 12),
        ("lgetcost", 9),
        ("lclrfx", 12),
        ("lsetfx", 2),
        ("lchgfx", 2),
        // v3 Sensing & Pen Color (45..54)
        ("smx", 9),
        ("smy", 9),
        ("smdown", 8),
        ("stimer", 9),
        ("sdays", 9),
        ("skey", 14),
        ("pchgsize", 10),
        ("pcolor", 10),
        ("psetparam", 2),
        ("pchgparam", 2),
        // v3 StringPool & Mixed String/List (55..70)
        ("sconst", 14),
        ("sgetvar", 14),
        ("ssetvar", 13),
        ("sjoin", 15),
        ("sletter", 6),
        ("slen", 16),
        ("seq", 15),
        ("scont", 15),
        ("n2s", 17),
        ("s2n", 16),
        ("lgetstr", 6),
        ("lpushstr", 13),
        ("lsetstr", 18),
        ("s2b", 14),
        ("lcostname", 8),
        ("skeystr", 14),
        // v4 Motion & Sensing expansion (71..74)
        ("mstep", 10),
        ("sdist", 16),
        ("stouchobj", 14),
        ("stouchcol", 17),
        // v5 Direct WASM-to-WASM Pen fast-path (75..81)
        ("jsetxy", 19),
        ("jsetx", 17),
        ("jsety", 17),
        ("jchgx", 17),
        ("jchgy", 17),
        ("jpcolor", 17),
        ("jpsize", 17),
        // v6 String comparison & sensing_current time (82..84)
        ("slt", 15),
        ("sgt", 15),
        ("scurrent", 16),
        // v7 Sensing-of-var & broadcast (85..87)
        ("sofvarn", 20),
        ("sofvars", 15),
        ("ebcast", 4),
        // v8 Unified NaN-boxed mixed/string lists (88..99)
        ("vlgetn", 5),
        ("vlsetn", 3),
        ("vlpushn", 2),
        ("vlinsn", 3),
        ("vlinss", 18),
        ("vldel", 2),
        ("vldelall", 4),
        ("vllen", 16),
        ("vlidxn", 5),
        ("vlidxs", 20),
        ("vlcontn", 6),
        ("vlconts", 15),
    ];
    let mut import_sec = Vec::new();
    write_uleb(&mut import_sec, 1 + imports.len() as u32);
    // Memory import: env.memory (min 1 page, no max)
    write_str(&mut import_sec, "env");
    write_str(&mut import_sec, "memory");
    import_sec.push(0x02); // memory
    import_sec.push(0x00); // limits: min only
    write_uleb(&mut import_sec, 1);

    for &(name, type_idx) in imports {
        write_str(&mut import_sec, "env");
        write_str(&mut import_sec, name);
        import_sec.push(0x00); // func
        write_uleb(&mut import_sec, type_idx);
    }
    write_section(&mut module, 2, &import_sec);

    // Section 3: Function Section
    let mut func_sec = Vec::new();
    write_uleb(&mut func_sec, fns.len() as u32);
    for i in 0..fns.len() {
        let type_idx = if i == 0 { 7u32 } else { base_types + (i as u32) - 1 };
        write_uleb(&mut func_sec, type_idx);
    }
    write_section(&mut module, 3, &func_sec);

    // Section 7: Export Section
    let mut export_sec = Vec::new();
    write_uleb(&mut export_sec, export_names.len() as u32);
    for (i, name) in export_names.iter().enumerate() {
        write_str(&mut export_sec, name);
        export_sec.push(0x00); // func
        write_uleb(&mut export_sec, NUM_HOST_IMPORTS + (i as u32));
    }
    write_section(&mut module, 7, &export_sec);

    // Section 10: Code Section
    let mut code_sec = Vec::new();
    write_uleb(&mut code_sec, fns.len() as u32);
    for (_, _, body) in fns {
        write_uleb(&mut code_sec, body.len() as u32);
        code_sec.extend_from_slice(body);
    }
    write_section(&mut module, 10, &code_sec);

    module
}

/// Compile a single TurboRust numeric IR bytecode stream + constant pool into a valid
/// WebAssembly 1.0 binary module exporting `"run"`.
pub fn compile_ir_to_wasm(ir: &[u8], f64_consts: &[f64]) -> Result<Vec<u8>, String> {
    let compiled = compile_fn_body(ir, f64_consts, &[])?;
    Ok(assemble_wasm_module(&[compiled], &["run".to_string()]))
}

/// Compile a multi-procedure sprite IR bundle into ONE shared WebAssembly 1.0 module
/// exporting `"f0"`, `"f1"`, ... so procedures call each other via native WASM `call`
/// instructions with zero JS crossings.
///
/// Bundle layout: `[num_fns: u16 LE]`, followed by `num_fns` chunks of `[ir_len: u32 LE][ir bytes]`.
pub fn compile_multi_ir_to_wasm(bundle: &[u8], f64_consts: &[f64]) -> Result<Vec<u8>, String> {
    if bundle.len() < 2 {
        return Err("Multi-IR bundle too short".to_string());
    }
    let num_fns = u16::from_le_bytes([bundle[0], bundle[1]]) as usize;
    if num_fns == 0 || num_fns > 512 {
        return Err("Invalid function count in multi-IR bundle".to_string());
    }
    let mut slices: Vec<&[u8]> = Vec::with_capacity(num_fns);
    let mut sigs: Vec<(u32, bool)> = Vec::with_capacity(num_fns);
    let mut pos = 2usize;
    for _ in 0..num_fns {
        if pos + 4 > bundle.len() {
            return Err("Truncated multi-IR function length".to_string());
        }
        let len = u32::from_le_bytes([bundle[pos], bundle[pos + 1], bundle[pos + 2], bundle[pos + 3]]) as usize;
        pos += 4;
        if pos + len > bundle.len() || len < 6 {
            return Err("Truncated multi-IR function body".to_string());
        }
        let ir = &bundle[pos..pos + len];
        pos += len;
        sigs.push((ir[0] as u32, ir[4] != 0));
        slices.push(ir);
    }

    let mut compiled_fns = Vec::with_capacity(num_fns);
    let mut export_names = Vec::with_capacity(num_fns);
    for (i, ir) in slices.iter().enumerate() {
        compiled_fns.push(compile_fn_body(ir, f64_consts, &sigs)?);
        export_names.push(format!("f{i}"));
    }
    Ok(assemble_wasm_module(&compiled_fns, &export_names))
}
