//! TurboRust AOT Compiler CLI (`turborust-aot`)
//!
//! Compiles any Scratch 3.0 `.sb3` (or `project.json`) into a standalone native Rust/LLVM
//! binary with whole-program type inference (`f64` registers & `Vec<f64>` lists).
//!
//! Usage:
//!   turborust-aot <project.sb3|project.json> [-o out.rs] [--build] [--run] [--bench-ticks N]

mod analyze;
mod codegen;
mod json;
mod runtime_template;
mod sb3;

use std::path::PathBuf;
use std::process::Command;

fn main() {
    let builder = std::thread::Builder::new()
        .name("turborust-aot".to_string())
        .stack_size(64 * 1024 * 1024);
    let handle = builder
        .spawn(run_cli)
        .expect("Failed to spawn compiler thread");
    if let Err(e) = handle.join() {
        std::panic::resume_unwind(e);
    }
}

fn run_cli() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 || args[1] == "-h" || args[1] == "--help" {
        eprintln!(
            "Usage: turborust-aot <input.sb3|project.json> [-o out.rs] [--build] [--run] [--bench-ticks N] [--dump-ppm out.ppm]"
        );
        std::process::exit(1);
    }

    let input_path = PathBuf::from(&args[1]);
    let mut out_rs: Option<PathBuf> = None;
    let mut do_build = false;
    let mut do_run = false;
    let mut bench_ticks: u64 = 1;
    let mut opt_level: String = "2".to_string();
    let mut dump_ppm: Option<String> = None;
    let mut window_mode = false;

    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "-o" if i + 1 < args.len() => {
                out_rs = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--build" => {
                do_build = true;
                i += 1;
            }
            "--run" => {
                do_build = true;
                do_run = true;
                i += 1;
            }
            "--window" => {
                do_build = true;
                do_run = true;
                window_mode = true;
                i += 1;
            }
            "--bench-ticks" if i + 1 < args.len() => {
                bench_ticks = args[i + 1].parse().unwrap_or(1);
                i += 2;
            }
            "--opt" if i + 1 < args.len() => {
                opt_level = args[i + 1].clone();
                i += 2;
            }
            "--dump-ppm" if i + 1 < args.len() => {
                dump_ppm = Some(args[i + 1].clone());
                i += 2;
            }
            other => {
                eprintln!("Unknown argument: {other}");
                std::process::exit(1);
            }
        }
    }

    let proj = match sb3::load_project(&input_path) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Error loading project: {e}");
            std::process::exit(1);
        }
    };

    let analyzed = analyze::analyze_project(&proj);
    let r = &analyzed.report;
    println!("=== TurboRust AOT Analysis Report ===");
    println!(
        "Targets: {} | Blocks: {} | Procs: {} | GreenFlag Hats: {} | Broadcast Hats: {}",
        r.total_targets, r.total_blocks, r.total_procs, r.green_flag_hats, r.broadcast_hats
    );
    println!(
        "Type Inference: {} f64 vars / {} dyn vars | {} Vec<f64> lists / {} Vec<Value> lists | {} f64 params / {} dyn params",
        r.f64_vars, r.dyn_vars, r.f64_lists, r.dyn_lists, r.f64_params, r.dyn_params
    );
    if !r.unsupported_opcodes.is_empty() {
        let total_unsup: usize = r.unsupported_opcodes.values().sum();
        println!(
            "Unsupported opcodes ({} unique, {} blocks):",
            r.unsupported_opcodes.len(),
            total_unsup
        );
        let mut pairs: Vec<_> = r.unsupported_opcodes.iter().collect();
        pairs.sort_by(|a, b| b.1.cmp(a.1));
        for (op, cnt) in pairs.into_iter().take(12) {
            println!("  {op}: {cnt}");
        }
    }

    let rs_path = out_rs.unwrap_or_else(|| {
        let stem = input_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("project");
        PathBuf::from(format!("{stem}_aot.rs"))
    });
    let blob_path = rs_path.with_extension("bin");
    let blob_fname = blob_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("lists.bin")
        .to_string();

    let (rs_code, blob_bytes) = codegen::generate_rust(&proj, &analyzed, Some(&blob_fname));
    if !blob_bytes.is_empty() {
        if let Err(e) = std::fs::write(&blob_path, &blob_bytes) {
            eprintln!("Failed to write '{}': {e}", blob_path.display());
            std::process::exit(1);
        }
    }
    if let Err(e) = std::fs::write(&rs_path, &rs_code) {
        eprintln!("Failed to write '{}': {e}", rs_path.display());
        std::process::exit(1);
    }
    println!(
        "Generated native Rust source: {} ({} KB) + list blob ({} KB)",
        rs_path.display(),
        rs_code.len() / 1024,
        blob_bytes.len() / 1024
    );

    if do_build {
        let bin_path = rs_path.with_extension(if cfg!(windows) { "exe" } else { "out" });
        println!("Compiling with rustc -C opt-level={opt_level} -C codegen-units=16 ...");
        let t0 = std::time::Instant::now();
        let status = Command::new("rustc")
            .arg("--edition")
            .arg("2021")
            .arg("--crate-name")
            .arg("turborust_project")
            .arg("-C")
            .arg(format!("opt-level={opt_level}"))
            .arg("-C")
            .arg("codegen-units=16")
            .arg(&rs_path)
            .arg("-o")
            .arg(&bin_path)
            .status()
            .expect("Failed to invoke rustc");
        if !status.success() {
            eprintln!("rustc compilation failed!");
            std::process::exit(1);
        }
        println!(
            "Built native binary: {} in {:.2}s",
            bin_path.display(),
            t0.elapsed().as_secs_f64()
        );

        if do_run {
            let exec_path = if bin_path.is_relative() {
                PathBuf::from(".").join(&bin_path)
            } else {
                bin_path.clone()
            };
            let mut cmd = Command::new(&exec_path);
            if window_mode {
                cmd.arg("--window");
            } else {
                cmd.arg("--bench-ticks").arg(bench_ticks.to_string());
                if let Some(ref ppm) = dump_ppm {
                    cmd.arg("--dump-ppm").arg(ppm);
                }
            }
            let status = cmd.status().expect("Failed to execute native binary");
            if !status.success() {
                std::process::exit(status.code().unwrap_or(1));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile_and_run_json(json_src: &str) -> String {
        let proj = sb3::parse_project_json(json_src).expect("parse_project_json");
        let analyzed = analyze::analyze_project(&proj);
        let (rs_code, _blob) = codegen::generate_rust(&proj, &analyzed, None);

        let tmp_dir = std::env::temp_dir();
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let rs_path = tmp_dir.join(format!("turborust_aot_test_{stamp}.rs"));
        let bin_path = tmp_dir.join(format!(
            "turborust_aot_test_{stamp}{}",
            if cfg!(windows) { ".exe" } else { "" }
        ));
        std::fs::write(&rs_path, &rs_code).expect("write rs");

        let compile = Command::new("rustc")
            .arg("-C")
            .arg("opt-level=3")
            .arg(&rs_path)
            .arg("-o")
            .arg(&bin_path)
            .output()
            .expect("run rustc");
        assert!(
            compile.status.success(),
            "rustc failed:\n{}",
            String::from_utf8_lossy(&compile.stderr)
        );

        let run = Command::new(&bin_path)
            .arg("--bench-ticks")
            .arg("5")
            .arg("--print-vars")
            .output()
            .expect("run native bin");
        let _ = std::fs::remove_file(&rs_path);
        let _ = std::fs::remove_file(&bin_path);
        assert!(
            run.status.success(),
            "native binary failed:\n{}",
            String::from_utf8_lossy(&run.stderr)
        );
        String::from_utf8_lossy(&run.stdout).to_string()
    }

    #[test]
    fn aot_compiles_numeric_loops_lists_and_pen_to_native_f64() {
        let project_json = r#"{
          "targets": [
            {
              "isStage": true,
              "name": "Stage",
              "variables": { "v_sum": ["sum", 0], "v_i": ["i", 0] },
              "lists": { "l_nums": ["nums", []] },
              "blocks": {
                "hat": { "opcode": "event_whenflagclicked", "next": "pdown", "parent": null, "topLevel": true, "inputs": {}, "fields": {} },
                "pdown": { "opcode": "pen_penDown", "next": "rep", "parent": "hat", "inputs": {}, "fields": {} },
                "rep": {
                  "opcode": "control_repeat", "next": null, "parent": "pdown",
                  "inputs": { "TIMES": [1, [6, "100"]], "SUBSTACK": [2, "inc_i"] },
                  "fields": {}
                },
                "inc_i": {
                  "opcode": "data_changevariableby", "next": "add_l", "parent": "rep",
                  "inputs": { "VALUE": [1, [4, "1"]] },
                  "fields": { "VARIABLE": ["i", "v_i"] }
                },
                "add_l": {
                  "opcode": "data_addtolist", "next": "add_sum", "parent": "inc_i",
                  "inputs": { "ITEM": [3, [12, "i", "v_i"], [10, "0"]] },
                  "fields": { "LIST": ["nums", "l_nums"] }
                },
                "add_sum": {
                  "opcode": "data_changevariableby", "next": "move", "parent": "add_l",
                  "inputs": { "VALUE": [3, "item_b", [4, "0"]] },
                  "fields": { "VARIABLE": ["sum", "v_sum"] }
                },
                "item_b": {
                  "opcode": "data_itemoflist", "next": null, "parent": "add_sum",
                  "inputs": { "INDEX": [3, [12, "i", "v_i"], [7, "1"]] },
                  "fields": { "LIST": ["nums", "l_nums"] }
                },
                "move": {
                  "opcode": "motion_gotoxy", "next": null, "parent": "add_sum",
                  "inputs": { "X": [3, [12, "i", "v_i"], [4, "0"]], "Y": [1, [4, "50"]] },
                  "fields": {}
                }
              }
            }
          ]
        }"#;

        let proj = sb3::parse_project_json(project_json).unwrap();
        let analyzed = analyze::analyze_project(&proj);
        assert_eq!(analyzed.report.f64_vars, 2);
        assert_eq!(analyzed.report.f64_lists, 1);

        let stdout = compile_and_run_json(project_json);
        assert!(stdout.contains("VAR sum=5050"), "stdout:\n{stdout}");
        assert!(stdout.contains("VAR i=100"), "stdout:\n{stdout}");
        assert!(stdout.contains("PEN_LINES=101"), "stdout:\n{stdout}");
    }

    #[test]
    fn aot_preserves_exact_scratch_mixed_string_and_mod_semantics() {
        let project_json = r#"{
          "targets": [
            {
              "isStage": true,
              "name": "Stage",
              "variables": {
                "v_dim": ["dim", "Overworld"],
                "v_ok": ["ok", 0],
                "v_m": ["m", 0]
              },
              "lists": {},
              "blocks": {
                "hat": { "opcode": "event_whenflagclicked", "next": "if1", "parent": null, "topLevel": true, "inputs": {}, "fields": {} },
                "if1": {
                  "opcode": "control_if", "next": "set_m", "parent": "hat",
                  "inputs": { "CONDITION": [2, "eq1"], "SUBSTACK": [2, "set_ok"] },
                  "fields": {}
                },
                "eq1": {
                  "opcode": "operator_equals", "next": null, "parent": "if1",
                  "inputs": { "OPERAND1": [3, [12, "dim", "v_dim"], [10, ""]], "OPERAND2": [1, [10, "overworld"]] },
                  "fields": {}
                },
                "set_ok": {
                  "opcode": "data_setvariableto", "next": null, "parent": "if1",
                  "inputs": { "VALUE": [1, [4, "1"]] },
                  "fields": { "VARIABLE": ["ok", "v_ok"] }
                },
                "set_m": {
                  "opcode": "data_setvariableto", "next": null, "parent": "if1",
                  "inputs": { "VALUE": [3, "mod1", [4, "0"]] },
                  "fields": { "VARIABLE": ["m", "v_m"] }
                },
                "mod1": {
                  "opcode": "operator_mod", "next": null, "parent": "set_m",
                  "inputs": { "NUM1": [1, [4, "-3"]], "NUM2": [1, [4, "16"]] },
                  "fields": {}
                }
              }
            }
          ]
        }"#;

        let stdout = compile_and_run_json(project_json);
        assert!(stdout.contains("VAR ok=1"), "stdout:\n{stdout}");
        assert!(stdout.contains("VAR m=13"), "stdout:\n{stdout}");
    }

    #[test]
    fn aot_queues_async_broadcast_across_frames_without_stack_overflow() {
        let project_json = r#"{
          "targets": [
            {
              "isStage": true,
              "name": "Stage",
              "variables": { "v_frames": ["frames", 0] },
              "lists": {},
              "blocks": {
                "flag": { "opcode": "event_whenflagclicked", "next": "b0", "parent": null, "topLevel": true, "inputs": {}, "fields": {} },
                "b0": {
                  "opcode": "event_broadcast", "next": null, "parent": "flag",
                  "inputs": { "BROADCAST_INPUT": [1, [11, "tick", "tick_id"]] },
                  "fields": {}
                },
                "recv": {
                  "opcode": "event_whenbroadcastreceived", "next": "inc", "parent": null, "topLevel": true,
                  "inputs": {},
                  "fields": { "BROADCAST_OPTION": ["tick", "tick_id"] }
                },
                "inc": {
                  "opcode": "data_changevariableby", "next": "b1", "parent": "recv",
                  "inputs": { "VALUE": [1, [4, "1"]] },
                  "fields": { "VARIABLE": ["frames", "v_frames"] }
                },
                "b1": {
                  "opcode": "event_broadcast", "next": null, "parent": "inc",
                  "inputs": { "BROADCAST_INPUT": [1, [11, "tick", "tick_id"]] },
                  "fields": {}
                }
              }
            }
          ]
        }"#;

        let stdout = compile_and_run_json(project_json);
        assert!(stdout.contains("VAR frames=5"), "stdout:\n{stdout}");
    }
}

