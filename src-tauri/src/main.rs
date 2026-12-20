// Simple Music Player: window, settings, tray, and the music library scanner.
// The UI lives in ../renderer and talks to this file through renderer/tauri-bridge.js.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod library;

use serde_json::{json, Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalPosition, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub use library::Library;

// Window size for each body shape (window = body + 12px margin).
fn shape_size(shape: &str) -> (f64, f64) {
    match shape {
        "pocket" => (330.0, 437.0),
        "slim" => (250.0, 571.0),
        "compact" => (290.0, 507.0),
        _ => (320.0, 528.0),
    }
}

fn scale_of(v: &Value) -> f64 {
    match v.as_f64() {
        Some(s) if s == 1.25 || s == 1.5 => s,
        _ => 1.0,
    }
}

pub struct ScanCtl {
    pub running: bool,
    pub queued: bool,
}

#[derive(Default)]
struct Loudness {
    data: Option<Map<String, Value>>,
    dirty: Option<Instant>,
}

pub struct AppState {
    pub user_dir: PathBuf,
    pub settings: Mutex<Map<String, Value>>,
    pub library: Mutex<Library>,
    pub scan: Mutex<ScanCtl>,
    pub scan_done: Condvar,
    loudness: Mutex<Loudness>,
    now_playing: Mutex<Map<String, Value>>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    quitting: AtomicBool,
    flushing: AtomicBool,
}

impl AppState {
    pub fn music_root(&self) -> String {
        self.settings.lock().unwrap().get("musicFolder").and_then(Value::as_str).unwrap_or("").to_string()
    }
    pub fn cover_dir(&self) -> PathBuf {
        self.user_dir.join("covers")
    }
    fn file(&self, name: &str) -> PathBuf {
        self.user_dir.join(name)
    }
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn write_json(path: &Path, v: &Value, pretty: bool) {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let s = if pretty { serde_json::to_string_pretty(v) } else { serde_json::to_string(v) };
    if let Ok(s) = s {
        let _ = fs::write(path, s);
    }
}

fn defaults(app: &AppHandle) -> Map<String, Value> {
    let music = app.path().audio_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let v = json!({
        "musicFolder": music,
        "accent": "#2f8cff",
        "shuffle": false,
        "repeat": "off",
        "clicker": true,
        "clickVolume": 0.5,
        "crossfade": 4,
        "shelfSort": "album",
        "closeToTray": false,
        "soundCheck": true,
        "volume": 0.8,
        "shape": "tower",
        "finish": "onyx",
        "scale": 1
    });
    v.as_object().unwrap().clone()
}

fn save_settings(st: &AppState) {
    let s = st.settings.lock().unwrap().clone();
    write_json(&st.file("settings.json"), &Value::Object(s), true);
}

fn window_size(settings: &Map<String, Value>) -> (f64, f64) {
    let (w, h) = shape_size(settings.get("shape").and_then(Value::as_str).unwrap_or("tower"));
    let k = scale_of(settings.get("scale").unwrap_or(&Value::Null));
    ((w * k).round(), (h * k).round())
}

// Player size (100/125/150%). WebView2 also applies the Windows "Text size"
// setting as extra zoom (Electron doesn't), which would crop the player, so
// divide that part back out.
fn apply_zoom(win: &WebviewWindow, scale: f64) {
    let sf = win.scale_factor().unwrap_or(1.0);
    let _ = win.with_webview(move |wv| {
        #[cfg(windows)]
        unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller3;
            use windows::core::Interface;
            let c = wv.controller();
            let mut raster = sf;
            if let Ok(c3) = c.cast::<ICoreWebView2Controller3>() {
                let _ = c3.RasterizationScale(&mut raster);
            }
            let text = if raster > 0.0 { (raster / sf).max(1.0) } else { 1.0 };
            let _ = c.SetZoomFactor(scale / text);
        }
    });
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

// Resize for a new shape/scale, keeping the bottom-center in place and on screen.
fn apply_window_size(app: &AppHandle) {
    let Some(win) = main_window(app) else { return };
    let st = app.state::<AppState>();
    let settings = st.settings.lock().unwrap().clone();
    let (w, h) = window_size(&settings);
    let sf = win.scale_factor().unwrap_or(1.0);
    let (nw, nh) = ((w * sf).round() as i32, (h * sf).round() as i32);
    if let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) {
        let mut x = pos.x + (size.width as i32 - nw) / 2;
        let mut y = pos.y + size.height as i32 - nh;
        if let Ok(Some(m)) = win.current_monitor() {
            let a = m.work_area();
            x = x.min(a.position.x + a.size.width as i32 - nw).max(a.position.x);
            y = y.min(a.position.y + a.size.height as i32 - nh).max(a.position.y);
        }
        let _ = win.set_size(PhysicalSize::new(nw as u32, nh as u32));
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    apply_zoom(&win, scale_of(settings.get("scale").unwrap_or(&Value::Null)));
}

fn remember_window_pos(app: &AppHandle) {
    let Some(win) = main_window(app) else { return };
    let st = app.state::<AppState>();
    if let (Ok(p), Ok(sf)) = (win.outer_position(), win.scale_factor()) {
        let pos = p.to_logical::<f64>(sf);
        st.settings
            .lock()
            .unwrap()
            .insert("windowPos".into(), json!({ "x": pos.x.round(), "y": pos.y.round() }));
        save_settings(&st);
    }
}

// ---------- Loudness (Sound Check measurements) ----------

fn loudness_file(st: &AppState) -> PathBuf {
    st.file("loudness.json")
}

fn flush_loudness(st: &AppState) {
    let mut l = st.loudness.lock().unwrap();
    if l.dirty.take().is_some() {
        if let Some(d) = &l.data {
            write_json(&loudness_file(st), &Value::Object(d.clone()), false);
        }
    }
}

// ---------- Folder watching ----------

pub fn watch_folder(app: &AppHandle) {
    let st = app.state::<AppState>();
    *st.watcher.lock().unwrap() = None;
    let root = st.music_root();
    if root.is_empty() || !Path::new(&root).exists() {
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res {
            let relevant = ev.paths.iter().any(|p| match p.extension() {
                None => true, // folders
                Some(e) => library::is_audio_or_image(&e.to_string_lossy()),
            });
            if relevant {
                let _ = tx.send(());
            }
        }
    });
    let Ok(mut watcher) = watcher else { return };
    use notify::Watcher;
    if watcher.watch(Path::new(&root), notify::RecursiveMode::Recursive).is_err() {
        return;
    }
    *st.watcher.lock().unwrap() = Some(watcher);
    let app = app.clone();
    thread::spawn(move || {
        // Wait for 2s of quiet after changes, then rescan. Ends when the watcher is replaced.
        while rx.recv().is_ok() {
            while rx.recv_timeout(Duration::from_secs(2)).is_ok() {}
            library::request_scan(&app);
        }
    });
}

// ---------- Tray ----------

fn show_window(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn quit_app(app: &AppHandle) {
    app.state::<AppState>().quitting.store(true, Ordering::SeqCst);
    match main_window(app) {
        Some(w) => {
            let _ = w.close();
        }
        None => app.exit(0),
    }
}

fn update_tray(app: &AppHandle) {
    let st = app.state::<AppState>();
    let on = st.settings.lock().unwrap().get("closeToTray").and_then(Value::as_bool).unwrap_or(false);
    if !on {
        let _ = app.remove_tray_by_id("main");
        return;
    }
    let np = st.now_playing.lock().unwrap().clone();
    let s = |k: &str| np.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let b = |k: &str| np.get(k).and_then(Value::as_bool).unwrap_or(false);
    let (title, artist) = (s("title"), s("artist"));
    let tip: String = if title.is_empty() {
        "Simple Music Player".into()
    } else if artist.is_empty() {
        title.clone()
    } else {
        format!("{title} - {artist}")
    };
    let tip: String = tip.chars().take(127).collect();

    let build_menu = || -> tauri::Result<Menu<tauri::Wry>> {
        let menu = Menu::new(app)?;
        if !title.is_empty() {
            let t: String = title.chars().take(60).collect();
            menu.append(&MenuItem::with_id(app, "np", t, false, None::<&str>)?)?;
            menu.append(&PredefinedMenuItem::separator(app)?)?;
        }
        let label = if b("playing") { "Pause" } else { "Play" };
        menu.append(&MenuItem::with_id(app, "playpause", label, true, None::<&str>)?)?;
        menu.append(&MenuItem::with_id(app, "next", "Next", b("hasQueue"), None::<&str>)?)?;
        menu.append(&MenuItem::with_id(app, "prev", "Previous", b("hasQueue"), None::<&str>)?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        menu.append(&MenuItem::with_id(app, "show", "Show Player", true, None::<&str>)?)?;
        menu.append(&MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?)?;
        Ok(menu)
    };
    let Ok(menu) = build_menu() else { return };

    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_menu(Some(menu));
        let _ = tray.set_tooltip(Some(tip));
        return;
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")).ok();
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip(tip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "playpause" | "next" | "prev" => {
                let _ = app.emit("tray-cmd", ev.id().as_ref());
            }
            "show" => show_window(app),
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                let app = tray.app_handle();
                if let Some(w) = main_window(app) {
                    let up = w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false);
                    if up {
                        let _ = w.hide();
                    } else {
                        show_window(app);
                    }
                }
            }
        });
    if let Some(i) = icon {
        builder = builder.icon(i);
    }
    let _ = builder.build(app);
}

// ---------- Commands (the UI's window.api) ----------

#[tauri::command]
fn get_settings(st: tauri::State<AppState>) -> Value {
    Value::Object(st.settings.lock().unwrap().clone())
}

#[tauri::command]
fn set_settings(app: AppHandle, partial: Map<String, Value>) -> Value {
    let st = app.state::<AppState>();
    let (folder_changed, size_changed, tray_changed, out) = {
        let mut s = st.settings.lock().unwrap();
        let changed = |k: &str| partial.get(k).is_some_and(|v| !v.is_null() && Some(v) != s.get(k));
        let folder = partial.get("musicFolder").and_then(Value::as_str).is_some_and(|f| !f.is_empty()) && changed("musicFolder");
        let size = changed("shape") || changed("scale");
        for (k, v) in &partial {
            s.insert(k.clone(), v.clone());
        }
        (folder, size, partial.contains_key("closeToTray"), Value::Object(s.clone()))
    };
    save_settings(&st);
    if size_changed {
        apply_window_size(&app);
    }
    if tray_changed {
        update_tray(&app);
    }
    if folder_changed {
        watch_folder(&app);
        library::request_scan(&app);
    }
    out
}

#[tauri::command]
async fn get_library(app: AppHandle) -> Library {
    tauri::async_runtime::spawn_blocking(move || {
        let lib = app.state::<AppState>().library.lock().unwrap().clone();
        if !lib.root.is_empty() {
            return lib;
        }
        library::scan_and_wait(&app)
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn rescan(app: AppHandle) -> Library {
    tauri::async_runtime::spawn_blocking(move || library::scan_and_wait(&app)).await.unwrap_or_default()
}

#[tauri::command]
fn get_session(st: tauri::State<AppState>) -> Value {
    read_json(&st.file("session.json")).unwrap_or(Value::Null)
}

#[tauri::command]
fn save_session(st: tauri::State<AppState>, data: Value) {
    write_json(&st.file("session.json"), &data, false);
}

#[tauri::command]
fn get_loudness(st: tauri::State<AppState>) -> Value {
    let mut l = st.loudness.lock().unwrap();
    if l.data.is_none() {
        l.data = Some(read_json(&loudness_file(&st)).and_then(|v| v.as_object().cloned()).unwrap_or_default());
    }
    Value::Object(l.data.clone().unwrap())
}

#[tauri::command]
fn save_loudness(st: tauri::State<AppState>, id: String, entry: Value) {
    let mut l = st.loudness.lock().unwrap();
    if l.data.is_none() {
        l.data = Some(read_json(&loudness_file(&st)).and_then(|v| v.as_object().cloned()).unwrap_or_default());
    }
    l.data.as_mut().unwrap().insert(id, entry);
    l.dirty = Some(Instant::now());
}

#[tauri::command]
async fn choose_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let start = app.state::<AppState>().music_root();
    let mut d = app.dialog().file().set_title("Choose your music folder");
    if !start.is_empty() {
        d = d.set_directory(start);
    }
    if let Some(w) = main_window(&app) {
        d = d.set_parent(&w);
    }
    tauri::async_runtime::spawn_blocking(move || d.blocking_pick_folder())
        .await
        .ok()
        .flatten()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn window_action(app: AppHandle, action: String) {
    if let Some(w) = main_window(&app) {
        match action.as_str() {
            "minimize" => {
                let _ = w.minimize();
            }
            "close" => {
                let _ = w.close();
            }
            _ => {}
        }
    }
}

#[tauri::command]
fn now_playing(app: AppHandle, np: Map<String, Value>) {
    {
        let st = app.state::<AppState>();
        let mut cur = st.now_playing.lock().unwrap();
        for (k, v) in np {
            cur.insert(k, v);
        }
    }
    update_tray(&app);
}

// Called by the UI once it has saved the session after a close request.
#[tauri::command]
fn exit_app(app: AppHandle) {
    flush_loudness(&app.state::<AppState>());
    app.exit(0);
}

// ---------- Startup ----------

fn create_window(app: &AppHandle) -> tauri::Result<()> {
    let st = app.state::<AppState>();
    let settings = st.settings.lock().unwrap().clone();
    let (w, h) = window_size(&settings);

    // Chromium flags: autoplay without a click (session restore, crossfades) and
    // no timer throttling, so crossfades stay smooth while minimized or hidden.
    let mut args = String::from(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
         --autoplay-policy=no-user-gesture-required --disable-background-timer-throttling \
         --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
    );
    if let Ok(port) = std::env::var("SMP_DEBUG_PORT") {
        args.push_str(&format!(" --remote-debugging-port={port}"));
    }

    let mut b = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Simple Music Player")
        .inner_size(w, h)
        .resizable(false)
        .maximizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .zoom_hotkeys_enabled(false)
        .additional_browser_args(&args);
    if std::env::var_os("SMP_USER_DATA").is_some() {
        b = b.data_directory(st.user_dir.join("webview"));
    }

    // Reopen where it was last closed, if that spot is still on a screen.
    let pos = settings.get("windowPos").and_then(|p| Some((p.get("x")?.as_f64()?, p.get("y")?.as_f64()?)));
    let on_screen = pos.filter(|&(x, y)| {
        app.available_monitors().unwrap_or_default().iter().any(|m| {
            let a = m.work_area();
            let sf = m.scale_factor();
            let (ax, ay) = (a.position.x as f64 / sf, a.position.y as f64 / sf);
            let (aw, ah) = (a.size.width as f64 / sf, a.size.height as f64 / sf);
            x >= ax - 40.0 && y >= ay - 40.0 && x + w <= ax + aw + 40.0 && y + 60.0 <= ay + ah
        })
    });
    b = match on_screen {
        Some((x, y)) => b.position(x, y),
        None => b.center(),
    };
    let win = b.build()?;
    if let Some((x, y)) = on_screen {
        // Builder positions use the primary monitor's scale; set again for the real one.
        let _ = win.set_position(LogicalPosition::new(x, y));
    }
    apply_zoom(&win, scale_of(settings.get("scale").unwrap_or(&Value::Null)));
    Ok(())
}

fn main() {
    let mut builder = tauri::Builder::default();
    // One player at a time: opening it again brings back the running one.
    // A test profile (SMP_USER_DATA) runs on its own beside the real player.
    if std::env::var_os("SMP_USER_DATA").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("media", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            thread::spawn(move || responder.respond(library::serve_media(&app, &request)));
        })
        .setup(|app| {
            let handle = app.handle().clone();
            // %APPDATA%\simple-music-player (or a test profile).
            let user_dir = std::env::var_os("SMP_USER_DATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| handle.path().data_dir().unwrap_or_default().join("simple-music-player"));
            let mut settings = defaults(&handle);
            if let Some(Value::Object(saved)) = read_json(&user_dir.join("settings.json")) {
                settings.extend(saved);
            }
            app.manage(AppState {
                user_dir,
                settings: Mutex::new(settings),
                library: Mutex::new(Library::default()),
                scan: Mutex::new(ScanCtl { running: false, queued: false }),
                scan_done: Condvar::new(),
                loudness: Mutex::new(Loudness::default()),
                now_playing: Mutex::new(Map::new()),
                watcher: Mutex::new(None),
                quitting: AtomicBool::new(false),
                flushing: AtomicBool::new(false),
            });
            create_window(&handle)?;
            update_tray(&handle);
            watch_folder(&handle);
            // get_library starts the initial scan. Starting one here too can
            // queue a second full pass while the first is still running.

            // Write Sound Check measurements 2s after the last change.
            let h2 = handle.clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_millis(500));
                let st = h2.state::<AppState>();
                let due = st.loudness.lock().unwrap().dirty.is_some_and(|t| t.elapsed() >= Duration::from_secs(2));
                if due {
                    flush_loudness(&st);
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle().clone();
                remember_window_pos(&app);
                let st = app.state::<AppState>();
                let to_tray = st.settings.lock().unwrap().get("closeToTray").and_then(Value::as_bool).unwrap_or(false);
                if to_tray && !st.quitting.load(Ordering::SeqCst) {
                    api.prevent_close(); // keep running (and playing) in the tray
                    let _ = window.hide();
                    return;
                }
                // Let the UI save where it was, then it calls exit_app. Exit anyway if it can't.
                api.prevent_close();
                if !st.flushing.swap(true, Ordering::SeqCst) {
                    let _ = app.emit("flush-session", ());
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(1500));
                        flush_loudness(&app.state::<AppState>());
                        app.exit(0);
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            set_settings,
            get_library,
            rescan,
            get_session,
            save_session,
            get_loudness,
            save_loudness,
            choose_folder,
            window_action,
            now_playing,
            exit_app
        ])
        .run(tauri::generate_context!())
        .expect("error while running Simple Music Player");
}
