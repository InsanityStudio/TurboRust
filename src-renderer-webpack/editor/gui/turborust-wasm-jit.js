/**
 * TurboRust Rust -> WebAssembly JIT Compiler Frontend (v3)
 *
 * Translates non-yielding Scratch warp procedures from `scratch-vm`'s Intermediate
 * Representation directly into native WebAssembly 1.0 modules via
 * `turborust_wasm::compile_scratch_ir_to_wasm`, with:
 * - Zero-overhead `f64.load` / `f64.store` list access shared with `FastListStore`
 * - Guarded `repeat` & `while`/`repeat until` loops (4,096-iter warp timer check)
 * - Direct Motion, Pen (geometry + color/params), Looks, and Sensing host calls
 * - Up to 32-argument nested procedure-to-procedure calls (`OP_CALL_PROC`) + leaf helper inlining
 * - Rust WASM `StringPool` for `join`, `letter of`, `length`, case-insensitive `=`,
 *   `contains`, string variables, mixed string lists, and costume-by-name switching
 * - Compile-time Rust WASM constant folding (`fold_numeric_op`)
 */

import {
    compile_scratch_ir_to_wasm as compileIrToWasm,
    compile_multi_scratch_ir_to_wasm as compileMultiIrToWasm,
    fold_numeric_op as rustFoldNumericOp,
    StringPool
} from '../../../wasm/pkg/turborust_wasm.js';
import fastLists from './turborust-wasm-lists.js';
import {
    recordDiag,
    recordJitCompiled,
    recordJitError,
    recordJitRejected,
    recordProcTiming
} from './turborust-diagnostics.js';

const {StackOpcode, InputOpcode, InputType} = require('scratch-vm/src/compiler/enums.js');

// --- Compact IR Opcodes (must match wasm/src/jit.rs) ---
const OP_CONST = 0x01;
const OP_GET_PARAM = 0x02;
const OP_GET_VAR = 0x03;
const OP_ADD = 0x04;
const OP_SUB = 0x05;
const OP_MUL = 0x06;
const OP_DIV = 0x07;
const OP_MOD = 0x08;
const OP_ABS = 0x09;
const OP_FLOOR = 0x0A;
const OP_CEIL = 0x0B;
const OP_SQRT = 0x0C;
const OP_ROUND = 0x0D;
const OP_SIN = 0x0E;
const OP_COS = 0x0F;
const OP_TAN = 0x10;
const OP_ASIN = 0x11;
const OP_ACOS = 0x12;
const OP_ATAN = 0x13;
const OP_LN = 0x14;
const OP_LOG10 = 0x15;
const OP_EXP = 0x16;
const OP_POW10 = 0x17;
const OP_RAND_INT = 0x18;
const OP_RAND_FLOAT = 0x19;
const OP_LIST_GET = 0x1A;
const OP_LIST_LEN = 0x1B;
const OP_LIST_INDEX_OF = 0x1C;
const OP_LIST_CONTAINS = 0x1D;
const OP_BOOL_TO_F64 = 0x1E;
const OP_F64_TO_BOOL = 0x1F;

const OP_LT = 0x20;
const OP_GT = 0x21;
const OP_EQ = 0x22;
const OP_LE = 0x23;
const OP_GE = 0x24;
const OP_NE = 0x25;
const OP_AND = 0x26;
const OP_OR = 0x27;
const OP_NOT = 0x28;
const OP_BOOL_CONST = 0x29;

const OP_SET_VAR = 0x40;
const OP_LIST_REPLACE = 0x41;
const OP_LIST_PUSH = 0x42;
const OP_LIST_DELETE = 0x43;
const OP_LIST_INSERT = 0x44;
const OP_LIST_DELETE_ALL = 0x45;

const OP_IF = 0x50;
const OP_ELSE = 0x51;
const OP_END = 0x52;
const OP_REPEAT_BEGIN = 0x53;
const OP_REPEAT_END = 0x54;
const OP_WHILE_BEGIN = 0x55;
const OP_WHILE_COND = 0x56;
const OP_WHILE_END = 0x57;
const OP_RETURN_VOID = 0x58;
const OP_RETURN_F64 = 0x59;

// v2 Motion / Pen / Child-Procedure opcodes
const OP_MOTION_GET_X = 0x60;
const OP_MOTION_GET_Y = 0x61;
const OP_MOTION_GET_DIR = 0x62;
const OP_MOTION_SET_X = 0x63;
const OP_MOTION_SET_Y = 0x64;
const OP_MOTION_SET_XY = 0x65;
const OP_MOTION_CHANGE_X = 0x66;
const OP_MOTION_CHANGE_Y = 0x67;
const OP_MOTION_SET_DIR = 0x68;
const OP_PEN_DOWN = 0x69;
const OP_PEN_UP = 0x6A;
const OP_PEN_CLEAR = 0x6B;
const OP_PEN_STAMP = 0x6C;
const OP_PEN_SET_SIZE = 0x6D;
const OP_CALL_PROC = 0x6E;
const OP_MOTION_STEP = 0x6F;

// v3 Looks opcodes
const OP_LOOKS_SHOW = 0x70;
const OP_LOOKS_HIDE = 0x71;
const OP_LOOKS_SET_SIZE = 0x72;
const OP_LOOKS_CHANGE_SIZE = 0x73;
const OP_LOOKS_GET_SIZE = 0x74;
const OP_LOOKS_COSTUME_NUM = 0x75;
const OP_LOOKS_COSTUME_STR = 0x76;
const OP_LOOKS_NEXT_COSTUME = 0x77;
const OP_LOOKS_GET_COSTUME_NUM = 0x78;
const OP_LOOKS_CLEAR_EFFECTS = 0x79;
const OP_LOOKS_SET_EFFECT = 0x7A;
const OP_LOOKS_CHANGE_EFFECT = 0x7B;

// v3/v4 Sensing & Pen Color opcodes
const OP_SENSING_MOUSE_X = 0x80;
const OP_SENSING_MOUSE_Y = 0x81;
const OP_SENSING_MOUSE_DOWN = 0x82;
const OP_SENSING_TIMER = 0x83;
const OP_SENSING_DAYS_2000 = 0x84;
const OP_SENSING_KEY_PRESSED = 0x85;
const OP_PEN_CHANGE_SIZE = 0x86;
const OP_PEN_SET_COLOR_NUM = 0x87;
const OP_PEN_SET_PARAM = 0x88;
const OP_PEN_CHANGE_PARAM = 0x89;
const OP_SENSING_DISTANCE = 0x8A;
const OP_SENSING_TOUCHING_OBJ = 0x8B;
const OP_SENSING_TOUCHING_COLOR = 0x8C;
const OP_SENSING_CURRENT = 0x8D;
const OP_SENSING_OF_VAR_NUM = 0x8E;
const OP_SENSING_OF_VAR_STR = 0x8F;

// v3/v6/v7 Rust StringPool opcodes
const OP_STR_CONST = 0x90;
const OP_STR_GET_VAR = 0x91;
const OP_STR_SET_VAR = 0x92;
const OP_STR_JOIN = 0x93;
const OP_STR_LETTER = 0x94;
const OP_STR_LEN = 0x95;
const OP_STR_EQ = 0x96;
const OP_STR_CONTAINS = 0x97;
const OP_NUM_TO_STR = 0x98;
const OP_STR_TO_NUM = 0x99;
const OP_LIST_GET_STR = 0x9A;
const OP_LIST_PUSH_STR = 0x9B;
const OP_LIST_REPLACE_STR = 0x9C;
const OP_STR_TO_BOOL = 0x9D;
const OP_LOOKS_GET_COSTUME_NAME = 0x9E;
const OP_SENSING_KEY_PRESSED_STR = 0x9F;
const OP_STR_LT = 0xA0;
const OP_STR_GT = 0xA1;
const OP_EVENT_BROADCAST = 0xA2;
// v8 Unified NaN-boxed mixed/string list opcodes
const OP_VLIST_GET_NUM = 0xA3;
const OP_VLIST_SET_NUM = 0xA4;
const OP_VLIST_PUSH_NUM = 0xA5;
const OP_VLIST_INSERT_NUM = 0xA6;
const OP_VLIST_INSERT_STR = 0xA7;
const OP_VLIST_DELETE = 0xA8;
const OP_VLIST_DELETE_ALL = 0xA9;
const OP_VLIST_LEN = 0xAA;
const OP_VLIST_INDEX_OF_NUM = 0xAB;
const OP_VLIST_INDEX_OF_STR = 0xAC;
const OP_VLIST_CONTAINS_NUM = 0xAD;
const OP_VLIST_CONTAINS_STR = 0xAE;
// v10 Native intra-module WASM-to-WASM call
const OP_CALL_LOCAL_FN = 0xAF;

const LOOKS_EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
const PEN_PARAMS = ['color', 'saturation', 'brightness', 'transparency'];

const FOLD_BINARY_OPS = {
    [InputOpcode.OP_ADD]: 1,
    [InputOpcode.OP_SUBTRACT]: 2,
    [InputOpcode.OP_MULTIPLY]: 3,
    [InputOpcode.OP_DIVIDE]: 4,
    [InputOpcode.OP_MOD]: 5
};
const FOLD_UNARY_OPS = {
    [InputOpcode.OP_ABS]: 10,
    [InputOpcode.OP_FLOOR]: 11,
    [InputOpcode.OP_CEILING]: 12,
    [InputOpcode.OP_SQRT]: 13,
    [InputOpcode.OP_ROUND]: 14,
    [InputOpcode.OP_SIN]: 15,
    [InputOpcode.OP_COS]: 16,
    [InputOpcode.OP_TAN]: 17,
    [InputOpcode.OP_ASIN]: 18,
    [InputOpcode.OP_ACOS]: 19,
    [InputOpcode.OP_ATAN]: 20,
    [InputOpcode.OP_LOG_E]: 21,
    [InputOpcode.OP_LOG_10]: 22,
    [InputOpcode.OP_POW_E]: 23,
    [InputOpcode.OP_POW_10]: 24
};

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const DAYS_2000_MS = Date.UTC(2000, 0, 1);

const scratchSin = (deg) => Math.round(Math.sin(deg * DEG_TO_RAD) * 1e10) / 1e10;
const scratchCos = (deg) => Math.round(Math.cos(deg * DEG_TO_RAD) * 1e10) / 1e10;
const scratchTan = (deg) => {
    const m = ((deg % 360) + 360) % 360;
    if (m === 90) return Infinity;
    if (m === 270) return -Infinity;
    return Math.round(Math.tan(deg * DEG_TO_RAD) * 1e10) / 1e10;
};
const scratchAsin = (v) => Math.asin(v) * RAD_TO_DEG;
const scratchAcos = (v) => Math.acos(v) * RAD_TO_DEG;
const scratchAtan = (v) => Math.atan(v) * RAD_TO_DEG;
const scratchLn = (v) => Math.log(v);
const scratchLog10 = (v) => Math.log(v) / Math.LN10;
const scratchExp = (v) => Math.exp(v);
const scratchPow10 = (v) => Math.pow(10, v);
const scratchDaysSince2000 = () => (Date.now() - DAYS_2000_MS) / 86400000;
const scratchRand = (low, high, isInt) => {
    if (isInt) {
        if (low > high) {
            const t = low;
            low = high;
            high = t;
        }
        return Math.floor(Math.random() * (high - low + 1)) + low;
    }
    return (Math.random() * (high - low)) + low;
};

/** @type {StringPool|null} */
let sharedStringPool = null;
let activePoolDepth = 0;

const getStringPool = () => {
    if (!sharedStringPool && fastLists.isWasmReady()) {
        try {
            sharedStringPool = new StringPool();
            fastLists.syncAllViewsAfterJit();
        } catch (_) {
            sharedStringPool = null;
        }
    }
    return sharedStringPool;
};

const varKey = (variable) => (variable ? `${variable.scope}:${variable.id}` : '');

const isStringProducingInput = (input) => {
    if (!input) return false;
    const op = input.opcode;
    if (
        op === InputOpcode.OP_JOIN ||
        op === InputOpcode.OP_LETTER_OF ||
        op === InputOpcode.LOOKS_COSTUME_NAME ||
        op === InputOpcode.CAST_STRING
    ) {
        return true;
    }
    if (op === InputOpcode.CONSTANT) {
        const v = input.inputs && input.inputs.value;
        if (typeof v === 'string') {
            if (v.trim() === '') return true;
            if (!Number.isFinite(Number(v))) return true;
        }
    }
    return false;
};

const describeStringInputReason = (input) => {
    if (!input) return 'other';
    const op = input.opcode;
    if (op === InputOpcode.OP_JOIN) return 'join';
    if (op === InputOpcode.OP_LETTER_OF) return 'letter';
    if (op === InputOpcode.LOOKS_COSTUME_NAME) return 'costume_name';
    if (op === InputOpcode.CAST_STRING) return 'cast_str';
    if (op === InputOpcode.CONSTANT) {
        const v = input.inputs && input.inputs.value;
        if (typeof v === 'string' && v.trim() === '') return 'empty_str';
        return `const(${String(v).slice(0, 8)})`;
    }
    return String(op);
};

const isEmptyStrConst = (inp) => Boolean(
    inp && inp.opcode === InputOpcode.CONSTANT && inp.inputs && inp.inputs.value === ''
);

const isNonNumericStrConst = (inp) => Boolean(
    inp && inp.opcode === InputOpcode.CONSTANT && inp.inputs && typeof inp.inputs.value === 'string' && isStringProducingInput(inp)
);

const collectWrittenVars = (stack, out = new Set()) => {
    if (!stack || !Array.isArray(stack.blocks)) return out;
    for (let i = 0; i < stack.blocks.length; i++) {
        const b = stack.blocks[i];
        if (!b || !b.inputs) continue;
        const op = b.opcode;
        const n = b.inputs;
        if ((op === StackOpcode.VAR_SET || op === StackOpcode.CONTROL_FOR) && n.variable) {
            out.add(varKey(n.variable));
        }
        if (n.do && n.do.blocks) collectWrittenVars(n.do, out);
        if (n.whenTrue && n.whenTrue.blocks) collectWrittenVars(n.whenTrue, out);
        if (n.whenFalse && n.whenFalse.blocks) collectWrittenVars(n.whenFalse, out);
    }
    return out;
};

/**
 * Pre-scans a procedure's IR stack to find which Scratch variables ever interact with
 * true string expressions (`join`, `letter of`, non-empty `set`, etc.), while hoisting
 * read-only `var = "const"` checks and `set/eq ""` empty-string checks into zero-overhead
 * numeric WASM slots (no StringPool needed!).
 */
const scanStringVars = (stack, externalWrittenVars = null) => {
    const strVars = new Set();
    const emptyTrackedVars = new Set();
    const nonTagVars = new Set();
    const tagCandidates = new Map(); // vk -> Map<lower, orig>
    const reasons = new Set();
    const writtenVars = externalWrittenVars || collectWrittenVars(stack);
    const addStrVar = (variable, reason) => {
        const vk = varKey(variable);
        strVars.add(vk);
        nonTagVars.add(vk);
        if (reason) reasons.add(reason);
    };
    const addTagConst = (vk, rawStr) => {
        let m = tagCandidates.get(vk);
        if (!m) {
            m = new Map();
            tagCandidates.set(vk, m);
        }
        const lower = String(rawStr).toLowerCase();
        if (!m.has(lower)) m.set(lower, String(rawStr));
    };
    const walkInput = (inp, expectStr, reason = '') => {
        if (!inp || !inp.inputs) return;
        const op = inp.opcode;
        const n = inp.inputs;
        if (op === InputOpcode.VAR_GET && n.variable) {
            const vk = varKey(n.variable);
            nonTagVars.add(vk);
            if (expectStr) {
                addStrVar(n.variable, reason || 'expect_str');
            }
            return;
        }
        if (op === InputOpcode.OP_JOIN) {
            walkInput(n.left, true, 'join');
            walkInput(n.right, true, 'join');
            return;
        }
        if (op === InputOpcode.OP_LETTER_OF) {
            walkInput(n.string, true, 'letter');
            walkInput(n.letter, false);
            return;
        }
        if (op === InputOpcode.OP_LENGTH) {
            walkInput(n.string, true, 'len');
            return;
        }
        if (op === InputOpcode.OP_CONTAINS) {
            walkInput(n.string, true, 'contains');
            walkInput(n.contains, true, 'contains');
            return;
        }
        if (op === InputOpcode.OP_EQUALS) {
            const leftIsVar = n.left && n.left.opcode === InputOpcode.VAR_GET && n.left.inputs && n.left.inputs.variable;
            const rightIsVar = n.right && n.right.opcode === InputOpcode.VAR_GET && n.right.inputs && n.right.inputs.variable;
            if (leftIsVar && isNonNumericStrConst(n.right)) {
                const vk = varKey(n.left.inputs.variable);
                if (isEmptyStrConst(n.right)) {
                    if (writtenVars.has(vk)) emptyTrackedVars.add(vk);
                    addTagConst(vk, '');
                    return;
                }
                if (!writtenVars.has(vk)) {
                    return; // Hoisted as read-only eq_const boolean!
                }
                addTagConst(vk, n.right.inputs.value);
                return;
            }
            if (rightIsVar && isNonNumericStrConst(n.left)) {
                const vk = varKey(n.right.inputs.variable);
                if (isEmptyStrConst(n.left)) {
                    if (writtenVars.has(vk)) emptyTrackedVars.add(vk);
                    addTagConst(vk, '');
                    return;
                }
                if (!writtenVars.has(vk)) {
                    return; // Hoisted as read-only eq_const boolean!
                }
                addTagConst(vk, n.left.inputs.value);
                return;
            }
            const leftStr = isStringProducingInput(n.left);
            const rightStr = isStringProducingInput(n.right);
            const anyStr = leftStr || rightStr;
            const eqReason = anyStr ? `eq:${describeStringInputReason(leftStr ? n.left : n.right)}` : '';
            walkInput(n.left, anyStr, eqReason);
            walkInput(n.right, anyStr, eqReason);
            return;
        }
        if (op === InputOpcode.CAST_STRING) {
            walkInput(n.target, true, 'cast_str');
            return;
        }
        for (const v of Object.values(n)) {
            if (v && typeof v === 'object') {
                if (Array.isArray(v)) v.forEach(item => walkInput(item, false));
                else if (v.opcode) walkInput(v, false);
            }
        }
    };
    const walkStack = (st) => {
        if (!st || !Array.isArray(st.blocks)) return;
        for (let i = 0; i < st.blocks.length; i++) {
            const b = st.blocks[i];
            if (!b || !b.inputs) continue;
            const op = b.opcode;
            const n = b.inputs;
            if (op === StackOpcode.VAR_SET && n.variable) {
                const vk = varKey(n.variable);
                if (isEmptyStrConst(n.value)) {
                    emptyTrackedVars.add(vk);
                    addTagConst(vk, '');
                    continue;
                }
                if (isNonNumericStrConst(n.value)) {
                    addTagConst(vk, n.value.inputs.value);
                    continue;
                }
                nonTagVars.add(vk);
                const isStrVal = isStringProducingInput(n.value);
                if (isStrVal) {
                    addStrVar(n.variable, `set:${describeStringInputReason(n.value)}`);
                }
                walkInput(n.value, isStrVal, isStrVal ? `set:${describeStringInputReason(n.value)}` : '');
            } else if (op === StackOpcode.CONTROL_FOR && n.variable) {
                nonTagVars.add(varKey(n.variable));
                walkInput(n.count, false);
                walkStack(n.do);
            } else if (op === StackOpcode.CONTROL_IF_ELSE) {
                walkInput(n.condition, false);
                walkStack(n.whenTrue);
                walkStack(n.whenFalse);
            } else if (op === StackOpcode.CONTROL_REPEAT) {
                walkInput(n.times, false);
                walkStack(n.do);
            } else if (op === StackOpcode.CONTROL_WHILE) {
                walkInput(n.condition, false);
                walkStack(n.do);
            } else if (op === StackOpcode.LOOKS_COSTUME_SET) {
                walkInput(n.costume, isStringProducingInput(n.costume), 'costume');
            } else {
                for (const v of Object.values(n)) {
                    if (v && typeof v === 'object') {
                        if (v.blocks) walkStack(v);
                        else if (Array.isArray(v)) v.forEach(item => walkInput(item, false));
                        else if (v.opcode) walkInput(v, false);
                    }
                }
            }
        }
    };
    walkStack(stack);

    // Promote pure mutable constant-string enum vars (never used in arithmetic/non-const contexts)
    // to tagVars; any mutable variable that mixed non-empty string constants with math stays in strVars.
    const tagVars = new Map();
    for (const [vk, constMap] of tagCandidates.entries()) {
        const hasNonEmpty = Array.from(constMap.keys()).some(k => k !== '');
        if (!hasNonEmpty) continue; // handled by emptyTrackedVars / eq_const
        if (!nonTagVars.has(vk) && !strVars.has(vk)) {
            const lower = Array.from(constMap.keys());
            const orig = lower.map(k => constMap.get(k));
            tagVars.set(vk, {lower, orig});
            emptyTrackedVars.delete(vk);
        } else {
            strVars.add(vk);
            const firstConst = Array.from(constMap.values()).find(s => s !== '') || '';
            reasons.add(`mixed_tag(${firstConst.slice(0, 8)})`);
        }
    }

    strVars._reasons = reasons;
    strVars._emptyTracked = emptyTrackedVars;
    strVars._writtenVars = writtenVars;
    strVars._tagVars = tagVars;
    return strVars;
};

/**
 * Compile-time constant evaluator backed by Rust WASM `fold_numeric_op`.
 * Returns a finite number if the expression tree is purely constant, otherwise `null`.
 */
const tryFoldNumericConstant = (input) => {
    if (!input || !input.inputs) return null;
    const op = input.opcode;
    const n = input.inputs;
    if (op === InputOpcode.CONSTANT) {
        const v = n.value;
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v === 'boolean') return v ? 1 : 0;
        if (typeof v === 'string' && v.trim() !== '') {
            const num = Number(v);
            if (Number.isFinite(num)) return num;
        }
        return null;
    }
    if (
        op === InputOpcode.CAST_NUMBER ||
        op === InputOpcode.CAST_NUMBER_INDEX ||
        op === InputOpcode.CAST_NUMBER_OR_NAN
    ) {
        return tryFoldNumericConstant(n.target);
    }
    const binId = FOLD_BINARY_OPS[op];
    if (binId !== undefined) {
        const la = tryFoldNumericConstant(n.left);
        if (la === null) return null;
        const rb = tryFoldNumericConstant(n.right);
        if (rb === null) return null;
        const res = rustFoldNumericOp(binId, la, rb);
        return Number.isFinite(res) ? res : null;
    }
    const unId = FOLD_UNARY_OPS[op];
    if (unId !== undefined) {
        const a = tryFoldNumericConstant(n.value);
        if (a === null) return null;
        const res = rustFoldNumericOp(unId, a, 0);
        return Number.isFinite(res) ? res : null;
    }
    return null;
};

class IrEncoder {
    constructor (numParams, hasReturn, strVarKeys, forcedValListKeys = null, sharedTables = null) {
        this.numParams = numParams;
        this.hasReturn = hasReturn;
        this.strVarKeys = strVarKeys || new Set();
        this.forcedValListKeys = forcedValListKeys || null;
        this.localFnMap = sharedTables ? sharedTables.localFnMap : null;
        this.localCallCount = 0;
        this.bytes = [0, 0, 0, 0, hasReturn ? 1 : 0, 0];
        this.consts = sharedTables ? sharedTables.consts : [];
        this.constMap = sharedTables ? sharedTables.constMap : new Map();
        /** @type {Array<{scope: string, id: string, name: string}>} */
        this.vars = sharedTables ? sharedTables.vars : [];
        this.varMap = sharedTables ? sharedTables.varMap : new Map();
        /** @type {Array<{scope: string, id: string, name: string}>} */
        this.strVars = [];
        this.strVarMap = new Map();
        /** @type {Array<string>} */
        this.strConsts = [];
        this.strConstMap = new Map();
        /** @type {Array<string>} */
        this.keyConsts = sharedTables ? sharedTables.keyConsts : [];
        this.keyConstMap = sharedTables ? sharedTables.keyConstMap : new Map();
        /** @type {Array<{scope: string, id: string, name: string, key: string, mutated: boolean, hasNumeric: boolean, hasStrings: boolean, isValList: boolean, usedFastListOp: boolean}>} */
        this.lists = sharedTables ? sharedTables.lists : [];
        this.listMap = sharedTables ? sharedTables.listMap : new Map();
        /** @type {Array<string>} */
        this.childProcs = [];
        this.childProcMap = new Map();
        this.repeatSlots = 0;
        this.maxRepeatSlots = 0;
        this.loopCount = 0;
        this.loopDepth = 0;
        this.strOpsInLoops = 0;
        this.blockCount = 0;
        this.usesStrings = false;
        this.failed = false;
        this.failReason = '';
        this.usesStringsReason = '';
        this.mixedValListKeys = null;
        this.inlineArgStack = [];
        this.inlineVariantSet = new Set();
        this.emptyTrackedVars = new Set();
        this.writtenVarKeys = new Set();
        this.tagVars = new Map();
    }

    markUsesStrings (reason) {
        this.usesStrings = true;
        if (!this.usesStringsReason && reason) {
            this.usesStringsReason = reason;
        }
    }

    fail (reason = '') {
        if (!this.failed && reason) {
            this.failReason = reason;
        }
        this.failed = true;
        return false;
    }

    getChildProcSlot (variant) {
        if (!variant) return (this.fail(), 0);
        let slot = this.childProcMap.get(variant);
        if (slot === undefined) {
            if (this.childProcs.length >= 64) return (this.fail(), 0);
            slot = this.childProcs.length;
            this.childProcs.push(variant);
            this.childProcMap.set(variant, slot);
        }
        return slot;
    }

    addConst (num) {
        const key = Object.is(num, -0) ? '-0' : String(num);
        let idx = this.constMap.get(key);
        if (idx === undefined) {
            if (this.consts.length >= 65535) return (this.fail(), 0);
            idx = this.consts.length;
            this.consts.push(num);
            this.constMap.set(key, idx);
        }
        return idx;
    }

    emitConst (num) {
        const idx = this.addConst(num);
        if (this.failed) return false;
        this.bytes.push(OP_CONST, idx & 0xFF, (idx >> 8) & 0xFF);
        return true;
    }

    addStrConst (str) {
        const s = String(str);
        this.markUsesStrings(`str_const(${s.slice(0, 8)})`);
        let idx = this.strConstMap.get(s);
        if (idx === undefined) {
            if (this.strConsts.length >= 65535) return (this.fail('max_str_consts'), 0);
            idx = this.strConsts.length;
            this.strConsts.push(s);
            this.strConstMap.set(s, idx);
        }
        return idx;
    }

    emitStrConst (str) {
        const idx = this.addStrConst(str);
        if (this.failed) return false;
        this.bytes.push(OP_STR_CONST, idx & 0xFF, (idx >> 8) & 0xFF);
        return true;
    }

    addKeyConst (keyName) {
        const s = String(keyName);
        let idx = this.keyConstMap.get(s);
        if (idx === undefined) {
            if (this.keyConsts.length >= 255) return (this.fail('max_key_consts'), 0);
            idx = this.keyConsts.length;
            this.keyConsts.push(s);
            this.keyConstMap.set(s, idx);
        }
        return idx;
    }

    getVarSlot (variable) {
        if (!variable || !variable.id || variable.isCloud) return (this.fail('cloud_or_bad_var'), 0);
        const key = varKey(variable);
        let slot = this.varMap.get(key);
        if (slot === undefined) {
            if (this.vars.length >= 246) return (this.fail('max_vars'), 0);
            slot = this.vars.length;
            this.vars.push({scope: variable.scope, id: variable.id, name: variable.name});
            this.varMap.set(key, slot);
        }
        return slot;
    }

    getHoistedEqSlot (variable, targetLower) {
        if (!variable || !variable.id || variable.isCloud) return (this.fail('cloud_or_bad_var'), 0);
        const key = `__tr_eq:${varKey(variable)}:${targetLower}`;
        let slot = this.varMap.get(key);
        if (slot === undefined) {
            if (this.vars.length >= 246) return (this.fail('max_vars'), 0);
            slot = this.vars.length;
            this.vars.push({
                scope: variable.scope,
                id: variable.id,
                name: variable.name,
                trKind: 'eq_const',
                targetLower
            });
            this.varMap.set(key, slot);
        }
        return slot;
    }

    getEmptyFlagSlot (variable) {
        if (!variable || !variable.id || variable.isCloud) return (this.fail('cloud_or_bad_var'), 0);
        const valSlot = this.getVarSlot(variable);
        if (this.failed) return 0;
        this.vars[valSlot].hasEmptyFlag = true;
        const key = `__tr_empty:${varKey(variable)}`;
        let slot = this.varMap.get(key);
        if (slot === undefined) {
            if (this.vars.length >= 246) return (this.fail('max_vars'), 0);
            slot = this.vars.length;
            this.vars.push({
                scope: variable.scope,
                id: variable.id,
                name: variable.name,
                trKind: 'is_empty',
                valSlot
            });
            this.varMap.set(key, slot);
        }
        return slot;
    }

    getTagVarSlot (variable, rawStr) {
        if (!variable || !variable.id || variable.isCloud) return (this.fail('cloud_or_bad_var'), {slot: 0, tagId: -1});
        const vk = varKey(variable);
        const info = this.tagVars.get(vk);
        if (!info) return (this.fail('missing_tag_var'), {slot: 0, tagId: -1});
        const key = `__tr_tag:${vk}`;
        let slot = this.varMap.get(key);
        if (slot === undefined) {
            if (this.vars.length >= 246) return (this.fail('max_vars'), {slot: 0, tagId: -1});
            slot = this.vars.length;
            this.vars.push({
                scope: variable.scope,
                id: variable.id,
                name: variable.name,
                trKind: 'tag_str',
                tagLowerTable: info.lower,
                tagTable: info.orig
            });
            this.varMap.set(key, slot);
        }
        const lower = String(rawStr).toLowerCase();
        const tagId = info.lower.indexOf(lower);
        return {slot, tagId};
    }

    getStrVarSlot (variable) {
        if (!variable || !variable.id || variable.isCloud) return (this.fail('cloud_or_bad_strvar'), 0);
        this.markUsesStrings(`str_var(${variable.name || variable.id})`);
        const key = varKey(variable);
        let slot = this.strVarMap.get(key);
        if (slot === undefined) {
            if (this.strVars.length >= 64) return (this.fail('max_str_vars'), 0);
            slot = this.strVars.length;
            this.strVars.push({scope: variable.scope, id: variable.id, name: variable.name});
            this.strVarMap.set(key, slot);
        }
        return slot;
    }

    getListSlot (list, isMutated, isStr = false, isNeutral = false) {
        if (!list || !list.id) return (this.fail('bad_list'), 0);
        const key = `${list.scope}:${list.id}`;
        const forcedVal = Boolean(this.forcedValListKeys && this.forcedValListKeys.has(key));
        const isVal = Boolean(isStr || forcedVal);
        if (isVal) {
            this.markUsesStrings(`val_list(${list.name || list.id})`);
        }
        let slot = this.listMap.get(key);
        if (slot === undefined) {
            if (this.lists.length >= 64) return (this.fail('max_lists'), 0);
            slot = this.lists.length;
            this.lists.push({
                scope: list.scope,
                id: list.id,
                name: list.name,
                key,
                mutated: !!isMutated,
                hasNumeric: !isVal && !isNeutral,
                hasStrings: !!isStr,
                isValList: isVal,
                usedFastListOp: !isVal
            });
            this.listMap.set(key, slot);
        } else {
            const desc = this.lists[slot];
            if (isMutated) desc.mutated = true;
            if (isStr) desc.hasStrings = true;
            if (isVal) {
                desc.isValList = true;
            } else {
                if (!isNeutral) desc.hasNumeric = true;
                if (!desc.isValList) desc.usedFastListOp = true;
            }
        }
        return slot;
    }

    isBooleanInput (input) {
        if (!input) return false;
        const op = input.opcode;
        return (
            op === InputOpcode.OP_LT ||
            op === InputOpcode.OP_LESS ||
            op === InputOpcode.OP_GREATER ||
            op === InputOpcode.OP_EQUALS ||
            op === InputOpcode.OP_AND ||
            op === InputOpcode.OP_OR ||
            op === InputOpcode.OP_NOT ||
            op === InputOpcode.OP_CONTAINS ||
            op === InputOpcode.LIST_CONTAINS ||
            op === InputOpcode.SENSING_MOUSE_DOWN ||
            op === InputOpcode.SENSING_KEY_DOWN ||
            op === InputOpcode.CAST_BOOLEAN ||
            (op === InputOpcode.CONSTANT && typeof input.inputs.value === 'boolean')
        );
    }

    /**
     * Returns true iff `input` is guaranteed to evaluate to an `f64` number inside our
     * compiled WASM function (accounting for entry-time numeric guards on params/vars).
     */
    isGuaranteedNumeric (input) {
        if (!input) return false;
        const op = input.opcode;
        const n = input.inputs;
        if (op === InputOpcode.CONSTANT) {
            if (typeof n.value === 'number') return true;
            if (typeof n.value === 'string' && n.value.trim() !== '' && Number.isFinite(Number(n.value))) {
                return true;
            }
            return false;
        }
        if (op === InputOpcode.VAR_GET) {
            return n.variable && !this.strVarKeys.has(varKey(n.variable));
        }
        if (op === InputOpcode.LIST_GET) {
            if (!n.list || !n.list.id) return false;
            const key = `${n.list.scope}:${n.list.id}`;
            if (this.forcedValListKeys && this.forcedValListKeys.has(key)) return false;
            const slot = this.listMap.get(key);
            if (slot !== undefined && this.lists[slot].isValList) return false;
            return true;
        }
        if (op === InputOpcode.PROCEDURE_ARGUMENT) {
            return true;
        }
        if (
            op === InputOpcode.CAST_NUMBER ||
            op === InputOpcode.CAST_NUMBER_INDEX ||
            op === InputOpcode.CAST_NUMBER_OR_NAN ||
            op === InputOpcode.OP_ADD ||
            op === InputOpcode.OP_SUBTRACT ||
            op === InputOpcode.OP_MULTIPLY ||
            op === InputOpcode.OP_DIVIDE ||
            op === InputOpcode.OP_MOD ||
            op === InputOpcode.OP_ABS ||
            op === InputOpcode.OP_FLOOR ||
            op === InputOpcode.OP_CEILING ||
            op === InputOpcode.OP_SQRT ||
            op === InputOpcode.OP_ROUND ||
            op === InputOpcode.OP_SIN ||
            op === InputOpcode.OP_COS ||
            op === InputOpcode.OP_TAN ||
            op === InputOpcode.OP_ASIN ||
            op === InputOpcode.OP_ACOS ||
            op === InputOpcode.OP_ATAN ||
            op === InputOpcode.OP_LOG_E ||
            op === InputOpcode.OP_LOG_10 ||
            op === InputOpcode.OP_POW_E ||
            op === InputOpcode.OP_POW_10 ||
            op === InputOpcode.OP_RANDOM ||
            op === InputOpcode.OP_LENGTH ||
            op === InputOpcode.LIST_LENGTH ||
            op === InputOpcode.LIST_INDEX_OF ||
            op === InputOpcode.MOTION_X_GET ||
            op === InputOpcode.MOTION_Y_GET ||
            op === InputOpcode.MOTION_DIRECTION_GET ||
            op === InputOpcode.LOOKS_SIZE_GET ||
            op === InputOpcode.LOOKS_COSTUME_NUMBER ||
            op === InputOpcode.SENSING_MOUSE_X ||
            op === InputOpcode.SENSING_MOUSE_Y ||
            op === InputOpcode.SENSING_TIMER_GET ||
            op === InputOpcode.SENSING_DISTANCE ||
            op === InputOpcode.SENSING_TIME_DAYS_SINCE_2000 ||
            op === InputOpcode.SENSING_TIME_YEAR ||
            op === InputOpcode.SENSING_TIME_MONTH ||
            op === InputOpcode.SENSING_TIME_DATE ||
            op === InputOpcode.SENSING_TIME_WEEKDAY ||
            op === InputOpcode.SENSING_TIME_HOUR ||
            op === InputOpcode.SENSING_TIME_MINUTE ||
            op === InputOpcode.SENSING_TIME_SECOND
        ) {
            return true;
        }
        return false;
    }

    emitString (input) {
        if (this.failed || !input) return this.fail('bad_str_input');
        this.markUsesStrings(`str:${input.opcode}`);
        const op = input.opcode;
        const node = input.inputs;

        switch (op) {
        case InputOpcode.CONSTANT:
            return this.emitStrConst(node.value);
        case InputOpcode.CAST_STRING:
            return this.emitString(node.target);
        case InputOpcode.VAR_GET: {
            if (node.variable && this.strVarKeys.has(varKey(node.variable))) {
                const slot = this.getStrVarSlot(node.variable);
                if (this.failed) return false;
                this.bytes.push(OP_STR_GET_VAR, slot);
                return true;
            }
            return this.emitNumber(input) && (this.bytes.push(OP_NUM_TO_STR), true);
        }
        case InputOpcode.OP_JOIN:
            return this.emitString(node.left) && this.emitString(node.right) && (this.bytes.push(OP_STR_JOIN), true);
        case InputOpcode.OP_LETTER_OF:
            return this.emitString(node.string) && this.emitNumber(node.letter) && (this.bytes.push(OP_STR_LETTER), true);
        case InputOpcode.LOOKS_COSTUME_NAME:
            this.bytes.push(OP_LOOKS_GET_COSTUME_NAME);
            return true;
        case InputOpcode.SENSING_OF_VAR:
            return this.emitString(node.object) && this.emitStrConst(node.property) && (this.bytes.push(OP_SENSING_OF_VAR_STR), true);
        case InputOpcode.LIST_GET: {
            if (!node.index || !node.index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN)) {
                return this.fail();
            }
            const slot = this.getListSlot(node.list, false, true);
            if (this.failed) return false;
            return this.emitNumber(node.index) && (this.bytes.push(OP_LIST_GET_STR, slot), true);
        }
        default:
            return this.emitNumber(input) && (this.bytes.push(OP_NUM_TO_STR), true);
        }
    }

    emitNumber (input) {
        if (this.failed || !input) return this.fail();

        // Rust WASM compile-time constant folding for pure constant arithmetic/trig trees!
        if (input.opcode !== InputOpcode.CONSTANT) {
            const folded = tryFoldNumericConstant(input);
            if (folded !== null) {
                return this.emitConst(folded);
            }
        }

        if (this.isBooleanInput(input)) {
            if (!this.emitBool(input)) return false;
            this.bytes.push(OP_BOOL_TO_F64);
            return true;
        }

        const op = input.opcode;
        const node = input.inputs;

        switch (op) {
        case InputOpcode.CONSTANT: {
            const v = node.value;
            if (typeof v === 'number' && Number.isFinite(v)) {
                return this.emitConst(v);
            }
            if (typeof v === 'boolean') {
                return this.emitConst(v ? 1 : 0);
            }
            if (typeof v === 'string') {
                if (v.trim() === '') return this.emitConst(0);
                const n = Number(v);
                if (Number.isFinite(n)) return this.emitConst(n);
                return this.emitConst(0);
            }
            return this.fail();
        }
        case InputOpcode.CAST_NUMBER:
        case InputOpcode.CAST_NUMBER_INDEX:
        case InputOpcode.CAST_NUMBER_OR_NAN:
            if (isStringProducingInput(node.target)) {
                return this.emitString(node.target) && (this.bytes.push(OP_STR_TO_NUM), true);
            }
            return this.emitNumber(node.target);

        case InputOpcode.PROCEDURE_ARGUMENT:
            if (this.inlineArgStack.length > 0) {
                const topMap = this.inlineArgStack[this.inlineArgStack.length - 1];
                if (node.index < 0 || node.index >= topMap.length) return this.fail();
                this.bytes.push(OP_GET_VAR, topMap[node.index]);
                return true;
            }
            if (node.index < 0 || node.index >= this.numParams) return this.fail();
            this.bytes.push(OP_GET_PARAM, node.index);
            return true;

        case InputOpcode.VAR_GET: {
            if (node.variable && this.strVarKeys.has(varKey(node.variable))) {
                const slot = this.getStrVarSlot(node.variable);
                if (this.failed) return false;
                this.bytes.push(OP_STR_GET_VAR, slot, OP_STR_TO_NUM);
                return true;
            }
            const slot = this.getVarSlot(node.variable);
            if (this.failed) return false;
            this.bytes.push(OP_GET_VAR, slot);
            return true;
        }

        case InputOpcode.OP_ADD:
            return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_ADD), true);
        case InputOpcode.OP_SUBTRACT:
            return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_SUB), true);
        case InputOpcode.OP_MULTIPLY:
            return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_MUL), true);
        case InputOpcode.OP_DIVIDE:
            return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_DIV), true);
        case InputOpcode.OP_MOD:
            return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_MOD), true);

        case InputOpcode.OP_ABS:
            return this.emitNumber(node.value) && (this.bytes.push(OP_ABS), true);
        case InputOpcode.OP_FLOOR:
            return this.emitNumber(node.value) && (this.bytes.push(OP_FLOOR), true);
        case InputOpcode.OP_CEILING:
            return this.emitNumber(node.value) && (this.bytes.push(OP_CEIL), true);
        case InputOpcode.OP_SQRT:
            return this.emitNumber(node.value) && (this.bytes.push(OP_SQRT), true);
        case InputOpcode.OP_ROUND:
            return this.emitNumber(node.value) && (this.bytes.push(OP_ROUND), true);
        case InputOpcode.OP_SIN:
            return this.emitNumber(node.value) && (this.bytes.push(OP_SIN), true);
        case InputOpcode.OP_COS:
            return this.emitNumber(node.value) && (this.bytes.push(OP_COS), true);
        case InputOpcode.OP_TAN:
            return this.emitNumber(node.value) && (this.bytes.push(OP_TAN), true);
        case InputOpcode.OP_ASIN:
            return this.emitNumber(node.value) && (this.bytes.push(OP_ASIN), true);
        case InputOpcode.OP_ACOS:
            return this.emitNumber(node.value) && (this.bytes.push(OP_ACOS), true);
        case InputOpcode.OP_ATAN:
            return this.emitNumber(node.value) && (this.bytes.push(OP_ATAN), true);
        case InputOpcode.OP_LOG_E:
            return this.emitNumber(node.value) && (this.bytes.push(OP_LN), true);
        case InputOpcode.OP_LOG_10:
            return this.emitNumber(node.value) && (this.bytes.push(OP_LOG10), true);
        case InputOpcode.OP_POW_E:
            return this.emitNumber(node.value) && (this.bytes.push(OP_EXP), true);
        case InputOpcode.OP_POW_10:
            return this.emitNumber(node.value) && (this.bytes.push(OP_POW10), true);

        case InputOpcode.OP_LENGTH:
            return this.emitString(node.string) && (this.bytes.push(OP_STR_LEN), true);

        case InputOpcode.OP_JOIN:
        case InputOpcode.OP_LETTER_OF:
            return this.emitString(input) && (this.bytes.push(OP_STR_TO_NUM), true);

        case InputOpcode.OP_RANDOM:
            if (node.useInts) {
                return this.emitNumber(node.low) && this.emitNumber(node.high) && (this.bytes.push(OP_RAND_INT), true);
            }
            if (node.useFloats) {
                return this.emitNumber(node.low) && this.emitNumber(node.high) && (this.bytes.push(OP_RAND_FLOAT), true);
            }
            return this.fail();

        case InputOpcode.LIST_GET: {
            if (!node.index || !node.index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN)) {
                return this.fail();
            }
            const slot = this.getListSlot(node.list, false);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_GET_NUM : OP_LIST_GET;
            return this.emitNumber(node.index) && (this.bytes.push(opCode, slot), true);
        }
        case InputOpcode.LIST_LENGTH: {
            const slot = this.getListSlot(node.list, false, false, true);
            if (this.failed) return false;
            this.bytes.push(this.lists[slot].isValList ? OP_VLIST_LEN : OP_LIST_LEN, slot);
            return true;
        }
        case InputOpcode.LIST_INDEX_OF: {
            if (isStringProducingInput(node.item) || !this.isGuaranteedNumeric(node.item)) {
                const slot = this.getListSlot(node.list, false, true);
                if (this.failed) return false;
                return this.emitString(node.item) && (this.bytes.push(OP_VLIST_INDEX_OF_STR, slot), true);
            }
            const slot = this.getListSlot(node.list, false);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_INDEX_OF_NUM : OP_LIST_INDEX_OF;
            return this.emitNumber(node.item) && (this.bytes.push(opCode, slot), true);
        }
        case InputOpcode.MOTION_X_GET:
            this.bytes.push(OP_MOTION_GET_X);
            return true;
        case InputOpcode.MOTION_Y_GET:
            this.bytes.push(OP_MOTION_GET_Y);
            return true;
        case InputOpcode.MOTION_DIRECTION_GET:
            this.bytes.push(OP_MOTION_GET_DIR);
            return true;
        case InputOpcode.LOOKS_SIZE_GET:
            this.bytes.push(OP_LOOKS_GET_SIZE);
            return true;
        case InputOpcode.LOOKS_COSTUME_NUMBER:
            this.bytes.push(OP_LOOKS_GET_COSTUME_NUM);
            return true;
        case InputOpcode.SENSING_MOUSE_X:
            this.bytes.push(OP_SENSING_MOUSE_X);
            return true;
        case InputOpcode.SENSING_MOUSE_Y:
            this.bytes.push(OP_SENSING_MOUSE_Y);
            return true;
        case InputOpcode.SENSING_TIMER_GET:
            this.bytes.push(OP_SENSING_TIMER);
            return true;
        case InputOpcode.SENSING_TIME_DAYS_SINCE_2000:
            this.bytes.push(OP_SENSING_DAYS_2000);
            return true;
        case InputOpcode.SENSING_TIME_YEAR:
            this.bytes.push(OP_SENSING_CURRENT, 0);
            return true;
        case InputOpcode.SENSING_TIME_MONTH:
            this.bytes.push(OP_SENSING_CURRENT, 1);
            return true;
        case InputOpcode.SENSING_TIME_DATE:
            this.bytes.push(OP_SENSING_CURRENT, 2);
            return true;
        case InputOpcode.SENSING_TIME_WEEKDAY:
            this.bytes.push(OP_SENSING_CURRENT, 3);
            return true;
        case InputOpcode.SENSING_TIME_HOUR:
            this.bytes.push(OP_SENSING_CURRENT, 4);
            return true;
        case InputOpcode.SENSING_TIME_MINUTE:
            this.bytes.push(OP_SENSING_CURRENT, 5);
            return true;
        case InputOpcode.SENSING_TIME_SECOND:
            this.bytes.push(OP_SENSING_CURRENT, 6);
            return true;
        case InputOpcode.SENSING_DISTANCE:
            return this.emitString(node.target) && (this.bytes.push(OP_SENSING_DISTANCE), true);
        case InputOpcode.SENSING_OF_VAR:
            return this.emitString(node.object) && this.emitStrConst(node.property) && (this.bytes.push(OP_SENSING_OF_VAR_NUM), true);
        default:
            return this.fail(`num:${op}`);
        }
    }

    emitBool (input) {
        if (this.failed || !input) return this.fail();
        const op = input.opcode;
        const node = input.inputs;

        switch (op) {
        case InputOpcode.CONSTANT:
            if (typeof node.value === 'boolean') {
                this.bytes.push(OP_BOOL_CONST, node.value ? 1 : 0);
                return true;
            }
            if (typeof node.value === 'number') {
                this.bytes.push(OP_BOOL_CONST, (node.value !== 0 && !Number.isNaN(node.value)) ? 1 : 0);
                return true;
            }
            if (typeof node.value === 'string') {
                const lower = node.value.toLowerCase();
                const truthy = lower !== '' && lower !== '0' && lower !== 'false';
                this.bytes.push(OP_BOOL_CONST, truthy ? 1 : 0);
                return true;
            }
            return this.fail('bool:const');

        case InputOpcode.CAST_BOOLEAN:
            if (this.isBooleanInput(node.target)) return this.emitBool(node.target);
            if (this.isGuaranteedNumeric(node.target)) {
                return this.emitNumber(node.target) && (this.bytes.push(OP_F64_TO_BOOL), true);
            }
            return this.emitString(node.target) && (this.bytes.push(OP_STR_TO_BOOL), true);

        case InputOpcode.OP_LESS:
            if (this.isGuaranteedNumeric(node.left) && this.isGuaranteedNumeric(node.right)) {
                return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_LT), true);
            }
            return this.emitString(node.left) && this.emitString(node.right) && (this.bytes.push(OP_STR_LT), true);

        case InputOpcode.OP_GREATER:
            if (this.isGuaranteedNumeric(node.left) && this.isGuaranteedNumeric(node.right)) {
                return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_GT), true);
            }
            return this.emitString(node.left) && this.emitString(node.right) && (this.bytes.push(OP_STR_GT), true);

        case InputOpcode.OP_EQUALS: {
            const leftIsVar = node.left && node.left.opcode === InputOpcode.VAR_GET && node.left.inputs && node.left.inputs.variable;
            const rightIsVar = node.right && node.right.opcode === InputOpcode.VAR_GET && node.right.inputs && node.right.inputs.variable;
            // Hoist var = "const" (including var = "") to 1-cycle f64 comparison (zero StringPool!)
            if (leftIsVar && isNonNumericStrConst(node.right)) {
                const v = node.left.inputs.variable;
                const vk = varKey(v);
                if (this.tagVars.has(vk)) {
                    const {slot, tagId} = this.getTagVarSlot(v, node.right.inputs.value);
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, slot);
                    return this.emitConst(tagId) && (this.bytes.push(OP_EQ), true);
                }
                if (isEmptyStrConst(node.right) && this.emptyTrackedVars.has(vk)) {
                    const eSlot = this.getEmptyFlagSlot(v);
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, eSlot);
                    return this.emitConst(0) && (this.bytes.push(OP_NE), true);
                }
                if (!this.writtenVarKeys.has(vk)) {
                    const eqSlot = this.getHoistedEqSlot(v, node.right.inputs.value.toLowerCase());
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, eqSlot);
                    return this.emitConst(0) && (this.bytes.push(OP_NE), true);
                }
            }
            if (rightIsVar && isNonNumericStrConst(node.left)) {
                const v = node.right.inputs.variable;
                const vk = varKey(v);
                if (this.tagVars.has(vk)) {
                    const {slot, tagId} = this.getTagVarSlot(v, node.left.inputs.value);
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, slot);
                    return this.emitConst(tagId) && (this.bytes.push(OP_EQ), true);
                }
                if (isEmptyStrConst(node.left) && this.emptyTrackedVars.has(vk)) {
                    const eSlot = this.getEmptyFlagSlot(v);
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, eSlot);
                    return this.emitConst(0) && (this.bytes.push(OP_NE), true);
                }
                if (!this.writtenVarKeys.has(vk)) {
                    const eqSlot = this.getHoistedEqSlot(v, node.left.inputs.value.toLowerCase());
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, eqSlot);
                    return this.emitConst(0) && (this.bytes.push(OP_NE), true);
                }
            }
            if (this.isGuaranteedNumeric(node.left) && this.isGuaranteedNumeric(node.right)) {
                const leftTracked = leftIsVar && this.emptyTrackedVars.has(varKey(node.left.inputs.variable));
                const rightTracked = rightIsVar && this.emptyTrackedVars.has(varKey(node.right.inputs.variable));
                if (!leftTracked && !rightTracked) {
                    return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_EQ), true);
                }
                if (leftTracked && !rightTracked) {
                    const eSlot = this.getEmptyFlagSlot(node.left.inputs.variable);
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, eSlot);
                    if (!this.emitConst(0)) return false;
                    this.bytes.push(OP_EQ);
                    return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_EQ, OP_AND), true);
                }
                if (!leftTracked && rightTracked) {
                    const eSlot = this.getEmptyFlagSlot(node.right.inputs.variable);
                    if (this.failed) return false;
                    this.bytes.push(OP_GET_VAR, eSlot);
                    if (!this.emitConst(0)) return false;
                    this.bytes.push(OP_EQ);
                    return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_EQ, OP_AND), true);
                }
                // Both sides empty-tracked: (e1 == e2) && (e1 != 0 || v1 == v2)
                const e1 = this.getEmptyFlagSlot(node.left.inputs.variable);
                const e2 = this.getEmptyFlagSlot(node.right.inputs.variable);
                if (this.failed) return false;
                this.bytes.push(OP_GET_VAR, e1, OP_GET_VAR, e2, OP_EQ, OP_GET_VAR, e1);
                if (!this.emitConst(0)) return false;
                this.bytes.push(OP_NE);
                return this.emitNumber(node.left) && this.emitNumber(node.right) && (this.bytes.push(OP_EQ, OP_OR, OP_AND), true);
            }
            // String / mixed equality via Rust StringPool::equals_ci (exact Scratch semantics!)
            return this.emitString(node.left) && this.emitString(node.right) && (this.bytes.push(OP_STR_EQ), true);
        }

        case InputOpcode.OP_CONTAINS:
            return this.emitString(node.string) && this.emitString(node.contains) && (this.bytes.push(OP_STR_CONTAINS), true);

        case InputOpcode.OP_AND:
            return this.emitBool(node.left) && this.emitBool(node.right) && (this.bytes.push(OP_AND), true);
        case InputOpcode.OP_OR:
            return this.emitBool(node.left) && this.emitBool(node.right) && (this.bytes.push(OP_OR), true);
        case InputOpcode.OP_NOT:
            return this.emitBool(node.operand) && (this.bytes.push(OP_NOT), true);

        case InputOpcode.SENSING_MOUSE_DOWN:
            this.bytes.push(OP_SENSING_MOUSE_DOWN);
            return true;

        case InputOpcode.SENSING_KEY_DOWN:
            if (node.key && node.key.opcode === InputOpcode.CONSTANT) {
                const keySlot = this.addKeyConst(node.key.inputs.value);
                if (this.failed) return false;
                this.bytes.push(OP_SENSING_KEY_PRESSED, keySlot);
                return true;
            }
            return this.emitString(node.key) && (this.bytes.push(OP_SENSING_KEY_PRESSED_STR), true);

        case InputOpcode.SENSING_TOUCHING_OBJECT:
            return this.emitString(node.object) && (this.bytes.push(OP_SENSING_TOUCHING_OBJ), true);

        case InputOpcode.SENSING_TOUCHING_COLOR: {
            const col = node.color;
            if (!col) return this.fail('bool:touch_color');
            if (col.opcode === InputOpcode.CONSTANT) {
                const v = col.inputs && col.inputs.value;
                let rgb = -1;
                if (Array.isArray(v) && v.length >= 3) {
                    rgb = ((v[0] & 0xFF) << 16) | ((v[1] & 0xFF) << 8) | (v[2] & 0xFF);
                } else if (typeof v === 'number' && Number.isFinite(v)) {
                    rgb = v & 0xFFFFFF;
                } else if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim())) {
                    rgb = parseInt(v.trim().slice(1), 16);
                }
                if (rgb >= 0) {
                    return this.emitConst(rgb) && (this.bytes.push(OP_SENSING_TOUCHING_COLOR), true);
                }
                return this.fail('bool:touch_color_const');
            }
            if (col.opcode === InputOpcode.CAST_COLOR && col.inputs && col.inputs.target && this.isGuaranteedNumeric(col.inputs.target)) {
                return this.emitNumber(col.inputs.target) && (this.bytes.push(OP_SENSING_TOUCHING_COLOR), true);
            }
            if (this.isGuaranteedNumeric(col)) {
                return this.emitNumber(col) && (this.bytes.push(OP_SENSING_TOUCHING_COLOR), true);
            }
            return this.fail('bool:touch_color_expr');
        }

        case InputOpcode.LIST_CONTAINS: {
            if (!this.isGuaranteedNumeric(node.item)) {
                const slot = this.getListSlot(node.list, false, true);
                if (this.failed) return false;
                return this.emitString(node.item) && (this.bytes.push(OP_VLIST_CONTAINS_STR, slot), true);
            }
            const slot = this.getListSlot(node.list, false);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_CONTAINS_NUM : OP_LIST_CONTAINS;
            return this.emitNumber(node.item) && (this.bytes.push(opCode, slot), true);
        }
        default:
            if (this.isGuaranteedNumeric(input)) {
                return this.emitNumber(input) && (this.bytes.push(OP_F64_TO_BOOL), true);
            }
            return this.fail(`bool:${op}`);
        }
    }

    emitStack (stack) {
        if (!stack || !Array.isArray(stack.blocks)) return true;
        for (let i = 0; i < stack.blocks.length; i++) {
            if (!this.emitBlock(stack.blocks[i])) return false;
        }
        return !this.failed;
    }

    emitBlock (block) {
        if (this.failed || !block) return false;
        this.blockCount++;
        const op = block.opcode;
        const node = block.inputs;

        switch (op) {
        case StackOpcode.NOP:
            return true;

        case StackOpcode.VAR_SET: {
            if (node.variable && this.strVarKeys.has(varKey(node.variable))) {
                const slot = this.getStrVarSlot(node.variable);
                if (this.failed) return false;
                return this.emitString(node.value) && (this.bytes.push(OP_STR_SET_VAR, slot), true);
            }
            if (node.variable && this.tagVars.has(varKey(node.variable))) {
                if (!isNonNumericStrConst(node.value)) return this.fail('tag_var_non_const');
                const {slot, tagId} = this.getTagVarSlot(node.variable, node.value.inputs.value);
                if (this.failed) return false;
                return this.emitConst(tagId) && (this.bytes.push(OP_SET_VAR, slot), true);
            }
            const slot = this.getVarSlot(node.variable);
            if (this.failed) return false;
            if (node.variable && this.emptyTrackedVars.has(varKey(node.variable))) {
                const eSlot = this.getEmptyFlagSlot(node.variable);
                if (this.failed) return false;
                if (isEmptyStrConst(node.value)) {
                    if (!this.emitConst(0)) return false;
                    this.bytes.push(OP_SET_VAR, slot);
                    if (!this.emitConst(1)) return false;
                    this.bytes.push(OP_SET_VAR, eSlot);
                    return true;
                }
                if (!this.emitNumber(node.value)) return false;
                this.bytes.push(OP_SET_VAR, slot);
                if (!this.emitConst(0)) return false;
                this.bytes.push(OP_SET_VAR, eSlot);
                return true;
            }
            return this.emitNumber(node.value) && (this.bytes.push(OP_SET_VAR, slot), true);
        }

        case StackOpcode.LIST_REPLACE: {
            if (!node.index || !node.index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN)) {
                return this.fail();
            }
            if (isStringProducingInput(node.item) || !this.isGuaranteedNumeric(node.item)) {
                const slot = this.getListSlot(node.list, true, true);
                if (this.failed) return false;
                return (
                    this.emitNumber(node.index) &&
                    this.emitString(node.item) &&
                    (this.bytes.push(OP_LIST_REPLACE_STR, slot), true)
                );
            }
            const slot = this.getListSlot(node.list, true);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_SET_NUM : OP_LIST_REPLACE;
            return (
                this.emitNumber(node.index) &&
                this.emitNumber(node.item) &&
                (this.bytes.push(opCode, slot), true)
            );
        }

        case StackOpcode.LIST_ADD: {
            if (isStringProducingInput(node.item) || !this.isGuaranteedNumeric(node.item)) {
                const slot = this.getListSlot(node.list, true, true);
                if (this.failed) return false;
                return this.emitString(node.item) && (this.bytes.push(OP_LIST_PUSH_STR, slot), true);
            }
            const slot = this.getListSlot(node.list, true);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_PUSH_NUM : OP_LIST_PUSH;
            return this.emitNumber(node.item) && (this.bytes.push(opCode, slot), true);
        }

        case StackOpcode.LIST_DELETE: {
            if (!node.index || !node.index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN)) {
                return this.fail();
            }
            const slot = this.getListSlot(node.list, true, false, true);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_DELETE : OP_LIST_DELETE;
            return this.emitNumber(node.index) && (this.bytes.push(opCode, slot), true);
        }

        case StackOpcode.LIST_INSERT: {
            if (!node.index || !node.index.isAlwaysType(InputType.NUMBER_INTERPRETABLE | InputType.NUMBER_NAN)) {
                return this.fail();
            }
            if (isStringProducingInput(node.item) || !this.isGuaranteedNumeric(node.item)) {
                const slot = this.getListSlot(node.list, true, true);
                if (this.failed) return false;
                return (
                    this.emitNumber(node.index) &&
                    this.emitString(node.item) &&
                    (this.bytes.push(OP_VLIST_INSERT_STR, slot), true)
                );
            }
            const slot = this.getListSlot(node.list, true);
            if (this.failed) return false;
            const opCode = this.lists[slot].isValList ? OP_VLIST_INSERT_NUM : OP_LIST_INSERT;
            return (
                this.emitNumber(node.index) &&
                this.emitNumber(node.item) &&
                (this.bytes.push(opCode, slot), true)
            );
        }

        case StackOpcode.LIST_DELETE_ALL: {
            const slot = this.getListSlot(node.list, true, false, true);
            if (this.failed) return false;
            this.bytes.push(this.lists[slot].isValList ? OP_VLIST_DELETE_ALL : OP_LIST_DELETE_ALL, slot);
            return true;
        }

        case StackOpcode.EVENT_BROADCAST:
            return this.emitString(node.broadcast) && (this.bytes.push(OP_EVENT_BROADCAST), true);

        case StackOpcode.CONTROL_IF_ELSE: {
            if (!this.emitBool(node.condition)) return false;
            this.bytes.push(OP_IF);
            if (!this.emitStack(node.whenTrue)) return false;
            if (node.whenFalse && node.whenFalse.blocks && node.whenFalse.blocks.length > 0) {
                this.bytes.push(OP_ELSE);
                if (!this.emitStack(node.whenFalse)) return false;
            }
            this.bytes.push(OP_END);
            return true;
        }

        case StackOpcode.CONTROL_REPEAT: {
            if (this.repeatSlots >= 64) return this.fail();
            this.loopCount++;
            const slot = this.repeatSlots++;
            if (this.repeatSlots > this.maxRepeatSlots) {
                this.maxRepeatSlots = this.repeatSlots;
            }
            if (!this.emitNumber(node.times)) return false;
            this.bytes.push(OP_REPEAT_BEGIN, slot);
            this.loopDepth++;
            const ok = this.emitStack(node.do);
            this.loopDepth--;
            if (!ok) return false;
            this.bytes.push(OP_REPEAT_END, slot);
            this.repeatSlots--;
            return true;
        }

        case StackOpcode.CONTROL_FOR: {
            if (this.repeatSlots >= 64 || !node.variable || this.strVarKeys.has(varKey(node.variable))) {
                return this.fail();
            }
            const varSlot = this.getVarSlot(node.variable);
            if (this.failed) return false;
            this.loopCount++;
            const repSlot = this.repeatSlots++;
            if (this.repeatSlots > this.maxRepeatSlots) {
                this.maxRepeatSlots = this.repeatSlots;
            }
            // var = 0
            const c0 = this.addConst(0);
            const c1 = this.addConst(1);
            if (this.failed) return false;
            this.bytes.push(OP_CONST, c0 & 0xFF, (c0 >> 8) & 0xFF, OP_SET_VAR, varSlot);
            if (this.emptyTrackedVars.has(varKey(node.variable))) {
                const eSlot = this.getEmptyFlagSlot(node.variable);
                if (this.failed) return false;
                this.bytes.push(OP_CONST, c0 & 0xFF, (c0 >> 8) & 0xFF, OP_SET_VAR, eSlot);
            }
            // repeat (count) { var = var + 1; do }
            if (!this.emitNumber(node.count)) return false;
            this.bytes.push(OP_REPEAT_BEGIN, repSlot);
            this.bytes.push(OP_GET_VAR, varSlot, OP_CONST, c1 & 0xFF, (c1 >> 8) & 0xFF, OP_ADD, OP_SET_VAR, varSlot);
            this.loopDepth++;
            const ok = this.emitStack(node.do);
            this.loopDepth--;
            if (!ok) return false;
            this.bytes.push(OP_REPEAT_END, repSlot);
            this.repeatSlots--;
            return true;
        }

        case StackOpcode.CONTROL_WHILE: {
            this.loopCount++;
            this.bytes.push(OP_WHILE_BEGIN);
            this.loopDepth++;
            const condOk = this.emitBool(node.condition);
            if (!condOk) {
                this.loopDepth--;
                return false;
            }
            this.bytes.push(OP_WHILE_COND);
            const bodyOk = this.emitStack(node.do);
            this.loopDepth--;
            if (!bodyOk) return false;
            this.bytes.push(OP_WHILE_END);
            return true;
        }

        // --- Motion ---
        case StackOpcode.MOTION_X_SET:
            return this.emitNumber(node.x) && (this.bytes.push(OP_MOTION_SET_X), true);
        case StackOpcode.MOTION_Y_SET:
            return this.emitNumber(node.y) && (this.bytes.push(OP_MOTION_SET_Y), true);
        case StackOpcode.MOTION_XY_SET:
            return this.emitNumber(node.x) && this.emitNumber(node.y) && (this.bytes.push(OP_MOTION_SET_XY), true);
        case StackOpcode.MOTION_X_CHANGE:
            return this.emitNumber(node.dx) && (this.bytes.push(OP_MOTION_CHANGE_X), true);
        case StackOpcode.MOTION_Y_CHANGE:
            return this.emitNumber(node.dy) && (this.bytes.push(OP_MOTION_CHANGE_Y), true);
        case StackOpcode.MOTION_DIRECTION_SET:
            return this.emitNumber(node.direction) && (this.bytes.push(OP_MOTION_SET_DIR), true);
        case StackOpcode.MOTION_STEP:
            return this.emitNumber(node.steps) && (this.bytes.push(OP_MOTION_STEP), true);

        // --- Pen (geometry + color/params) ---
        case StackOpcode.PEN_DOWN:
            this.bytes.push(OP_PEN_DOWN);
            return true;
        case StackOpcode.PEN_UP:
            this.bytes.push(OP_PEN_UP);
            return true;
        case StackOpcode.PEN_CLEAR:
            this.bytes.push(OP_PEN_CLEAR);
            return true;
        case StackOpcode.PEN_STAMP:
            this.bytes.push(OP_PEN_STAMP);
            return true;
        case StackOpcode.PEN_SIZE_SET:
            return this.emitNumber(node.size) && (this.bytes.push(OP_PEN_SET_SIZE), true);
        case StackOpcode.PEN_SIZE_CHANGE:
            return this.emitNumber(node.size) && (this.bytes.push(OP_PEN_CHANGE_SIZE), true);
        case StackOpcode.PEN_COLOR_SET:
            if (node.color && this.isGuaranteedNumeric(node.color)) {
                return this.emitNumber(node.color) && (this.bytes.push(OP_PEN_SET_COLOR_NUM), true);
            }
            if (node.color && node.color.opcode === InputOpcode.CONSTANT && typeof node.color.inputs.value === 'string') {
                const hex = node.color.inputs.value.trim();
                if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
                    const rgb = parseInt(hex.slice(1), 16);
                    const cIdx = this.addConst(rgb);
                    if (this.failed) return false;
                    this.bytes.push(OP_CONST, cIdx & 0xFF, (cIdx >> 8) & 0xFF, OP_PEN_SET_COLOR_NUM);
                    return true;
                }
            }
            return this.fail('pen_color_expr');
        case StackOpcode.PEN_COLOR_PARAM_SET:
        case StackOpcode.PEN_COLOR_PARAM_CHANGE: {
            if (!node.param || node.param.opcode !== InputOpcode.CONSTANT) return this.fail('pen_param_dyn');
            const pName = String(node.param.inputs.value || '').toLowerCase();
            const pId = PEN_PARAMS.indexOf(pName);
            if (pId < 0) return this.fail('pen_param_unknown');
            const opcode = op === StackOpcode.PEN_COLOR_PARAM_CHANGE ? OP_PEN_CHANGE_PARAM : OP_PEN_SET_PARAM;
            return this.emitNumber(node.value) && (this.bytes.push(opcode, pId), true);
        }

        // --- Looks ---
        case StackOpcode.LOOKS_SHOW:
            this.bytes.push(OP_LOOKS_SHOW);
            return true;
        case StackOpcode.LOOKS_HIDE:
            this.bytes.push(OP_LOOKS_HIDE);
            return true;
        case StackOpcode.LOOKS_SIZE_SET:
            return this.emitNumber(node.size) && (this.bytes.push(OP_LOOKS_SET_SIZE), true);
        case StackOpcode.LOOKS_SIZE_CHANGE:
            return this.emitNumber(node.size) && (this.bytes.push(OP_LOOKS_CHANGE_SIZE), true);
        case StackOpcode.LOOKS_COSTUME_NEXT:
            this.bytes.push(OP_LOOKS_NEXT_COSTUME);
            return true;
        case StackOpcode.LOOKS_COSTUME_SET:
            if (this.isGuaranteedNumeric(node.costume)) {
                return this.emitNumber(node.costume) && (this.bytes.push(OP_LOOKS_COSTUME_NUM), true);
            }
            return this.emitString(node.costume) && (this.bytes.push(OP_LOOKS_COSTUME_STR), true);
        case StackOpcode.LOOKS_EFFECT_CLEAR:
            this.bytes.push(OP_LOOKS_CLEAR_EFFECTS);
            return true;
        case StackOpcode.LOOKS_EFFECT_SET:
        case StackOpcode.LOOKS_EFFECT_CHANGE: {
            const fxId = LOOKS_EFFECTS.indexOf(String(node.effect || '').toLowerCase());
            if (fxId < 0) return this.fail('looks_fx_unknown');
            const opcode = op === StackOpcode.LOOKS_EFFECT_CHANGE ? OP_LOOKS_CHANGE_EFFECT : OP_LOOKS_SET_EFFECT;
            return this.emitNumber(node.value) && (this.bytes.push(opcode, fxId), true);
        }

        // --- Nested Procedure Calls (inline small non-recursive helpers, or call up to 32 numeric args!) ---
        case StackOpcode.PROCEDURE_CALL: {
            const args = Array.isArray(node.arguments) ? node.arguments : [];
            if (args.length > 32 || !node.variant) {
                return this.fail('callp_args_gt_32');
            }
            const procData = this.irProcedures && this.irProcedures[node.variant];
            if (!procData || procData.yields) {
                return this.fail('callp_yields');
            }

            // Try inlining non-recursive, void, no-early-stop helper procedures directly into WASM IR!
            // Expanding depth to 4 and block budget to 64 inlines 3D triangle/vertex/block helpers
            // with zero JS boundary crossings.
            const canInline = (
                this.inlineArgStack.length < 4 &&
                this.bytes.length < 32768 &&
                !this.inlineVariantSet.has(node.variant) &&
                !procData.return &&
                args.length <= 16 &&
                procData.stack &&
                Array.isArray(procData.stack.blocks) &&
                procData.stack.blocks.length <= 64 &&
                this.vars.length + args.length + 16 < 240 &&
                !procData.stack.blocks.some(b => b && b.opcode === StackOpcode.CONTROL_STOP_SCRIPT)
            );
            if (canInline) {
                const savedBytesLen = this.bytes.length;
                const savedVarsLen = this.vars.length;
                const savedBlockCount = this.blockCount;
                const savedFailReason = this.failReason;
                const depth = this.inlineArgStack.length;
                const argVarSlots = [];
                let inlineOk = true;
                for (let i = 0; i < args.length; i++) {
                    if (!this.emitNumber(args[i])) {
                        inlineOk = false;
                        break;
                    }
                    const slot = this.getVarSlot({scope: '__tr_inline', id: `d${depth}_a${i}`, name: `inline_${depth}_${i}`});
                    if (this.failed) {
                        inlineOk = false;
                        break;
                    }
                    this.bytes.push(OP_SET_VAR, slot);
                    argVarSlots.push(slot);
                }
                if (inlineOk) {
                    this.inlineVariantSet.add(node.variant);
                    this.inlineArgStack.push(argVarSlots);
                    inlineOk = this.emitStack(procData.stack);
                    this.inlineArgStack.pop();
                    this.inlineVariantSet.delete(node.variant);
                }
                if (inlineOk && !this.failed) {
                    return true;
                }
                // Rollback inline attempt and fall back to OP_CALL_PROC
                this.failed = false;
                this.failReason = savedFailReason;
                this.bytes.length = savedBytesLen;
                this.blockCount = savedBlockCount;
                while (this.vars.length > savedVarsLen) {
                    const removed = this.vars.pop();
                    this.varMap.delete(`${removed.scope}:${removed.id}`);
                }
            }

            if (this.localFnMap && this.localFnMap.has(node.variant)) {
                if (args.length > 32) {
                    return this.fail('call:args_gt_32');
                }
                for (let i = 0; i < args.length; i++) {
                    if (!this.emitNumber(args[i])) return false;
                }
                const fnIdx = this.localFnMap.get(node.variant);
                this.bytes.push(OP_CALL_LOCAL_FN, fnIdx & 0xFF, (fnIdx >> 8) & 0xFF, args.length);
                this.localCallCount++;
                return true;
            }

            if (this.vars.length + args.length > 255) {
                return this.fail('call:too_many_vars');
            }
            for (let i = 0; i < args.length; i++) {
                if (!this.emitNumber(args[i])) return false;
            }
            const callSlot = this.getChildProcSlot(node.variant);
            if (this.failed) return false;
            this.bytes.push(OP_CALL_PROC, callSlot, args.length);
            return true;
        }

        case StackOpcode.CONTROL_STOP_SCRIPT:
            this.bytes.push(OP_RETURN_VOID);
            return true;

        case StackOpcode.PROCEDURE_RETURN:
            if (!this.hasReturn) return this.fail('stmt:unexpected_return');
            return this.emitNumber(node.value) && (this.bytes.push(OP_RETURN_F64), true);

        default:
            return this.fail(`stmt:${op}`);
        }
    }

    finalize () {
        if (this.failed) return null;
        // Strict v1.9 cost-model guards — only WASM-compile procedures that genuinely
        // beat V8 TurboFan (tight pure-numeric loops with inline FastListStore f64 memory):
        // 1. Require at least 1 loop (non-loop helpers stay inlined in V8).
        // 2. Keep string / mixed-list procedures in V8 (V8 inlines string/array ops in 1-2
        //    instructions, beating cross-module WASM imports + StringPool HashMap by 5-10x).
        // 3. Keep procedures with un-inlined JS `callp` bounce-backs in V8 (small helpers
        //    <=64 blocks are still inlined directly into WASM!).
        if (this.loopCount === 0) {
            this.failReason = 'no_loops';
            return null;
        }
        if (this.usesStrings || this.strVars.length > 0) {
            this.failReason = 'v8_faster:strings';
            return null;
        }
        if (this.childProcs.length > 0) {
            this.failReason = 'v8_faster:callp';
            return null;
        }
        for (let i = 0; i < this.lists.length; i++) {
            const l = this.lists[i];
            if (l.isValList || l.hasStrings) {
                this.failReason = 'v8_faster:mixed_list';
                return null;
            }
        }
        this.bytes[0] = this.numParams;
        this.bytes[1] = this.vars.length;
        this.bytes[2] = this.lists.length;
        this.bytes[3] = this.maxRepeatSlots;
        this.bytes[4] = this.hasReturn ? 1 : 0;
        this.bytes[5] = this.strVars.length;
        return {
            ir: new Uint8Array(this.bytes),
            consts: new Float64Array(this.consts),
            vars: this.vars,
            strVars: this.strVars,
            strConsts: this.strConsts,
            keyConsts: this.keyConsts,
            lists: this.lists,
            childProcs: this.childProcs,
            usesStrings: false
        };
    }
}

const spriteMultiWasmCache = new WeakMap();

/**
 * Compiles all pure-numeric procedures of a sprite into ONE shared WebAssembly 1.0
 * module so procedures call each other via native `OP_CALL_LOCAL_FN` (`call $fn_idx`)
 * with zero JS crossings and zero variable copying.
 */
const getSpriteMultiWasmBundle = (irProcedures) => {
    if (!irProcedures || typeof compileMultiIrToWasm !== 'function') return null;
    if (spriteMultiWasmCache.has(irProcedures)) {
        return spriteMultiWasmCache.get(irProcedures);
    }

    const variants = Object.keys(irProcedures);
    // Pre-scan all written variables across non-yielding sprite procedures so read-only
    // eq:const("Overworld"/"Nether"/"starfield") hoisting is 100% sound across intra-module calls.
    const spriteWrittenVars = new Set();
    for (let i = 0; i < variants.length; i++) {
        const p = irProcedures[variants[i]];
        if (p && p.isProcedure && !p.yields && p.stack && Array.isArray(p.stack.blocks)) {
            collectWrittenVars(p.stack, spriteWrittenVars);
        }
    }

    const spriteEmptyTracked = new Set();
    const spriteTagVars = new Map();
    let eligible = [];
    for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        const p = irProcedures[v];
        if (
            !p || !p.isProcedure || p.yields ||
            !p.stack || !Array.isArray(p.stack.blocks) || p.stack.blocks.length === 0
        ) {
            continue;
        }
        const nArgs = Array.isArray(p.arguments) ? p.arguments.length : 0;
        if (nArgs > 32) continue;
        const sv = scanStringVars(p.stack, spriteWrittenVars);
        if (sv.size > 0) continue;
        if (sv._emptyTracked) {
            for (const ek of sv._emptyTracked) spriteEmptyTracked.add(ek);
        }
        if (sv._tagVars) {
            for (const [vk, info] of sv._tagVars.entries()) {
                let cur = spriteTagVars.get(vk);
                if (!cur) {
                    cur = {lower: [...info.lower], orig: [...info.orig]};
                    spriteTagVars.set(vk, cur);
                } else {
                    for (let j = 0; j < info.lower.length; j++) {
                        if (!cur.lower.includes(info.lower[j])) {
                            cur.lower.push(info.lower[j]);
                            cur.orig.push(info.orig[j]);
                        }
                    }
                }
            }
        }
        eligible.push(v);
    }

    if (eligible.length < 2) {
        spriteMultiWasmCache.set(irProcedures, null);
        return null;
    }

    // Stage A: Isolated fixed-point filtering (each candidate gets its own clean tables so
    // a rejected string/mixed procedure can NEVER poison pure-numeric procedures in the sprite!)
    for (let iter = 0; iter < 6 && eligible.length >= 2; iter++) {
        const localFnMap = new Map();
        for (let i = 0; i < eligible.length; i++) {
            localFnMap.set(eligible[i], i);
        }
        const nextEligible = [];
        let changed = false;

        for (let i = 0; i < eligible.length; i++) {
            const v = eligible[i];
            const p = irProcedures[v];
            const nArgs = Array.isArray(p.arguments) ? p.arguments.length : 0;
            const hasRet = Boolean(p.return);
            const isolated = {
                consts: [],
                constMap: new Map(),
                vars: [],
                varMap: new Map(),
                lists: [],
                listMap: new Map(),
                keyConsts: [],
                keyConstMap: new Map(),
                localFnMap
            };
            const enc = new IrEncoder(nArgs, hasRet, new Set(), null, isolated);
            enc.irProcedures = irProcedures;
            enc.writtenVarKeys = spriteWrittenVars;
            enc.emptyTrackedVars = spriteEmptyTracked;
            enc.tagVars = spriteTagVars;
            enc.inlineVariantSet.add(v);
            const ok = enc.emitStack(p.stack) &&
                !enc.failed &&
                !enc.usesStrings &&
                enc.strVars.length === 0 &&
                enc.childProcs.length === 0 &&
                isolated.vars.length <= 246 &&
                isolated.lists.length <= 64 &&
                !isolated.lists.some(l => l.isValList || l.hasStrings);
            if (ok) {
                nextEligible.push(v);
            } else {
                changed = true;
            }
        }

        eligible = nextEligible;
        if (!changed) break;
    }

    if (eligible.length < 2) {
        spriteMultiWasmCache.set(irProcedures, null);
        return null;
    }

    // Stage B: Final shared-table encoding over the clean, verified pure-numeric set
    const localFnMap = new Map();
    for (let i = 0; i < eligible.length; i++) {
        localFnMap.set(eligible[i], i);
    }
    const finalShared = {
        consts: [],
        constMap: new Map(),
        vars: [],
        varMap: new Map(),
        lists: [],
        listMap: new Map(),
        keyConsts: [],
        keyConstMap: new Map(),
        localFnMap
    };
    const finalEncoded = [];
    for (let i = 0; i < eligible.length; i++) {
        const v = eligible[i];
        const p = irProcedures[v];
        const nArgs = Array.isArray(p.arguments) ? p.arguments.length : 0;
        const hasRet = Boolean(p.return);
        const enc = new IrEncoder(nArgs, hasRet, new Set(), null, finalShared);
        enc.irProcedures = irProcedures;
        enc.writtenVarKeys = spriteWrittenVars;
        enc.emptyTrackedVars = spriteEmptyTracked;
        enc.tagVars = spriteTagVars;
        enc.inlineVariantSet.add(v);
        if (!enc.emitStack(p.stack) || enc.failed || finalShared.vars.length > 246 || finalShared.lists.length > 64) {
            spriteMultiWasmCache.set(irProcedures, null);
            return null;
        }
        finalEncoded.push({
            variant: v,
            bytes: enc.bytes,
            numParams: nArgs,
            hasReturn: hasRet,
            maxRepeatSlots: enc.maxRepeatSlots,
            loopCount: enc.loopCount,
            localCallCount: enc.localCallCount
        });
    }

    const totalLocalCalls = finalEncoded.reduce((acc, e) => acc + e.localCallCount, 0);
    if (totalLocalCalls === 0) {
        spriteMultiWasmCache.set(irProcedures, null);
        return null;
    }

    const totalVars = finalShared.vars.length;
    const totalLists = finalShared.lists.length;
    let totalBytes = 2;
    for (let i = 0; i < finalEncoded.length; i++) {
        const e = finalEncoded[i];
        e.bytes[0] = e.numParams;
        e.bytes[1] = totalVars;
        e.bytes[2] = totalLists;
        e.bytes[3] = e.maxRepeatSlots;
        e.bytes[4] = e.hasReturn ? 1 : 0;
        e.bytes[5] = 0;
        totalBytes += 4 + e.bytes.length;
    }

    const bundle = new Uint8Array(totalBytes);
    const dv = new DataView(bundle.buffer);
    dv.setUint16(0, finalEncoded.length, true);
    let pos = 2;
    for (let i = 0; i < finalEncoded.length; i++) {
        const b = finalEncoded[i].bytes;
        dv.setUint32(pos, b.length, true);
        pos += 4;
        bundle.set(b, pos);
        pos += b.length;
    }

    let wasmBytes;
    try {
        wasmBytes = compileMultiIrToWasm(bundle, new Float64Array(finalShared.consts));
        fastLists.syncAllViewsAfterJit();
    } catch (_) {
        fastLists.syncAllViewsAfterJit();
        spriteMultiWasmCache.set(irProcedures, null);
        return null;
    }
    if (!wasmBytes || wasmBytes.length < 8) {
        spriteMultiWasmCache.set(irProcedures, null);
        return null;
    }

    let wasmModule;
    try {
        wasmModule = new WebAssembly.Module(wasmBytes);
    } catch (_) {
        spriteMultiWasmCache.set(irProcedures, null);
        return null;
    }

    const fnMap = new Map();
    for (let i = 0; i < finalEncoded.length; i++) {
        const e = finalEncoded[i];
        fnMap.set(e.variant, {
            exportName: `f${i}`,
            numParams: e.numParams,
            loopCount: e.loopCount,
            localCallCount: e.localCallCount
        });
    }
    recordDiag('info', 'WASM-JIT', `Compiled multi-fn sprite WASM module: ${finalEncoded.length} procs (${totalLocalCalls} native calls, ${totalVars} vars, ${totalLists} lists)`);
    const result = {
        wasmModule,
        vars: finalShared.vars,
        lists: finalShared.lists,
        keyConsts: finalShared.keyConsts,
        fnMap
    };
    spriteMultiWasmCache.set(irProcedures, result);
    return result;
};

/**
 * Attempts to JIT-compile a `scratch-vm` `IntermediateScript` procedure into a
 * WebAssembly module using Rust `turborust_wasm`.
 *
 * Returns a factory wrapper `(jsFactory) => (thread) => fn` or `null` if ineligible.
 */
export const tryCompileProcedureToWasm = (script, irProcedures = null, targetName = null) => {
    if (
        !fastLists.isWasmReady() ||
        !script ||
        !script.isProcedure ||
        script.yields ||
        !script.stack ||
        !Array.isArray(script.stack.blocks) ||
        script.stack.blocks.length === 0
    ) {
        return null;
    }

    const numParams = Array.isArray(script.arguments) ? script.arguments.length : 0;
    if (numParams > 32) return null;

    const procLabel = script.procedureCode || script.procedureVariant || 'wasm_proc';
    let wasmModule = null;
    let exportName = 'run';
    let varDescs = null;
    let strVarDescs = [];
    let strConstHandles = [];
    let keyConsts = [];
    let listDescs = null;
    let childProcVariants = [];
    const strPool = null;

    // v1.10: Try sprite-level multi-function WASM module first (native intra-module `call`!)
    const multiBundle = irProcedures && script.procedureVariant
        ? getSpriteMultiWasmBundle(irProcedures)
        : null;
    const multiEntry = multiBundle && multiBundle.fnMap.get(script.procedureVariant);
    if (multiEntry && (multiEntry.loopCount > 0 || multiEntry.localCallCount > 0)) {
        wasmModule = multiBundle.wasmModule;
        exportName = multiEntry.exportName;
        varDescs = multiBundle.vars;
        listDescs = multiBundle.lists;
        keyConsts = multiBundle.keyConsts;
    } else {
        // O(1) pre-filter using Rust `buildTargetIrGraphFast` metadata when available
        if (targetName && script.procedureCode && globalThis.__trIrGraphByTarget) {
            const procMap = globalThis.__trIrGraphByTarget.get(targetName);
            const meta = procMap && procMap.get(script.procedureCode);
            if (meta && meta.loopCount === 0) {
                if (script.stack.blocks.length >= 6 || numParams >= 4) {
                    recordJitRejected(procLabel, `no_loops(blocks=${script.stack.blocks.length},args=${numParams})`);
                }
                return null;
            }
        }

        const hasReturn = Boolean(script.return);
        const strVarKeys = scanStringVars(script.stack);
        if (strVarKeys.size > 0) {
            if (script.stack.blocks.length >= 4 || numParams >= 2) {
                const r = strVarKeys._reasons && strVarKeys._reasons.size > 0
                    ? `:${Array.from(strVarKeys._reasons).slice(0, 3).join(',')}`
                    : '';
                recordJitRejected(procLabel, `str_vars(${strVarKeys.size}${r})`);
            }
            return null;
        }

        const encoder = new IrEncoder(numParams, hasReturn, strVarKeys, null);
        encoder.irProcedures = irProcedures;
        if (strVarKeys._writtenVars) encoder.writtenVarKeys = strVarKeys._writtenVars;
        if (strVarKeys._emptyTracked) encoder.emptyTrackedVars = strVarKeys._emptyTracked;
        if (strVarKeys._tagVars) encoder.tagVars = strVarKeys._tagVars;
        if (script.procedureVariant) {
            encoder.inlineVariantSet.add(script.procedureVariant);
        }
        if (!encoder.emitStack(script.stack)) {
            recordJitRejected(procLabel, encoder.failReason || 'emit_fail');
            return null;
        }

        const encoded = encoder.finalize();
        if (!encoded) {
            if (encoder.failReason) {
                if (encoder.failReason === 'v8_faster:callp') {
                    const kids = encoder.childProcs.map(c => c.variant).slice(0, 3).join(',');
                    recordJitRejected(procLabel, `v8_faster:callp(${kids})`);
                } else if (encoder.failReason === 'v8_faster:strings') {
                    const sr = encoder.usesStringsReason ? `(${encoder.usesStringsReason})` : '';
                    recordJitRejected(procLabel, `v8_faster:strings${sr}`);
                } else if (encoder.failReason !== 'no_loops' || script.stack.blocks.length >= 6 || numParams >= 4) {
                    recordJitRejected(procLabel, encoder.failReason);
                }
            }
            return null;
        }

        let wasmBytes;
        try {
            wasmBytes = compileIrToWasm(encoded.ir, encoded.consts);
            fastLists.syncAllViewsAfterJit();
        } catch (e) {
            fastLists.syncAllViewsAfterJit();
            recordJitRejected(procLabel, `ir_err:${e && e.message ? e.message : 'compile'}`);
            return null;
        }
        if (!wasmBytes || wasmBytes.length < 8) return null;

        try {
            wasmModule = new WebAssembly.Module(wasmBytes);
        } catch (e) {
            recordJitRejected(procLabel, `wasm_mod:${e && e.message ? e.message : 'invalid'}`);
            return null;
        }

        varDescs = encoded.vars;
        strVarDescs = encoded.strVars;
        keyConsts = encoded.keyConsts;
        listDescs = encoded.lists;
        childProcVariants = encoded.childProcs;
    }

    const nVars = varDescs.length;
    const nStrVars = strVarDescs.length;
    const nLists = listDescs.length;
    const hasStringLists = listDescs.some(l => l.hasStrings);
    recordJitCompiled(procLabel);

    return (jsFactoryOrGetter, isLazy = false) => (thread) => {
        let cachedJsFn = null;
        const getJsFn = () => {
            if (!cachedJsFn) {
                const factory = isLazy ? jsFactoryOrGetter() : jsFactoryOrGetter;
                cachedJsFn = factory(thread);
            }
            return cachedJsFn;
        };
        const store = fastLists.getFastListStore();
        const memory = fastLists.getWasmMemory();
        const rawWasm = typeof fastLists.getWasmExports === 'function' ? fastLists.getWasmExports() : null;
        if (!store || !memory) return getJsFn();

        const target = thread.target;
        const runtime = target.runtime;
        const stage = runtime.getTargetForStage();

        const boundVars = new Array(nVars);
        for (let i = 0; i < nVars; i++) {
            const d = varDescs[i];
            if (d.scope === '__tr_inline') {
                boundVars[i] = {value: 0};
                continue;
            }
            const owner = d.scope === 'stage' ? stage : target;
            const v = owner.lookupVariableById(d.id);
            if (!v) return getJsFn();
            boundVars[i] = v;
        }

        const boundStrVars = new Array(nStrVars);
        for (let i = 0; i < nStrVars; i++) {
            const d = strVarDescs[i];
            const owner = d.scope === 'stage' ? stage : target;
            const v = owner.lookupVariableById(d.id);
            if (!v) return getJsFn();
            boundStrVars[i] = v;
        }

        const boundLists = new Array(nLists);
        for (let i = 0; i < nLists; i++) {
            const d = listDescs[i];
            const owner = d.scope === 'stage' ? stage : target;
            const l = owner.lookupVariableById(d.id);
            if (!l) return getJsFn();
            boundLists[i] = l;
        }

        const getPen = () => runtime.ext_pen || null;
        const getLooks = () => runtime.ext_scratch3_looks || null;
        const getPenState = () => {
            const pen = getPen();
            return pen && typeof pen._getPenState === 'function' ? pen._getPenState(target) : null;
        };

        // Direct WASM PenBuffer fast-path state (zero JS crossings per line when bound!)
        const hasDirectWasmPen = Boolean(
            rawWasm &&
            typeof rawWasm.jit_pen_set_xy === 'function' &&
            typeof rawWasm.jit_pen_unbind === 'function'
        );
        let deferredPosDirty = false;
        let deferredPenSkin = null;
        let boundWasmPenSkin = null;
        let boundPenState = null;
        const touchRgb = [0, 0, 0];

        const unbindWasmPen = () => {
            if (!boundWasmPenSkin) return;
            const penSkin = boundWasmPenSkin;
            const ps = boundPenState;
            boundWasmPenSkin = null;
            boundPenState = null;
            const dirty = rawWasm.jit_pen_unbind();
            if (dirty & 1) {
                target.x = rawWasm.jit_pen_get_x();
                target.y = rawWasm.jit_pen_get_y();
                deferredPosDirty = true;
            }
            if (dirty & 2) {
                deferredPenSkin = penSkin;
            }
            if ((dirty & 4) && ps && ps.penAttributes) {
                const c = ps.penAttributes.color4f;
                if (c) {
                    c[0] = rawWasm.jit_pen_get_r();
                    c[1] = rawWasm.jit_pen_get_g();
                    c[2] = rawWasm.jit_pen_get_b();
                    c[3] = rawWasm.jit_pen_get_a();
                }
                ps.penAttributes.diameter = rawWasm.jit_pen_get_diam();
            }
        };

        const tryBindWasmPen = () => {
            if (!hasDirectWasmPen || boundWasmPenSkin || target.isStage || target.interpolationData) return;
            const pen = getPen();
            if (!pen || pen._penSkinId < 0 || !runtime.renderer || !runtime.renderer._allSkins) return;
            const ps = typeof pen._getPenState === 'function' ? pen._getPenState(target) : null;
            if (!ps || !ps.penAttributes || !ps.penAttributes.color4f) return;
            const penSkin = runtime.renderer._allSkins[pen._penSkinId];
            if (!penSkin || typeof penSkin._ensureWasmPenRegion !== 'function') return;
            const wasmPen = penSkin._ensureWasmPenRegion();
            if (!wasmPen || typeof wasmPen.bindForJit !== 'function') return;
            const c = ps.penAttributes.color4f;
            const diam = ps.penAttributes.diameter || 1;
            const fencing = runtime.runtimeOptions && runtime.runtimeOptions.fencing ? 1 : 0;
            const halfW = (runtime.stageWidth || 480) * 0.5;
            const halfH = (runtime.stageHeight || 360) * 0.5;
            if (wasmPen.bindForJit(
                target.x, target.y, ps.penDown ? 1 : 0,
                c[0], c[1], c[2], c[3], diam, penSkin.renderQuality,
                fencing, halfW, halfH
            )) {
                boundWasmPenSkin = penSkin;
                boundPenState = ps;
            }
        };

        const flushDeferredPenPos = () => {
            if (boundWasmPenSkin) {
                unbindWasmPen();
            }
            if (deferredPenSkin && deferredPenSkin._wasmPen) {
                deferredPenSkin.attribute_index = deferredPenSkin._wasmPen.floatLen();
                deferredPenSkin._silhouetteDirty = true;
                deferredPenSkin = null;
                runtime.requestRedraw();
            }
            if (deferredPosDirty) {
                deferredPosDirty = false;
                if (runtime.renderer && target.drawableID >= 0) {
                    runtime.renderer.updateDrawablePosition(target.drawableID, [target.x, target.y]);
                }
                if (target.visible) {
                    runtime.requestRedraw();
                }
            }
        };

        const fastSetXY = (nx, ny) => {
            if (boundWasmPenSkin) {
                unbindWasmPen();
            }
            if (target.isStage) return;
            if (Number.isNaN(nx)) nx = 0;
            if (Number.isNaN(ny)) ny = 0;
            const pen = getPen();
            const ps = pen && typeof pen._getPenState === 'function' ? pen._getPenState(target) : null;
            if (
                ps &&
                ps.penDown &&
                !target.interpolationData &&
                pen._penSkinId >= 0 &&
                runtime.renderer &&
                runtime.renderer._allSkins
            ) {
                const fencing = runtime.runtimeOptions && runtime.runtimeOptions.fencing;
                const stageW = (runtime.stageWidth || 480) * 0.5;
                const stageH = (runtime.stageHeight || 360) * 0.5;
                if (!fencing || (nx >= -stageW && nx <= stageW && ny >= -stageH && ny <= stageH)) {
                    const penSkin = runtime.renderer._allSkins[pen._penSkinId];
                    if (penSkin && typeof penSkin._ensureWasmPenRegion === 'function') {
                        const wasmPen = penSkin._ensureWasmPenRegion();
                        if (wasmPen) {
                            const oldX = target.x;
                            const oldY = target.y;
                            target.x = nx;
                            target.y = ny;
                            const attrs = ps.penAttributes;
                            const c = attrs.color4f;
                            const diam = attrs.diameter || 1;
                            const quality = penSkin.renderQuality;
                            if (!wasmPen.pushLine(oldX, oldY, nx, ny, c[0], c[1], c[2], c[3], diam, quality)) {
                                penSkin._flushLines();
                                wasmPen.pushLine(oldX, oldY, nx, ny, c[0], c[1], c[2], c[3], diam, quality);
                            }
                            deferredPenSkin = penSkin;
                            deferredPosDirty = true;
                            tryBindWasmPen();
                            return;
                        }
                    }
                }
            }
            if (deferredPosDirty || deferredPenSkin) {
                flushDeferredPenPos();
            }
            target.setXY(nx, ny);
            tryBindWasmPen();
        };

        let cachedCallBuf = null;
        let cachedCallPtr = 0;
        let cachedCallView = null;
        const getCallScratchView = () => {
            const ptr = store.jit_vars_ptr();
            if (memory.buffer !== cachedCallBuf || ptr !== cachedCallPtr || !cachedCallView) {
                cachedCallBuf = memory.buffer;
                cachedCallPtr = ptr;
                cachedCallView = new Float64Array(cachedCallBuf, ptr, nVars + 32);
            }
            return cachedCallView;
        };

        const hasDirectWasmLists = Boolean(
            rawWasm &&
            typeof store.bind_for_jit === 'function' &&
            typeof rawWasm.jit_list_push === 'function'
        );
        const hasDirectWasmStrings = Boolean(
            strPool &&
            rawWasm &&
            typeof strPool.bind_for_jit === 'function' &&
            typeof rawWasm.jit_str_join === 'function'
        );
        const hasDirectWasmValLists = Boolean(
            hasDirectWasmStrings &&
            typeof strPool.alloc_val_list === 'function' &&
            typeof strPool.bind_val_list_slot === 'function' &&
            typeof rawWasm.jit_vlist_get_num === 'function'
        );

        const noopZero = () => 0;

        const envImports = {
            memory,
            // Direct WASM-to-WASM math calls (bypass JS completely!) with JS fallback
            sin: (rawWasm && typeof rawWasm.jit_sin === 'function') ? rawWasm.jit_sin : scratchSin,
            cos: (rawWasm && typeof rawWasm.jit_cos === 'function') ? rawWasm.jit_cos : scratchCos,
            tan: (rawWasm && typeof rawWasm.jit_tan === 'function') ? rawWasm.jit_tan : scratchTan,
            asin: (rawWasm && typeof rawWasm.jit_asin === 'function') ? rawWasm.jit_asin : scratchAsin,
            acos: (rawWasm && typeof rawWasm.jit_acos === 'function') ? rawWasm.jit_acos : scratchAcos,
            atan: (rawWasm && typeof rawWasm.jit_atan === 'function') ? rawWasm.jit_atan : scratchAtan,
            ln: (rawWasm && typeof rawWasm.jit_ln === 'function') ? rawWasm.jit_ln : scratchLn,
            log10: (rawWasm && typeof rawWasm.jit_log10 === 'function') ? rawWasm.jit_log10 : scratchLog10,
            exp: (rawWasm && typeof rawWasm.jit_exp === 'function') ? rawWasm.jit_exp : scratchExp,
            pow10: (rawWasm && typeof rawWasm.jit_pow10 === 'function') ? rawWasm.jit_pow10 : scratchPow10,
            rand: scratchRand,
            // Direct WASM-to-WASM FastListStore ops (zero JS crossings!) with JS fallback
            lpush: hasDirectWasmLists ? rawWasm.jit_list_push : (slot, val) => {
                const list = boundLists[slot];
                const curLen = store.length_by_handle(list._trHandle);
                store.grow_and_push_by_handle(list._trHandle, curLen, val);
                store.write_jit_list_meta(slot, list._trHandle);
            },
            ldel: hasDirectWasmLists ? rawWasm.jit_list_delete : (slot, idx1) => {
                const list = boundLists[slot];
                const idx = Math.trunc(idx1) - 1;
                if (idx >= 0) {
                    store.delete_item_by_handle(list._trHandle, idx);
                    store.write_jit_list_meta(slot, list._trHandle);
                }
            },
            lins: hasDirectWasmLists ? rawWasm.jit_list_insert : (slot, idx1, val) => {
                const list = boundLists[slot];
                const idx = Math.trunc(idx1) - 1;
                if (idx >= 0) {
                    store.insert_item_by_handle(list._trHandle, idx, val);
                    store.write_jit_list_meta(slot, list._trHandle);
                }
            },
            ldelall: (!hasStringLists && hasDirectWasmLists) ? rawWasm.jit_list_delete_all : (slot) => {
                const desc = listDescs[slot];
                const list = boundLists[slot];
                if (desc && desc.hasStrings && !desc.hasNumeric) {
                    if (hasDirectWasmStringLists) {
                        strPool.clear_str_list(slot);
                    }
                    fastLists.listDeleteAll(list);
                    if (typeof store.write_jit_list_len === 'function') {
                        store.write_jit_list_len(slot, 0);
                    }
                    return;
                }
                if (list._trHandle >= 0) {
                    store.clear_list_by_handle(list._trHandle);
                    store.write_jit_list_meta(slot, list._trHandle);
                } else {
                    fastLists.listDeleteAll(list);
                    if (typeof store.write_jit_list_len === 'function') {
                        store.write_jit_list_len(slot, 0);
                    }
                }
            },
            lidx: hasDirectWasmLists ? rawWasm.jit_list_index_of : (slot, val) => {
                const list = boundLists[slot];
                const len = store.length_by_handle(list._trHandle);
                const idx0 = store.index_of_synced_by_handle(list._trHandle, len, true, val);
                return idx0 >= 0 ? idx0 + 1 : 0;
            },
            lcont: hasDirectWasmLists ? rawWasm.jit_list_contains : (slot, val) => {
                const list = boundLists[slot];
                const len = store.length_by_handle(list._trHandle);
                return store.index_of_synced_by_handle(list._trHandle, len, true, val) >= 0 ? 1 : 0;
            },
            stuck: () => (
                runtime.sequencer && runtime.sequencer.timer && runtime.sequencer.timer.timeElapsed() > 500
                    ? 1 : 0
            ),
            getx: () => (boundWasmPenSkin ? rawWasm.jit_pen_get_x() : target.x),
            gety: () => (boundWasmPenSkin ? rawWasm.jit_pen_get_y() : target.y),
            getdir: () => target.direction,
            setx: (x) => fastSetXY(x, boundWasmPenSkin ? rawWasm.jit_pen_get_y() : target.y),
            sety: (y) => fastSetXY(boundWasmPenSkin ? rawWasm.jit_pen_get_x() : target.x, y),
            setxy: (x, y) => fastSetXY(x, y),
            chgx: (dx) => fastSetXY((boundWasmPenSkin ? rawWasm.jit_pen_get_x() : target.x) + dx, boundWasmPenSkin ? rawWasm.jit_pen_get_y() : target.y),
            chgy: (dy) => fastSetXY(boundWasmPenSkin ? rawWasm.jit_pen_get_x() : target.x, (boundWasmPenSkin ? rawWasm.jit_pen_get_y() : target.y) + dy),
            setdir: (d) => target.setDirection(d),
            pdown: () => {
                if (boundWasmPenSkin || deferredPosDirty) flushDeferredPenPos();
                const p = getPen();
                if (p) p._penDown(target);
                tryBindWasmPen();
            },
            pup: () => {
                if (boundWasmPenSkin) {
                    unbindWasmPen();
                }
                const p = getPen();
                if (p) p._penUp(target);
            },
            pclear: () => {
                if (boundWasmPenSkin || deferredPosDirty || deferredPenSkin) flushDeferredPenPos();
                const p = getPen();
                if (p) p.clear();
                tryBindWasmPen();
            },
            pstamp: () => {
                if (boundWasmPenSkin || deferredPosDirty || deferredPenSkin) flushDeferredPenPos();
                const p = getPen();
                if (p) p._stamp(target);
                tryBindWasmPen();
            },
            psize: (sz) => {
                if (boundWasmPenSkin) unbindWasmPen();
                const p = getPen();
                if (p) p._setPenSizeTo(sz, target);
                tryBindWasmPen();
            },
            callp: (slot, argc) => {
                const variant = childProcVariants[slot];
                const childFn = thread.procedures && thread.procedures[variant];
                const childIsWasm = Boolean(childFn && childFn._isWasmJit);
                if (boundWasmPenSkin) unbindWasmPen();
                if (!childIsWasm && (deferredPosDirty || deferredPenSkin)) {
                    flushDeferredPenPos();
                }
                const fullView = getCallScratchView();
                for (let i = 0; i < nVars; i++) {
                    boundVars[i].value = fullView[i];
                }
                if (!childIsWasm) {
                    for (let i = 0; i < nLists; i++) {
                        if (listDescs[i].hasNumeric) {
                            fastLists.syncListFromWasmAfterJit(boundLists[i]);
                        }
                    }
                }
                if (typeof childFn === 'function') {
                    if (argc === 0) childFn();
                    else if (argc === 1) childFn(fullView[nVars]);
                    else if (argc === 2) childFn(fullView[nVars], fullView[nVars + 1]);
                    else if (argc === 3) childFn(fullView[nVars], fullView[nVars + 1], fullView[nVars + 2]);
                    else if (argc === 4) childFn(fullView[nVars], fullView[nVars + 1], fullView[nVars + 2], fullView[nVars + 3]);
                    else {
                        const callArgs = new Array(argc);
                        for (let k = 0; k < argc; k++) callArgs[k] = fullView[nVars + k];
                        childFn.apply(null, callArgs);
                    }
                }
                const afterView = getCallScratchView();
                for (let i = 0; i < nVars; i++) {
                    afterView[i] = typeof boundVars[i].value === 'number' ? boundVars[i].value : (+boundVars[i].value || 0);
                }
                for (let i = 0; i < nLists; i++) {
                    if (listDescs[i].hasNumeric) {
                        if (childIsWasm) {
                            store.write_jit_list_meta(i, boundLists[i]._trHandle);
                        } else if (fastLists.syncListToWasmForJit(boundLists[i])) {
                            store.write_jit_list_meta(i, boundLists[i]._trHandle);
                        }
                    }
                }
                tryBindWasmPen();
            },
            // --- v3 Looks ---
            lshow: () => {
                target.setVisible(true);
                const looks = getLooks();
                if (looks && looks._renderBubble) looks._renderBubble(target);
            },
            lhide: () => {
                target.setVisible(false);
                const looks = getLooks();
                if (looks && looks._renderBubble) looks._renderBubble(target);
            },
            lsize: (sz) => target.setSize(sz),
            lchgsize: (dsz) => target.setSize(target.size + dsz),
            lgetsize: () => Math.round(target.size),
            lcostnum: (num) => {
                const looks = getLooks();
                if (looks && looks._setCostume) looks._setCostume(target, num);
                else target.setCostume(Math.round(num) - 1);
            },
            lcoststr: (handle) => {
                const name = strPool ? strPool.get(handle) : '';
                const looks = getLooks();
                if (looks && looks._setCostume) looks._setCostume(target, name);
            },
            lnextcost: () => target.setCostume(target.currentCostume + 1),
            lgetcost: () => target.currentCostume + 1,
            lclrfx: () => target.clearEffects(),
            lsetfx: (fxId, val) => {
                const fxName = LOOKS_EFFECTS[fxId];
                const looks = getLooks();
                if (fxName && Object.prototype.hasOwnProperty.call(target.effects, fxName)) {
                    const clamped = looks && looks.clampEffect ? looks.clampEffect(fxName, val) : val;
                    target.setEffect(fxName, clamped);
                }
            },
            lchgfx: (fxId, delta) => {
                const fxName = LOOKS_EFFECTS[fxId];
                const looks = getLooks();
                if (fxName && Object.prototype.hasOwnProperty.call(target.effects, fxName)) {
                    const next = target.effects[fxName] + delta;
                    const clamped = looks && looks.clampEffect ? looks.clampEffect(fxName, next) : next;
                    target.setEffect(fxName, clamped);
                }
            },
            // --- v3 Sensing & Pen Color ---
            smx: () => (runtime.ioDevices && runtime.ioDevices.mouse ? runtime.ioDevices.mouse.getScratchX() : 0),
            smy: () => (runtime.ioDevices && runtime.ioDevices.mouse ? runtime.ioDevices.mouse.getScratchY() : 0),
            smdown: () => (runtime.ioDevices && runtime.ioDevices.mouse && runtime.ioDevices.mouse.getIsDown() ? 1 : 0),
            stimer: () => (runtime.ioDevices && runtime.ioDevices.clock ? runtime.ioDevices.clock.projectTimer() : 0),
            sdays: scratchDaysSince2000,
            skey: (keySlot) => (
                runtime.ioDevices && runtime.ioDevices.keyboard &&
                runtime.ioDevices.keyboard.getKeyIsDown(keyConsts[keySlot])
                    ? 1 : 0
            ),
            pchgsize: (dsz) => {
                if (boundWasmPenSkin) unbindWasmPen();
                const p = getPen();
                if (p) p._changePenSizeBy(dsz, target);
                tryBindWasmPen();
            },
            pcolor: (c) => {
                if (boundWasmPenSkin) unbindWasmPen();
                const p = getPen();
                if (p) p._setPenColorToColor(c, target);
                tryBindWasmPen();
            },
            psetparam: (pId, val) => {
                if (boundWasmPenSkin) unbindWasmPen();
                const p = getPen();
                const ps = getPenState();
                if (p && ps) p._setOrChangeColorParam(PEN_PARAMS[pId], val, ps, false);
                tryBindWasmPen();
            },
            pchgparam: (pId, val) => {
                if (boundWasmPenSkin) unbindWasmPen();
                const p = getPen();
                const ps = getPenState();
                if (p && ps) p._setOrChangeColorParam(PEN_PARAMS[pId], val, ps, true);
                tryBindWasmPen();
            },
            // --- v3/v5 Rust StringPool & Mixed List (direct WASM-to-WASM when bound!) ---
            sconst: (idx) => strConstHandles[idx] || 0,
            sgetvar: (slot) => (strPool ? strPool.intern(String(boundStrVars[slot].value)) : 0),
            ssetvar: (slot, h) => {
                if (strPool) boundStrVars[slot].value = strPool.get(h);
            },
            sjoin: hasDirectWasmStrings ? rawWasm.jit_str_join : (a, b) => (strPool ? strPool.join(a, b) : 0),
            sletter: hasDirectWasmStrings ? rawWasm.jit_str_letter : (h, idx1) => (strPool ? strPool.letter_of(h, idx1) : 0),
            slen: hasDirectWasmStrings ? rawWasm.jit_str_len : (h) => (strPool ? strPool.length_of(h) : 0),
            seq: hasDirectWasmStrings ? rawWasm.jit_str_eq : (a, b) => (strPool ? strPool.equals_ci(a, b) : 0),
            scont: hasDirectWasmStrings ? rawWasm.jit_str_contains : (hay, needle) => (strPool ? strPool.contains_ci(hay, needle) : 0),
            n2s: hasDirectWasmStrings ? rawWasm.jit_str_from_f64 : (n) => (strPool ? strPool.from_f64(n) : 0),
            s2n: hasDirectWasmStrings ? rawWasm.jit_str_to_f64 : (h) => (strPool ? strPool.to_f64(h) : 0),
            lgetstr: hasDirectWasmValLists ? rawWasm.jit_vlist_get_str : (slot, idx1) => {
                if (!strPool) return 0;
                const list = boundLists[slot];
                const v = fastLists.listGet(list, idx1);
                if (typeof v === 'number') return strPool.from_f64(v);
                return strPool.intern(String(v));
            },
            lpushstr: hasDirectWasmValLists ? rawWasm.jit_vlist_push_str : (slot, h) => {
                if (!strPool) return;
                const list = boundLists[slot];
                fastLists.listAdd(list, strPool.get(h));
            },
            lsetstr: hasDirectWasmValLists ? rawWasm.jit_vlist_set_str : (slot, idx1, h) => {
                if (!strPool) return;
                const list = boundLists[slot];
                fastLists.listReplace(list, idx1, strPool.get(h));
            },
            s2b: hasDirectWasmStrings ? rawWasm.jit_str_to_bool : (h) => {
                if (!strPool) return 0;
                const s = strPool.get(h);
                if (s === '' || s === '0') return 0;
                return s.toLowerCase() === 'false' ? 0 : 1;
            },
            lcostname: () => {
                if (!strPool) return 0;
                const c = target.getCostumes()[target.currentCostume];
                return c ? strPool.intern(String(c.name)) : 0;
            },
            skeystr: (h) => (
                strPool && runtime.ioDevices && runtime.ioDevices.keyboard &&
                runtime.ioDevices.keyboard.getKeyIsDown(strPool.get(h))
                    ? 1 : 0
            ),
            // --- v4 Motion & Sensing expansion ---
            mstep: (steps) => {
                const rad = (90 - target.direction) * DEG_TO_RAD;
                const cx = boundWasmPenSkin ? rawWasm.jit_pen_get_x() : target.x;
                const cy = boundWasmPenSkin ? rawWasm.jit_pen_get_y() : target.y;
                fastSetXY(cx + (steps * Math.cos(rad)), cy + (steps * Math.sin(rad)));
            },
            sdist: (h) => {
                if (target.isStage || !strPool) return 10000;
                const menu = strPool.get(h);
                let tx = 0;
                let ty = 0;
                if (menu === '_mouse_') {
                    if (runtime.ioDevices && runtime.ioDevices.mouse) {
                        tx = runtime.ioDevices.mouse.getScratchX();
                        ty = runtime.ioDevices.mouse.getScratchY();
                    }
                } else {
                    const distTarget = runtime.getSpriteTargetByName(menu);
                    if (!distTarget) return 10000;
                    tx = distTarget.x;
                    ty = distTarget.y;
                }
                const cx = boundWasmPenSkin ? rawWasm.jit_pen_get_x() : target.x;
                const cy = boundWasmPenSkin ? rawWasm.jit_pen_get_y() : target.y;
                const dx = cx - tx;
                const dy = cy - ty;
                return Math.sqrt((dx * dx) + (dy * dy));
            },
            stouchobj: (h) => {
                if (!strPool) return 0;
                if (boundWasmPenSkin || deferredPosDirty || deferredPenSkin) flushDeferredPenPos();
                return target.isTouchingObject(strPool.get(h)) ? 1 : 0;
            },
            stouchcol: (rgb) => {
                if (boundWasmPenSkin || deferredPosDirty || deferredPenSkin) flushDeferredPenPos();
                const n = rgb | 0;
                touchRgb[0] = (n >> 16) & 0xFF;
                touchRgb[1] = (n >> 8) & 0xFF;
                touchRgb[2] = n & 0xFF;
                return target.isTouchingColor(touchRgb) ? 1 : 0;
            },
            // --- v5 Direct WASM-to-WASM Pen fast-path imports ---
            jsetxy: hasDirectWasmPen ? rawWasm.jit_pen_set_xy : noopZero,
            jsetx: hasDirectWasmPen ? rawWasm.jit_pen_set_x : noopZero,
            jsety: hasDirectWasmPen ? rawWasm.jit_pen_set_y : noopZero,
            jchgx: hasDirectWasmPen ? rawWasm.jit_pen_chg_x : noopZero,
            jchgy: hasDirectWasmPen ? rawWasm.jit_pen_chg_y : noopZero,
            jpcolor: hasDirectWasmPen ? rawWasm.jit_pen_set_color_num : noopZero,
            jpsize: hasDirectWasmPen ? rawWasm.jit_pen_set_size : noopZero,
            // --- v6 String comparison & sensing_current time imports ---
            slt: (hasDirectWasmStrings && typeof rawWasm.jit_str_lt === 'function')
                ? rawWasm.jit_str_lt
                : (a, b) => (strPool ? (strPool.get(a).toLowerCase() < strPool.get(b).toLowerCase() ? 1 : 0) : 0),
            sgt: (hasDirectWasmStrings && typeof rawWasm.jit_str_gt === 'function')
                ? rawWasm.jit_str_gt
                : (a, b) => (strPool ? (strPool.get(a).toLowerCase() > strPool.get(b).toLowerCase() ? 1 : 0) : 0),
            scurrent: (unitId) => {
                const d = new Date();
                switch (unitId) {
                case 0: return d.getFullYear();
                case 1: return d.getMonth() + 1;
                case 2: return d.getDate();
                case 3: return d.getDay() + 1;
                case 4: return d.getHours();
                case 5: return d.getMinutes();
                case 6: return d.getSeconds();
                default: return 0;
                }
            },
            // --- v7 Sensing-of-var & broadcast imports ---
            sofvarn: (objH, propH) => {
                if (!strPool) return 0;
                const objName = strPool.get(objH);
                const propName = strPool.get(propH);
                const t = objName === '_stage_' ? stage : runtime.getSpriteTargetByName(objName);
                const v = t && t.lookupVariableByNameAndType(propName, '', true);
                if (!v) return 0;
                const n = Number(v.value);
                return Number.isFinite(n) ? n : 0;
            },
            sofvars: (objH, propH) => {
                if (!strPool) return 0;
                const objName = strPool.get(objH);
                const propName = strPool.get(propH);
                const t = objName === '_stage_' ? stage : runtime.getSpriteTargetByName(objName);
                const v = t && t.lookupVariableByNameAndType(propName, '', true);
                return v ? strPool.intern(String(v.value)) : 0;
            },
            ebcast: (h) => {
                if (!strPool) return;
                if (boundWasmPenSkin || deferredPosDirty || deferredPenSkin) flushDeferredPenPos();
                runtime.startHats('event_whenbroadcastreceived', {BROADCAST_OPTION: strPool.get(h)});
            },
            // --- v8 Unified list imports (kept as no-op stubs for v1.8.1 .wasm ABI compatibility) ---
            vlgetn: noopZero,
            vlsetn: noopZero,
            vlpushn: noopZero,
            vlinsn: noopZero,
            vlinss: noopZero,
            vldel: noopZero,
            vldelall: noopZero,
            vllen: noopZero,
            vlidxn: noopZero,
            vlidxs: noopZero,
            vlcontn: noopZero,
            vlconts: noopZero
        };

        let runWasm;
        try {
            const inst = new WebAssembly.Instance(wasmModule, {env: envImports});
            runWasm = inst.exports[exportName];
            if (typeof runWasm !== 'function') return getJsFn();
        } catch (_) {
            return getJsFn();
        }

        const anyListMutated = listDescs.some(l => l.mutated && l.hasNumeric);
        let cachedBuf = null;
        let cachedVarsView = null;
        let cachedVarsPtr = 0;

        const getVarsView = () => {
            const ptr = store.jit_vars_ptr();
            if (memory.buffer !== cachedBuf || ptr !== cachedVarsPtr || !cachedVarsView) {
                cachedBuf = memory.buffer;
                cachedVarsPtr = ptr;
                cachedVarsView = nVars > 0 ? new Float64Array(cachedBuf, ptr, nVars) : null;
            }
            return cachedVarsView;
        };

        let jitDisabledForThread = false;
        const entryVarSnapshot = nVars > 0 ? new Float64Array(nVars) : null;
        const coercedArgs = numParams > 0 ? new Float64Array(numParams) : null;
        const callArgsBuf = numParams > 3 ? new Array(2 + numParams) : null;

        const callJsTimed = (self, args, reason = '') => {
            const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
            const res = getJsFn().apply(self, args);
            if (t0 > 0) {
                const dt = performance.now() - t0;
                if (dt >= 0.5) {
                    recordProcTiming(procLabel, false, dt, reason);
                }
            }
            return res;
        };

        const turborustWasmJitDispatch = function turborustWasmJitDispatch () {
            if (jitDisabledForThread) {
                return callJsTimed(this, arguments, 'disabled');
            }
            for (let i = 0; i < numParams; i++) {
                const a = arguments[i];
                if (typeof a === 'number') {
                    coercedArgs[i] = a;
                } else if (typeof a === 'boolean') {
                    coercedArgs[i] = a ? 1 : 0;
                } else if (typeof a === 'string' && a.length > 0) {
                    const n = +a;
                    if (Number.isFinite(n)) {
                        coercedArgs[i] = n;
                    } else {
                        return callJsTimed(this, arguments, 'arg_str');
                    }
                } else {
                    return callJsTimed(this, arguments, 'arg_str');
                }
            }
            for (let i = 0; i < nVars; i++) {
                const desc = varDescs[i];
                const v = boundVars[i].value;
                if (desc.trKind === 'eq_const') {
                    const tl = desc.targetLower;
                    entryVarSnapshot[i] = (typeof v === 'string'
                        ? (tl === '' ? v === '' : v.toLowerCase() === tl)
                        : (tl === '' ? false : ('' + v).toLowerCase() === tl)) ? 1 : 0;
                    continue;
                }
                if (desc.trKind === 'is_empty') {
                    entryVarSnapshot[i] = v === '' ? 1 : 0;
                    continue;
                }
                if (desc.trKind === 'tag_str') {
                    const lower = (typeof v === 'string' ? v : '' + v).toLowerCase();
                    entryVarSnapshot[i] = desc.tagLowerTable.indexOf(lower);
                    continue;
                }
                if (typeof v === 'number') {
                    entryVarSnapshot[i] = v;
                } else if (typeof v === 'boolean') {
                    entryVarSnapshot[i] = v ? 1 : 0;
                } else if (v === '') {
                    entryVarSnapshot[i] = 0;
                } else if (typeof v === 'string') {
                    const n = +v;
                    if (Number.isFinite(n)) {
                        entryVarSnapshot[i] = n;
                    } else {
                        return callJsTimed(this, arguments, 'var_str');
                    }
                } else {
                    return callJsTimed(this, arguments, 'var_str');
                }
            }
            const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
            let storeBound = false;
            let ranWasm = false;
            try {
                for (let i = 0; i < nLists; i++) {
                    if (listDescs[i].hasNumeric) {
                        if (!fastLists.syncListToWasmForJit(boundLists[i])) {
                            return callJsTimed(this, arguments, 'list_has_str');
                        }
                    }
                }

                const varsPtr = store.jit_vars_ptr();
                const listsPtr = store.jit_lists_ptr();
                if (nVars > 0) {
                    const varsView = getVarsView();
                    for (let i = 0; i < nVars; i++) {
                        varsView[i] = entryVarSnapshot[i];
                    }
                }
                for (let i = 0; i < nLists; i++) {
                    const desc = listDescs[i];
                    if (desc.hasNumeric) {
                        store.write_jit_list_meta(i, boundLists[i]._trHandle);
                    } else if (typeof store.write_jit_list_len === 'function') {
                        store.write_jit_list_len(i, fastLists.listLength(boundLists[i]));
                    }
                }

                if (hasDirectWasmLists) {
                    store.bind_for_jit();
                    storeBound = true;
                }
                tryBindWasmPen();

                ranWasm = true;
                let ret;
                if (numParams === 0) {
                    ret = runWasm(varsPtr, listsPtr);
                } else if (numParams === 1) {
                    ret = runWasm(varsPtr, listsPtr, coercedArgs[0]);
                } else if (numParams === 2) {
                    ret = runWasm(varsPtr, listsPtr, coercedArgs[0], coercedArgs[1]);
                } else if (numParams === 3) {
                    ret = runWasm(varsPtr, listsPtr, coercedArgs[0], coercedArgs[1], coercedArgs[2]);
                } else {
                    callArgsBuf[0] = varsPtr;
                    callArgsBuf[1] = listsPtr;
                    for (let i = 0; i < numParams; i++) {
                        callArgsBuf[i + 2] = coercedArgs[i];
                    }
                    ret = runWasm.apply(null, callArgsBuf);
                }

                if (anyListMutated) {
                    fastLists.syncAllViewsAfterJit();
                }
                if (nVars > 0) {
                    const varsViewOut = getVarsView();
                    for (let i = 0; i < nVars; i++) {
                        const desc = varDescs[i];
                        if (desc.trKind === 'eq_const') continue;
                        const outV = varsViewOut[i];
                        if (desc.trKind === 'tag_str') {
                            if (outV !== entryVarSnapshot[i] && outV >= 0 && outV < desc.tagTable.length) {
                                boundVars[i].value = desc.tagTable[outV];
                            }
                            continue;
                        }
                        if (desc.trKind === 'is_empty') {
                            if (outV === 1) {
                                boundVars[i].value = '';
                            }
                            continue;
                        }
                        if (outV !== entryVarSnapshot[i] || typeof boundVars[i].value === 'number' || desc.hasEmptyFlag) {
                            boundVars[i].value = outV;
                        }
                    }
                }
                for (let i = 0; i < nLists; i++) {
                    const desc = listDescs[i];
                    if (desc.mutated && desc.hasNumeric) {
                        fastLists.syncListFromWasmAfterJit(boundLists[i]);
                    }
                }

                return ret;
            } catch (err) {
                jitDisabledForThread = true;
                ranWasm = false;
                recordJitError(procLabel, err);
                return callJsTimed(this, arguments, 'wasm_err');
            } finally {
                if (boundWasmPenSkin || deferredPosDirty || deferredPenSkin) {
                    flushDeferredPenPos();
                }
                if (storeBound) {
                    store.unbind_for_jit();
                }
                if (ranWasm && t0 > 0) {
                    const dt = performance.now() - t0;
                    if (dt >= 0.5) {
                        recordProcTiming(procLabel, true, dt);
                    }
                }
            }
        };
        turborustWasmJitDispatch._isWasmJit = true;
        return turborustWasmJitDispatch;
    };
};

let _CachedThreadCtor = null;
const getThreadCtor = () => {
    if (_CachedThreadCtor) return _CachedThreadCtor;
    try {
        _CachedThreadCtor = require('scratch-vm/src/engine/thread');
    } catch (_) {
        _CachedThreadCtor = null;
    }
    return _CachedThreadCtor;
};

/**
 * Schedules low-priority idle background pre-compilation of event scripts after
 * PROJECT_LOADED so heavy projects (e.g. 36,464-block 3D Multiplayer Minecraft)
 * start instantly on Green Flag with zero mid-game compile stutters.
 */
export const scheduleIdlePrecompile = (vm) => {
    if (!vm || !vm.runtime || !vm.runtime.compilerOptions || !vm.runtime.compilerOptions.enabled) return;
    if (vm._trPrecompileTimer) {
        clearTimeout(vm._trPrecompileTimer);
        vm._trPrecompileTimer = 0;
    }
    const gen = (vm._trPrecompileGen || 0) + 1;
    vm._trPrecompileGen = gen;

    // Wait 350ms so initial UI/Code Editor paint settles first, then pre-compile in tiny 8ms idle slices
    vm._trPrecompileTimer = setTimeout(() => {
        vm._trPrecompileTimer = 0;
        if (vm._trPrecompileGen !== gen || !vm.runtime || !Array.isArray(vm.runtime.targets)) return;
        const ThreadCtor = getThreadCtor();
        if (!ThreadCtor) return;

        const highPriority = [];
        const lowPriority = [];
        const targets = vm.runtime.targets;
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            if (!t || !t.isOriginal || !t.blocks || !t.blocks._scripts) continue;
            const scripts = t.blocks._scripts;
            for (let j = 0; j < scripts.length; j++) {
                const topId = scripts[j];
                const blk = t.blocks.getBlock(topId);
                if (!blk) continue;
                const op = blk.opcode;
                if (
                    op === 'event_whenflagclicked' ||
                    op === 'event_whenbroadcastreceived' ||
                    op === 'control_start_as_clone'
                ) {
                    highPriority.push({target: t, topId});
                } else if (typeof vm.runtime.getIsHat === 'function' && vm.runtime.getIsHat(op)) {
                    lowPriority.push({target: t, topId});
                }
            }
        }
        const queue = highPriority.concat(lowPriority);
        if (queue.length === 0) return;

        let idx = 0;
        let compiledCount = 0;
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const step = () => {
            if (vm._trPrecompileGen !== gen || !vm.runtime) return;
            const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
            while (idx < queue.length) {
                const item = queue[idx++];
                try {
                    const blocks = item.target && item.target.blocks;
                    if (blocks && typeof blocks.getCachedCompileResult === 'function' && !blocks.getCachedCompileResult(item.topId)) {
                        const thread = new ThreadCtor(item.topId);
                        thread.target = item.target;
                        thread.blockContainer = blocks;
                        thread.tryCompile();
                        compiledCount++;
                    }
                } catch (_) {
                    // Ignore non-compilable floating scripts
                }
                const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
                if (elapsed >= 8) break;
            }
            if (idx < queue.length) {
                if (typeof requestIdleCallback === 'function') {
                    requestIdleCallback(step, {timeout: 120});
                } else {
                    setTimeout(step, 24);
                }
            } else if (compiledCount > 0) {
                const totalMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
                recordDiag('info', 'WASM-JIT', `Background pre-compiled ${compiledCount} hat scripts in ${totalMs}ms (idle slices)`);
            }
        };
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(step, {timeout: 120});
        } else {
            setTimeout(step, 24);
        }
    }, 350);
};

const outlinedLoopFactories = [];
const LOOP_FALLBACK_SENTINEL = Symbol('tr_loop_fallback');
const loopFallbackFactory = () => () => LOOP_FALLBACK_SENTINEL;

const stackHasControlFlowExit = (stack) => {
    if (!stack || !Array.isArray(stack.blocks)) return false;
    const blocks = stack.blocks;
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!b) continue;
        if (
            b.opcode === StackOpcode.CONTROL_STOP_SCRIPT ||
            b.opcode === StackOpcode.CONTROL_STOP_ALL ||
            b.opcode === StackOpcode.PROCEDURE_RETURN
        ) {
            return true;
        }
        const inp = b.inputs;
        if (!inp) continue;
        if (inp.do && stackHasControlFlowExit(inp.do)) return true;
        if (inp.whenTrue && stackHasControlFlowExit(inp.whenTrue)) return true;
        if (inp.whenFalse && stackHasControlFlowExit(inp.whenFalse)) return true;
    }
    return false;
};

/**
 * Attempts to outline a single pure-numeric warp loop (`CONTROL_REPEAT`,
 * `CONTROL_FOR`, or `CONTROL_WHILE`) inside an otherwise-JS procedure or hat
 * script into a standalone native WASM kernel.
 *
 * Returns a non-negative integer `loopId` for `runWasmLoop(thread, loopId)`,
 * or `-1` if ineligible.
 */
export const tryCompileLoopBlockToWasm = (loopBlock, irProcedures = null, label = 'loop') => {
    if (!fastLists.isWasmReady() || !loopBlock) return -1;
    const op = loopBlock.opcode;
    if (
        op !== StackOpcode.CONTROL_REPEAT &&
        op !== StackOpcode.CONTROL_FOR &&
        op !== StackOpcode.CONTROL_WHILE
    ) {
        return -1;
    }
    const inp = loopBlock.inputs;
    if (!inp || !inp.do || !Array.isArray(inp.do.blocks) || inp.do.blocks.length === 0) {
        return -1;
    }
    // Skip tiny constant-count repeat loops (< 8 iterations) where V8 inline beats WASM call overhead
    if (
        op === StackOpcode.CONTROL_REPEAT &&
        inp.times &&
        inp.times.opcode === InputOpcode.CONSTANT &&
        typeof inp.times.inputs.value === 'number' &&
        inp.times.inputs.value < 8
    ) {
        return -1;
    }
    // Reject loops that can return early from the enclosing JS script
    if (stackHasControlFlowExit(inp.do)) {
        return -1;
    }

    const syntheticScript = {
        isProcedure: true,
        yields: false,
        arguments: [],
        return: false,
        procedureCode: `[loop] ${label}`,
        procedureVariant: null,
        stack: {blocks: [loopBlock]}
    };
    const wasmWrapper = tryCompileProcedureToWasm(syntheticScript, irProcedures, null);
    if (!wasmWrapper) return -1;

    const threadFactory = wasmWrapper(loopFallbackFactory, false);
    const loopId = outlinedLoopFactories.length;
    outlinedLoopFactories.push(threadFactory);
    return loopId;
};

/**
 * Executes an outlined pure-numeric WASM loop for `thread`.
 * Returns `true` if WASM ran cleanly, or `false` if JS should run the fallback loop.
 */
export const runWasmLoop = (thread, loopId) => {
    let cache = thread._trLoopFns;
    if (!cache) {
        cache = [];
        thread._trLoopFns = cache;
    }
    let fn = cache[loopId];
    if (!fn) {
        const factory = outlinedLoopFactories[loopId];
        if (!factory) return false;
        fn = factory(thread);
        cache[loopId] = fn;
    }
    return fn() !== LOOP_FALLBACK_SENTINEL;
};

export default {
    tryCompileProcedureToWasm,
    tryCompileLoopBlockToWasm,
    runWasmLoop,
    scheduleIdlePrecompile
};
