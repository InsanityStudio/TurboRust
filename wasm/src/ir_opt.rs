use wasm_bindgen::prelude::*;

/// Scratch degree-trig rounding helper (exact parity with TurboWarp `jsgen.js`).
#[inline]
fn scratch_round_trig(v: f64) -> f64 {
    (v * 1e10).round() / 1e10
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
    const DEG_TO_RAD: f64 = std::f64::consts::PI / 180.0;
    const RAD_TO_DEG: f64 = 180.0 / std::f64::consts::PI;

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
        15 => scratch_round_trig((a * DEG_TO_RAD).sin()),
        16 => scratch_round_trig((a * DEG_TO_RAD).cos()),
        17 => {
            let m = ((a % 360.0) + 360.0) % 360.0;
            if m == 90.0 {
                f64::INFINITY
            } else if m == 270.0 {
                f64::NEG_INFINITY
            } else {
                scratch_round_trig((a * DEG_TO_RAD).tan())
            }
        }
        18 => a.asin() * RAD_TO_DEG,
        19 => a.acos() * RAD_TO_DEG,
        20 => a.atan() * RAD_TO_DEG,
        21 => a.ln(),
        22 => a.log10(),
        23 => a.exp(),
        24 => 10.0_f64.powf(a),
        _ => f64::NAN,
    }
}
