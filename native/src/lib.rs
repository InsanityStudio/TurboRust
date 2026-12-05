#![deny(clippy::all)]

use md5::{Digest, Md5};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use rayon::prelude::*;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[napi(object)]
pub struct AssetEntry {
    pub filename: String,
    pub data: Buffer,
    pub md5: String,
    pub width: u32,
    pub height: u32,
}

#[napi(object)]
pub struct Sb3ProjectData {
    pub project_json: String,
    pub assets: Vec<AssetEntry>,
    pub asset_count: u32,
    pub total_bytes: f64,
}

#[napi(object)]
pub struct AssetInput {
    pub filename: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct SaveResult {
    pub bytes_written: f64,
    pub asset_count: u32,
    pub project_json_bytes: u32,
}

fn compute_md5_hex(data: &[u8]) -> String {
    let digest = Md5::digest(data);
    let mut out = String::with_capacity(32);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{:02x}", byte);
    }
    out
}

fn is_project_json_entry(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./");
    if trimmed == "project.json" {
        return true;
    }
    if let Some((prefix, rest)) = trimmed.split_once('/') {
        return !prefix.is_empty() && rest == "project.json";
    }
    false
}

fn is_already_compressed_extension(filename: &str) -> bool {
    match Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png" | "jpg" | "jpeg" | "gif" | "mp3" | "ogg" | "webp" | "woff2" | "mp4") => true,
        _ => false,
    }
}

pub struct ExtractedRawProject {
    project_json: String,
    assets: Vec<(String, Vec<u8>, String, u32, u32)>,
    total_bytes: u64,
}

/// Fast header-only dimension probe (reads ~24-64 bytes without decompressing image pixels).
fn probe_asset_dimensions(filename: &str, data: &[u8]) -> (u32, u32) {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp") => {
            let explicit = match ext.as_deref() {
                Some("png") => Some(image::ImageFormat::Png),
                Some("jpg" | "jpeg") => Some(image::ImageFormat::Jpeg),
                Some("webp") => Some(image::ImageFormat::WebP),
                Some("gif") => Some(image::ImageFormat::Gif),
                Some("bmp") => Some(image::ImageFormat::Bmp),
                _ => None,
            };
            let dims = if let Some(fmt) = explicit {
                image::ImageReader::with_format(Cursor::new(data), fmt)
                    .into_dimensions()
                    .or_else(|_| {
                        image::ImageReader::new(Cursor::new(data))
                            .with_guessed_format()
                            .map_err(|_| {
                                image::ImageError::Unsupported(
                                    image::error::UnsupportedError::from_format_and_kind(
                                        image::error::ImageFormatHint::Unknown,
                                        image::error::UnsupportedErrorKind::Format(
                                            image::error::ImageFormatHint::Unknown,
                                        ),
                                    ),
                                )
                            })
                            .and_then(|r| r.into_dimensions())
                    })
            } else {
                image::ImageReader::new(Cursor::new(data))
                    .with_guessed_format()
                    .ok()
                    .and_then(|r| r.into_dimensions().ok())
                    .ok_or(())
                    .map_err(|_| {
                        image::ImageError::Unsupported(
                            image::error::UnsupportedError::from_format_and_kind(
                                image::error::ImageFormatHint::Unknown,
                                image::error::UnsupportedErrorKind::Format(
                                    image::error::ImageFormatHint::Unknown,
                                ),
                            ),
                        )
                    })
            };
            match dims {
                Ok((w, h)) if w > 0 && h > 0 && w <= MAX_DECODE_DIMENSION && h <= MAX_DECODE_DIMENSION => {
                    (w, h)
                }
                _ => (0, 0),
            }
        }
        Some("svg") => match parse_svg_view_box(data) {
            Some((_, _, w, h)) if w > 0.0 && h > 0.0 => (w.ceil() as u32, h.ceil() as u32),
            _ => (0, 0),
        },
        _ => (0, 0),
    }
}

fn load_sb3_impl(file_path: &str) -> std::result::Result<ExtractedRawProject, String> {
    let archive_bytes =
        fs::read(file_path).map_err(|e| format!("Failed to read .sb3 file '{file_path}': {e}"))?;

    let entries: Vec<(usize, String)> = {
        let mut archive = ZipArchive::new(Cursor::new(archive_bytes.as_slice()))
            .map_err(|e| format!("Invalid .sb3 zip archive '{file_path}': {e}"))?;
        let mut list = Vec::with_capacity(archive.len());
        for i in 0..archive.len() {
            let entry = archive
                .by_index_raw(i)
                .map_err(|e| format!("Failed to inspect zip entry {i}: {e}"))?;
            if entry.is_dir() {
                continue;
            }
            list.push((i, entry.name().to_string()));
        }
        list
    };

    let extracted: std::result::Result<Vec<(String, Vec<u8>, String, u32, u32)>, String> = entries
        .par_iter()
        .map_init(
            || ZipArchive::new(Cursor::new(archive_bytes.as_slice())),
            |archive_res, (idx, name)| {
                let archive = archive_res
                    .as_mut()
                    .map_err(|e| format!("Failed to open zip archive in worker: {e}"))?;
                let mut file = archive
                    .by_index(*idx)
                    .map_err(|e| format!("Failed to open zip entry '{name}': {e}"))?;
                let reserve = (file.size() as usize).min(64 * 1024 * 1024);
                let mut buf = Vec::with_capacity(reserve);
                file.read_to_end(&mut buf)
                    .map_err(|e| format!("Failed to decompress '{name}': {e}"))?;
                let (md5_hex, width, height) = if is_project_json_entry(name) {
                    (String::new(), 0, 0)
                } else {
                    let md5 = compute_md5_hex(&buf);
                    let (w, h) = probe_asset_dimensions(name, &buf);
                    (md5, w, h)
                };
                Ok((name.clone(), buf, md5_hex, width, height))
            },
        )
        .collect();

    let extracted = extracted?;
    let mut raw_project_json: Option<Vec<u8>> = None;
    let mut assets = Vec::with_capacity(extracted.len().saturating_sub(1));
    let mut total_bytes: u64 = 0;

    for (name, data, md5_hex, width, height) in extracted {
        total_bytes += data.len() as u64;
        if raw_project_json.is_none() && is_project_json_entry(&name) {
            raw_project_json = Some(data);
        } else {
            assets.push((name, data, md5_hex, width, height));
        }
    }

    let raw_json = raw_project_json
        .ok_or_else(|| format!("Archive '{file_path}' does not contain project.json"))?;

    // Validate and minify project.json using serde_json
    let parsed: serde_json::Value = serde_json::from_slice(&raw_json)
        .map_err(|e| format!("Invalid project.json in '{file_path}': {e}"))?;

    if !parsed.is_object() {
        return Err(format!("project.json in '{file_path}' is not a JSON object"));
    }

    let minified_json = serde_json::to_string(&parsed)
        .map_err(|e| format!("Failed to serialize minified project.json: {e}"))?;

    Ok(ExtractedRawProject {
        project_json: minified_json,
        assets,
        total_bytes,
    })
}

fn save_sb3_impl(
    file_path: &str,
    project_json: &str,
    assets: Vec<(String, Vec<u8>)>,
) -> std::result::Result<SaveResult, String> {
    // Validate and minify project.json
    let parsed: serde_json::Value = serde_json::from_str(project_json)
        .map_err(|e| format!("Invalid project.json passed to save_sb3_fast: {e}"))?;
    if !parsed.is_object() {
        return Err("project.json must be a JSON object".to_string());
    }
    let minified_json_bytes = serde_json::to_vec(&parsed)
        .map_err(|e| format!("Failed to minify project.json: {e}"))?;
    let project_json_bytes = minified_json_bytes.len() as u32;

    // Deduplicate entries by filename (project.json always comes first)
    let mut seen: HashSet<String> = HashSet::with_capacity(assets.len() + 1);
    seen.insert("project.json".to_string());

    let mut work_items: Vec<(String, Vec<u8>)> = Vec::with_capacity(assets.len() + 1);
    work_items.push(("project.json".to_string(), minified_json_bytes));

    for (filename, data) in assets {
        let clean_name = filename.replace('\\', "/");
        if clean_name.is_empty() || seen.contains(&clean_name) {
            continue;
        }
        seen.insert(clean_name.clone());
        work_items.push((clean_name, data));
    }

    let asset_count = (work_items.len().saturating_sub(1)) as u32;

    // Compress each entry in parallel into a single-entry in-memory zip buffer
    let compressed_entries: std::result::Result<Vec<Vec<u8>>, String> = work_items
        .into_par_iter()
        .map(|(filename, data)| {
            let options = if is_already_compressed_extension(&filename) {
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored)
            } else {
                SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Deflated)
                    .compression_level(Some(6))
            };
            let mut cursor = Cursor::new(Vec::with_capacity(data.len().min(4 * 1024 * 1024) + 128));
            {
                let mut writer = ZipWriter::new(&mut cursor);
                writer
                    .start_file(&filename, options)
                    .map_err(|e| format!("Failed to start zip entry '{filename}': {e}"))?;
                writer
                    .write_all(&data)
                    .map_err(|e| format!("Failed to write zip entry '{filename}': {e}"))?;
                writer
                    .finish()
                    .map_err(|e| format!("Failed to finish zip entry '{filename}': {e}"))?;
            }
            Ok(cursor.into_inner())
        })
        .collect();

    let compressed_entries = compressed_entries?;

    // Write final archive atomically via a temporary sibling file
    let target_path = PathBuf::from(file_path);
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create output directory: {e}"))?;
        }
    }

    let tmp_name = format!(
        ".{}.turborust-tmp-{}-{}",
        target_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("project.sb3"),
        std::process::id(),
        TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let tmp_path = match target_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join(tmp_name),
        _ => PathBuf::from(tmp_name),
    };

    let write_res: std::result::Result<u64, String> = (|| {
        let out_file = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create temp file '{}': {e}", tmp_path.display()))?;
        let mut zip_writer = ZipWriter::new(BufWriter::with_capacity(256 * 1024, out_file));

        for entry_zip in &compressed_entries {
            let mut single_archive = ZipArchive::new(Cursor::new(entry_zip.as_slice()))
                .map_err(|e| format!("Failed to read compressed entry buffer: {e}"))?;
            let zip_file = single_archive
                .by_index(0)
                .map_err(|e| format!("Failed to access compressed entry: {e}"))?;
            zip_writer
                .raw_copy_file(zip_file)
                .map_err(|e| format!("Failed to copy compressed entry to archive: {e}"))?;
        }

        let mut buf_writer = zip_writer
            .finish()
            .map_err(|e| format!("Failed to finalize .sb3 archive: {e}"))?;
        buf_writer
            .flush()
            .map_err(|e| format!("Failed to flush .sb3 archive: {e}"))?;
        let inner_file = buf_writer
            .into_inner()
            .map_err(|e| format!("Failed to unwrap file writer: {e}"))?;
        inner_file
            .sync_all()
            .map_err(|e| format!("Failed to sync .sb3 archive to disk: {e}"))?;
        let metadata = inner_file
            .metadata()
            .map_err(|e| format!("Failed to read metadata of saved .sb3: {e}"))?;
        Ok(metadata.len())
    })();

    let bytes_written = match write_res {
        Ok(len) => len,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
    };

    if let Err(e) = fs::rename(&tmp_path, &target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to finalize rename to '{file_path}': {e}"));
    }

    Ok(SaveResult {
        bytes_written: bytes_written as f64,
        asset_count,
        project_json_bytes,
    })
}

/// Parallel `.sb3` extraction: reads the archive, decompresses all assets in parallel
/// using `rayon`, validates/minifies `project.json` via `serde_json`, and returns
/// the minified JSON string plus extracted asset filenames, raw `Buffer`s, and MD5 digests.
#[napi]
pub fn load_sb3_fast(file_path: String) -> Result<Sb3ProjectData> {
    let raw = load_sb3_impl(&file_path).map_err(|e| Error::new(Status::GenericFailure, e))?;
    let assets: Vec<AssetEntry> = raw
        .assets
        .into_iter()
        .map(|(filename, data, md5, width, height)| AssetEntry {
            filename,
            data: Buffer::from(data),
            md5,
            width,
            height,
        })
        .collect();
    let asset_count = assets.len() as u32;
    Ok(Sb3ProjectData {
        project_json: raw.project_json,
        assets,
        asset_count,
        total_bytes: raw.total_bytes as f64,
    })
}

/// Parallel `.sb3` packaging: validates/minifies `project.json` and compresses/packs
/// all assets into a valid `.sb3` zip archive atomically.
#[napi]
pub fn save_sb3_fast(
    file_path: String,
    project_json: String,
    assets: Vec<AssetInput>,
) -> Result<SaveResult> {
    let owned_assets: Vec<(String, Vec<u8>)> = assets
        .into_iter()
        .map(|a| (a.filename, a.data.to_vec()))
        .collect();
    save_sb3_impl(&file_path, &project_json, owned_assets)
        .map_err(|e| Error::new(Status::GenericFailure, e))
}

pub struct LoadSb3Task {
    file_path: String,
}

impl Task for LoadSb3Task {
    type Output = ExtractedRawProject;
    type JsValue = Sb3ProjectData;

    fn compute(&mut self) -> Result<Self::Output> {
        load_sb3_impl(&self.file_path).map_err(|e| Error::new(Status::GenericFailure, e))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        let assets: Vec<AssetEntry> = output
            .assets
            .into_iter()
            .map(|(filename, data, md5, width, height)| AssetEntry {
                filename,
                data: Buffer::from(data),
                md5,
                width,
                height,
            })
            .collect();
        let asset_count = assets.len() as u32;
        Ok(Sb3ProjectData {
            project_json: output.project_json,
            assets,
            asset_count,
            total_bytes: output.total_bytes as f64,
        })
    }
}

/// Async non-blocking variant of `load_sb3_fast` for Electron main process IPC.
#[napi]
pub fn load_sb3_fast_async(file_path: String) -> AsyncTask<LoadSb3Task> {
    AsyncTask::new(LoadSb3Task { file_path })
}

pub struct SaveSb3Task {
    file_path: String,
    project_json: String,
    assets: Vec<(String, Vec<u8>)>,
}

impl Task for SaveSb3Task {
    type Output = SaveResult;
    type JsValue = SaveResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let assets = std::mem::take(&mut self.assets);
        save_sb3_impl(&self.file_path, &self.project_json, assets)
            .map_err(|e| Error::new(Status::GenericFailure, e))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Async non-blocking variant of `save_sb3_fast` for Electron main process IPC.
#[napi]
pub fn save_sb3_fast_async(
    file_path: String,
    project_json: String,
    assets: Vec<AssetInput>,
) -> AsyncTask<SaveSb3Task> {
    let owned_assets: Vec<(String, Vec<u8>)> = assets
        .into_iter()
        .map(|a| (a.filename, a.data.to_vec()))
        .collect();
    AsyncTask::new(SaveSb3Task {
        file_path,
        project_json,
        assets: owned_assets,
    })
}

// ============================================================================
// Parallel SVG Rasterization (resvg) & Bitmap Costume Decoding (image)
// ============================================================================

const MAX_DECODE_DIMENSION: u32 = 8192;
const MAX_COSTUME_RGBA_BYTES: usize = 16 * 1024 * 1024;
const MAX_SOUND_PCM_BYTES: usize = 16 * 1024 * 1024;
const MAX_STREAM_SOUND_PCM_BYTES: usize = 256 * 1024 * 1024;

static SYSTEM_FONT_DB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();

fn get_font_db() -> Arc<resvg::usvg::fontdb::Database> {
    SYSTEM_FONT_DB
        .get_or_init(|| {
            let mut db = resvg::usvg::fontdb::Database::new();
            db.load_system_fonts();
            Arc::new(db)
        })
        .clone()
}

#[napi(object)]
pub struct CostumeInput {
    pub asset_id: String,
    /// Asset format/extension, e.g. "png", "jpg", "jpeg", "webp", "svg"
    pub format: String,
    pub data: Buffer,
    /// Optional rasterization scale factor for SVG costumes (default 1.0)
    pub scale: Option<f64>,
}

#[napi(object)]
pub struct DecodedCostume {
    pub asset_id: String,
    pub width: u32,
    pub height: u32,
    pub rgba: Buffer,
    /// Optional SVG viewBox metrics extracted in Rust so renderer can skip DOMParser
    pub has_view_box: bool,
    pub view_box_x: f64,
    pub view_box_y: f64,
    pub view_box_width: f64,
    pub view_box_height: f64,
    /// Present if decoding this specific costume failed (allows per-costume JS fallback)
    pub error: Option<String>,
}

pub struct RawDecodedCostume {
    pub asset_id: String,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub has_view_box: bool,
    pub view_box_x: f64,
    pub view_box_y: f64,
    pub view_box_width: f64,
    pub view_box_height: f64,
    pub error: Option<String>,
}

fn parse_svg_view_box(svg_bytes: &[u8]) -> Option<(f64, f64, f64, f64)> {
    let text = std::str::from_utf8(svg_bytes).ok()?;
    let lower = text.to_ascii_lowercase();
    let svg_start = lower.find("<svg")?;
    let after_svg = &text[svg_start..];
    // Find closing '>' of the opening <svg ...> tag while respecting quotes
    let mut in_quote: Option<u8> = None;
    let mut tag_end = None;
    for (idx, b) in after_svg.bytes().enumerate() {
        if let Some(q) = in_quote {
            if b == q {
                in_quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            in_quote = Some(b);
        } else if b == b'>' {
            tag_end = Some(idx);
            break;
        }
    }
    let open_tag = &after_svg[..tag_end?];
    let open_lower = open_tag.to_ascii_lowercase();
    let vb_pos = open_lower.find("viewbox")?;
    let mut rest = open_tag[vb_pos + 7..].trim_start();
    if !rest.starts_with('=') {
        return None;
    }
    rest = rest[1..].trim_start();
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    rest = &rest[1..];
    let end_quote = rest.find(quote)?;
    let vb_val = &rest[..end_quote];
    let nums: Vec<f64> = vb_val
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .map(|s| s.parse::<f64>().ok())
        .collect::<Option<Vec<f64>>>()?;
    if nums.len() != 4 {
        return None;
    }
    let (x, y, w, h) = (nums[0], nums[1], nums[2], nums[3]);
    if x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
        Some((x, y, w, h))
    } else {
        None
    }
}

fn has_unsupported_svg_features(svg_bytes: &[u8]) -> bool {
    let lower = String::from_utf8_lossy(svg_bytes).to_ascii_lowercase();
    lower.contains("<foreignobject")
        || lower.contains("<script")
        || lower.contains("<animate")
        || lower.contains("<set ")
}

fn decode_svg_rgba(
    data: &[u8],
    scale: f64,
    fontdb: &Arc<resvg::usvg::fontdb::Database>,
) -> std::result::Result<(u32, u32, Vec<u8>, Option<(f64, f64, f64, f64)>), String> {
    if !scale.is_finite() || scale <= 0.0 || scale > 32.0 {
        return Err(format!("Invalid SVG scale factor: {scale}"));
    }
    if has_unsupported_svg_features(data) {
        return Err("SVG uses features requiring browser fallback".to_string());
    }

    let mut opt = resvg::usvg::Options::default();
    opt.fontdb = Arc::clone(fontdb);

    let tree = resvg::usvg::Tree::from_data(data, &opt)
        .map_err(|e| format!("usvg parse failed: {e}"))?;

    let size = tree.size();
    let src_w = size.width() as f64;
    let src_h = size.height() as f64;
    if !src_w.is_finite() || !src_h.is_finite() || src_w <= 0.0 || src_h <= 0.0 {
        return Err("SVG has zero or non-finite dimensions".to_string());
    }

    let pixel_w = (src_w * scale).ceil().max(1.0) as u32;
    let pixel_h = (src_h * scale).ceil().max(1.0) as u32;
    if pixel_w > MAX_DECODE_DIMENSION || pixel_h > MAX_DECODE_DIMENSION {
        return Err(format!(
            "Rasterized SVG dimensions ({pixel_w}x{pixel_h}) exceed limit ({MAX_DECODE_DIMENSION})"
        ));
    }
    let rgba_bytes = (pixel_w as usize)
        .saturating_mul(pixel_h as usize)
        .saturating_mul(4);
    if rgba_bytes > MAX_COSTUME_RGBA_BYTES {
        return Err(format!(
            "Rasterized SVG buffer ({rgba_bytes} bytes) exceeds IPC cap ({MAX_COSTUME_RGBA_BYTES})"
        ));
    }

    let mut pixmap = resvg::tiny_skia::Pixmap::new(pixel_w, pixel_h)
        .ok_or_else(|| format!("Failed to allocate pixmap {pixel_w}x{pixel_h}"))?;

    let sx = (pixel_w as f32) / size.width();
    let sy = (pixel_h as f32) / size.height();
    let transform = resvg::tiny_skia::Transform::from_scale(sx, sy);

    resvg::render(&tree, transform, &mut pixmap.as_mut());

    // Convert premultiplied RGBA8 (tiny-skia) -> straight RGBA8 (ImageData / Scratch Silhouette)
    let mut rgba = Vec::with_capacity((pixel_w as usize) * (pixel_h as usize) * 4);
    for px in pixmap.pixels() {
        let demul = px.demultiply();
        rgba.push(demul.red());
        rgba.push(demul.green());
        rgba.push(demul.blue());
        rgba.push(demul.alpha());
    }

    // Only report fast viewBox if parsed viewBox dimensions match usvg's resolved size closely
    let fast_view_box = parse_svg_view_box(data).filter(|&(_, _, vw, vh)| {
        (vw - src_w).abs() <= 1.0 && (vh - src_h).abs() <= 1.0
    });

    Ok((pixel_w, pixel_h, rgba, fast_view_box))
}

fn decode_bitmap_rgba(
    data: &[u8],
    format_hint: &str,
) -> std::result::Result<(u32, u32, Vec<u8>), String> {
    let explicit_format = match format_hint {
        "png" => Some(image::ImageFormat::Png),
        "jpg" | "jpeg" => Some(image::ImageFormat::Jpeg),
        "webp" => Some(image::ImageFormat::WebP),
        "gif" => Some(image::ImageFormat::Gif),
        "bmp" => Some(image::ImageFormat::Bmp),
        _ => None,
    };

    let dyn_img = match explicit_format {
        Some(fmt) => image::load_from_memory_with_format(data, fmt)
            .or_else(|_| image::load_from_memory(data)),
        None => image::load_from_memory(data),
    }
    .map_err(|e| format!("Failed to decode bitmap ({format_hint}): {e}"))?;

    let (w, h) = (dyn_img.width(), dyn_img.height());
    if w == 0 || h == 0 || w > MAX_DECODE_DIMENSION || h > MAX_DECODE_DIMENSION {
        return Err(format!(
            "Decoded bitmap dimensions ({w}x{h}) out of supported range"
        ));
    }
    let rgba_bytes = (w as usize).saturating_mul(h as usize).saturating_mul(4);
    if rgba_bytes > MAX_COSTUME_RGBA_BYTES {
        return Err(format!(
            "Decoded bitmap buffer ({rgba_bytes} bytes) exceeds IPC cap ({MAX_COSTUME_RGBA_BYTES})"
        ));
    }

    let rgba_img = dyn_img.to_rgba8();
    Ok((w, h, rgba_img.into_raw()))
}

fn decode_costumes_impl(
    items: Vec<(String, String, Vec<u8>, f64)>,
) -> Vec<RawDecodedCostume> {
    let has_svg = items.iter().any(|(_, fmt, _, _)| fmt == "svg");
    let fontdb = if has_svg { Some(get_font_db()) } else { None };

    items
        .into_par_iter()
        .map(|(asset_id, fmt, data, scale)| {
            let res = if fmt == "svg" {
                let db = fontdb.as_ref().expect("fontdb initialized for svg batch");
                decode_svg_rgba(&data, scale, db)
            } else {
                decode_bitmap_rgba(&data, &fmt).map(|(w, h, rgba)| (w, h, rgba, None))
            };

            match res {
                Ok((width, height, rgba, vb)) => {
                    let (has_view_box, view_box_x, view_box_y, view_box_width, view_box_height) =
                        match vb {
                            Some((x, y, w, h)) => (true, x, y, w, h),
                            None => (false, 0.0, 0.0, 0.0, 0.0),
                        };
                    RawDecodedCostume {
                        asset_id,
                        width,
                        height,
                        rgba,
                        has_view_box,
                        view_box_x,
                        view_box_y,
                        view_box_width,
                        view_box_height,
                        error: None,
                    }
                }
                Err(err) => RawDecodedCostume {
                    asset_id,
                    width: 0,
                    height: 0,
                    rgba: Vec::new(),
                    has_view_box: false,
                    view_box_x: 0.0,
                    view_box_y: 0.0,
                    view_box_width: 0.0,
                    view_box_height: 0.0,
                    error: Some(err),
                },
            }
        })
        .collect()
}

fn normalize_costume_inputs(assets: Vec<CostumeInput>) -> Vec<(String, String, Vec<u8>, f64)> {
    assets
        .into_iter()
        .map(|item| {
            let fmt = item
                .format
                .trim()
                .trim_start_matches('.')
                .to_ascii_lowercase();
            let scale = item.scale.unwrap_or(1.0);
            (item.asset_id, fmt, item.data.to_vec(), scale)
        })
        .collect()
}

/// Parallel bitmap (PNG/JPEG/WebP/GIF/BMP) decoding and SVG rasterization via `resvg` + `rayon`.
/// Returns raw straight `RGBA8` pixel buffers for each costume.
#[napi]
pub fn decode_costumes_fast(assets: Vec<CostumeInput>) -> Result<Vec<DecodedCostume>> {
    let raw_items = normalize_costume_inputs(assets);
    let decoded = decode_costumes_impl(raw_items);
    Ok(decoded
        .into_iter()
        .map(|item| DecodedCostume {
            asset_id: item.asset_id,
            width: item.width,
            height: item.height,
            rgba: Buffer::from(item.rgba),
            has_view_box: item.has_view_box,
            view_box_x: item.view_box_x,
            view_box_y: item.view_box_y,
            view_box_width: item.view_box_width,
            view_box_height: item.view_box_height,
            error: item.error,
        })
        .collect())
}

pub struct DecodeCostumesTask {
    items: Vec<(String, String, Vec<u8>, f64)>,
}

impl Task for DecodeCostumesTask {
    type Output = Vec<RawDecodedCostume>;
    type JsValue = Vec<DecodedCostume>;

    fn compute(&mut self) -> Result<Self::Output> {
        let items = std::mem::take(&mut self.items);
        Ok(decode_costumes_impl(items))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output
            .into_iter()
            .map(|item| DecodedCostume {
                asset_id: item.asset_id,
                width: item.width,
                height: item.height,
                rgba: Buffer::from(item.rgba),
                has_view_box: item.has_view_box,
                view_box_x: item.view_box_x,
                view_box_y: item.view_box_y,
                view_box_width: item.view_box_width,
                view_box_height: item.view_box_height,
                error: item.error,
            })
            .collect())
    }
}

/// Fast native Rust `96x72` PNG thumbnail generator for the Costume Editor sidebar.
/// Eliminates Chromium full-resolution image decode & downscale stutter on 3,500+ costume projects.
fn generate_thumbnail_png_impl(data: &[u8], format_hint: &str, max_w: u32, max_h: u32) -> std::result::Result<Vec<u8>, String> {
    let fmt_lower = format_hint.trim().trim_start_matches('.').to_ascii_lowercase();
    let explicit_format = match fmt_lower.as_str() {
        "png" => Some(image::ImageFormat::Png),
        "jpg" | "jpeg" => Some(image::ImageFormat::Jpeg),
        "webp" => Some(image::ImageFormat::WebP),
        "gif" => Some(image::ImageFormat::Gif),
        "bmp" => Some(image::ImageFormat::Bmp),
        _ => None,
    };

    let dyn_img = match explicit_format {
        Some(fmt) => image::load_from_memory_with_format(data, fmt)
            .or_else(|_| image::load_from_memory(data)),
        None => image::load_from_memory(data),
    }
    .map_err(|e| format!("Thumbnail decode failed ({fmt_lower}): {e}"))?;

    let (w, h) = (dyn_img.width(), dyn_img.height());
    if w == 0 || h == 0 || w > MAX_DECODE_DIMENSION || h > MAX_DECODE_DIMENSION {
        return Err("Invalid dimensions for thumbnail".to_string());
    }

    let thumb = if w > max_w || h > max_h {
        dyn_img.thumbnail(max_w.max(16), max_h.max(16))
    } else {
        dyn_img
    };

    let mut out = Cursor::new(Vec::with_capacity(4096));
    thumb
        .write_to(&mut out, image::ImageFormat::Png)
        .map_err(|e| format!("Thumbnail PNG encode failed: {e}"))?;
    Ok(out.into_inner())
}

pub struct GenerateThumbTask {
    data: Vec<u8>,
    format: String,
    max_w: u32,
    max_h: u32,
}

impl Task for GenerateThumbTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        generate_thumbnail_png_impl(&self.data, &self.format, self.max_w, self.max_h)
            .map_err(|e| Error::new(Status::GenericFailure, e))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn generate_thumbnail_png_fast_async(
    data: Buffer,
    format: String,
    max_w: Option<u32>,
    max_h: Option<u32>,
) -> AsyncTask<GenerateThumbTask> {
    AsyncTask::new(GenerateThumbTask {
        data: data.to_vec(),
        format,
        max_w: max_w.unwrap_or(96),
        max_h: max_h.unwrap_or(72),
    })
}

#[napi]
pub fn generate_thumbnail_png_fast(
    data: Buffer,
    format: String,
    max_w: Option<u32>,
    max_h: Option<u32>,
) -> Result<Buffer> {
    let png = generate_thumbnail_png_impl(
        &data,
        &format,
        max_w.unwrap_or(96),
        max_h.unwrap_or(72),
    )
    .map_err(|e| Error::new(Status::GenericFailure, e))?;
    Ok(Buffer::from(png))
}

/// Async non-blocking variant of `decode_costumes_fast` for Electron main process IPC.
#[napi]
pub fn decode_costumes_fast_async(assets: Vec<CostumeInput>) -> AsyncTask<DecodeCostumesTask> {
    AsyncTask::new(DecodeCostumesTask {
        items: normalize_costume_inputs(assets),
    })
}

// ============================================================================
// Parallel Audio Decoding (MP3 / WAV / ADPCM / OGG via symphonia + rayon)
// ============================================================================

#[napi(object)]
pub struct SoundInput {
    pub asset_id: String,
    pub format: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct DecodedSound {
    pub asset_id: String,
    pub sample_rate: u32,
    pub channels: u32,
    pub frames: u32,
    /// Planar little-endian IEEE 754 f32 samples: `[ch0_frame0..ch0_frameN, ch1_frame0..ch1_frameN, ...]`
    pub pcm: Buffer,
    pub error: Option<String>,
}

pub struct RawDecodedSound {
    asset_id: String,
    sample_rate: u32,
    channels: u32,
    frames: u32,
    pcm: Vec<u8>,
    error: Option<String>,
}

fn decode_single_sound_impl(
    asset_id: String,
    format: &str,
    bytes: Vec<u8>,
    max_pcm_bytes: usize,
) -> RawDecodedSound {
    use std::io::Cursor;
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::errors::Error as SymphError;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let make_err = |msg: String| RawDecodedSound {
        asset_id: asset_id.clone(),
        sample_rate: 0,
        channels: 0,
        frames: 0,
        pcm: Vec::new(),
        error: Some(msg),
    };

    let mss = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let mut hint = Hint::new();
    let ext = format.trim().trim_start_matches('.').to_ascii_lowercase();
    if !ext.is_empty() {
        hint.with_extension(&ext);
    }

    let probed = match symphonia::default::get_probe().format(
        &hint,
        mss,
        &FormatOptions::default(),
        &MetadataOptions::default(),
    ) {
        Ok(p) => p,
        Err(e) => return make_err(format!("symphonia probe failed: {e}")),
    };

    let mut format_reader = probed.format;
    let track = match format_reader
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
    {
        Some(t) => t,
        None => return make_err("no audio track found".to_string()),
    };

    let track_id = track.id;
    let mut decoder = match symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
    {
        Ok(d) => d,
        Err(e) => return make_err(format!("symphonia decoder init failed: {e}")),
    };

    let mut sample_rate: u32 = track.codec_params.sample_rate.unwrap_or(0);
    let mut channel_count: usize = track.codec_params.channels.map_or(0, |c| c.count());
    let mut planar_channels: Vec<Vec<f32>> = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    loop {
        let packet = match format_reader.next_packet() {
            Ok(p) => p,
            Err(SymphError::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };

        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphError::DecodeError(_)) => continue,
            Err(_) => break,
        };

        let spec = *decoded.spec();
        if sample_rate == 0 {
            sample_rate = spec.rate;
        }
        let ch = spec.channels.count();
        if ch == 0 || ch > 8 {
            return make_err(format!("unsupported channel count: {ch}"));
        }
        if planar_channels.is_empty() {
            channel_count = ch;
            planar_channels = (0..ch).map(|_| Vec::with_capacity(16384)).collect();
        } else if ch != channel_count {
            return make_err("channel count changed mid-stream".to_string());
        }

        let frames = decoded.frames();
        if frames == 0 {
            continue;
        }

        let projected_frames = planar_channels[0].len().saturating_add(frames);
        let projected_bytes = projected_frames
            .saturating_mul(ch)
            .saturating_mul(4);
        if projected_bytes > max_pcm_bytes {
            return make_err(format!(
                "decoded audio exceeds safe cap ({projected_bytes} > {max_pcm_bytes})"
            ));
        }

        let capacity_needed = decoded.capacity() as u64;
        let sb = sample_buf.get_or_insert_with(|| SampleBuffer::<f32>::new(capacity_needed, spec));
        if sb.capacity() < frames * ch {
            *sb = SampleBuffer::<f32>::new(capacity_needed, spec);
        }
        sb.copy_interleaved_ref(decoded);
        let interleaved = sb.samples();

        if ch == 1 {
            planar_channels[0].extend_from_slice(&interleaved[..frames]);
        } else if ch == 2 {
            let (left, right) = planar_channels.split_at_mut(1);
            let ch0 = &mut left[0];
            let ch1 = &mut right[0];
            ch0.reserve(frames);
            ch1.reserve(frames);
            for frame in interleaved[..frames * 2].chunks_exact(2) {
                ch0.push(frame[0]);
                ch1.push(frame[1]);
            }
        } else {
            for c in 0..ch {
                planar_channels[c].reserve(frames);
            }
            for frame in interleaved[..frames * ch].chunks_exact(ch) {
                for c in 0..ch {
                    planar_channels[c].push(frame[c]);
                }
            }
        }
    }

    if sample_rate < 3000 || sample_rate > 384000 || planar_channels.is_empty() {
        return make_err("decoded audio stream was empty or invalid".to_string());
    }
    let total_frames = planar_channels[0].len();
    if total_frames == 0 {
        return make_err("decoded audio had 0 frames".to_string());
    }

    // Pack planar f32 channels into a single contiguous little-endian byte buffer
    let total_bytes = total_frames * channel_count * 4;
    let mut pcm = Vec::with_capacity(total_bytes);
    for ch_vec in &planar_channels {
        for &sample in ch_vec {
            pcm.extend_from_slice(&sample.to_le_bytes());
        }
    }

    RawDecodedSound {
        asset_id,
        sample_rate,
        channels: channel_count as u32,
        frames: total_frames as u32,
        pcm,
        error: None,
    }
}

fn decode_sounds_impl(
    items: Vec<(String, String, Vec<u8>)>,
    max_pcm_bytes: usize,
) -> Vec<RawDecodedSound> {
    items
        .into_par_iter()
        .map(|(asset_id, format, bytes)| {
            decode_single_sound_impl(asset_id, &format, bytes, max_pcm_bytes)
        })
        .collect()
}

fn normalize_sound_inputs(assets: Vec<SoundInput>) -> Vec<(String, String, Vec<u8>)> {
    assets
        .into_iter()
        .map(|a| (a.asset_id, a.format, a.data.to_vec()))
        .collect()
}

#[napi]
pub fn decode_sounds_fast(assets: Vec<SoundInput>) -> Result<Vec<DecodedSound>> {
    let decoded = decode_sounds_impl(normalize_sound_inputs(assets), MAX_SOUND_PCM_BYTES);
    Ok(decoded
        .into_iter()
        .map(|item| DecodedSound {
            asset_id: item.asset_id,
            sample_rate: item.sample_rate,
            channels: item.channels,
            frames: item.frames,
            pcm: Buffer::from(item.pcm),
            error: item.error,
        })
        .collect())
}

pub struct DecodeSoundsTask {
    items: Vec<(String, String, Vec<u8>)>,
    max_pcm_bytes: usize,
}

impl Task for DecodeSoundsTask {
    type Output = Vec<RawDecodedSound>;
    type JsValue = Vec<DecodedSound>;

    fn compute(&mut self) -> Result<Self::Output> {
        let items = std::mem::take(&mut self.items);
        Ok(decode_sounds_impl(items, self.max_pcm_bytes))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output
            .into_iter()
            .map(|item| DecodedSound {
                asset_id: item.asset_id,
                sample_rate: item.sample_rate,
                channels: item.channels,
                frames: item.frames,
                pcm: Buffer::from(item.pcm),
                error: item.error,
            })
            .collect())
    }
}

#[napi]
pub fn decode_sounds_fast_async(assets: Vec<SoundInput>) -> AsyncTask<DecodeSoundsTask> {
    AsyncTask::new(DecodeSoundsTask {
        items: normalize_sound_inputs(assets),
        max_pcm_bytes: MAX_SOUND_PCM_BYTES,
    })
}

/// High-ceiling streaming audio decoder (up to 256 MiB PCM) for the zero-copy
/// `turborust-asset://pcm/...` protocol handler (bypasses Mojo IPC size limits).
#[napi]
pub fn decode_sound_stream_fast_async(asset: SoundInput) -> AsyncTask<DecodeSoundsTask> {
    AsyncTask::new(DecodeSoundsTask {
        items: vec![(asset.asset_id, asset.format, asset.data.to_vec())],
        max_pcm_bytes: MAX_STREAM_SOUND_PCM_BYTES,
    })
}

// ============================================================================
// Parallel Blockly XML Pre-Builder & Project Pre-Indexer (serde_json + rayon)
// ============================================================================

fn xml_escape_into(s: &str, out: &mut String) {
    for ch in s.chars() {
        match ch {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '\'' => out.push_str("&apos;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn json_val_to_xml_attr(v: &serde_json::Value, out: &mut String) {
    match v {
        serde_json::Value::String(s) => xml_escape_into(s, out),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => out.push_str(&n.to_string()),
        serde_json::Value::Null => out.push_str("null"),
        other => {
            if let Ok(s) = serde_json::to_string(other) {
                xml_escape_into(&s, out);
            }
        }
    }
}

fn append_comment_xml(comment: &serde_json::Value, out: &mut String) {
    let id = comment.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let x = comment.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let y = comment.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let h = comment.get("height").and_then(|v| v.as_f64()).unwrap_or(200.0);
    let w = comment.get("width").and_then(|v| v.as_f64()).unwrap_or(200.0);
    let minimized = comment
        .get("minimized")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let text = comment.get("text").and_then(|v| v.as_str()).unwrap_or("");
    out.push_str("<comment id=\"");
    xml_escape_into(id, out);
    out.push_str("\" x=\"");
    out.push_str(&x.to_string());
    out.push_str("\" y=\"");
    out.push_str(&y.to_string());
    out.push_str("\" h=\"");
    out.push_str(&h.to_string());
    out.push_str("\" w=\"");
    out.push_str(&w.to_string());
    out.push_str("\" minimized=\"");
    out.push_str(if minimized { "true" } else { "false" });
    out.push_str("\">");
    xml_escape_into(text, out);
    out.push_str("</comment>");
}

fn append_mutation_xml(mutation: &serde_json::Value, out: &mut String) {
    let Some(obj) = mutation.as_object() else {
        return;
    };
    let tag_name = obj
        .get("tagName")
        .and_then(|v| v.as_str())
        .unwrap_or("mutation");
    out.push('<');
    out.push_str(tag_name);
    for (prop, val) in obj {
        if prop == "children" || prop == "tagName" {
            continue;
        }
        out.push(' ');
        out.push_str(prop);
        out.push_str("=\"");
        if prop == "blockInfo" {
            if let Ok(s) = serde_json::to_string(val) {
                xml_escape_into(&s, out);
            }
        } else {
            json_val_to_xml_attr(val, out);
        }
        out.push('"');
    }
    out.push('>');
    if let Some(children) = obj.get("children").and_then(|v| v.as_array()) {
        for child in children {
            append_mutation_xml(child, out);
        }
    }
    out.push_str("</");
    out.push_str(tag_name);
    out.push('>');
}

fn append_block_xml(
    block_id: &str,
    blocks: &serde_json::Map<String, serde_json::Value>,
    comments: Option<&serde_json::Map<String, serde_json::Value>>,
    out: &mut String,
    depth: u32,
) {
    if depth > 2048 {
        return;
    }
    let Some(block) = blocks.get(block_id).and_then(|v| v.as_object()) else {
        return;
    };
    let is_shadow = block.get("shadow").and_then(|v| v.as_bool()).unwrap_or(false);
    let tag = if is_shadow { "shadow" } else { "block" };
    let id = block.get("id").and_then(|v| v.as_str()).unwrap_or(block_id);
    let opcode = block.get("opcode").and_then(|v| v.as_str()).unwrap_or("");
    let top_level = block.get("topLevel").and_then(|v| v.as_bool()).unwrap_or(false);

    out.push('<');
    out.push_str(tag);
    out.push_str(" id=\"");
    xml_escape_into(id, out);
    out.push_str("\" type=\"");
    xml_escape_into(opcode, out);
    out.push('"');
    if top_level {
        if let Some(x) = block.get("x") {
            out.push_str(" x=\"");
            json_val_to_xml_attr(x, out);
            out.push('"');
        }
        if let Some(y) = block.get("y") {
            out.push_str(" y=\"");
            json_val_to_xml_attr(y, out);
            out.push('"');
        }
    }
    out.push('>');

    if let (Some(comment_id), Some(c_map)) = (block.get("comment").and_then(|v| v.as_str()), comments) {
        if let Some(c_val) = c_map.get(comment_id) {
            append_comment_xml(c_val, out);
        }
    }

    if let Some(mutation) = block.get("mutation") {
        if mutation.is_object() {
            append_mutation_xml(mutation, out);
        }
    }

    if let Some(inputs) = block.get("inputs").and_then(|v| v.as_object()) {
        for (input_key, input_val) in inputs {
            let Some(inp) = input_val.as_object() else {
                continue;
            };
            let b_ref = inp.get("block").and_then(|v| v.as_str());
            let s_ref = inp.get("shadow").and_then(|v| v.as_str());
            if b_ref.is_some() || s_ref.is_some() {
                let inp_name = inp.get("name").and_then(|v| v.as_str()).unwrap_or(input_key);
                out.push_str("<value name=\"");
                xml_escape_into(inp_name, out);
                out.push_str("\">");
                if let Some(bid) = b_ref {
                    append_block_xml(bid, blocks, comments, out, depth + 1);
                }
                if let Some(sid) = s_ref {
                    if Some(sid) != b_ref {
                        append_block_xml(sid, blocks, comments, out, depth + 1);
                    }
                }
                out.push_str("</value>");
            }
        }
    }

    if let Some(fields) = block.get("fields").and_then(|v| v.as_object()) {
        for (field_key, field_val) in fields {
            let Some(fld) = field_val.as_object() else {
                continue;
            };
            let fld_name = fld.get("name").and_then(|v| v.as_str()).unwrap_or(field_key);
            out.push_str("<field name=\"");
            xml_escape_into(fld_name, out);
            out.push('"');
            if let Some(fid) = fld.get("id").and_then(|v| v.as_str()) {
                if !fid.is_empty() {
                    out.push_str(" id=\"");
                    xml_escape_into(fid, out);
                    out.push('"');
                }
            }
            if let Some(vtype) = fld.get("variableType").and_then(|v| v.as_str()) {
                out.push_str(" variabletype=\"");
                xml_escape_into(vtype, out);
                out.push('"');
            }
            out.push('>');
            if let Some(val) = fld.get("value") {
                match val {
                    serde_json::Value::String(s) => xml_escape_into(s, out),
                    serde_json::Value::Null => {}
                    other => out.push_str(&other.to_string()),
                }
            }
            out.push_str("</field>");
        }
    }

    if let Some(next_id) = block.get("next").and_then(|v| v.as_str()) {
        if !next_id.is_empty() {
            out.push_str("<next>");
            append_block_xml(next_id, blocks, comments, out, depth + 1);
            out.push_str("</next>");
        }
    }

    out.push_str("</");
    out.push_str(tag);
    out.push('>');
}

/// Fast native Rust Blockly XML builder for a target's deserialized `_blocks`, `_scripts`, and `comments`.
/// Uses `rayon` to serialize top-level script stacks in parallel for 20,000+ block sprites.
#[napi]
pub fn build_blocks_xml_fast(
    blocks_json: String,
    scripts: Vec<String>,
    comments_json: Option<String>,
) -> Result<String> {
    let blocks_val: serde_json::Value = serde_json::from_str(&blocks_json)
        .map_err(|e| Error::new(Status::GenericFailure, format!("Invalid blocks_json: {e}")))?;
    let blocks_map = blocks_val
        .as_object()
        .ok_or_else(|| Error::new(Status::GenericFailure, "blocks_json must be an object"))?;

    let comments_val: Option<serde_json::Value> = match comments_json {
        Some(ref s) if !s.is_empty() => serde_json::from_str(s).ok(),
        _ => None,
    };
    let comments_map = comments_val.as_ref().and_then(|v| v.as_object());

    let parts: Vec<String> = scripts
        .par_iter()
        .map(|script_id| {
            let mut s = String::with_capacity(512);
            append_block_xml(script_id, blocks_map, comments_map, &mut s, 0);
            s
        })
        .collect();

    Ok(parts.join(","))
}

#[napi(object)]
pub struct TargetPreindex {
    pub name: String,
    pub is_stage: bool,
    pub block_count: u32,
    pub costume_count: u32,
    pub sound_count: u32,
    pub list_count: u32,
}

#[napi(object)]
pub struct ProjectPreindex {
    pub target_count: u32,
    pub total_blocks: u32,
    pub total_costumes: u32,
    pub total_sounds: u32,
    pub referenced_broadcast_ids: Vec<String>,
    pub targets: Vec<TargetPreindex>,
}

/// Parallel `project.json` pre-indexer using `serde_json` + `rayon`.
#[napi]
pub fn preindex_project_json_fast(project_json: String) -> Result<ProjectPreindex> {
    let parsed: serde_json::Value = serde_json::from_str(&project_json)
        .map_err(|e| Error::new(Status::GenericFailure, format!("Invalid project.json: {e}")))?;
    let targets_arr = parsed
        .get("targets")
        .and_then(|v| v.as_array())
        .ok_or_else(|| Error::new(Status::GenericFailure, "project.json missing targets array"))?;

    let per_target: Vec<(TargetPreindex, Vec<String>)> = targets_arr
        .par_iter()
        .map(|t| {
            let name = t
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let is_stage = t.get("isStage").and_then(|v| v.as_bool()).unwrap_or(false);
            let blocks_obj = t.get("blocks").and_then(|v| v.as_object());
            let block_count = blocks_obj.map_or(0, |m| m.len() as u32);
            let costume_count = t
                .get("costumes")
                .and_then(|v| v.as_array())
                .map_or(0, |a| a.len() as u32);
            let sound_count = t
                .get("sounds")
                .and_then(|v| v.as_array())
                .map_or(0, |a| a.len() as u32);
            let list_count = t
                .get("lists")
                .and_then(|v| v.as_object())
                .map_or(0, |m| m.len() as u32);

            let mut broadcasts = Vec::new();
            if let Some(blocks) = blocks_obj {
                for b in blocks.values() {
                    if let Some(bid) = b
                        .get("fields")
                        .and_then(|f| f.get("BROADCAST_OPTION"))
                        .and_then(|bo| bo.as_array())
                        .and_then(|arr| arr.get(1))
                        .and_then(|id| id.as_str())
                    {
                        broadcasts.push(bid.to_string());
                    }
                }
            }

            (
                TargetPreindex {
                    name,
                    is_stage,
                    block_count,
                    costume_count,
                    sound_count,
                    list_count,
                },
                broadcasts,
            )
        })
        .collect();

    let mut targets = Vec::with_capacity(per_target.len());
    let mut broadcast_set = HashSet::new();
    let mut total_blocks = 0u32;
    let mut total_costumes = 0u32;
    let mut total_sounds = 0u32;

    for (ti, bcasts) in per_target {
        total_blocks = total_blocks.saturating_add(ti.block_count);
        total_costumes = total_costumes.saturating_add(ti.costume_count);
        total_sounds = total_sounds.saturating_add(ti.sound_count);
        targets.push(ti);
        for b in bcasts {
            broadcast_set.insert(b);
        }
    }

    Ok(ProjectPreindex {
        target_count: targets.len() as u32,
        total_blocks,
        total_costumes,
        total_sounds,
        referenced_broadcast_ids: broadcast_set.into_iter().collect(),
        targets,
    })
}

#[napi(object)]
pub struct ProcedureIrMeta {
    pub proccode: String,
    pub warp: bool,
    pub block_count: u32,
    pub loop_count: u32,
    pub has_pen: bool,
    pub has_motion: bool,
}

#[napi(object)]
pub struct TargetIrGraph {
    pub name: String,
    pub is_stage: bool,
    pub top_level_scripts: Vec<String>,
    pub procedures: Vec<ProcedureIrMeta>,
}

/// Parallel Rust Scratch IR graph flattener (`serde_json` + `rayon`): analyzes all
/// targets' top-level script roots, procedure prototypes, warp flags, loop counts,
/// and pen/motion usage across all CPU cores (foundation for standalone `turborust-vm`).
#[napi]
pub fn build_target_ir_graph_fast(project_json: String) -> Result<Vec<TargetIrGraph>> {
    let parsed: serde_json::Value = serde_json::from_str(&project_json)
        .map_err(|e| Error::new(Status::GenericFailure, format!("Invalid project.json: {e}")))?;
    let targets_arr = parsed
        .get("targets")
        .and_then(|v| v.as_array())
        .ok_or_else(|| Error::new(Status::GenericFailure, "project.json missing targets array"))?;

    let graphs: Vec<TargetIrGraph> = targets_arr
        .par_iter()
        .map(|t| {
            let name = t
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let is_stage = t.get("isStage").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut top_level_scripts = Vec::new();
            let mut procedures = Vec::new();

            if let Some(blocks) = t.get("blocks").and_then(|v| v.as_object()) {
                for (id, val) in blocks {
                    let Some(obj) = val.as_object() else {
                        continue;
                    };
                    if obj.get("topLevel").and_then(|v| v.as_bool()).unwrap_or(false) {
                        top_level_scripts.push(id.clone());
                    }
                    if obj.get("opcode").and_then(|v| v.as_str()) == Some("procedures_definition") {
                        let proto_id = obj
                            .get("inputs")
                            .and_then(|i| i.get("custom_block"))
                            .and_then(|arr| arr.as_array())
                            .and_then(|arr| arr.get(1))
                            .and_then(|s| s.as_str());
                        if let Some(pid) = proto_id {
                            if let Some(proto) = blocks.get(pid).and_then(|v| v.as_object()) {
                                let mutation = proto.get("mutation").and_then(|v| v.as_object());
                                let proccode = mutation
                                    .and_then(|m| m.get("proccode"))
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let warp = mutation
                                    .and_then(|m| m.get("warp"))
                                    .map(|w| w.as_bool().unwrap_or(false) || w.as_str() == Some("true"))
                                    .unwrap_or(false);

                                // Fast iterative DFS to count blocks, loops, pen, and motion ops in this procedure
                                let mut stack = Vec::with_capacity(64);
                                let mut visited = HashSet::with_capacity(64);
                                if let Some(next_id) = obj.get("next").and_then(|v| v.as_str()) {
                                    stack.push(next_id);
                                }
                                let mut block_count = 0u32;
                                let mut loop_count = 0u32;
                                let mut has_pen = false;
                                let mut has_motion = false;

                                while let Some(bid) = stack.pop() {
                                    if !visited.insert(bid) {
                                        continue;
                                    }
                                    let Some(b) = blocks.get(bid).and_then(|v| v.as_object()) else {
                                        continue;
                                    };
                                    block_count += 1;
                                    if let Some(op) = b.get("opcode").and_then(|v| v.as_str()) {
                                        if op == "control_repeat" || op == "control_repeat_until" || op == "control_while" || op == "control_for_each" {
                                            loop_count += 1;
                                        } else if op.starts_with("pen_") {
                                            has_pen = true;
                                        } else if op.starts_with("motion_") {
                                            has_motion = true;
                                        }
                                    }
                                    if let Some(next_id) = b.get("next").and_then(|v| v.as_str()) {
                                        stack.push(next_id);
                                    }
                                    if let Some(inputs) = b.get("inputs").and_then(|v| v.as_object()) {
                                        for iv in inputs.values() {
                                            if let Some(arr) = iv.as_array() {
                                                for elem in arr.iter().skip(1) {
                                                    if let Some(ref_id) = elem.as_str() {
                                                        stack.push(ref_id);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                procedures.push(ProcedureIrMeta {
                                    proccode,
                                    warp,
                                    block_count,
                                    loop_count,
                                    has_pen,
                                    has_motion,
                                });
                            }
                        }
                    }
                }
            }

            TargetIrGraph {
                name,
                is_stage,
                top_level_scripts,
                procedures,
            }
        })
        .collect();

    Ok(graphs)
}
