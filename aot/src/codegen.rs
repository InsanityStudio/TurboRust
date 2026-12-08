//! Scratch AST + Whole-Program Type Inference -> Native Rust/LLVM Code Generator.

use crate::analyze::{AnalyzedProject, HatKind, ListType, ProcInfo, VarType};
use crate::json::JsonValue;
use crate::runtime_template::RUNTIME_RS;
use crate::sb3::{Sb3Block, Sb3Input, Sb3Project, Sb3Target};
use std::collections::BTreeMap;
use std::fmt::Write as _;

type ArgMap = BTreeMap<String, (String, VarType)>;

pub fn generate_rust(
    proj: &Sb3Project,
    analyzed: &AnalyzedProject,
    blob_filename: Option<&str>,
) -> (String, Vec<u8>) {
    let mut g = Codegen {
        proj,
        analyzed,
        out: String::with_capacity(64 * 1024),
        blob: Vec::new(),
        blob_filename,
        indent: 0,
    };
    g.emit_program();
    (g.out, g.blob)
}

struct Codegen<'a> {
    proj: &'a Sb3Project,
    analyzed: &'a AnalyzedProject,
    out: String,
    blob: Vec<u8>,
    blob_filename: Option<&'a str>,
    indent: usize,
}

impl<'a> Codegen<'a> {
    fn line(&mut self, s: &str) {
        for _ in 0..self.indent {
            self.out.push_str("    ");
        }
        self.out.push_str(s);
        self.out.push('\n');
    }

    fn emit_program(&mut self) {
        self.out.push_str(
            "#![allow(unused_variables, unused_mut, unused_parens, dead_code, non_snake_case, unreachable_code, clippy::all)]\n",
        );
        self.out.push_str(RUNTIME_RS);
        self.out.push('\n');

        let use_blob = self.blob_filename.is_some()
            && self.analyzed.lists.values().any(|l| !l.init.is_empty());
        if let (true, Some(fname)) = (use_blob, self.blob_filename) {
            self.line(&format!("static LISTS_BLOB: &[u8] = include_bytes!({fname:?});\n"));
        }
        for (t_idx, t) in self.proj.targets.iter().enumerate() {
            let names: Vec<String> = t.costume_names.iter().map(|s| format!("{s:?}")).collect();
            self.line(&format!("static COSTUME_NAMES_T{t_idx}: &[&str] = &[{}];", names.join(", ")));
        }
        self.out.push('\n');

        // 1. ProjectState struct
        self.line("pub struct ProjectState {");
        self.indent += 1;
        self.line(&format!("pub targets: [TargetState; {}],", self.proj.targets.len().max(1)));
        self.line(&format!("pub active_hats: [bool; {}],", self.analyzed.hats.len().max(1)));
        self.line(&format!("pub hat_time_ns: [u64; {}],", self.analyzed.hats.len().max(1)));
        self.line(&format!("pub hat_calls: [u64; {}],", self.analyzed.hats.len().max(1)));
        self.line(&format!("pub active_procs: [bool; {}],", self.analyzed.procs.len().max(1)));
        self.line("pub pending_broadcasts: Vec<String>,");
        self.line("pub pen: PenBuffer,");
        self.line("pub rng: Rng,");
        self.line("pub start_time: std::time::Instant,");
        self.line("pub stopped: bool,");
        self.line("pub forever_limit: u64,");
        self.line("pub mouse_x: f64,");
        self.line("pub mouse_y: f64,");
        self.line("pub mouse_down: bool,");
        self.line("pub keys_down: [bool; 256],");
        for v in self.analyzed.vars.values() {
            let ty = match v.ty {
                VarType::F64 => "f64",
                VarType::Value => "Value",
            };
            self.line(&format!("pub {}: {}, // {}", v.field_name, ty, sanitize_comment(&v.scratch_name)));
        }
        for l in self.analyzed.lists.values() {
            let ty = match l.ty {
                ListType::F64 => "Vec<f64>",
                ListType::Value => "Vec<Value>",
            };
            self.line(&format!("pub {}: {}, // {}", l.field_name, ty, sanitize_comment(&l.scratch_name)));
        }
        self.indent -= 1;
        self.line("}\n");

        // 2. ProjectState::new()
        self.line("impl ProjectState {");
        self.indent += 1;
        self.line("pub fn new() -> Self {");
        self.indent += 1;
        if use_blob {
            self.line("let mut _blob = BlobReader::new(LISTS_BLOB);");
        }
        self.line("Self {");
        self.indent += 1;
        self.line("targets: [");
        self.indent += 1;
        if self.proj.targets.is_empty() {
            self.line("TargetState::new(0.0, 0.0, 90.0, 100.0, true, 0),");
        } else {
            for t in &self.proj.targets {
                self.line(&format!(
                    "TargetState::new({}, {}, {}, {}, {}, {}),",
                    fmt_f64(t.x), fmt_f64(t.y), fmt_f64(t.direction), fmt_f64(t.size), t.visible, t.current_costume
                ));
            }
        }
        self.indent -= 1;
        self.line("],");
        self.line(&format!("active_hats: [false; {}],", self.analyzed.hats.len().max(1)));
        self.line(&format!("hat_time_ns: [0; {}],", self.analyzed.hats.len().max(1)));
        self.line(&format!("hat_calls: [0; {}],", self.analyzed.hats.len().max(1)));
        self.line(&format!("active_procs: [false; {}],", self.analyzed.procs.len().max(1)));
        self.line("pending_broadcasts: Vec::new(),");
        self.line("pen: PenBuffer::new(),");
        self.line("rng: Rng::new(),");
        self.line("start_time: std::time::Instant::now(),");
        self.line("stopped: false,");
        self.line("forever_limit: 1,");
        self.line("mouse_x: 1.0,");
        self.line("mouse_y: 1.0,");
        self.line("mouse_down: false,");
        self.line("keys_down: [false; 256],");
        for v in self.analyzed.vars.values() {
            let init_expr = match v.ty {
                VarType::F64 => fmt_f64(json_to_f64(&v.init)),
                VarType::Value => json_to_value_expr(&v.init),
            };
            self.line(&format!("{}: {},", v.field_name, init_expr));
        }
        for l in self.analyzed.lists.values() {
            let init_expr = if l.init.is_empty() {
                "Vec::new()".to_string()
            } else if use_blob {
                self.blob.extend_from_slice(&(l.init.len() as u32).to_le_bytes());
                match l.ty {
                    ListType::F64 => {
                        for it in &l.init {
                            self.blob.extend_from_slice(&json_to_f64(it).to_le_bytes());
                        }
                        "_blob.read_f64_list()".to_string()
                    }
                    ListType::Value => {
                        for it in &l.init {
                            match it {
                                JsonValue::Num(n) => {
                                    self.blob.push(0);
                                    self.blob.extend_from_slice(&n.to_le_bytes());
                                }
                                JsonValue::Bool(b) => {
                                    self.blob.push(1);
                                    self.blob.push(if *b { 1 } else { 0 });
                                }
                                JsonValue::Str(s) => {
                                    self.blob.push(2);
                                    let bytes = s.as_bytes();
                                    self.blob.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                                    self.blob.extend_from_slice(bytes);
                                }
                                _ => {
                                    self.blob.push(0);
                                    self.blob.extend_from_slice(&0.0_f64.to_le_bytes());
                                }
                            }
                        }
                        "_blob.read_val_list()".to_string()
                    }
                }
            } else {
                let items: Vec<String> = l
                    .init
                    .iter()
                    .map(|it| match l.ty {
                        ListType::F64 => fmt_f64(json_to_f64(it)),
                        ListType::Value => json_to_value_expr(it),
                    })
                    .collect();
                format!("vec![{}]", items.join(", "))
            };
            self.line(&format!("{}: {},", l.field_name, init_expr));
        }
        self.indent -= 1;
        self.line("}");
        self.indent -= 1;
        self.line("}\n");

        // Pre-scan which hats contain a top-level `control_forever` (or tail `control_while`) loop
        // so we can split them into cooperative `_init` (runs once) + `_tick` (steps once per frame!).
        enum HatLoop<'a> {
            Forever { block_id: &'a str, body: Option<&'a str> },
            While { block_id: &'a str, body: Option<&'a str> },
        }
        let mut hat_loops: Vec<Option<HatLoop<'a>>> = Vec::with_capacity(self.analyzed.hats.len());
        for h in &self.analyzed.hats {
            let target = &self.proj.targets[h.target_idx];
            let mut cur = h.first_block.as_deref();
            let mut found: Option<HatLoop<'a>> = None;
            let mut guard = 0usize;
            while let Some(bid) = cur {
                guard += 1;
                if guard > 10_000 { break; }
                let Some(b) = target.blocks.get(bid) else { break; };
                if b.opcode == "control_forever" {
                    let body = match b.inputs.get("SUBSTACK") {
                        Some(Sb3Input::BlockRef(sub)) => Some(sub.as_str()),
                        _ => None,
                    };
                    found = Some(HatLoop::Forever { block_id: b.id.as_str(), body });
                    break;
                }
                if b.opcode == "control_while" && b.next.is_none() {
                    let body = match b.inputs.get("SUBSTACK") {
                        Some(Sb3Input::BlockRef(sub)) => Some(sub.as_str()),
                        _ => None,
                    };
                    found = Some(HatLoop::While { block_id: b.id.as_str(), body });
                    break;
                }
                cur = b.next.as_deref();
            }
            hat_loops.push(found);
        }

        // 3. Emit broadcast dispatchers (sync for broadcast-and-wait, queued per-frame for async broadcast)
        self.line("pub fn broadcast_async(&mut self, msg: &str) {");
        self.indent += 1;
        self.line("let lower = msg.to_lowercase();");
        self.line("if !self.pending_broadcasts.iter().any(|m| m == &lower) {");
        self.indent += 1;
        self.line("self.pending_broadcasts.push(lower);");
        self.indent -= 1;
        self.line("}");
        self.indent -= 1;
        self.line("}\n");

        self.line("pub fn broadcast_and_wait(&mut self, msg: &str) {");
        self.indent += 1;
        self.line("let _pending = std::mem::take(&mut self.pending_broadcasts);");
        self.line("for _m in _pending {");
        self.indent += 1;
        self.line("if !self.stopped { self.broadcast(&_m); }");
        self.indent -= 1;
        self.line("}");
        self.line("if !self.stopped { self.broadcast(msg); }");
        self.indent -= 1;
        self.line("}\n");

        self.line("pub fn broadcast(&mut self, msg: &str) {");
        self.indent += 1;
        self.line("match msg.to_lowercase().as_str() {");
        self.indent += 1;
        for (msg, hat_indices) in &self.analyzed.broadcasts {
            let mut calls = String::new();
            for &h_idx in hat_indices {
                let _ = write!(
                    calls,
                    "if !self.stopped {{ let _pt = std::time::Instant::now(); self.{}(); self.hat_time_ns[{h_idx}] += _pt.elapsed().as_nanos() as u64; self.hat_calls[{h_idx}] += 1; }} ",
                    self.analyzed.hats[h_idx].fn_name
                );
                if hat_loops[h_idx].is_some() {
                    let _ = write!(calls, "self.active_hats[{h_idx}] = true; ");
                }
            }
            self.line(&format!("{:?} => {{ {} }}", msg, calls));
        }
        self.line("_ => {}");
        self.indent -= 1;
        self.line("}");
        self.indent -= 1;
        self.line("}\n");

        self.line("pub fn print_profile(&self) {");
        self.indent += 1;
        let hat_labels: Vec<String> = self
            .analyzed
            .hats
            .iter()
            .map(|h| match &h.kind {
                HatKind::GreenFlag => format!("{:?}", format!("{} (flag)", h.fn_name)),
                HatKind::Broadcast(m) => format!("{:?}", format!("{} (bcast {m:?})", h.fn_name)),
                HatKind::KeyPressed(k) => format!("{:?}", format!("{} (key {k:?})", h.fn_name)),
            })
            .collect();
        self.line(&format!("const LABELS: &[&str] = &[{}];", hat_labels.join(", ")));
        self.line("let mut items: Vec<(usize, u64, u64)> = (0..LABELS.len()).map(|i| (i, self.hat_time_ns[i], self.hat_calls[i])).filter(|x| x.2 > 0).collect();");
        self.line("items.sort_by(|a, b| b.1.cmp(&a.1));");
        self.line("println!(\"=== Top Broadcast Hats by CPU Time ===\");");
        self.line("for (i, ns, calls) in items.into_iter().take(12) {");
        self.indent += 1;
        self.line("let ms = ns as f64 / 1_000_000.0;");
        self.line("println!(\"  {:>8.1} ms total | {:>6.2} ms/call ({:>4} calls) | {}\", ms, ms / calls as f64, calls, LABELS[i]);");
        self.indent -= 1;
        self.line("}");
        self.indent -= 1;
        self.line("}\n");

        self.line("pub fn is_key_pressed(&self, key: &str) -> bool {");
        self.indent += 1;
        self.line("if key.eq_ignore_ascii_case(\"any\") {");
        self.indent += 1;
        self.line("return self.keys_down.iter().any(|&b| b);");
        self.indent -= 1;
        self.line("}");
        self.line("if let Some(vk) = scratch_key_to_vk(key) {");
        self.indent += 1;
        self.line("self.keys_down[vk as usize]");
        self.indent -= 1;
        self.line("} else { false }");
        self.indent -= 1;
        self.line("}\n");

        self.line("pub fn trigger_key_hat(&mut self, key: &str) {");
        self.indent += 1;
        self.line("let k = key.to_ascii_lowercase();");
        self.line("match k.as_str() {");
        self.indent += 1;
        for (kname, hat_indices) in &self.analyzed.key_hats {
            if kname == "any" { continue; }
            let mut calls = String::new();
            for &h_idx in hat_indices {
                let _ = write!(calls, "if !self.stopped {{ self.{}(); }} ", self.analyzed.hats[h_idx].fn_name);
                if hat_loops[h_idx].is_some() {
                    let _ = write!(calls, "self.active_hats[{h_idx}] = true; ");
                }
            }
            self.line(&format!("{:?} => {{ {} }}", kname, calls));
        }
        self.line("_ => {}");
        self.indent -= 1;
        self.line("}");
        if let Some(any_hats) = self.analyzed.key_hats.get("any") {
            for &h_idx in any_hats {
                self.line(&format!("if !self.stopped {{ self.{}(); }}", self.analyzed.hats[h_idx].fn_name));
                if hat_loops[h_idx].is_some() {
                    self.line(&format!("self.active_hats[{h_idx}] = true;"));
                }
            }
        }
        self.indent -= 1;
        self.line("}\n");

        // 4. Pre-scan 0-arg non-warp procedures with a top-level `control_forever` loop
        //    so main-loop procedures like Minecraft's proc_7 step cooperatively once per frame!
        let mut proc_forever: Vec<Option<(&'a str, Option<&'a str>)>> =
            Vec::with_capacity(self.analyzed.procs.len());
        for p in &self.analyzed.procs {
            let mut found = None;
            if !p.warp && p.arg_names.is_empty() {
                let target = &self.proj.targets[p.target_idx];
                let mut cur = p.body_first_block.as_deref();
                let mut guard = 0usize;
                while let Some(bid) = cur {
                    guard += 1;
                    if guard > 10_000 { break; }
                    let Some(b) = target.blocks.get(bid) else { break; };
                    if b.opcode == "control_forever" {
                        let body = match b.inputs.get("SUBSTACK") {
                            Some(Sb3Input::BlockRef(sub)) => Some(sub.as_str()),
                            _ => None,
                        };
                        found = Some((b.id.as_str(), body));
                        break;
                    }
                    cur = b.next.as_deref();
                }
            }
            proc_forever.push(found);
        }

        for (p_idx, p) in self.analyzed.procs.iter().enumerate() {
            self.emit_proc(p_idx, p, proc_forever[p_idx]);
        }

        // 5. Emit every hat script (_init + optional _tick for cooperative forever/while loops)
        for (h_idx, h) in self.analyzed.hats.iter().enumerate() {
            let empty_args = BTreeMap::new();
            let stop_at = match &hat_loops[h_idx] {
                Some(HatLoop::Forever { block_id, .. }) | Some(HatLoop::While { block_id, .. }) => Some(*block_id),
                None => None,
            };
            self.line(&format!("pub fn {}(&mut self) {{", h.fn_name));
            self.indent += 1;
            self.emit_chain_until(
                h.target_idx,
                h.first_block.as_deref(),
                stop_at,
                &empty_args,
            );
            self.indent -= 1;
            self.line("}\n");

            match &hat_loops[h_idx] {
                Some(HatLoop::Forever { body, .. }) => {
                    self.line(&format!("pub fn {}_tick(&mut self) {{", h.fn_name));
                    self.indent += 1;
                    if let Some(body_id) = *body {
                        self.emit_chain(h.target_idx, Some(body_id), &empty_args);
                    }
                    self.indent -= 1;
                    self.line("}\n");
                }
                Some(HatLoop::While { block_id, body }) => {
                    let target = &self.proj.targets[h.target_idx];
                    let cond = target
                        .blocks
                        .get(*block_id)
                        .map(|b| {
                            self.emit_bool(
                                h.target_idx,
                                target,
                                b.inputs.get("CONDITION").unwrap_or(&Sb3Input::Empty),
                                &empty_args,
                            )
                        })
                        .unwrap_or_else(|| "false".to_string());
                    self.line(&format!("pub fn {}_tick(&mut self) {{", h.fn_name));
                    self.indent += 1;
                    self.line(&format!("if {cond} {{"));
                    self.indent += 1;
                    if let Some(body_id) = *body {
                        self.emit_chain(h.target_idx, Some(body_id), &empty_args);
                    }
                    self.indent -= 1;
                    self.line("} else {");
                    self.indent += 1;
                    self.line(&format!("self.active_hats[{h_idx}] = false;"));
                    self.indent -= 1;
                    self.line("}");
                    self.indent -= 1;
                    self.line("}\n");
                }
                None => {}
            }
        }

        // 6. Entry point: run_green_flag() + cooperative step_frame()
        self.line("pub fn run_green_flag(&mut self) {");
        self.indent += 1;
        for (h_idx, h) in self.analyzed.hats.iter().enumerate() {
            if matches!(h.kind, HatKind::GreenFlag) {
                self.line(&format!("if !self.stopped {{ self.{}(); }}", h.fn_name));
                if hat_loops[h_idx].is_some() {
                    self.line(&format!("self.active_hats[{h_idx}] = true;"));
                }
            }
        }
        self.indent -= 1;
        self.line("}\n");

        self.line("pub fn step_frame(&mut self) {");
        self.indent += 1;
        self.line("let _pending = std::mem::take(&mut self.pending_broadcasts);");
        self.line("for _msg in _pending {");
        self.indent += 1;
        self.line("if !self.stopped { self.broadcast(&_msg); }");
        self.indent -= 1;
        self.line("}");
        for (h_idx, h) in self.analyzed.hats.iter().enumerate() {
            if hat_loops[h_idx].is_some() {
                self.line(&format!(
                    "if !self.stopped && self.active_hats[{h_idx}] {{ self.{}_tick(); }}",
                    h.fn_name
                ));
            }
        }
        for (p_idx, p) in self.analyzed.procs.iter().enumerate() {
            if proc_forever[p_idx].is_some() {
                self.line(&format!(
                    "if !self.stopped && self.active_procs[{p_idx}] {{ self.{}_tick(); }}",
                    p.fn_name
                ));
            }
        }
        self.indent -= 1;
        self.line("}\n");

        // 7. Variable printer for verification / tests
        self.line("pub fn print_vars(&self) {");
        self.indent += 1;
        for v in self.analyzed.vars.values() {
            match v.ty {
                VarType::F64 => {
                    self.line(&format!(
                        "println!(\"VAR {}={{}}\", self.{});",
                        escape_fmt(&v.scratch_name),
                        v.field_name
                    ));
                }
                VarType::Value => {
                    self.line(&format!(
                        "println!(\"VAR {}={{}}\", self.{}.to_str());",
                        escape_fmt(&v.scratch_name),
                        v.field_name
                    ));
                }
            }
        }
        self.line("println!(\"PEN_LINES={}\", self.pen.total_lines_ever);");
        self.indent -= 1;
        self.line("}");

        self.indent -= 1;
        self.line("}\n");

        // 8. Native CLI main() (64 MB stack + boxed ProjectState for Windows compatibility)
        self.out.push_str(
            r#"fn main() {
    let handle = std::thread::Builder::new()
        .name("turborust-runtime".to_string())
        .stack_size(64 * 1024 * 1024)
        .spawn(run_main)
        .expect("Failed to spawn runtime thread");
    if let Err(e) = handle.join() {
        std::panic::resume_unwind(e);
    }
}

fn run_main() {
    let args: Vec<String> = std::env::args().collect();
    let mut bench_ticks: u64 = 1;
    let mut print_vars = false;
    let mut verbose_ticks = false;
    let mut window_mode = false;
    let mut dump_ppm: Option<String> = None;
    let mut click_xy: Option<(f64, f64)> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--bench-ticks" if i + 1 < args.len() => {
                bench_ticks = args[i + 1].parse().unwrap_or(1);
                i += 2;
            }
            "--dump-ppm" if i + 1 < args.len() => {
                dump_ppm = Some(args[i + 1].clone());
                i += 2;
            }
            "--click" if i + 1 < args.len() => {
                if let Some((xs, ys)) = args[i + 1].split_once(',') {
                    if let (Ok(x), Ok(y)) = (xs.parse::<f64>(), ys.parse::<f64>()) {
                        click_xy = Some((x, y));
                    }
                }
                i += 2;
            }
            "--print-vars" => {
                print_vars = true;
                i += 1;
            }
            "--verbose-ticks" => {
                verbose_ticks = true;
                i += 1;
            }
            "--window" => {
                window_mode = true;
                i += 1;
            }
            _ => i += 1,
        }
    }

    let t_load = std::time::Instant::now();
    let mut state = Box::new(ProjectState::new());
    let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;
    state.forever_limit = if window_mode { 1 } else { bench_ticks };
    let t_init = std::time::Instant::now();
    state.run_green_flag();
    let init_ms = t_init.elapsed().as_secs_f64() * 1000.0;

    if window_mode {
        #[cfg(windows)]
        {
            let Some(mut win) = win32_window::Win32Window::create("TurboRust Native", 960, 720) else {
                eprintln!("Failed to create native Win32 window.");
                return;
            };
            let mut fb = vec![0x00FF_FFFFu32; 480 * 360];
            let mut pressed_vks: Vec<u8> = Vec::with_capacity(16);
            let mut last_lines: u64 = u64::MAX;
            let mut last_title_update = std::time::Instant::now();
            let mut title_frames: u64 = 0;
            let mut accum_logic_ms: f64 = 0.0;
            let mut accum_raster_ms: f64 = 0.0;

            while win.poll_events(
                &mut state.mouse_x,
                &mut state.mouse_y,
                &mut state.mouse_down,
                &mut state.keys_down,
                &mut pressed_vks,
            ) {
                for vk in pressed_vks.drain(..) {
                    let k = vk_to_scratch_key(vk);
                    if !k.is_empty() {
                        state.trigger_key_hat(k);
                    }
                }
                let t_step = std::time::Instant::now();
                if !state.stopped {
                    state.step_frame();
                }
                let logic_ms = t_step.elapsed().as_secs_f64() * 1000.0;

                let t_rast = std::time::Instant::now();
                if state.pen.total_lines_ever != last_lines {
                    state.pen.rasterize_bgra(&mut fb);
                    last_lines = state.pen.total_lines_ever;
                }
                win.present(&fb);
                let raster_ms = t_rast.elapsed().as_secs_f64() * 1000.0;

                title_frames += 1;
                accum_logic_ms += logic_ms;
                accum_raster_ms += raster_ms;

                let elapsed_title = last_title_update.elapsed().as_secs_f64();
                if elapsed_title >= 0.25 {
                    let fps = title_frames as f64 / elapsed_title;
                    let avg_logic = accum_logic_ms / title_frames as f64;
                    let avg_raster = accum_raster_ms / title_frames as f64;
                    let title = format!(
                        "TurboRust Native | {:.1} FPS | logic {:.1} ms + raster {:.1} ms | pen {}",
                        fps, avg_logic, avg_raster, state.pen.lines.len()
                    );
                    win.set_title(&title);
                    last_title_update = std::time::Instant::now();
                    title_frames = 0;
                    accum_logic_ms = 0.0;
                    accum_raster_ms = 0.0;
                }

                if logic_ms + raster_ms < 2.0 {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            }
            state.print_profile();
            return;
        }
        #[cfg(not(windows))]
        {
            eprintln!("--window is currently implemented for Windows (Win32). Use --bench-ticks / --dump-ppm on this OS.");
            return;
        }
    }

    let t0 = std::time::Instant::now();
    for tick in 0..bench_ticks {
        if state.stopped { break; }
        if let Some((cx, cy)) = click_xy {
            if tick == 2 || tick == 3 {
                state.mouse_x = cx;
                state.mouse_y = cy;
                state.mouse_down = true;
            } else if tick == 4 {
                state.mouse_down = false;
            }
        }
        let lines_before = state.pen.total_lines_ever;
        let tt = std::time::Instant::now();
        state.step_frame();
        if verbose_ticks {
            let dt = tt.elapsed().as_secs_f64() * 1000.0;
            let dl = state.pen.total_lines_ever - lines_before;
            println!("  tick {:>3}: {:>8.3} ms  (+{} pen_lines)", tick + 1, dt, dl);
        }
    }
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let avg_ms = elapsed_ms / (bench_ticks.max(1) as f64);
    let fps = if avg_ms > 0.0 { 1000.0 / avg_ms } else { 0.0 };

    if print_vars {
        state.print_vars();
    }
    let mut ppm_ms = 0.0;
    if let Some(ref p) = dump_ppm {
        let tp = std::time::Instant::now();
        if let Err(e) = state.pen.write_ppm(p) {
            eprintln!("Failed to write PPM '{p}': {e}");
        }
        ppm_ms = tp.elapsed().as_secs_f64() * 1000.0;
    }
    println!(
        "TURBORUST_AOT_BENCH load_ms={:.3} init_ms={:.3} ticks={} total_ms={:.3} avg_ms={:.3} fps={:.1} pen_lines={} ppm_ms={:.3}",
        load_ms, init_ms, bench_ticks, elapsed_ms, avg_ms, fps, state.pen.total_lines_ever, ppm_ms
    );
}
"#,
        );
    }

    fn emit_proc(&mut self, p_idx: usize, p: &'a ProcInfo, forever_split: Option<(&'a str, Option<&'a str>)>) {
        let mut params = Vec::with_capacity(p.arg_names.len());
        let mut arg_map: ArgMap = BTreeMap::new();
        for (i, name) in p.arg_names.iter().enumerate() {
            let pname = format!("p_{i}");
            let ty = p.arg_types.get(i).copied().unwrap_or(VarType::Value);
            match ty {
                VarType::F64 => params.push(format!("{pname}: f64")),
                VarType::Value => params.push(format!("{pname}: Value")),
            }
            arg_map.insert(name.clone(), (pname, ty));
        }
        let sig = if params.is_empty() {
            format!("pub fn {}(&mut self) {{ // {}", p.fn_name, sanitize_comment(&p.proccode))
        } else {
            format!(
                "pub fn {}(&mut self, {}) {{ // {}",
                p.fn_name,
                params.join(", "),
                sanitize_comment(&p.proccode)
            )
        };
        self.line(&sig);
        self.indent += 1;
        if let Some((stop_id, body_id)) = forever_split {
            self.emit_chain_until(p.target_idx, p.body_first_block.as_deref(), Some(stop_id), &arg_map);
            self.line(&format!("self.active_procs[{p_idx}] = true;"));
            self.indent -= 1;
            self.line("}\n");

            self.line(&format!("pub fn {}_tick(&mut self) {{ // {} (forever)", p.fn_name, sanitize_comment(&p.proccode)));
            self.indent += 1;
            if let Some(bid) = body_id {
                self.emit_chain(p.target_idx, Some(bid), &arg_map);
            }
            self.indent -= 1;
            self.line("}\n");
        } else {
            self.emit_chain(p.target_idx, p.body_first_block.as_deref(), &arg_map);
            self.indent -= 1;
            self.line("}\n");
        }
    }

    fn emit_chain(
        &mut self,
        t_idx: usize,
        cur: Option<&'a str>,
        arg_map: &ArgMap,
    ) {
        self.emit_chain_until(t_idx, cur, None, arg_map);
    }

    fn emit_chain_until(
        &mut self,
        t_idx: usize,
        mut cur: Option<&'a str>,
        stop_at: Option<&str>,
        arg_map: &ArgMap,
    ) {
        let target = &self.proj.targets[t_idx];
        let mut visited = 0usize;
        while let Some(bid) = cur {
            if stop_at == Some(bid) {
                break;
            }
            visited += 1;
            if visited > 100_000 {
                break;
            }
            let Some(block) = target.blocks.get(bid) else {
                break;
            };
            self.emit_stmt(t_idx, target, block, arg_map);
            cur = block.next.as_deref();
        }
    }

    fn emit_stmt(
        &mut self,
        t_idx: usize,
        target: &'a Sb3Target,
        block: &'a Sb3Block,
        arg_map: &ArgMap,
    ) {
        match block.opcode.as_str() {
            "data_setvariableto" => {
                if let Some(fld) = block.fields.get("VARIABLE") {
                    if let Some(v) =
                        self.analyzed.resolve_var(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        let inp = block.inputs.get("VALUE").unwrap_or(&Sb3Input::Empty);
                        match v.ty {
                            VarType::F64 => {
                                let expr = self.emit_num(t_idx, target, inp, arg_map);
                                self.line(&format!("self.{} = {};", v.field_name, expr));
                            }
                            VarType::Value => {
                                let expr = self.emit_val(t_idx, target, inp, arg_map);
                                self.line(&format!("self.{} = {};", v.field_name, expr));
                            }
                        }
                    }
                }
            }
            "data_changevariableby" => {
                if let Some(fld) = block.fields.get("VARIABLE") {
                    if let Some(v) =
                        self.analyzed.resolve_var(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        let inp = block.inputs.get("VALUE").unwrap_or(&Sb3Input::Empty);
                        let delta = self.emit_num(t_idx, target, inp, arg_map);
                        match v.ty {
                            VarType::F64 => {
                                self.line(&format!("self.{} += {};", v.field_name, delta));
                            }
                            VarType::Value => {
                                self.line(&format!(
                                    "self.{} = Value::Num(self.{}.to_num() + {});",
                                    v.field_name, v.field_name, delta
                                ));
                            }
                        }
                    }
                }
            }
            "data_addtolist" => {
                if let Some(fld) = block.fields.get("LIST") {
                    if let Some(l) =
                        self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        let inp = block.inputs.get("ITEM").unwrap_or(&Sb3Input::Empty);
                        match l.ty {
                            ListType::F64 => {
                                let e = self.emit_num(t_idx, target, inp, arg_map);
                                self.line(&format!("{{ let _v = {e}; self.{}.push(_v); }}", l.field_name));
                            }
                            ListType::Value => {
                                let e = self.emit_val(t_idx, target, inp, arg_map);
                                self.line(&format!("{{ let _v = {e}; self.{}.push(_v); }}", l.field_name));
                            }
                        }
                    }
                }
            }
            "data_deletealloflist" => {
                if let Some(fld) = block.fields.get("LIST") {
                    if let Some(l) =
                        self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        self.line(&format!("self.{}.clear();", l.field_name));
                    }
                }
            }
            "data_deleteoflist" => {
                if let Some(fld) = block.fields.get("LIST") {
                    if let Some(l) =
                        self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        let inp = block.inputs.get("INDEX").unwrap_or(&Sb3Input::Empty);
                        if matches!(inp, Sb3Input::StringLit(s) if s == "all") {
                            self.line(&format!("self.{}.clear();", l.field_name));
                        } else if matches!(inp, Sb3Input::StringLit(s) if s == "last") {
                            self.line(&format!("self.{}.pop();", l.field_name));
                        } else {
                            let idx = self.emit_num(t_idx, target, inp, arg_map);
                            let helper = match l.ty {
                                ListType::F64 => "list_f64_delete",
                                ListType::Value => "list_val_delete",
                            };
                            self.line(&format!("{{ let _i = {idx}; {helper}(&mut self.{}, _i); }}", l.field_name));
                        }
                    }
                }
            }
            "data_insertatlist" => {
                if let Some(fld) = block.fields.get("LIST") {
                    if let Some(l) =
                        self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        let idx = self.emit_num(
                            t_idx,
                            target,
                            block.inputs.get("INDEX").unwrap_or(&Sb3Input::Empty),
                            arg_map,
                        );
                        let item_inp = block.inputs.get("ITEM").unwrap_or(&Sb3Input::Empty);
                        match l.ty {
                            ListType::F64 => {
                                let it = self.emit_num(t_idx, target, item_inp, arg_map);
                                self.line(&format!(
                                    "{{ let _i = {idx}; let _v = {it}; list_f64_insert(&mut self.{}, _i, _v); }}",
                                    l.field_name
                                ));
                            }
                            ListType::Value => {
                                let it = self.emit_val(t_idx, target, item_inp, arg_map);
                                self.line(&format!(
                                    "{{ let _i = {idx}; let _v = {it}; list_val_insert(&mut self.{}, _i, _v); }}",
                                    l.field_name
                                ));
                            }
                        }
                    }
                }
            }
            "data_replaceitemoflist" => {
                if let Some(fld) = block.fields.get("LIST") {
                    if let Some(l) =
                        self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value)
                    {
                        let idx = self.emit_num(
                            t_idx,
                            target,
                            block.inputs.get("INDEX").unwrap_or(&Sb3Input::Empty),
                            arg_map,
                        );
                        let item_inp = block.inputs.get("ITEM").unwrap_or(&Sb3Input::Empty);
                        match l.ty {
                            ListType::F64 => {
                                let it = self.emit_num(t_idx, target, item_inp, arg_map);
                                self.line(&format!(
                                    "{{ let _i = {idx}; let _v = {it}; list_f64_replace(&mut self.{}, _i, _v); }}",
                                    l.field_name
                                ));
                            }
                            ListType::Value => {
                                let it = self.emit_val(t_idx, target, item_inp, arg_map);
                                self.line(&format!(
                                    "{{ let _i = {idx}; let _v = {it}; list_val_replace(&mut self.{}, _i, _v); }}",
                                    l.field_name
                                ));
                            }
                        }
                    }
                }
            }
            "control_repeat" => {
                let times = self.emit_num(
                    t_idx,
                    target,
                    block.inputs.get("TIMES").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                self.line(&format!("for _ in 0..(({times}).round().max(0.0) as usize) {{"));
                self.indent += 1;
                if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                    self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("}");
            }
            "control_forever" => {
                let bid_label = &block.id;
                self.line("{ let mut _fg: u64 = 0; let _ft = std::time::Instant::now(); while !self.stopped {");
                self.indent += 1;
                self.line(&format!("_fg += 1; if (_fg & 65535) == 0 && _ft.elapsed().as_secs() >= 2 {{ eprintln!(\"[AOT] Loop guard broke forever {} after {{}} iters (pen_lines={{}})\", _fg, self.pen.total_lines_ever); break; }}", escape_fmt(bid_label)));
                if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                    self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("} }");
            }
            "control_repeat_until" => {
                let cond = self.emit_bool(
                    t_idx,
                    target,
                    block.inputs.get("CONDITION").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                let bid_label = &block.id;
                self.line(&format!("{{ let mut _wg: u64 = 0; let _wt = std::time::Instant::now(); while !({cond}) && !self.stopped {{"));
                self.indent += 1;
                self.line(&format!("_wg += 1; if (_wg & 65535) == 0 && _wt.elapsed().as_secs() >= 2 {{ eprintln!(\"[AOT] Loop guard broke repeat_until {} after {{}} iters (pen_lines={{}})\", _wg, self.pen.total_lines_ever); break; }}", escape_fmt(bid_label)));
                if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                    self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("} }");
            }
            "control_while" => {
                let cond = self.emit_bool(
                    t_idx,
                    target,
                    block.inputs.get("CONDITION").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                let bid_label = &block.id;
                self.line(&format!("{{ let mut _wg: u64 = 0; let _wt = std::time::Instant::now(); while ({cond}) && !self.stopped {{"));
                self.indent += 1;
                self.line(&format!("_wg += 1; if (_wg & 65535) == 0 && _wt.elapsed().as_secs() >= 2 {{ eprintln!(\"[AOT] Loop guard broke while {} after {{}} iters (pen_lines={{}})\", _wg, self.pen.total_lines_ever); break; }}", escape_fmt(bid_label)));
                if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                    self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("} }");
            }
            "control_if" => {
                let cond = self.emit_bool(
                    t_idx,
                    target,
                    block.inputs.get("CONDITION").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                self.line(&format!("if {cond} {{"));
                self.indent += 1;
                if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                    self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("}");
            }
            "control_if_else" => {
                let cond = self.emit_bool(
                    t_idx,
                    target,
                    block.inputs.get("CONDITION").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                self.line(&format!("if {cond} {{"));
                self.indent += 1;
                if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                    self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("} else {");
                self.indent += 1;
                if let Some(Sb3Input::BlockRef(sub2)) = block.inputs.get("SUBSTACK2") {
                    self.emit_chain(t_idx, Some(sub2.as_str()), arg_map);
                }
                self.indent -= 1;
                self.line("}");
            }
            "control_stop" => {
                let opt = block
                    .fields
                    .get("STOP_OPTION")
                    .map(|f| f.value.as_str())
                    .unwrap_or("this script");
                match opt {
                    "all" => self.line("self.stopped = true; return;"),
                    "this script" => self.line("return;"),
                    _ => {}
                }
            }
            "procedures_call" => {
                if let Some(mut_info) = &block.mutation {
                    if let Some(&p_idx) = self
                        .analyzed
                        .proc_by_code
                        .get(&(t_idx, mut_info.proccode.clone()))
                    {
                        let p = &self.analyzed.procs[p_idx];
                        let mut args = Vec::with_capacity(p.arg_ids.len());
                        for (ai, aid) in p.arg_ids.iter().enumerate() {
                            let inp = block.inputs.get(aid).unwrap_or(&Sb3Input::Empty);
                            let ty = p.arg_types.get(ai).copied().unwrap_or(VarType::Value);
                            match ty {
                                VarType::F64 => args.push(self.emit_num(t_idx, target, inp, arg_map)),
                                VarType::Value => args.push(self.emit_val(t_idx, target, inp, arg_map)),
                            }
                        }
                        self.line(&format!("self.{}({});", p.fn_name, args.join(", ")));
                    }
                }
            }
            "event_broadcast" => {
                let msg = self.emit_str(
                    t_idx,
                    target,
                    block.inputs.get("BROADCAST_INPUT").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                self.line(&format!("self.broadcast_async(&({msg}));"));
            }
            "event_broadcastandwait" => {
                let msg = self.emit_str(
                    t_idx,
                    target,
                    block.inputs.get("BROADCAST_INPUT").unwrap_or(&Sb3Input::Empty),
                    arg_map,
                );
                self.line(&format!("self.broadcast_and_wait(&({msg}));"));
            }
            "motion_gotoxy" => {
                let x = self.emit_num(t_idx, target, block.inputs.get("X").unwrap_or(&Sb3Input::Empty), arg_map);
                let y = self.emit_num(t_idx, target, block.inputs.get("Y").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].set_xy({x}, {y}, &mut self.pen);"));
            }
            "motion_setx" => {
                let x = self.emit_num(t_idx, target, block.inputs.get("X").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!(
                    "let _y = self.targets[{t_idx}].y; self.targets[{t_idx}].set_xy({x}, _y, &mut self.pen);"
                ));
            }
            "motion_sety" => {
                let y = self.emit_num(t_idx, target, block.inputs.get("Y").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!(
                    "let _x = self.targets[{t_idx}].x; self.targets[{t_idx}].set_xy(_x, {y}, &mut self.pen);"
                ));
            }
            "motion_changexby" => {
                let dx = self.emit_num(t_idx, target, block.inputs.get("DX").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!(
                    "let (_x, _y) = (self.targets[{t_idx}].x, self.targets[{t_idx}].y); self.targets[{t_idx}].set_xy(_x + ({dx}), _y, &mut self.pen);"
                ));
            }
            "motion_changeyby" => {
                let dy = self.emit_num(t_idx, target, block.inputs.get("DY").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!(
                    "let (_x, _y) = (self.targets[{t_idx}].x, self.targets[{t_idx}].y); self.targets[{t_idx}].set_xy(_x, _y + ({dy}), &mut self.pen);"
                ));
            }
            "motion_pointindirection" => {
                let d = self.emit_num(t_idx, target, block.inputs.get("DIRECTION").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].direction = {d};"));
            }
            "motion_turnright" => {
                let d = self.emit_num(t_idx, target, block.inputs.get("DEGREES").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].direction += {d};"));
            }
            "motion_turnleft" => {
                let d = self.emit_num(t_idx, target, block.inputs.get("DEGREES").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].direction -= {d};"));
            }
            "motion_movesteps" => {
                let steps = self.emit_num(t_idx, target, block.inputs.get("STEPS").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!(
                    "{{ let _s = {steps}; let _rad = (90.0 - self.targets[{t_idx}].direction).to_radians(); let (_x, _y) = (self.targets[{t_idx}].x, self.targets[{t_idx}].y); self.targets[{t_idx}].set_xy(_x + _s * _rad.cos(), _y + _s * _rad.sin(), &mut self.pen); }}"
                ));
            }
            "pen_clear" => self.line("self.pen.clear();"),
            "pen_penDown" => {
                self.line(&format!("self.targets[{t_idx}].pen_down = true;"));
                self.line(&format!(
                    "let (_x, _y) = (self.targets[{t_idx}].x, self.targets[{t_idx}].y); self.targets[{t_idx}].set_xy(_x, _y, &mut self.pen);"
                ));
            }
            "pen_penUp" => self.line(&format!("self.targets[{t_idx}].pen_down = false;")),
            "pen_setPenColorToColor" => {
                let col = self.emit_num(t_idx, target, block.inputs.get("COLOR").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].set_pen_color_num({col});"));
            }
            "pen_setPenColorParamTo" => {
                let p = self.emit_str(t_idx, target, block.inputs.get("COLOR_PARAM").unwrap_or(&Sb3Input::Empty), arg_map);
                let v = self.emit_num(t_idx, target, block.inputs.get("VALUE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("{{ let _p = {p}; let _v = {v}; self.targets[{t_idx}].set_pen_param(&_p, _v); }}"));
            }
            "pen_changePenColorParamBy" => {
                let p = self.emit_str(t_idx, target, block.inputs.get("COLOR_PARAM").unwrap_or(&Sb3Input::Empty), arg_map);
                let v = self.emit_num(t_idx, target, block.inputs.get("VALUE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("{{ let _p = {p}; let _v = {v}; self.targets[{t_idx}].change_pen_param(&_p, _v); }}"));
            }
            "pen_setPenHueToNumber" => {
                let v = self.emit_num(t_idx, target, block.inputs.get("HUE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("{{ let _v = {v}; self.targets[{t_idx}].set_pen_param(\"color\", _v * 0.5); }}"));
            }
            "pen_changePenHueBy" => {
                let v = self.emit_num(t_idx, target, block.inputs.get("HUE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("{{ let _v = {v}; self.targets[{t_idx}].change_pen_param(\"color\", _v * 0.5); }}"));
            }
            "pen_setPenSizeTo" => {
                let sz = self.emit_num(t_idx, target, block.inputs.get("SIZE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].pen_size = ({sz}).clamp(1.0, 1200.0);"));
            }
            "pen_changePenSizeBy" => {
                let dz = self.emit_num(t_idx, target, block.inputs.get("SIZE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!(
                    "self.targets[{t_idx}].pen_size = (self.targets[{t_idx}].pen_size + ({dz})).clamp(1.0, 1200.0);"
                ));
            }
            "control_for_each" => {
                let count = self.emit_num(t_idx, target, block.inputs.get("VALUE").unwrap_or(&Sb3Input::Empty), arg_map);
                if let Some(fld) = block.fields.get("VARIABLE") {
                    if let Some(v) = self.analyzed.resolve_var(t_idx, fld.id.as_deref(), &fld.value) {
                        self.line(&format!("for _fi in 1..=(({count}).floor().max(0.0) as usize) {{"));
                        self.indent += 1;
                        match v.ty {
                            VarType::F64 => self.line(&format!("self.{} = _fi as f64;", v.field_name)),
                            VarType::Value => self.line(&format!("self.{} = Value::Num(_fi as f64);", v.field_name)),
                        }
                        if let Some(Sb3Input::BlockRef(sub)) = block.inputs.get("SUBSTACK") {
                            self.emit_chain(t_idx, Some(sub.as_str()), arg_map);
                        }
                        self.indent -= 1;
                        self.line("}");
                    }
                }
            }
            "looks_show" => self.line(&format!("self.targets[{t_idx}].visible = true;")),
            "looks_hide" => self.line(&format!("self.targets[{t_idx}].visible = false;")),
            "looks_setsizeto" => {
                let sz = self.emit_num(t_idx, target, block.inputs.get("SIZE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].size = {sz};"));
            }
            "looks_changesizeby" => {
                let dz = self.emit_num(t_idx, target, block.inputs.get("CHANGE").unwrap_or(&Sb3Input::Empty), arg_map);
                self.line(&format!("self.targets[{t_idx}].size += {dz};"));
            }
            "looks_nextcostume" => {
                let n = target.costume_names.len().max(1);
                self.line(&format!("self.targets[{t_idx}].costume_idx = (self.targets[{t_idx}].costume_idx + 1) % {n};"));
            }
            "looks_switchcostumeto" => {
                let inp = block.inputs.get("COSTUME").unwrap_or(&Sb3Input::Empty);
                let v = if let Sb3Input::BlockRef(bid) = inp {
                    if let Some(cb) = target.blocks.get(bid) {
                        if cb.opcode == "looks_costume" {
                            if let Some(f) = cb.fields.get("COSTUME") {
                                format!("Value::from_str({:?})", f.value)
                            } else {
                                self.emit_val(t_idx, target, inp, arg_map)
                            }
                        } else {
                            self.emit_val(t_idx, target, inp, arg_map)
                        }
                    } else {
                        self.emit_val(t_idx, target, inp, arg_map)
                    }
                } else {
                    self.emit_val(t_idx, target, inp, arg_map)
                };
                self.line(&format!(
                    "{{ let _v = {v}; self.targets[{t_idx}].switch_costume(&_v, COSTUME_NAMES_T{t_idx}); }}"
                ));
            }
            "looks_seteffectto" => {
                let eff = block.fields.get("EFFECT").map(|f| f.value.to_ascii_lowercase()).unwrap_or_default();
                let val = self.emit_num(t_idx, target, block.inputs.get("VALUE").unwrap_or(&Sb3Input::Empty), arg_map);
                if eff == "brightness" {
                    self.line(&format!("self.targets[{t_idx}].brightness = {val};"));
                } else if eff == "ghost" {
                    self.line(&format!("self.targets[{t_idx}].ghost = {val};"));
                }
            }
            "looks_changeeffectby" => {
                let eff = block.fields.get("EFFECT").map(|f| f.value.to_ascii_lowercase()).unwrap_or_default();
                let val = self.emit_num(t_idx, target, block.inputs.get("CHANGE").unwrap_or(&Sb3Input::Empty), arg_map);
                if eff == "brightness" {
                    self.line(&format!("self.targets[{t_idx}].brightness += {val};"));
                } else if eff == "ghost" {
                    self.line(&format!("self.targets[{t_idx}].ghost += {val};"));
                }
            }
            "looks_cleargraphiceffects" => {
                self.line(&format!("self.targets[{t_idx}].brightness = 0.0; self.targets[{t_idx}].ghost = 0.0;"));
            }
            "looks_switchbackdropto" => {
                let s_idx = self.analyzed.stage_idx;
                let inp = block.inputs.get("BACKDROP").unwrap_or(&Sb3Input::Empty);
                let v = if let Sb3Input::BlockRef(bid) = inp {
                    if let Some(cb) = target.blocks.get(bid) {
                        if cb.opcode == "looks_backdrops" {
                            if let Some(f) = cb.fields.get("BACKDROP") {
                                format!("Value::from_str({:?})", f.value)
                            } else {
                                self.emit_val(t_idx, target, inp, arg_map)
                            }
                        } else {
                            self.emit_val(t_idx, target, inp, arg_map)
                        }
                    } else {
                        self.emit_val(t_idx, target, inp, arg_map)
                    }
                } else {
                    self.emit_val(t_idx, target, inp, arg_map)
                };
                self.line(&format!(
                    "{{ let _v = {v}; self.targets[{s_idx}].switch_costume(&_v, COSTUME_NAMES_T{s_idx}); }}"
                ));
            }
            "pen_stamp" => {
                self.line(&format!(
                    "{{ let _c = COSTUME_NAMES_T{t_idx}.get(self.targets[{t_idx}].costume_idx).copied().unwrap_or(\"\"); if _c.len() == 1 {{ let _t = &self.targets[{t_idx}]; self.pen.stamp_char(_t.x, _t.y, _c.as_bytes()[0], _t.size, _t.brightness, _t.ghost); }} }}"
                ));
            }
            "sensing_resettimer" => self.line("self.start_time = std::time::Instant::now();"),
            _ => {
                // Non-critical / UI / sound / unimplemented opcode: safe no-op in Phase 1
            }
        }
    }

    fn emit_num(
        &self,
        t_idx: usize,
        target: &Sb3Target,
        input: &Sb3Input,
        arg_map: &ArgMap,
    ) -> String {
        match input {
            Sb3Input::Number(n) => fmt_f64(*n),
            Sb3Input::StringLit(s) => {
                let trimmed = s.trim();
                if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
                    if let Ok(v) = u64::from_str_radix(hex, 16) {
                        return fmt_f64(v as f64);
                    }
                }
                if let Ok(n) = trimmed.parse::<f64>() {
                    return fmt_f64(n);
                }
                if let Some(hex) = trimmed.strip_prefix('#') {
                    if let Ok(rgb) = u32::from_str_radix(hex, 16) {
                        return fmt_f64(rgb as f64);
                    }
                }
                "0.0_f64".to_string()
            }
            Sb3Input::VarRef { id, name } => {
                if let Some(v) = self.analyzed.resolve_var(t_idx, Some(id), name) {
                    match v.ty {
                        VarType::F64 => format!("self.{}", v.field_name),
                        VarType::Value => format!("self.{}.to_num()", v.field_name),
                    }
                } else {
                    "0.0_f64".to_string()
                }
            }
            Sb3Input::BlockRef(bid) => {
                let Some(b) = target.blocks.get(bid) else {
                    return "0.0_f64".to_string();
                };
                match b.opcode.as_str() {
                    "operator_add" => format!(
                        "({} + {})",
                        self.emit_num(t_idx, target, b.inputs.get("NUM1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("NUM2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_subtract" => format!(
                        "({} - {})",
                        self.emit_num(t_idx, target, b.inputs.get("NUM1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("NUM2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_multiply" => format!(
                        "({} * {})",
                        self.emit_num(t_idx, target, b.inputs.get("NUM1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("NUM2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_divide" => format!(
                        "({} / {})",
                        self.emit_num(t_idx, target, b.inputs.get("NUM1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("NUM2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_mod" => format!(
                        "scratch_mod({}, {})",
                        self.emit_num(t_idx, target, b.inputs.get("NUM1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("NUM2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_round" => format!(
                        "({}).round()",
                        self.emit_num(t_idx, target, b.inputs.get("NUM").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_mathop" => {
                        let op = b.fields.get("OPERATOR").map(|f| f.value.as_str()).unwrap_or("abs");
                        let n = self.emit_num(t_idx, target, b.inputs.get("NUM").unwrap_or(&Sb3Input::Empty), arg_map);
                        match op {
                            "abs" => format!("({n}).abs()"),
                            "floor" => format!("({n}).floor()"),
                            "ceiling" => format!("({n}).ceil()"),
                            "sqrt" => format!("({n}).sqrt()"),
                            "ln" => format!("({n}).ln()"),
                            "log" => format!("({n}).log10()"),
                            "e ^" => format!("({n}).exp()"),
                            "10 ^" => format!("10.0_f64.powf({n})"),
                            _ => format!("scratch_math_op({op:?}, {n})"),
                        }
                    }
                    "operator_random" => format!(
                        "self.rng.random_range({}, {})",
                        self.emit_num(t_idx, target, b.inputs.get("FROM").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("TO").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_length" => format!(
                        "(({}).chars().count() as f64)",
                        self.emit_str(t_idx, target, b.inputs.get("STRING").unwrap_or(&Sb3Input::Empty), arg_map)
                    ),
                    "data_lengthoflist" => {
                        if let Some(fld) = b.fields.get("LIST") {
                            if let Some(l) = self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value) {
                                return format!("(self.{}.len() as f64)", l.field_name);
                            }
                        }
                        "0.0_f64".to_string()
                    }
                    "data_itemoflist" => {
                        if let Some(fld) = b.fields.get("LIST") {
                            if let Some(l) = self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value) {
                                let idx = self.emit_num(t_idx, target, b.inputs.get("INDEX").unwrap_or(&Sb3Input::Empty), arg_map);
                                return match l.ty {
                                    ListType::F64 => format!("list_f64_get(&self.{}, {})", l.field_name, idx),
                                    ListType::Value => format!("list_val_get_num(&self.{}, {})", l.field_name, idx),
                                };
                            }
                        }
                        "0.0_f64".to_string()
                    }
                    "data_itemnumoflist" => {
                        if let Some(fld) = b.fields.get("LIST") {
                            if let Some(l) = self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value) {
                                let inp = b.inputs.get("ITEM").unwrap_or(&Sb3Input::Empty);
                                return match l.ty {
                                    ListType::F64 => format!(
                                        "list_f64_find(&self.{}, {})",
                                        l.field_name,
                                        self.emit_num(t_idx, target, inp, arg_map)
                                    ),
                                    ListType::Value => format!(
                                        "list_val_find(&self.{}, {})",
                                        l.field_name,
                                        self.emit_val_ref(t_idx, target, inp, arg_map)
                                    ),
                                };
                            }
                        }
                        "0.0_f64".to_string()
                    }
                    "argument_reporter_string_number" => {
                        if let Some(name) = b.fields.get("VALUE").map(|f| &f.value) {
                            if let Some((pname, ty)) = arg_map.get(name) {
                                return match ty {
                                    VarType::F64 => pname.clone(),
                                    VarType::Value => format!("{pname}.to_num()"),
                                };
                            }
                        }
                        "0.0_f64".to_string()
                    }
                    "motion_xposition" => format!("self.targets[{t_idx}].x"),
                    "motion_yposition" => format!("self.targets[{t_idx}].y"),
                    "motion_direction" => format!("self.targets[{t_idx}].direction"),
                    "looks_size" => format!("self.targets[{t_idx}].size"),
                    "looks_costumenumbername" => format!("((self.targets[{t_idx}].costume_idx + 1) as f64)"),
                    "looks_backdropnumbername" => {
                        let s_idx = self.analyzed.stage_idx;
                        format!("((self.targets[{s_idx}].costume_idx + 1) as f64)")
                    }
                    "sensing_timer" => "self.start_time.elapsed().as_secs_f64()".to_string(),
                    "sensing_mousex" => "self.mouse_x".to_string(),
                    "sensing_mousey" => "self.mouse_y".to_string(),
                    "sensing_dayssince2000" => "scratch_days_since_2000()".to_string(),
                    "sensing_current" => {
                        let m = b.fields.get("CURRENTMENU").map(|f| f.value.as_str()).unwrap_or("second");
                        format!("scratch_current({m:?})")
                    }
                    "sensing_of" => self.emit_sensing_of(target, b, true),
                    "operator_lt" | "operator_gt" | "operator_equals" | "operator_and"
                    | "operator_or" | "operator_not" | "operator_contains"
                    | "data_listcontainsitem" | "argument_reporter_boolean" => {
                        format!("(if {} {{ 1.0_f64 }} else {{ 0.0_f64 }})", self.emit_bool(t_idx, target, input, arg_map))
                    }
                    "operator_join" | "operator_letter_of" => {
                        format!("({}).to_num()", self.emit_val(t_idx, target, input, arg_map))
                    }
                    _ => "0.0_f64".to_string(),
                }
            }
            _ => "0.0_f64".to_string(),
        }
    }

    fn emit_sensing_of(&self, target: &Sb3Target, b: &Sb3Block, as_num: bool) -> String {
        let prop = b.fields.get("PROPERTY").map(|f| f.value.as_str()).unwrap_or("");
        let obj_name = match b.inputs.get("OBJECT") {
            Some(Sb3Input::BlockRef(oid)) => target
                .blocks
                .get(oid)
                .and_then(|ob| ob.fields.get("OBJECT"))
                .map(|f| f.value.as_str())
                .unwrap_or("_stage_"),
            Some(Sb3Input::StringLit(s)) => s.as_str(),
            _ => "_stage_",
        };
        let obj_idx = if obj_name == "_stage_" {
            Some(self.analyzed.stage_idx)
        } else {
            self.proj.targets.iter().position(|t| t.name == obj_name)
        };
        let Some(oi) = obj_idx else {
            return if as_num { "0.0_f64".to_string() } else { "Value::empty_str()".to_string() };
        };
        match prop {
            "x position" => {
                let e = format!("self.targets[{oi}].x");
                if as_num { e } else { format!("Value::Num({e})") }
            }
            "y position" => {
                let e = format!("self.targets[{oi}].y");
                if as_num { e } else { format!("Value::Num({e})") }
            }
            "direction" => {
                let e = format!("self.targets[{oi}].direction");
                if as_num { e } else { format!("Value::Num({e})") }
            }
            "size" => {
                let e = format!("self.targets[{oi}].size");
                if as_num { e } else { format!("Value::Num({e})") }
            }
            "costume #" | "backdrop #" => {
                let e = format!("((self.targets[{oi}].costume_idx + 1) as f64)");
                if as_num { e } else { format!("Value::Num({e})") }
            }
            "costume name" | "backdrop name" => {
                let e = format!("Value::from_str(COSTUME_NAMES_T{oi}.get(self.targets[{oi}].costume_idx).copied().unwrap_or(\"\"))");
                if as_num { format!("({e}).to_num()") } else { e }
            }
            _ => {
                if let Some(v) = self.analyzed.resolve_var(oi, None, prop) {
                    match (v.ty, as_num) {
                        (VarType::F64, true) => format!("self.{}", v.field_name),
                        (VarType::F64, false) => format!("Value::Num(self.{})", v.field_name),
                        (VarType::Value, true) => format!("self.{}.to_num()", v.field_name),
                        (VarType::Value, false) => format!("self.{}.clone()", v.field_name),
                    }
                } else if as_num {
                    "0.0_f64".to_string()
                } else {
                    "Value::empty_str()".to_string()
                }
            }
        }
    }

    fn emit_val(
        &self,
        t_idx: usize,
        target: &Sb3Target,
        input: &Sb3Input,
        arg_map: &ArgMap,
    ) -> String {
        match input {
            Sb3Input::Number(n) => format!("Value::Num({})", fmt_f64(*n)),
            Sb3Input::StringLit(s) => format!("Value::from_str({s:?})"),
            Sb3Input::VarRef { id, name } => {
                if let Some(v) = self.analyzed.resolve_var(t_idx, Some(id), name) {
                    match v.ty {
                        VarType::F64 => format!("Value::Num(self.{})", v.field_name),
                        VarType::Value => format!("self.{}.clone()", v.field_name),
                    }
                } else {
                    "Value::Num(0.0)".to_string()
                }
            }
            Sb3Input::BlockRef(bid) => {
                let Some(b) = target.blocks.get(bid) else {
                    return "Value::Num(0.0)".to_string();
                };
                match b.opcode.as_str() {
                    "operator_join" => format!(
                        "Value::from_string(scratch_join({}, &({})))",
                        self.emit_str(t_idx, target, b.inputs.get("STRING1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_str(t_idx, target, b.inputs.get("STRING2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_letter_of" => format!(
                        "Value::from_string(scratch_letter_of(&({}), {}))",
                        self.emit_str(t_idx, target, b.inputs.get("STRING").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_num(t_idx, target, b.inputs.get("LETTER").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "data_itemoflist" => {
                        if let Some(fld) = b.fields.get("LIST") {
                            if let Some(l) = self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value) {
                                let idx = self.emit_num(t_idx, target, b.inputs.get("INDEX").unwrap_or(&Sb3Input::Empty), arg_map);
                                return match l.ty {
                                    ListType::F64 => format!("Value::Num(list_f64_get(&self.{}, {}))", l.field_name, idx),
                                    ListType::Value => format!("list_val_get(&self.{}, {})", l.field_name, idx),
                                };
                            }
                        }
                        "Value::empty_str()".to_string()
                    }
                    "sensing_of" => self.emit_sensing_of(target, b, false),
                    "argument_reporter_string_number" | "argument_reporter_boolean" => {
                        if let Some(name) = b.fields.get("VALUE").map(|f| &f.value) {
                            if let Some((pname, ty)) = arg_map.get(name) {
                                return match ty {
                                    VarType::F64 => format!("Value::Num({pname})"),
                                    VarType::Value => format!("{pname}.clone()"),
                                };
                            }
                        }
                        "Value::Num(0.0)".to_string()
                    }
                    "operator_lt" | "operator_gt" | "operator_equals" | "operator_and"
                    | "operator_or" | "operator_not" | "operator_contains"
                    | "data_listcontainsitem" => {
                        format!("Value::Bool({})", self.emit_bool(t_idx, target, input, arg_map))
                    }
                    _ => format!("Value::Num({})", self.emit_num(t_idx, target, input, arg_map)),
                }
            }
            _ => "Value::empty_str()".to_string(),
        }
    }

    /// Borrow `&Value` directly for dynamic variables & parameters without `.clone()`.
    fn emit_val_ref(
        &self,
        t_idx: usize,
        target: &Sb3Target,
        input: &Sb3Input,
        arg_map: &ArgMap,
    ) -> String {
        match input {
            Sb3Input::VarRef { id, name } => {
                if let Some(v) = self.analyzed.resolve_var(t_idx, Some(id), name) {
                    if v.ty == VarType::Value {
                        return format!("&self.{}", v.field_name);
                    }
                }
                format!("&({})", self.emit_val(t_idx, target, input, arg_map))
            }
            Sb3Input::BlockRef(bid) => {
                if let Some(b) = target.blocks.get(bid) {
                    if b.opcode == "argument_reporter_string_number" || b.opcode == "argument_reporter_boolean" {
                        if let Some(name) = b.fields.get("VALUE").map(|f| &f.value) {
                            if let Some((pname, VarType::Value)) = arg_map.get(name) {
                                return format!("&{pname}");
                            }
                        }
                    }
                }
                format!("&({})", self.emit_val(t_idx, target, input, arg_map))
            }
            _ => format!("&({})", self.emit_val(t_idx, target, input, arg_map)),
        }
    }

    fn emit_str(
        &self,
        t_idx: usize,
        target: &Sb3Target,
        input: &Sb3Input,
        arg_map: &ArgMap,
    ) -> String {
        match input {
            Sb3Input::StringLit(s) => format!("{s:?}.to_string()"),
            Sb3Input::BlockRef(bid) => {
                if let Some(b) = target.blocks.get(bid) {
                    if b.opcode == "pen_menu_colorParam" {
                        if let Some(f) = b.fields.get("colorParam") {
                            return format!("{:?}.to_string()", f.value);
                        }
                    } else if b.opcode == "looks_costume" {
                        if let Some(f) = b.fields.get("COSTUME") {
                            return format!("{:?}.to_string()", f.value);
                        }
                    } else if b.opcode == "sensing_keyoptions" {
                        if let Some(f) = b.fields.get("KEY_OPTION") {
                            return format!("{:?}.to_string()", f.value);
                        }
                    } else if b.opcode == "sensing_touchingobjectmenu" {
                        if let Some(f) = b.fields.get("TOUCHINGOBJECTMENU") {
                            return format!("{:?}.to_string()", f.value);
                        }
                    }
                }
                format!("({}).to_str()", self.emit_val(t_idx, target, input, arg_map))
            }
            _ => format!("({}).to_str()", self.emit_val(t_idx, target, input, arg_map)),
        }
    }

    fn emit_bool(
        &self,
        t_idx: usize,
        target: &Sb3Target,
        input: &Sb3Input,
        arg_map: &ArgMap,
    ) -> String {
        match input {
            Sb3Input::BlockRef(bid) => {
                let Some(b) = target.blocks.get(bid) else {
                    return "false".to_string();
                };
                match b.opcode.as_str() {
                    "operator_lt" => {
                        let a = b.inputs.get("OPERAND1").unwrap_or(&Sb3Input::Empty);
                        let c = b.inputs.get("OPERAND2").unwrap_or(&Sb3Input::Empty);
                        if self.is_fast_f64_input(t_idx, target, a, arg_map) && self.is_fast_f64_input(t_idx, target, c, arg_map) {
                            format!("({} < {})", self.emit_num(t_idx, target, a, arg_map), self.emit_num(t_idx, target, c, arg_map))
                        } else {
                            format!(
                                "scratch_lt({}, {})",
                                self.emit_val_ref(t_idx, target, a, arg_map),
                                self.emit_val_ref(t_idx, target, c, arg_map)
                            )
                        }
                    }
                    "operator_gt" => {
                        let a = b.inputs.get("OPERAND1").unwrap_or(&Sb3Input::Empty);
                        let c = b.inputs.get("OPERAND2").unwrap_or(&Sb3Input::Empty);
                        if self.is_fast_f64_input(t_idx, target, a, arg_map) && self.is_fast_f64_input(t_idx, target, c, arg_map) {
                            format!("({} > {})", self.emit_num(t_idx, target, a, arg_map), self.emit_num(t_idx, target, c, arg_map))
                        } else {
                            format!(
                                "scratch_gt({}, {})",
                                self.emit_val_ref(t_idx, target, a, arg_map),
                                self.emit_val_ref(t_idx, target, c, arg_map)
                            )
                        }
                    }
                    "operator_equals" => {
                        let a = b.inputs.get("OPERAND1").unwrap_or(&Sb3Input::Empty);
                        let c = b.inputs.get("OPERAND2").unwrap_or(&Sb3Input::Empty);
                        if self.is_fast_f64_input(t_idx, target, a, arg_map) && self.is_fast_f64_input(t_idx, target, c, arg_map) {
                            format!("({} == {})", self.emit_num(t_idx, target, a, arg_map), self.emit_num(t_idx, target, c, arg_map))
                        } else {
                            format!(
                                "scratch_eq({}, {})",
                                self.emit_val_ref(t_idx, target, a, arg_map),
                                self.emit_val_ref(t_idx, target, c, arg_map)
                            )
                        }
                    }
                    "operator_and" => format!(
                        "({} && {})",
                        self.emit_bool(t_idx, target, b.inputs.get("OPERAND1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_bool(t_idx, target, b.inputs.get("OPERAND2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_or" => format!(
                        "({} || {})",
                        self.emit_bool(t_idx, target, b.inputs.get("OPERAND1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_bool(t_idx, target, b.inputs.get("OPERAND2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_not" => format!(
                        "!({})",
                        self.emit_bool(t_idx, target, b.inputs.get("OPERAND").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "operator_contains" => format!(
                        "scratch_contains(&({}), &({}))",
                        self.emit_str(t_idx, target, b.inputs.get("STRING1").unwrap_or(&Sb3Input::Empty), arg_map),
                        self.emit_str(t_idx, target, b.inputs.get("STRING2").unwrap_or(&Sb3Input::Empty), arg_map),
                    ),
                    "data_listcontainsitem" => {
                        if let Some(fld) = b.fields.get("LIST") {
                            if let Some(l) = self.analyzed.resolve_list(t_idx, fld.id.as_deref(), &fld.value) {
                                let inp = b.inputs.get("ITEM").unwrap_or(&Sb3Input::Empty);
                                return match l.ty {
                                    ListType::F64 => format!(
                                        "(list_f64_find(&self.{}, {}) > 0.0)",
                                        l.field_name,
                                        self.emit_num(t_idx, target, inp, arg_map)
                                    ),
                                    ListType::Value => format!(
                                        "(list_val_find(&self.{}, {}) > 0.0)",
                                        l.field_name,
                                        self.emit_val_ref(t_idx, target, inp, arg_map)
                                    ),
                                };
                            }
                        }
                        "false".to_string()
                    }
                    "sensing_mousedown" => "self.mouse_down".to_string(),
                    "sensing_keypressed" => {
                        let k = self.emit_str(
                            t_idx,
                            target,
                            b.inputs.get("KEY_OPTION").unwrap_or(&Sb3Input::Empty),
                            arg_map,
                        );
                        format!("self.is_key_pressed(&({k}))")
                    }
                    "sensing_touchingobject" => {
                        let obj = self.emit_str(
                            t_idx,
                            target,
                            b.inputs.get("TOUCHINGOBJECTMENU").unwrap_or(&Sb3Input::Empty),
                            arg_map,
                        );
                        format!(
                            "{{ let _o = {obj}; if _o == \"_mouse_\" {{ (self.mouse_x - self.targets[{t_idx}].x).abs() <= 24.0 && (self.mouse_y - self.targets[{t_idx}].y).abs() <= 24.0 }} else if _o == \"_edge_\" {{ self.targets[{t_idx}].x.abs() >= 240.0 || self.targets[{t_idx}].y.abs() >= 180.0 }} else {{ false }} }}"
                        )
                    }
                    "argument_reporter_boolean" | "argument_reporter_string_number" => {
                        if let Some(name) = b.fields.get("VALUE").map(|f| f.value.as_str()) {
                            if let Some((pname, ty)) = arg_map.get(name) {
                                return match ty {
                                    VarType::F64 => format!("({pname} != 0.0_f64 && !{pname}.is_nan())"),
                                    VarType::Value => format!("{pname}.to_bool()"),
                                };
                            }
                            if name == "is compiled?" || name == "is TurboWarp?" {
                                return "true".to_string();
                            }
                        }
                        "false".to_string()
                    }
                    _ => "false".to_string(),
                }
            }
            _ => "false".to_string(),
        }
    }

    fn is_fast_f64_input(&self, t_idx: usize, target: &Sb3Target, input: &Sb3Input, arg_map: &ArgMap) -> bool {
        match input {
            Sb3Input::Number(_) => true,
            Sb3Input::StringLit(s) => {
                let t = s.trim();
                !t.is_empty() && t.parse::<f64>().map(|n| !n.is_nan()).unwrap_or(false)
            }
            Sb3Input::VarRef { id, name } => self
                .analyzed
                .resolve_var(t_idx, Some(id), name)
                .map(|v| v.ty == VarType::F64)
                .unwrap_or(false),
            Sb3Input::BlockRef(bid) => {
                let Some(b) = target.blocks.get(bid) else {
                    return false;
                };
                match b.opcode.as_str() {
                    "operator_add"
                    | "operator_subtract"
                    | "operator_multiply"
                    | "operator_divide"
                    | "operator_mod"
                    | "operator_round"
                    | "operator_mathop"
                    | "operator_random"
                    | "operator_length"
                    | "data_lengthoflist"
                    | "data_itemnumoflist"
                    | "motion_xposition"
                    | "motion_yposition"
                    | "motion_direction"
                    | "looks_size"
                    | "looks_costumenumbername"
                    | "looks_backdropnumbername"
                    | "sensing_timer"
                    | "sensing_mousex"
                    | "sensing_mousey"
                    | "sensing_dayssince2000"
                    | "sensing_current" => true,
                    "data_itemoflist" => b
                        .fields
                        .get("LIST")
                        .and_then(|f| self.analyzed.resolve_list(t_idx, f.id.as_deref(), &f.value))
                        .map(|l| l.ty == ListType::F64)
                        .unwrap_or(false),
                    "argument_reporter_string_number" => b
                        .fields
                        .get("VALUE")
                        .and_then(|f| arg_map.get(&f.value))
                        .map(|(_, ty)| *ty == VarType::F64)
                        .unwrap_or(false),
                    _ => false,
                }
            }
            _ => false,
        }
    }
}

fn fmt_f64(n: f64) -> String {
    if n.is_nan() {
        "f64::NAN".to_string()
    } else if n.is_infinite() {
        if n.is_sign_positive() {
            "f64::INFINITY".to_string()
        } else {
            "f64::NEG_INFINITY".to_string()
        }
    } else {
        format!("{n:?}_f64")
    }
}

fn json_to_f64(v: &JsonValue) -> f64 {
    v.as_f64().filter(|n| n.is_finite()).unwrap_or(0.0)
}

fn json_to_value_expr(v: &JsonValue) -> String {
    match v {
        JsonValue::Num(n) => format!("Value::Num({})", fmt_f64(*n)),
        JsonValue::Bool(b) => format!("Value::Bool({b})"),
        JsonValue::Str(s) => format!("Value::from_str({s:?})"),
        _ => "Value::Num(0.0)".to_string(),
    }
}

fn sanitize_comment(s: &str) -> String {
    s.replace('\n', " ").replace('\r', " ")
}

fn escape_fmt(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('{', "{{")
        .replace('}', "}}")
}
