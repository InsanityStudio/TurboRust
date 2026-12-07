//! Scratch 3.0 `.sb3` / `project.json` loader and typed AST representation.
#![allow(dead_code)]

use crate::json::{parse_json, JsonValue};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone)]
pub struct Sb3Project {
    pub targets: Vec<Sb3Target>,
}

#[derive(Debug, Clone)]
pub struct Sb3Target {
    pub name: String,
    pub is_stage: bool,
    pub variables: BTreeMap<String, (String, JsonValue)>, // id -> (name, initial_value)
    pub lists: BTreeMap<String, (String, Vec<JsonValue>)>, // id -> (name, initial_items)
    pub blocks: BTreeMap<String, Sb3Block>,
    pub x: f64,
    pub y: f64,
    pub direction: f64,
    pub size: f64,
    pub visible: bool,
    pub current_costume: usize,
    pub costume_names: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Sb3Block {
    pub id: String,
    pub opcode: String,
    pub next: Option<String>,
    pub parent: Option<String>,
    pub top_level: bool,
    pub shadow: bool,
    pub inputs: BTreeMap<String, Sb3Input>,
    pub fields: BTreeMap<String, Sb3Field>,
    pub mutation: Option<Sb3Mutation>,
}

#[derive(Debug, Clone)]
pub enum Sb3Input {
    BlockRef(String),
    Number(f64),
    StringLit(String),
    VarRef { id: String, name: String },
    ListRef { id: String, name: String },
    Empty,
}

#[derive(Debug, Clone)]
pub struct Sb3Field {
    pub value: String,
    pub id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Sb3Mutation {
    pub proccode: String,
    pub argument_ids: Vec<String>,
    pub argument_names: Vec<String>,
    pub warp: bool,
}

/// Loads either a `.sb3` zip archive or a raw `project.json` file.
pub fn load_project(path: &Path) -> Result<Sb3Project, String> {
    let raw_bytes = std::fs::read(path)
        .map_err(|e| format!("Failed to read '{}': {e}", path.display()))?;

    let json_text = if raw_bytes.starts_with(b"PK\x03\x04") {
        extract_project_json_from_sb3(path, &raw_bytes)?
    } else {
        String::from_utf8(raw_bytes).map_err(|e| format!("Invalid UTF-8 in project.json: {e}"))?
    };

    parse_project_json(&json_text)
}

fn extract_project_json_from_sb3(path: &Path, bytes: &[u8]) -> Result<String, String> {
    // Fast-path: check if project.json is stored uncompressed (method 0) in local headers
    if let Some(stored) = try_read_stored_zip_entry(bytes, "project.json") {
        return String::from_utf8(stored).map_err(|e| format!("Invalid UTF-8 in project.json: {e}"));
    }

    // Fallback for DEFLATE-compressed .sb3 archives: works natively on Windows 10/11 (bsdtar),
    // Linux/macOS (unzip or python3) with zero external Rust crate dependencies.
    if let Ok(out) = Command::new("unzip")
        .arg("-p")
        .arg(path)
        .arg("project.json")
        .output()
    {
        if out.status.success() && !out.stdout.is_empty() {
            return String::from_utf8(out.stdout)
                .map_err(|e| format!("Invalid UTF-8 from unzip: {e}"));
        }
    }

    if let Ok(out) = Command::new("tar")
        .arg("-xOf")
        .arg(path)
        .arg("project.json")
        .output()
    {
        if out.status.success() && !out.stdout.is_empty() {
            return String::from_utf8(out.stdout)
                .map_err(|e| format!("Invalid UTF-8 from tar: {e}"));
        }
    }

    if let Ok(out) = Command::new("python3")
        .arg("-c")
        .arg("import zipfile,sys; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read('project.json'))")
        .arg(path)
        .output()
    {
        if out.status.success() && !out.stdout.is_empty() {
            return String::from_utf8(out.stdout)
                .map_err(|e| format!("Invalid UTF-8 from python3: {e}"));
        }
    }

    Err(format!(
        "Could not extract project.json from '{}' (tried stored ZIP, unzip, tar, python3)",
        path.display()
    ))
}

fn try_read_stored_zip_entry(bytes: &[u8], target_name: &str) -> Option<Vec<u8>> {
    let mut pos = 0usize;
    while pos + 30 <= bytes.len() && &bytes[pos..pos + 4] == b"PK\x03\x04" {
        let method = u16::from_le_bytes([bytes[pos + 8], bytes[pos + 9]]);
        let comp_size = u32::from_le_bytes([
            bytes[pos + 18],
            bytes[pos + 19],
            bytes[pos + 20],
            bytes[pos + 21],
        ]) as usize;
        let name_len = u16::from_le_bytes([bytes[pos + 26], bytes[pos + 27]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[pos + 28], bytes[pos + 29]]) as usize;
        let name_start = pos + 30;
        let data_start = name_start + name_len + extra_len;
        if data_start + comp_size > bytes.len() {
            break;
        }
        let name = std::str::from_utf8(&bytes[name_start..name_start + name_len]).ok()?;
        if name == target_name && method == 0 {
            return Some(bytes[data_start..data_start + comp_size].to_vec());
        }
        if comp_size == 0 && (u16::from_le_bytes([bytes[pos + 6], bytes[pos + 7]]) & 0x08) != 0 {
            break; // data descriptor present; fall back to unzip/tar
        }
        pos = data_start + comp_size;
    }
    None
}

pub fn parse_project_json(json_text: &str) -> Result<Sb3Project, String> {
    let root = parse_json(json_text)?;
    let targets_arr = root
        .get("targets")
        .and_then(|v| v.as_arr())
        .ok_or_else(|| "Missing 'targets' array in project.json".to_string())?;

    let mut targets = Vec::with_capacity(targets_arr.len());
    for t_val in targets_arr {
        targets.push(parse_target(t_val)?);
    }
    Ok(Sb3Project { targets })
}

fn parse_target(v: &JsonValue) -> Result<Sb3Target, String> {
    let name = v
        .get("name")
        .and_then(|x| x.as_str())
        .unwrap_or("Sprite")
        .to_string();
    let is_stage = v.get("isStage").and_then(|x| x.as_bool()).unwrap_or(false);

    let mut variables = BTreeMap::new();
    if let Some(vars_obj) = v.get("variables").and_then(|x| x.as_obj()) {
        for (id, arr_val) in vars_obj {
            if let Some(arr) = arr_val.as_arr() {
                if arr.len() >= 2 {
                    let vname = arr[0].as_str().unwrap_or(id).to_string();
                    variables.insert(id.clone(), (vname, arr[1].clone()));
                }
            }
        }
    }

    let mut lists = BTreeMap::new();
    if let Some(lists_obj) = v.get("lists").and_then(|x| x.as_obj()) {
        for (id, arr_val) in lists_obj {
            if let Some(arr) = arr_val.as_arr() {
                if arr.len() >= 2 {
                    let lname = arr[0].as_str().unwrap_or(id).to_string();
                    let items = arr[1].as_arr().map(|a| a.to_vec()).unwrap_or_default();
                    lists.insert(id.clone(), (lname, items));
                }
            }
        }
    }

    let mut blocks = BTreeMap::new();
    if let Some(blocks_obj) = v.get("blocks").and_then(|x| x.as_obj()) {
        for (id, b_val) in blocks_obj {
            // Scratch can store top-level variable/list reporters as arrays; skip non-objects
            if b_val.as_obj().is_some() {
                blocks.insert(id.clone(), parse_block(id, b_val));
            }
        }
    }

    let mut costume_names = Vec::new();
    if let Some(costumes) = v.get("costumes").and_then(|x| x.as_arr()) {
        for c in costumes {
            costume_names.push(
                c.get("name")
                    .and_then(|x| x.as_str())
                    .unwrap_or("costume")
                    .to_string(),
            );
        }
    }

    Ok(Sb3Target {
        name,
        is_stage,
        variables,
        lists,
        blocks,
        x: v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0),
        y: v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0),
        direction: v.get("direction").and_then(|x| x.as_f64()).unwrap_or(90.0),
        size: v.get("size").and_then(|x| x.as_f64()).unwrap_or(100.0),
        visible: v.get("visible").and_then(|x| x.as_bool()).unwrap_or(true),
        current_costume: v
            .get("currentCostume")
            .and_then(|x| x.as_f64())
            .map(|n| n.max(0.0) as usize)
            .unwrap_or(0),
        costume_names,
    })
}

fn parse_block(id: &str, v: &JsonValue) -> Sb3Block {
    let opcode = v
        .get("opcode")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let next = v.get("next").and_then(|x| x.as_str()).map(|s| s.to_string());
    let parent = v
        .get("parent")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let top_level = v
        .get("topLevel")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let shadow = v.get("shadow").and_then(|x| x.as_bool()).unwrap_or(false);

    let mut inputs = BTreeMap::new();
    if let Some(inps) = v.get("inputs").and_then(|x| x.as_obj()) {
        for (k, iv) in inps {
            inputs.insert(k.clone(), parse_input(iv));
        }
    }

    let mut fields = BTreeMap::new();
    if let Some(flds) = v.get("fields").and_then(|x| x.as_obj()) {
        for (k, fv) in flds {
            if let Some(arr) = fv.as_arr() {
                let value = arr
                    .first()
                    .and_then(|x| match x {
                        JsonValue::Str(s) => Some(s.clone()),
                        JsonValue::Num(n) => Some(n.to_string()),
                        _ => None,
                    })
                    .unwrap_or_default();
                let fid = arr
                    .get(1)
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string());
                fields.insert(k.clone(), Sb3Field { value, id: fid });
            }
        }
    }

    let mutation = v.get("mutation").and_then(parse_mutation);

    Sb3Block {
        id: id.to_string(),
        opcode,
        next,
        parent,
        top_level,
        shadow,
        inputs,
        fields,
        mutation,
    }
}

fn parse_input(v: &JsonValue) -> Sb3Input {
    let arr = match v.as_arr() {
        Some(a) if a.len() >= 2 => a,
        _ => return Sb3Input::Empty,
    };
    let val = &arr[1];
    match val {
        JsonValue::Null => Sb3Input::Empty,
        JsonValue::Str(block_id) => Sb3Input::BlockRef(block_id.clone()),
        JsonValue::Arr(lit) if lit.len() >= 2 => {
            let tag = lit[0].as_f64().unwrap_or(0.0) as i32;
            match tag {
                4..=8 => {
                    // Number, positive num, positive int, int, angle
                    if let Some(n) = lit[1].as_f64() {
                        Sb3Input::Number(n)
                    } else if let Some(s) = lit[1].as_str() {
                        if let Ok(n) = s.trim().parse::<f64>() {
                            Sb3Input::Number(n)
                        } else {
                            Sb3Input::StringLit(s.to_string())
                        }
                    } else {
                        Sb3Input::Number(0.0)
                    }
                }
                9 | 10 | 11 => {
                    // Color, String, Broadcast
                    let s = match &lit[1] {
                        JsonValue::Str(s) => s.clone(),
                        JsonValue::Num(n) => n.to_string(),
                        _ => String::new(),
                    };
                    Sb3Input::StringLit(s)
                }
                12 => {
                    // Variable [12, name, id]
                    let name = lit[1].as_str().unwrap_or("").to_string();
                    let id = lit
                        .get(2)
                        .and_then(|x| x.as_str())
                        .unwrap_or(&name)
                        .to_string();
                    Sb3Input::VarRef { id, name }
                }
                13 => {
                    // List [13, name, id]
                    let name = lit[1].as_str().unwrap_or("").to_string();
                    let id = lit
                        .get(2)
                        .and_then(|x| x.as_str())
                        .unwrap_or(&name)
                        .to_string();
                    Sb3Input::ListRef { id, name }
                }
                _ => Sb3Input::Empty,
            }
        }
        _ => Sb3Input::Empty,
    }
}

fn parse_mutation(v: &JsonValue) -> Option<Sb3Mutation> {
    let proccode = v.get("proccode").and_then(|x| x.as_str())?.to_string();
    let parse_json_str_arr = |key: &str| -> Vec<String> {
        let Some(raw) = v.get(key).and_then(|x| x.as_str()) else {
            return Vec::new();
        };
        parse_json(raw)
            .ok()
            .and_then(|j| {
                j.as_arr().map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
            })
            .unwrap_or_default()
    };
    let argument_ids = parse_json_str_arr("argumentids");
    let argument_names = parse_json_str_arr("argumentnames");
    let warp = v.get("warp").and_then(|x| x.as_bool()).unwrap_or(false);
    Some(Sb3Mutation {
        proccode,
        argument_ids,
        argument_names,
        warp,
    })
}
