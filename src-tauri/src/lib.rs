use base64::{engine::general_purpose, Engine as _};
use image::{codecs::png::{CompressionType, FilterType, PngEncoder}, DynamicImage, GenericImageView, ImageBuffer, ImageEncoder, Rgba};
use rayon::prelude::*;
use std::collections::HashMap;
use std::io::Cursor;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicUsize, Ordering};

// ── Shared types ─────────────────────────────────────────────

#[derive(serde::Serialize)]
pub struct ProcessResult {
    pub processed: usize,
    pub errors: Vec<String>,
}

#[derive(serde::Serialize, Clone)]
struct ProgressPayload {
    current: usize,
    total: usize,
    filename: String,
}

// ── PNG helpers ──────────────────────────────────────────────

fn encode_png(img: &DynamicImage) -> Result<String, String> {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut bytes = Vec::new();
    PngEncoder::new_with_quality(Cursor::new(&mut bytes), CompressionType::Fast, FilterType::Sub)
        .write_image(rgba.as_raw(), w, h, image::ColorType::Rgba8.into())
        .map_err(|e| e.to_string())?;
    Ok(general_purpose::STANDARD.encode(&bytes))
}

// Save PNG with fast compression (slightly bigger files, much faster encode).
fn save_png_fast(rgba: &image::RgbaImage, path: &Path) -> Result<(), String> {
    use std::io::BufWriter;
    let file = std::fs::File::create(path).map_err(|e| e.to_string())?;
    let buf  = BufWriter::new(file);
    let enc  = PngEncoder::new_with_quality(buf, CompressionType::Fast, FilterType::Sub);
    let (w, h) = rgba.dimensions();
    enc.write_image(rgba.as_raw(), w, h, image::ColorType::Rgba8.into())
        .map_err(|e| e.to_string())
}

// ── Core mask logic ───────────────────────────────────────────
// Takes a pre-converted RGBA8 mask buffer (already sized to the input).
// Uses raw slice arithmetic to avoid per-pixel bounds checks.
fn blend_raw(input_raw: &[u8], mask_raw: &[u8], invert: bool) -> Vec<u8> {
    let n = input_raw.len();
    let mut out = vec![0u8; n];
    // Process 4 bytes (one RGBA pixel) at a time
    let mut i = 0usize;
    while i + 3 < n {
        let mask_a = if invert { 255 - mask_raw[i + 3] } else { mask_raw[i + 3] };
        out[i]     = input_raw[i];
        out[i + 1] = input_raw[i + 1];
        out[i + 2] = input_raw[i + 2];
        out[i + 3] = (input_raw[i + 3] as u32 * mask_a as u32 / 255) as u8;
        i += 4;
    }
    out
}

fn apply_mask_cached(
    input: &DynamicImage,
    mask_cache: &Mutex<HashMap<(u32, u32), Arc<image::RgbaImage>>>,
    base_mask: &image::RgbaImage,
    base_dims: (u32, u32),
    invert: bool,
) -> DynamicImage {
    let (w, h) = input.dimensions();

    // Get (or create) a version of the mask sized to match this input
    let mask_rgba: Arc<image::RgbaImage> = {
        let mut cache = mask_cache.lock().unwrap();
        cache.entry((w, h)).or_insert_with(|| {
            if (w, h) == base_dims {
                Arc::new(base_mask.clone())
            } else {
                let resized = DynamicImage::ImageRgba8(base_mask.clone())
                    .resize_exact(w, h, image::imageops::FilterType::Lanczos3);
                Arc::new(resized.to_rgba8())
            }
        }).clone()
    };

    let input_rgba = input.to_rgba8();
    let out_raw    = blend_raw(input_rgba.as_raw(), mask_rgba.as_raw(), invert);
    let out_buf    = ImageBuffer::<Rgba<u8>, _>::from_raw(w, h, out_raw).unwrap();
    DynamicImage::ImageRgba8(out_buf)
}

// Old single-image apply_mask (used by preview commands)
fn apply_mask(input: &DynamicImage, mask: &DynamicImage, invert: bool) -> DynamicImage {
    let (w, h) = input.dimensions();
    let mask_sized = if mask.dimensions() != (w, h) {
        mask.resize_exact(w, h, image::imageops::FilterType::Lanczos3)
    } else {
        mask.clone()
    };
    let input_rgba = input.to_rgba8();
    let mask_rgba  = mask_sized.to_rgba8();
    let out_raw    = blend_raw(input_rgba.as_raw(), mask_rgba.as_raw(), invert);
    let out_buf    = ImageBuffer::<Rgba<u8>, _>::from_raw(w, h, out_raw).unwrap();
    DynamicImage::ImageRgba8(out_buf)
}

// ── Tauri commands ────────────────────────────────────────────

#[tauri::command]
fn pick_folder() -> Option<String> {
    rfd::FileDialog::new()
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn pick_file() -> Option<String> {
    rfd::FileDialog::new()
        .add_filter("PNG", &["png", "PNG"])
        .pick_file()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn list_pngs(folder: String) -> Result<Vec<String>, String> {
    let path = Path::new(&folder);
    if !path.is_dir() {
        return Err(format!("Pasta inválida: {}", folder));
    }
    let mut pngs: Vec<String> = std::fs::read_dir(path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| {
            let p = e.path();
            p.is_file()
                && p.extension()
                    .map(|x| x.to_string_lossy().to_lowercase() == "png")
                    .unwrap_or(false)
        })
        .map(|e| e.path().to_string_lossy().to_string())
        .collect();
    pngs.sort();
    Ok(pngs)
}

#[tauri::command]
fn get_image_thumbnail(path: String, max_size: u32) -> Result<String, String> {
    let img   = image::open(&path).map_err(|e| format!("Erro ao abrir {}: {}", path, e))?;
    let thumb = img.thumbnail(max_size, max_size);
    encode_png(&thumb)
}

#[tauri::command]
fn get_image_base64(path: String) -> Result<String, String> {
    let img     = image::open(&path).map_err(|e| format!("Erro ao abrir {}: {}", path, e))?;
    let preview = img.thumbnail(600, 600);
    encode_png(&preview)
}

#[tauri::command]
fn get_image_base64_full(path: String) -> Result<String, String> {
    let img = image::open(&path).map_err(|e| format!("Erro ao abrir {}: {}", path, e))?;
    encode_png(&img)
}

#[tauri::command]
fn preview_masked(input_path: String, mask_path: String, invert: bool) -> Result<String, String> {
    let input  = image::open(&input_path).map_err(|e| format!("Erro na entrada: {}", e))?;
    let mask   = image::open(&mask_path).map_err(|e| format!("Erro no molde: {}", e))?;
    let result = apply_mask(&input, &mask, invert);
    encode_png(&result)
}

/// Live preview from an in-memory mask (base64 PNG) — used by "Criar Molde".
#[tauri::command]
fn preview_masked_b64(input_path: String, mask_b64: String, invert: bool) -> Result<String, String> {
    let input = image::open(&input_path).map_err(|e| format!("Erro na entrada: {}", e))?;
    let bytes = general_purpose::STANDARD.decode(&mask_b64).map_err(|e| e.to_string())?;
    let mask  = image::load_from_memory(&bytes).map_err(|e| format!("Erro no molde: {}", e))?;
    let result = apply_mask(&input, &mask, invert);
    encode_png(&result)
}

// ── Shared processing core (accepts a loaded DynamicImage mask) ──
async fn process_all_inner(
    window: tauri::WebviewWindow,
    input_folder: String,
    mask: DynamicImage,
    output_folder: String,
    invert: bool,
) -> Result<ProcessResult, String> {
    use tauri::Emitter;

    let base_mask = Arc::new(mask.to_rgba8());
    let base_dims = base_mask.dimensions();

    std::fs::create_dir_all(&output_folder).map_err(|e| e.to_string())?;

    let pngs  = list_pngs(input_folder)?;
    let total = pngs.len();

    let processed    = Arc::new(AtomicUsize::new(0));
    let errors       = Arc::new(Mutex::new(Vec::<String>::new()));
    let mask_cache   = Arc::new(Mutex::new(HashMap::<(u32,u32), Arc<image::RgbaImage>>::new()));

    mask_cache.lock().unwrap().insert(base_dims, base_mask.clone());

    let window2        = window.clone();
    let errors2        = errors.clone();
    let processed2     = processed.clone();
    let mask_cache2    = mask_cache.clone();
    let base_mask2     = base_mask.clone();
    let output_folder2 = output_folder.clone();

    tauri::async_runtime::spawn_blocking(move || {
        pngs.par_iter().for_each(|png_path| {
            let filename = Path::new(png_path)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();

            match image::open(png_path) {
                Ok(input) => {
                    let result   = apply_mask_cached(&input, &mask_cache2, &base_mask2, base_dims, invert);
                    let out_path = Path::new(&output_folder2).join(&filename);
                    let rgba     = result.to_rgba8();
                    match save_png_fast(&rgba, &out_path) {
                        Ok(_) => {
                            let n = processed2.fetch_add(1, Ordering::Relaxed) + 1;
                            let _ = window2.emit("progress", ProgressPayload {
                                current: n,
                                total,
                                filename: filename.clone(),
                            });
                        }
                        Err(e) => errors2.lock().unwrap().push(format!("{}: {}", filename, e)),
                    }
                }
                Err(e) => errors2.lock().unwrap().push(format!("{}: {}", filename, e)),
            }
        });
    })
    .await
    .map_err(|e| e.to_string())?;

    let _ = window.emit("progress", ProgressPayload {
        current: total, total, filename: String::new(),
    });

    let n   = processed.load(Ordering::Relaxed);
    let err = errors.lock().unwrap().clone();
    Ok(ProcessResult { processed: n, errors: err })
}

#[tauri::command]
async fn process_all(
    window: tauri::WebviewWindow,
    input_folder: String,
    mask_path: String,
    output_folder: String,
    invert: bool,
) -> Result<ProcessResult, String> {
    let mask = image::open(&mask_path).map_err(|e| format!("Erro ao abrir molde: {}", e))?;
    process_all_inner(window, input_folder, mask, output_folder, invert).await
}

/// Called from "Criar Molde" — receives the mask as a base64 PNG, no temp file needed.
#[tauri::command]
async fn process_all_from_mask_b64(
    window: tauri::WebviewWindow,
    input_folder: String,
    mask_b64: String,
    output_folder: String,
    invert: bool,
) -> Result<ProcessResult, String> {
    let bytes = general_purpose::STANDARD
        .decode(&mask_b64)
        .map_err(|e| format!("Erro ao decodificar molde: {}", e))?;
    let mask = image::load_from_memory(&bytes)
        .map_err(|e| format!("Erro ao carregar molde: {}", e))?;
    process_all_inner(window, input_folder, mask, output_folder, invert).await
}

// ── Image info / file utils ───────────────────────────────────

#[derive(serde::Serialize)]
struct ImageInfo { width: u32, height: u32 }

#[tauri::command]
fn get_image_info(path: String) -> Result<ImageInfo, String> {
    let (width, height) = image::image_dimensions(&path).map_err(|e| e.to_string())?;
    Ok(ImageInfo { width, height })
}

#[tauri::command]
fn pick_save_path(default_name: String) -> Option<String> {
    rfd::FileDialog::new()
        .set_file_name(&default_name)
        .add_filter("PNG", &["png"])
        .save_file()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn save_mask_png(base64_data: String, output_path: String) -> Result<(), String> {
    let bytes = general_purpose::STANDARD.decode(&base64_data).map_err(|e| e.to_string())?;
    std::fs::write(&output_path, &bytes).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn save_text_file(content: String, path: String) -> Result<(), String> {
    std::fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
fn load_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn pick_json_save_path(default_name: String) -> Option<String> {
    rfd::FileDialog::new()
        .set_file_name(&default_name)
        .add_filter("Seleção JSON", &["json"])
        .save_file()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn pick_json_file() -> Option<String> {
    rfd::FileDialog::new()
        .add_filter("Seleção JSON", &["json"])
        .pick_file()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn open_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer").arg(&path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

// ── App entry ─────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            pick_file,
            list_pngs,
            get_image_thumbnail,
            get_image_base64,
            get_image_base64_full,
            get_image_info,
            preview_masked,
            preview_masked_b64,
            process_all,
            process_all_from_mask_b64,
            open_in_explorer,
            pick_save_path,
            save_mask_png,
            save_text_file,
            load_text_file,
            pick_json_save_path,
            pick_json_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
