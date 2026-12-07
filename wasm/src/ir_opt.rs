use wasm_bindgen::prelude::*;

/// Scratch degree-trig rounding helper (exact parity with TurboWarp `jsgen.js`).
#[inline]
fn scratch_round_trig(v: f64) -> f64 {
    (v * 1e10 + 0.5).floor() / 1e10
}

const DEG_TO_RAD: f64 = std::f64::consts::PI / 180.0;
const RAD_TO_DEG: f64 = 180.0 / std::f64::consts::PI;

#[wasm_bindgen]
pub fn jit_sin(deg: f64) -> f64 {
    scratch_round_trig((deg * DEG_TO_RAD).sin())
}

#[wasm_bindgen]
pub fn jit_cos(deg: f64) -> f64 {
    scratch_round_trig((deg * DEG_TO_RAD).cos())
}

#[wasm_bindgen]
pub fn jit_tan(deg: f64) -> f64 {
    let m = ((deg % 360.0) + 360.0) % 360.0;
    if m == 90.0 {
        f64::INFINITY
    } else if m == 270.0 {
        f64::NEG_INFINITY
    } else {
        scratch_round_trig((deg * DEG_TO_RAD).tan())
    }
}

#[wasm_bindgen]
pub fn jit_asin(v: f64) -> f64 {
    v.asin() * RAD_TO_DEG
}

#[wasm_bindgen]
pub fn jit_acos(v: f64) -> f64 {
    v.acos() * RAD_TO_DEG
}

#[wasm_bindgen]
pub fn jit_atan(v: f64) -> f64 {
    v.atan() * RAD_TO_DEG
}

#[wasm_bindgen]
pub fn jit_ln(v: f64) -> f64 {
    v.ln()
}

#[wasm_bindgen]
pub fn jit_log10(v: f64) -> f64 {
    v.log10()
}

#[wasm_bindgen]
pub fn jit_exp(v: f64) -> f64 {
    v.exp()
}

#[wasm_bindgen]
pub fn jit_pow10(v: f64) -> f64 {
    10.0_f64.powf(v)
}

/// Evaluates a constant Scratch numeric/math operation in Rust WASM for compile-time
/// constant folding during `irgen` / `iroptimizer`.
///
/// Op IDs:
/// - 1: add, 2: sub, 3: mul, 4: div, 5: mod
/// - 10: abs, 11: floor, 12: ceil, 13: sqrt, 14: round
/// - 15: sin (deg), 16: cos (deg), 17: tan (deg)
/// - 18: asin (deg), 19: acos (deg), 20: atan (deg)
/// - 21: ln, 22: log10, 23: exp (e^x), 24: pow10 (10^x)
#[wasm_bindgen]
pub fn fold_numeric_op(op_id: u32, a: f64, b: f64) -> f64 {
    match op_id {
        1 => a + b,
        2 => a - b,
        3 => a * b,
        4 => a / b,
        5 => {
            if b == 0.0 {
                f64::NAN
            } else {
                let r = a % b;
                if (r < 0.0 && b > 0.0) || (r > 0.0 && b < 0.0) {
                    r + b
                } else {
                    r
                }
            }
        }
        10 => a.abs(),
        11 => a.floor(),
        12 => a.ceil(),
        13 => a.sqrt(),
        14 => {
            // JS Math.round(-0.5) === -0 (round half towards +inf)
            (a + 0.5).floor()
        }
        15 => jit_sin(a),
        16 => jit_cos(a),
        17 => jit_tan(a),
        18 => jit_asin(a),
        19 => jit_acos(a),
        20 => jit_atan(a),
        21 => jit_ln(a),
        22 => jit_log10(a),
        23 => jit_exp(a),
        24 => jit_pow10(a),
        _ => f64::NAN,
    }
}
