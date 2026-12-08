//! Whole-program type inference and metadata analysis for Scratch `.sb3` projects.
//!
//! Classifies every variable as `VarType::F64` (raw IEEE-754 f64 register, zero boxing)
//! or `VarType::Value` (dynamic Scratch Value), and every list as `ListType::F64`
//! (`Vec<f64>`, contiguous zero-GC buffer) or `ListType::Value` (`Vec<Value>`).
#![allow(dead_code)]

use crate::json::JsonValue;
use crate::sb3::{Sb3Input, Sb3Project, Sb3Target};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VarType {
    F64,
    Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListType {
    F64,
    Value,
}

#[derive(Debug, Clone)]
pub struct VarInfo {
    pub field_name: String,
    pub scratch_name: String,
    pub owner_target: usize, // 0 = stage (global), >0 = sprite-local
    pub ty: VarType,
    pub init: JsonValue,
}

#[derive(Debug, Clone)]
pub struct ListInfo {
    pub field_name: String,
    pub scratch_name: String,
    pub owner_target: usize,
    pub ty: ListType,
    pub init: Vec<JsonValue>,
}

#[derive(Debug, Clone)]
pub struct ProcInfo {
    pub fn_name: String,
    pub target_idx: usize,
    pub proccode: String,
    pub def_block_id: String,
    pub body_first_block: Option<String>,
    pub arg_ids: Vec<String>,
    pub arg_names: Vec<String>,
    pub arg_types: Vec<VarType>,
    pub warp: bool,
}

#[derive(Debug, Clone)]
pub struct HatInfo {
    pub fn_name: String,
    pub target_idx: usize,
    pub kind: HatKind,
    pub first_block: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HatKind {
    GreenFlag,
    Broadcast(String), // lowercased broadcast name
    KeyPressed(String), // lowercased Scratch key name
}

#[derive(Debug, Clone)]
pub struct AnalysisReport {
    pub total_targets: usize,
    pub total_blocks: usize,
    pub f64_vars: usize,
    pub dyn_vars: usize,
    pub f64_lists: usize,
    pub dyn_lists: usize,
    pub f64_params: usize,
    pub dyn_params: usize,
    pub total_procs: usize,
    pub green_flag_hats: usize,
    pub broadcast_hats: usize,
    pub unsupported_opcodes: BTreeMap<String, usize>,
}

#[derive(Debug, Clone)]
pub struct AnalyzedProject {
    pub vars: BTreeMap<String, VarInfo>,              // unique_key -> VarInfo
    pub var_by_id: BTreeMap<(usize, String), String>, // (target_idx, id) -> unique_key
    pub var_by_name: BTreeMap<(usize, String), String>,
    pub lists: BTreeMap<String, ListInfo>,
    pub list_by_id: BTreeMap<(usize, String), String>,
    pub list_by_name: BTreeMap<(usize, String), String>,
    pub procs: Vec<ProcInfo>,
    pub proc_by_code: BTreeMap<(usize, String), usize>, // (target_idx, proccode) -> proc idx
    pub hats: Vec<HatInfo>,
    pub broadcasts: BTreeMap<String, Vec<usize>>, // lowercased msg -> vec of hat indices
    pub key_hats: BTreeMap<String, Vec<usize>>,   // lowercased key -> vec of hat indices
    pub stage_idx: usize,
    pub report: AnalysisReport,
}

impl AnalyzedProject {
    pub fn resolve_var(&self, target_idx: usize, id: Option<&str>, name: &str) -> Option<&VarInfo> {
        if let Some(vid) = id {
            if let Some(k) = self.var_by_id.get(&(target_idx, vid.to_string())) {
                return self.vars.get(k);
            }
            if let Some(k) = self.var_by_id.get(&(self.stage_idx, vid.to_string())) {
                return self.vars.get(k);
            }
        }
        if let Some(k) = self.var_by_name.get(&(target_idx, name.to_string())) {
            return self.vars.get(k);
        }
        if let Some(k) = self.var_by_name.get(&(self.stage_idx, name.to_string())) {
            return self.vars.get(k);
        }
        None
    }

    pub fn resolve_list(&self, target_idx: usize, id: Option<&str>, name: &str) -> Option<&ListInfo> {
        if let Some(lid) = id {
            if let Some(k) = self.list_by_id.get(&(target_idx, lid.to_string())) {
                return self.lists.get(k);
            }
            if let Some(k) = self.list_by_id.get(&(self.stage_idx, lid.to_string())) {
                return self.lists.get(k);
            }
        }
        if let Some(k) = self.list_by_name.get(&(target_idx, name.to_string())) {
            return self.lists.get(k);
        }
        if let Some(k) = self.list_by_name.get(&(self.stage_idx, name.to_string())) {
            return self.lists.get(k);
        }
        None
    }
}

fn is_json_strict_f64(v: &JsonValue) -> bool {
    match v {
        JsonValue::Num(n) => !n.is_nan(),
        JsonValue::Str(s) => {
            let t = s.trim();
            !t.is_empty() && t.parse::<f64>().map(|n| !n.is_nan()).unwrap_or(false)
        }
        _ => false,
    }
}

fn is_numeric_expr(target: &Sb3Target, input: &Sb3Input) -> bool {
    match input {
        Sb3Input::Number(_) => true,
        Sb3Input::StringLit(s) => {
            let t = s.trim();
            !t.is_empty() && t.parse::<f64>().map(|n| !n.is_nan()).unwrap_or(false)
        }
        Sb3Input::BlockRef(bid) => {
            let Some(b) = target.blocks.get(bid) else {
                return false;
            };
            matches!(
                b.opcode.as_str(),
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
                    | "sensing_current"
                    | "sensing_distanceto"
            )
        }
        _ => false,
    }
}

pub fn analyze_project(proj: &Sb3Project) -> AnalyzedProject {
    let stage_idx = proj
        .targets
        .iter()
        .position(|t| t.is_stage)
        .unwrap_or(0);

    let mut vars = BTreeMap::new();
    let mut var_by_id = BTreeMap::new();
    let mut var_by_name = BTreeMap::new();
    let mut lists = BTreeMap::new();
    let mut list_by_id = BTreeMap::new();
    let mut list_by_name = BTreeMap::new();

    // 1. Register all variables and lists, starting optimistically as F64 if initial values are numeric
    //    (or empty string "", which is demoted if ever compared to non-numeric or used in string ops).
    let mut empty_init_vars: BTreeSet<String> = BTreeSet::new();
    let mut var_counter = 0usize;
    let mut list_counter = 0usize;
    for (t_idx, target) in proj.targets.iter().enumerate() {
        for (id, (name, init)) in &target.variables {
            let key = format!("t{t_idx}_v{var_counter}");
            let field_name = format!("v_{var_counter}");
            var_counter += 1;
            let ty = if is_json_strict_f64(init) {
                VarType::F64
            } else if matches!(init, JsonValue::Str(s) if s.is_empty()) {
                empty_init_vars.insert(key.clone());
                VarType::F64
            } else {
                VarType::Value
            };
            vars.insert(
                key.clone(),
                VarInfo {
                    field_name,
                    scratch_name: name.clone(),
                    owner_target: t_idx,
                    ty,
                    init: init.clone(),
                },
            );
            var_by_id.insert((t_idx, id.clone()), key.clone());
            var_by_name.insert((t_idx, name.clone()), key);
        }

        for (id, (name, items)) in &target.lists {
            let key = format!("t{t_idx}_l{list_counter}");
            let field_name = format!("l_{list_counter}");
            list_counter += 1;
            let ty = if items.iter().all(is_json_strict_f64) {
                ListType::F64
            } else {
                ListType::Value
            };
            lists.insert(
                key.clone(),
                ListInfo {
                    field_name,
                    scratch_name: name.clone(),
                    owner_target: t_idx,
                    ty,
                    init: items.clone(),
                },
            );
            list_by_id.insert((t_idx, id.clone()), key.clone());
            list_by_name.insert((t_idx, name.clone()), key);
        }
    }

    // 2. Collect procedures, hats, broadcasts, key hats, and opcode coverage stats BEFORE
    //    type inference so we can infer f64 procedure parameters interprocedurally!
    let mut procs = Vec::new();
    let mut proc_by_code = BTreeMap::new();
    let mut proc_by_def_block: BTreeMap<(usize, String), usize> = BTreeMap::new();
    let mut hats = Vec::new();
    let mut broadcasts: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut key_hats: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut unsupported_opcodes: BTreeMap<String, usize> = BTreeMap::new();
    let mut total_blocks = 0usize;

    for (t_idx, target) in proj.targets.iter().enumerate() {
        for block in target.blocks.values() {
            if !block.shadow {
                total_blocks += 1;
                if !is_supported_opcode(&block.opcode) {
                    *unsupported_opcodes.entry(block.opcode.clone()).or_insert(0) += 1;
                }
            }
            match block.opcode.as_str() {
                "procedures_definition" => {
                    if let Some(Sb3Input::BlockRef(proto_id)) = block.inputs.get("custom_block") {
                        if let Some(proto) = target.blocks.get(proto_id) {
                            if let Some(mut_info) = &proto.mutation {
                                let p_idx = procs.len();
                                let fn_name = format!("proc_{p_idx}");
                                proc_by_code.insert((t_idx, mut_info.proccode.clone()), p_idx);
                                proc_by_def_block.insert((t_idx, block.id.clone()), p_idx);
                                // Boolean arguments (%b) stay Value; numeric/string args (%s) start optimistically as F64!
                                let arg_types = vec![VarType::F64; mut_info.argument_names.len()];
                                procs.push(ProcInfo {
                                    fn_name,
                                    target_idx: t_idx,
                                    proccode: mut_info.proccode.clone(),
                                    def_block_id: block.id.clone(),
                                    body_first_block: block.next.clone(),
                                    arg_ids: mut_info.argument_ids.clone(),
                                    arg_names: mut_info.argument_names.clone(),
                                    arg_types,
                                    warp: mut_info.warp,
                                });
                            }
                        }
                    }
                }
                "event_whenflagclicked" => {
                    let h_idx = hats.len();
                    hats.push(HatInfo {
                        fn_name: format!("hat_flag_{h_idx}"),
                        target_idx: t_idx,
                        kind: HatKind::GreenFlag,
                        first_block: block.next.clone(),
                    });
                }
                "event_whenbroadcastreceived" => {
                    let msg = block
                        .fields
                        .get("BROADCAST_OPTION")
                        .map(|f| f.value.to_lowercase())
                        .unwrap_or_default();
                    let h_idx = hats.len();
                    hats.push(HatInfo {
                        fn_name: format!("hat_bcast_{h_idx}"),
                        target_idx: t_idx,
                        kind: HatKind::Broadcast(msg.clone()),
                        first_block: block.next.clone(),
                    });
                    broadcasts.entry(msg).or_default().push(h_idx);
                }
                "event_whenkeypressed" => {
                    let key = block
                        .fields
                        .get("KEY_OPTION")
                        .map(|f| f.value.to_lowercase())
                        .unwrap_or_default();
                    let h_idx = hats.len();
                    hats.push(HatInfo {
                        fn_name: format!("hat_key_{h_idx}"),
                        target_idx: t_idx,
                        kind: HatKind::KeyPressed(key.clone()),
                        first_block: block.next.clone(),
                    });
                    key_hats.entry(key).or_default().push(h_idx);
                }
                _ => {}
            }
        }
    }

    // Map every block inside a procedure body to its owning p_idx via parent-chain walk.
    let mut block_to_proc: BTreeMap<(usize, String), usize> = BTreeMap::new();
    for (t_idx, target) in proj.targets.iter().enumerate() {
        for bid in target.blocks.keys() {
            let mut cur = Some(bid.as_str());
            let mut guard = 0usize;
            while let Some(id) = cur {
                guard += 1;
                if guard > 2000 { break; }
                if let Some(&p_idx) = proc_by_def_block.get(&(t_idx, id.to_string())) {
                    block_to_proc.insert((t_idx, bid.clone()), p_idx);
                    break;
                }
                cur = target.blocks.get(id).and_then(|b| b.parent.as_deref());
            }
        }
    }

    // 3. Interprocedural fixed-point type inference: demote any var, list, or procedure parameter
    //    that receives a non-numeric value.
    let mut dyn_var_keys: BTreeSet<String> = vars
        .iter()
        .filter(|(_, v)| v.ty == VarType::Value)
        .map(|(k, _)| k.clone())
        .collect();
    let mut dyn_list_keys: BTreeSet<String> = lists
        .iter()
        .filter(|(_, l)| l.ty == ListType::Value)
        .map(|(k, _)| k.clone())
        .collect();

    let resolve_var_key = |t_idx: usize, id: Option<&str>, name: &str| -> Option<String> {
        if let Some(vid) = id {
            if let Some(k) = var_by_id.get(&(t_idx, vid.to_string())) {
                return Some(k.clone());
            }
            if let Some(k) = var_by_id.get(&(stage_idx, vid.to_string())) {
                return Some(k.clone());
            }
        }
        var_by_name
            .get(&(t_idx, name.to_string()))
            .or_else(|| var_by_name.get(&(stage_idx, name.to_string())))
            .cloned()
    };

    let resolve_list_key = |t_idx: usize, id: Option<&str>, name: &str| -> Option<String> {
        if let Some(lid) = id {
            if let Some(k) = list_by_id.get(&(t_idx, lid.to_string())) {
                return Some(k.clone());
            }
            if let Some(k) = list_by_id.get(&(stage_idx, lid.to_string())) {
                return Some(k.clone());
            }
        }
        list_by_name
            .get(&(t_idx, name.to_string()))
            .or_else(|| list_by_name.get(&(stage_idx, name.to_string())))
            .cloned()
    };

    for _pass in 0..16 {
        let mut changed = false;
        for (t_idx, target) in proj.targets.iter().enumerate() {
            for block in target.blocks.values() {
                match block.opcode.as_str() {
                    "procedures_call" => {
                        if let Some(mut_info) = &block.mutation {
                            if let Some(&p_idx) = proc_by_code.get(&(t_idx, mut_info.proccode.clone())) {
                                let arg_ids = procs[p_idx].arg_ids.clone();
                                for (ai, aid) in arg_ids.iter().enumerate() {
                                    if procs[p_idx].arg_types[ai] == VarType::F64 {
                                        let inp = block.inputs.get(aid).unwrap_or(&Sb3Input::Empty);
                                        let is_num = input_is_proven_f64(
                                            t_idx,
                                            target,
                                            inp,
                                            &dyn_var_keys,
                                            &dyn_list_keys,
                                            &procs,
                                            &block_to_proc,
                                            &resolve_var_key,
                                            &resolve_list_key,
                                        );
                                        if !is_num {
                                            procs[p_idx].arg_types[ai] = VarType::Value;
                                            changed = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "data_setvariableto" => {
                        if let Some(fld) = block.fields.get("VARIABLE") {
                            if let Some(vk) =
                                resolve_var_key(t_idx, fld.id.as_deref(), &fld.value)
                            {
                                if !dyn_var_keys.contains(&vk) {
                                    let val_is_num = block
                                        .inputs
                                        .get("VALUE")
                                        .map(|inp| {
                                            input_is_proven_f64(
                                                t_idx,
                                                target,
                                                inp,
                                                &dyn_var_keys,
                                                &dyn_list_keys,
                                                &procs,
                                                &block_to_proc,
                                                &resolve_var_key,
                                                &resolve_list_key,
                                            )
                                        })
                                        .unwrap_or(false);
                                    if !val_is_num {
                                        dyn_var_keys.insert(vk);
                                        changed = true;
                                    }
                                }
                            }
                        }
                    }
                    "data_addtolist" | "data_insertatlist" | "data_replaceitemoflist" => {
                        if let Some(fld) = block.fields.get("LIST") {
                            if let Some(lk) =
                                resolve_list_key(t_idx, fld.id.as_deref(), &fld.value)
                            {
                                if !dyn_list_keys.contains(&lk) {
                                    let val_is_num = block
                                        .inputs
                                        .get("ITEM")
                                        .map(|inp| {
                                            input_is_proven_f64(
                                                t_idx,
                                                target,
                                                inp,
                                                &dyn_var_keys,
                                                &dyn_list_keys,
                                                &procs,
                                                &block_to_proc,
                                                &resolve_var_key,
                                                &resolve_list_key,
                                            )
                                        })
                                        .unwrap_or(false);
                                    if !val_is_num {
                                        dyn_list_keys.insert(lk);
                                        changed = true;
                                    }
                                }
                            }
                        }
                    }
                    "operator_equals" | "operator_lt" | "operator_gt" => {
                        let op1 = block.inputs.get("OPERAND1").unwrap_or(&Sb3Input::Empty);
                        let op2 = block.inputs.get("OPERAND2").unwrap_or(&Sb3Input::Empty);
                        let n1 = input_is_proven_f64(
                            t_idx, target, op1, &dyn_var_keys, &dyn_list_keys, &procs, &block_to_proc, &resolve_var_key, &resolve_list_key,
                        );
                        let n2 = input_is_proven_f64(
                            t_idx, target, op2, &dyn_var_keys, &dyn_list_keys, &procs, &block_to_proc, &resolve_var_key, &resolve_list_key,
                        );
                        if !n2 {
                            if let Sb3Input::VarRef { id, name } = op1 {
                                if let Some(vk) = resolve_var_key(t_idx, Some(id), name) {
                                    if empty_init_vars.contains(&vk) && !dyn_var_keys.contains(&vk) {
                                        dyn_var_keys.insert(vk);
                                        changed = true;
                                    }
                                }
                            }
                        }
                        if !n1 {
                            if let Sb3Input::VarRef { id, name } = op2 {
                                if let Some(vk) = resolve_var_key(t_idx, Some(id), name) {
                                    if empty_init_vars.contains(&vk) && !dyn_var_keys.contains(&vk) {
                                        dyn_var_keys.insert(vk);
                                        changed = true;
                                    }
                                }
                            }
                        }
                    }
                    "operator_join" | "operator_letter_of" | "operator_length" | "operator_contains" => {
                        for inp in block.inputs.values() {
                            if let Sb3Input::VarRef { id, name } = inp {
                                if let Some(vk) = resolve_var_key(t_idx, Some(id), name) {
                                    if empty_init_vars.contains(&vk) && !dyn_var_keys.contains(&vk) {
                                        dyn_var_keys.insert(vk);
                                        changed = true;
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        if !changed {
            break;
        }
    }

    for (k, v) in vars.iter_mut() {
        if dyn_var_keys.contains(k) {
            v.ty = VarType::Value;
        }
    }
    for (k, l) in lists.iter_mut() {
        if dyn_list_keys.contains(k) {
            l.ty = ListType::Value;
        }
    }

    let f64_vars = vars.values().filter(|v| v.ty == VarType::F64).count();
    let dyn_vars = vars.len() - f64_vars;
    let f64_lists = lists.values().filter(|l| l.ty == ListType::F64).count();
    let dyn_lists = lists.len() - f64_lists;
    let f64_params = procs
        .iter()
        .flat_map(|p| p.arg_types.iter())
        .filter(|&&t| t == VarType::F64)
        .count();
    let total_params: usize = procs.iter().map(|p| p.arg_types.len()).sum();
    let dyn_params = total_params - f64_params;
    let green_flag_hats = hats
        .iter()
        .filter(|h| matches!(h.kind, HatKind::GreenFlag))
        .count();
    let broadcast_hats = hats
        .iter()
        .filter(|h| matches!(h.kind, HatKind::Broadcast(_)))
        .count();

    let report = AnalysisReport {
        total_targets: proj.targets.len(),
        total_blocks,
        f64_vars,
        dyn_vars,
        f64_lists,
        dyn_lists,
        f64_params,
        dyn_params,
        total_procs: procs.len(),
        green_flag_hats,
        broadcast_hats,
        unsupported_opcodes,
    };

    AnalyzedProject {
        vars,
        var_by_id,
        var_by_name,
        lists,
        list_by_id,
        list_by_name,
        procs,
        proc_by_code,
        hats,
        broadcasts,
        key_hats,
        stage_idx,
        report,
    }
}

fn input_is_proven_f64(
    t_idx: usize,
    target: &Sb3Target,
    input: &Sb3Input,
    dyn_vars: &BTreeSet<String>,
    dyn_lists: &BTreeSet<String>,
    procs: &[ProcInfo],
    block_to_proc: &BTreeMap<(usize, String), usize>,
    resolve_var_key: &impl Fn(usize, Option<&str>, &str) -> Option<String>,
    resolve_list_key: &impl Fn(usize, Option<&str>, &str) -> Option<String>,
) -> bool {
    if is_numeric_expr(target, input) {
        return true;
    }
    match input {
        Sb3Input::VarRef { id, name } => resolve_var_key(t_idx, Some(id), name)
            .map(|k| !dyn_vars.contains(&k))
            .unwrap_or(false),
        Sb3Input::BlockRef(bid) => {
            let Some(b) = target.blocks.get(bid) else {
                return false;
            };
            match b.opcode.as_str() {
                "data_itemoflist" => b
                    .fields
                    .get("LIST")
                    .and_then(|f| resolve_list_key(t_idx, f.id.as_deref(), &f.value))
                    .map(|k| !dyn_lists.contains(&k))
                    .unwrap_or(false),
                "argument_reporter_string_number" => {
                    if let (Some(name), Some(&p_idx)) = (
                        b.fields.get("VALUE").map(|f| &f.value),
                        block_to_proc.get(&(t_idx, bid.clone())),
                    ) {
                        if let Some(pos) = procs[p_idx].arg_names.iter().position(|n| n == name) {
                            return procs[p_idx].arg_types[pos] == VarType::F64;
                        }
                    }
                    false
                }
                _ => false,
            }
        }
        _ => false,
    }
}

pub fn is_supported_opcode(op: &str) -> bool {
    matches!(
        op,
        // Events & Procedures
        "event_whenflagclicked"
            | "event_whenbroadcastreceived"
            | "event_broadcast"
            | "event_broadcastandwait"
            | "procedures_definition"
            | "procedures_prototype"
            | "procedures_call"
            | "argument_reporter_string_number"
            | "argument_reporter_boolean"
            // Control
            | "control_repeat"
            | "control_forever"
            | "control_if"
            | "control_if_else"
            | "control_repeat_until"
            | "control_while"
            | "control_for_each"
            | "control_stop"
            | "control_wait"
            | "control_wait_until"
            // Operators
            | "operator_add"
            | "operator_subtract"
            | "operator_multiply"
            | "operator_divide"
            | "operator_mod"
            | "operator_round"
            | "operator_mathop"
            | "operator_random"
            | "operator_lt"
            | "operator_gt"
            | "operator_equals"
            | "operator_and"
            | "operator_or"
            | "operator_not"
            | "operator_join"
            | "operator_letter_of"
            | "operator_length"
            | "operator_contains"
            // Variables & Lists
            | "data_setvariableto"
            | "data_changevariableby"
            | "data_addtolist"
            | "data_deleteoflist"
            | "data_deletealloflist"
            | "data_insertatlist"
            | "data_replaceitemoflist"
            | "data_itemoflist"
            | "data_itemnumoflist"
            | "data_lengthoflist"
            | "data_listcontainsitem"
            | "data_showvariable"
            | "data_hidevariable"
            | "data_showlist"
            | "data_hidelist"
            // Motion
            | "motion_gotoxy"
            | "motion_setx"
            | "motion_sety"
            | "motion_changexby"
            | "motion_changeyby"
            | "motion_pointindirection"
            | "motion_turnright"
            | "motion_turnleft"
            | "motion_movesteps"
            | "motion_xposition"
            | "motion_yposition"
            | "motion_direction"
            | "motion_setrotationstyle"
            // Pen
            | "pen_clear"
            | "pen_penDown"
            | "pen_penUp"
            | "pen_setPenColorToColor"
            | "pen_setPenColorParamTo"
            | "pen_changePenColorParamBy"
            | "pen_setPenSizeTo"
            | "pen_changePenSizeBy"
            | "pen_setPenHueToNumber"
            | "pen_changePenHueBy"
            | "pen_stamp"
            // Looks
            | "looks_show"
            | "looks_hide"
            | "looks_setsizeto"
            | "looks_changesizeby"
            | "looks_size"
            | "looks_switchcostumeto"
            | "looks_nextcostume"
            | "looks_costumenumbername"
            | "looks_switchbackdropto"
            | "looks_backdrops"
            | "looks_backdropnumbername"
            | "looks_cleargraphiceffects"
            | "looks_seteffectto"
            | "looks_changeeffectby"
            // Sensing
            | "sensing_timer"
            | "sensing_resettimer"
            | "sensing_keypressed"
            | "sensing_keyoptions"
            | "sensing_mousedown"
            | "sensing_mousex"
            | "sensing_mousey"
            | "sensing_dayssince2000"
            | "sensing_current"
            | "sensing_touchingobject"
            | "sensing_touchingobjectmenu"
            | "sensing_of"
            | "sensing_of_object_menu"
            | "event_whenkeypressed"
    )
}
