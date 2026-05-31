use base64::{engine::general_purpose, Engine as _};
use image::{DynamicImage, GenericImageView, ImageBuffer, Rgba};
use std::io::Cursor;
use std::path::Path;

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

fn encode_png(img: &DynamicImage) -> Result<String, String> {
    let mut bytes = Vec::new();
    img.write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    Ok(general_purpose::STANDARD.encode(&bytes))
}

fn apply_mask(input: &DynamicImage, mask: &DynamicImage, invert: bool) -> DynamicImage {
    let (w, h) = input.dimensions();

    let mask_sized = if mask.dimensions() != (w, h) {
        mask.resize_exact(w, h, image::imageops::FilterType::Lanczos3)
    } else {
        mask.clone()
    };

    let input_rgba = input.to_rgba8();
    let mask_rgba = mask_sized.to_rgba8();
    let mut out = ImageBuffer::<Rgba<u8>, Vec<u8>>::new(w, h);

    for y in 0..h {
        for x in 0..w {
            let ip = input_rgba.get_pixel(x, y);
            let mp = mask_rgba.get_pixel(x, y);
            let mask_a = if invert { 255 - mp[3] } else { mp[3] };
            let alpha = ((ip[3] as u32 * mask_a as u32) / 255) as u8;
            out.put_pixel(x, y, Rgba([ip[0], ip[1], ip[2], alpha]));
        }
    }

    DynamicImage::ImageRgba8(out)
}

// --- Commands ---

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
    let img = image::open(&path).map_err(|e| format!("Erro ao abrir {}: {}", path, e))?;
    let thumb = img.thumbnail(max_size, max_size);
    encode_png(&thumb)
}

#[tauri::command]
fn get_image_base64(path: String) -> Result<String, String> {
    let img = image::open(&path).map_err(|e| format!("Erro ao abrir {}: {}", path, e))?;
    // Limit preview to 600px
    let preview = img.thumbnail(600, 600);
    encode_png(&preview)
}

#[tauri::command]
fn preview_masked(input_path: String, mask_path: String, invert: bool) -> Result<String, String> {
    let input = image::open(&input_path).map_err(|e| format!("Erro na entrada: {}", e))?;
    let mask = image::open(&mask_path).map_err(|e| format!("Erro no molde: {}", e))?;
    let result = apply_mask(&input, &mask, invert);
    let preview = result.thumbnail(600, 600);
    encode_png(&preview)
}

#[tauri::command]
async fn process_all(
    window: tauri::WebviewWindow,
    input_folder: String,
    mask_path: String,
    output_folder: String,
    invert: bool,
) -> Result<ProcessResult, String> {
    use tauri::Emitter;

    let mask = image::open(&mask_path).map_err(|e| format!("Erro ao abrir molde: {}", e))?;
    std::fs::create_dir_all(&output_folder).map_err(|e| e.to_string())?;

    let pngs = list_pngs(input_folder)?;
    let total = pngs.len();
    let mut processed = 0usize;
    let mut errors = Vec::new();

    for (i, png_path) in pngs.iter().enumerate() {
        let filename = Path::new(png_path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();

        let _ = window.emit(
            "progress",
            ProgressPayload {
                current: i,
                total,
                filename: filename.clone(),
            },
        );

        match image::open(png_path) {
            Ok(input) => {
                let result = apply_mask(&input, &mask, invert);
                let out_path = Path::new(&output_folder).join(&filename);
                match result.save(&out_path) {
                    Ok(_) => processed += 1,
                    Err(e) => errors.push(format!("{}: {}", filename, e)),
                }
            }
            Err(e) => errors.push(format!("{}: {}", filename, e)),
        }
    }

    let _ = window.emit(
        "progress",
        ProgressPayload {
            current: total,
            total,
            filename: String::new(),
        },
    );

    Ok(ProcessResult { processed, errors })
}

#[derive(serde::Serialize)]
struct ImageInfo {
    width: u32,
    height: u32,
}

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
fn open_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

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
            get_image_info,
            preview_masked,
            process_all,
            open_in_explorer,
            pick_save_path,
            save_mask_png,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
