//! Main-window screenshot capture (for visual self-verification).
//!
//! Captures the WoWSP main window's client area via the Windows GDI API
//! (`PrintWindow` full surface → crop to the client offset → top-down BGRA
//! DIB → swizzle to RGBA → PNG), then saves it to a file path and returns
//! the absolute path.
//!
//! Two callers use this: the `capture_main_window` Tauri command (callable
//! from the webview) and the dev-only `test_harness` HTTP control server
//! (callable from external Python). The core `capture_window_png` and
//! `default_screenshot_path` helpers are `pub(crate)` so both reach them.

use anyhow::{Result, anyhow};

use std::path::PathBuf;

use tauri::Manager;
use wowsp_tauri_shared::CommandResult;

/// Capture the main window's client area and save as PNG to `<path>` (or a
/// temp file if `path` is empty). Returns the absolute path of the saved file.
///
/// Audit fix (H-2): a non-empty path used to be written verbatim, letting a
/// compromised webview clobber any user file with PNG bytes. Non-empty paths
/// are now confined to the app's own data / temp directories (the caller
/// today passes none; user-facing saves go through the export flow's dialog
/// grants), and `..` segments are refused outright.
#[tauri::command]
pub fn capture_main_window(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<String> {
    crate::commands::ensure_main_window_label(window.label())?;
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| anyhow!("main window not found"))?;

    let out_path = if path.is_empty() {
        default_screenshot_path()?
    } else {
        let requested = PathBuf::from(&path);
        ensure_screenshot_path_allowed(&requested)?;
        requested
    };

    capture_window_png(&win, &out_path)?;
    Ok(out_path.to_string_lossy().to_string())
}

/// Is `path` (given by the webview) allowed as a screenshot destination?
/// Only the app's data dir and the OS temp dir qualify, matched on
/// lowercased, separator-normalized component prefixes; `..`/`.` segments
/// make the path invalid outright (no traversal games).
fn ensure_screenshot_path_allowed(path: &std::path::Path) -> Result<()> {
    if path.components().any(|c| {
        matches!(
            c,
            std::path::Component::ParentDir | std::path::Component::CurDir
        )
    }) {
        anyhow::bail!("screenshot path must be absolute without . or .. segments");
    }
    if !path.is_absolute() {
        anyhow::bail!("screenshot path must be absolute");
    }
    // Normalized, lowercased, '/'-joined form — enough identity for a
    // containment check without dragging in a canonicalize round trip (and
    // its `\\?\` spelling drift on Windows).
    let norm = |p: &std::path::Path| -> String {
        p.components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect::<Vec<_>>()
            .join("/")
    };
    let candidate = norm(path);
    let mut roots = vec![std::env::temp_dir()];
    if let Ok(data) = crate::paths::ensure_data_dir() {
        roots.push(data);
    }
    if roots
        .iter()
        .any(|root| candidate.starts_with(&format!("{}/", norm(root))))
    {
        return Ok(());
    }
    anyhow::bail!(
        "screenshot path must live under the WoWSP data or temp directory: {}",
        path.display()
    )
}

#[cfg(target_os = "windows")]
pub(crate) fn capture_window_png(
    win: &tauri::WebviewWindow,
    out_path: &std::path::Path,
) -> Result<()> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowRect, SetForegroundWindow,
    };

    let hwnd_raw = win.hwnd().map_err(|e| anyhow!("get hwnd: {e}"))?;
    let hwnd = HWND(hwnd_raw.0);

    // Bring the window to the foreground so it's not occluded during capture.
    unsafe {
        let _ = SetForegroundWindow(hwnd);
    }

    // Read the client rect. If the window is mid-transition (e.g. restoring
    // from minimized, or a wallpaper/telemetry change just happened),
    // GetClientRect can briefly return a degenerate (tiny) rect. Retry up to
    // 5 times with a short sleep to let the window settle — this fixes the
    // intermittent "blank/partial screenshot" failures seen in visual tests.
    let mut rect = windows::Win32::Foundation::RECT::default();
    let mut width: i32 = 0;
    let mut height: i32 = 0;
    for attempt in 0..5 {
        unsafe {
            let _ = GetClientRect(hwnd, &mut rect);
        }
        width = (rect.right - rect.left).max(1);
        height = (rect.bottom - rect.top).max(1);
        // A real WoWSP window is at least ~600×400. Anything smaller means the
        // window isn't ready (minimized, transitioning, or occluded).
        if width >= 600 && height >= 400 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
        if attempt == 0 {
            tracing::warn!(
                width,
                height,
                "client rect too small, retrying capture after window settles"
            );
        }
    }

    // The window rect covers the full surface INCLUDING the invisible resize
    // borders Tauri keeps on `decorations: false` + `resizable` windows, and
    // PrintWindow renders that full surface anchored at the DC origin. A
    // client-sized bitmap used to clip it: the border area then painted as an
    // unpainted black band down the left edge of every capture and the client
    // content shifted. Capture at the window size, then crop out the client
    // sub-rect (its offset inside the window comes from MapWindowPoints).
    let mut wrect = windows::Win32::Foundation::RECT::default();
    unsafe {
        GetWindowRect(hwnd, &mut wrect).map_err(|e| anyhow!("GetWindowRect: {e}"))?;
    }
    let win_w = (wrect.right - wrect.left).max(width);
    let win_h = (wrect.bottom - wrect.top).max(height);
    let mut pts = [windows::Win32::Foundation::POINT::default()];
    unsafe {
        // Client (0,0) → screen coordinates; minus the window origin gives
        // the offset of the client area inside the full window surface.
        windows::Win32::Graphics::Gdi::MapWindowPoints(Some(hwnd), None, &mut pts);
    }
    let client_origin = pts[0];
    let off_x = (client_origin.x - wrect.left).clamp(0, win_w - width);
    let off_y = (client_origin.y - wrect.top).clamp(0, win_h - height);

    let mut pixels: Vec<u8>;

    unsafe {
        let hdc_window = GetDC(Some(hwnd));
        if hdc_window.is_invalid() {
            anyhow::bail!("GetDC failed");
        }

        // Full-surface DC: what PrintWindow paints into.
        let hdc_full = CreateCompatibleDC(Some(hdc_window));
        let hbmp_full = CreateCompatibleBitmap(hdc_window, win_w, win_h);
        if hdc_full.is_invalid() || hbmp_full.is_invalid() {
            let _ = DeleteObject(hbmp_full.into());
            let _ = DeleteDC(hdc_full);
            let _ = ReleaseDC(Some(hwnd), hdc_window);
            anyhow::bail!("full-surface DC setup failed");
        }
        let old_full = SelectObject(hdc_full, hbmp_full.into());

        // WebView2 renders via DirectComposition, so BitBlt from the window DC
        // captures only a blank surface. PrintWindow with PW_RENDERFULLCONTENT
        // (Windows 8.1+) forces the compositor to paint into our DC.
        let printed = windows::Win32::Storage::Xps::PrintWindow(
            hwnd,
            hdc_full,
            windows::Win32::Storage::Xps::PRINT_WINDOW_FLAGS(
                windows::Win32::UI::WindowsAndMessaging::PW_RENDERFULLCONTENT,
            ),
        );

        // Client-area DC: what actually lands in the PNG. The BitBlt fallback
        // reads straight from the window DC, whose origin is already the
        // client origin.
        let hdc_out = CreateCompatibleDC(Some(hdc_window));
        let hbmp_out = CreateCompatibleBitmap(hdc_window, width, height);
        if hdc_out.is_invalid() || hbmp_out.is_invalid() {
            let _ = SelectObject(hdc_full, old_full);
            let _ = DeleteObject(hbmp_full.into());
            let _ = DeleteDC(hdc_full);
            let _ = ReleaseDC(Some(hwnd), hdc_window);
            anyhow::bail!("client DC setup failed");
        }
        let old_out = SelectObject(hdc_out, hbmp_out.into());

        let blitted = if printed.as_bool() {
            BitBlt(
                hdc_out,
                0,
                0,
                width,
                height,
                Some(hdc_full),
                off_x,
                off_y,
                SRCCOPY,
            )
        } else {
            BitBlt(
                hdc_out,
                0,
                0,
                width,
                height,
                Some(hdc_window),
                0,
                0,
                SRCCOPY,
            )
        };

        // GetDIBits requires the bitmap NOT to be selected into a DC.
        let _ = SelectObject(hdc_full, old_full);
        let _ = SelectObject(hdc_out, old_out);

        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // negative = top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [RGBQUAD::default()],
        };

        pixels = vec![0u8; (width as usize) * (height as usize) * 4];
        let got = if blitted.is_err() {
            0
        } else {
            GetDIBits(
                hdc_window,
                hbmp_out,
                0,
                height as u32,
                Some(pixels.as_mut_ptr() as *mut core::ffi::c_void),
                &mut bi,
                DIB_RGB_COLORS,
            )
        };

        let _ = DeleteObject(hbmp_out.into());
        let _ = DeleteDC(hdc_out);
        let _ = DeleteObject(hbmp_full.into());
        let _ = DeleteDC(hdc_full);
        let _ = ReleaseDC(Some(hwnd), hdc_window);

        if got == 0 {
            match blitted {
                Err(e) if printed.as_bool() => {
                    anyhow::bail!("client crop BitBlt failed: {e}");
                },
                Err(_) => anyhow::bail!("PrintWindow + BitBlt both failed"),
                Ok(()) => anyhow::bail!("GetDIBits returned 0"),
            }
        }
    }

    // Swizzle BGRA → RGBA; force alpha opaque (BitBlt gives 0 in alpha).
    for chunk in pixels.chunks_exact_mut(4) {
        chunk.swap(0, 2);
        chunk[3] = 255;
    }

    let img = image::RgbaImage::from_raw(width as u32, height as u32, pixels)
        .ok_or_else(|| anyhow!("failed to create image buffer"))?;
    img.save(out_path).map_err(|e| anyhow!("save PNG: {e}"))?;

    tracing::info!(path = %out_path.display(), width, height, "screenshot saved");
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn capture_window_png(
    _win: &tauri::WebviewWindow,
    _out_path: &std::path::Path,
) -> Result<()> {
    anyhow::bail!("screenshot capture is Windows-only")
}

pub(crate) fn default_screenshot_path() -> Result<PathBuf> {
    // paths::data_dir keeps this identical on Windows (%APPDATA%\WoWSP) and
    // resolves the app-private dir on Android, where raw dirs-next has no
    // HOME/XDG to read.
    let wowsp_dir = crate::paths::ensure_data_dir()?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Ok(wowsp_dir.join(format!("screenshot-{ts}.png")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temp_paths_are_allowed() {
        let tmp = std::env::temp_dir().join("wowsp-shot-guard-test.png");
        ensure_screenshot_path_allowed(&tmp).unwrap();
    }

    #[test]
    fn paths_outside_the_roots_are_refused() {
        // A sibling of the temp dir (e.g. %LOCALAPPDATA% itself) is not
        // under any allowed root.
        let outside = std::env::temp_dir()
            .parent()
            .map(|p| p.join("wowsp-shot-guard-outside.png"))
            .expect("temp dir always has a parent");
        ensure_screenshot_path_allowed(&outside).unwrap_err();
        ensure_screenshot_path_allowed(std::path::Path::new(
            "C:/Windows/Temp-wowsp-guard-not-here.png",
        ))
        .unwrap_err();
    }

    #[test]
    fn traversal_segments_are_refused() {
        let sneak = std::env::temp_dir().join("..\\wowsp-shot-guard-sneak.png");
        ensure_screenshot_path_allowed(&sneak).unwrap_err();
    }
}
