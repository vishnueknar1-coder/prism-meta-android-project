#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
async fn desktop_pick_save_path(app: AppHandle, default_name: String) -> Result<String, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    match picked {
        Some(fp) => fp
            .into_path()
            .map(|p| p.to_string_lossy().to_string())
            .map_err(|e| e.to_string()),
        None => Ok(String::new()),
    }
}

#[tauri::command]
fn desktop_write_chunk(path: String, base64_chunk: String, append: bool) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_chunk)
        .map_err(|e| format!("Base64 decode failed: {}", e))?;

    let mut opts = OpenOptions::new();
    opts.create(true).write(true);
    if append {
        opts.append(true);
    } else {
        opts.truncate(true);
    }

    let mut file = opts
        .open(PathBuf::from(&path))
        .map_err(|e| format!("Open failed: {}", e))?;
    file.write_all(&bytes)
        .map_err(|e| format!("Write failed: {}", e))?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            desktop_pick_save_path,
            desktop_write_chunk
        ])
        .run(tauri::generate_context!())
        .expect("error while running PrismMeta desktop");
}
