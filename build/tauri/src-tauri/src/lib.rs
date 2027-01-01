use std::sync::Mutex;
use tauri::Manager;
#[cfg(not(target_os = "android"))]
use tauri::Emitter;
#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri::RunEvent;

#[cfg(feature = "debug-tools")]
mod debug_bridge;
#[cfg(feature = "debug-tools")]
mod debug_restore;
#[cfg(any(target_os = "windows", target_os = "macos"))]
mod background;
#[cfg(all(not(feature = "login-entry"), any(target_os = "windows", target_os = "macos")))]
mod login_item;
mod cast;
mod erase;
mod jam;
mod library_folder;
mod library_read;
mod bulk_export;
mod bulk_fill;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod downloads;
pub(crate) use web_core::provider_api;
mod provider_commands;
#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
mod rig;
#[cfg(target_os = "ios")]
mod rig_ios;
#[cfg(target_os = "windows")]
mod rig_bridge;
mod library_task;
#[cfg(target_os = "android")]
mod library_source_saf;
#[cfg(target_os = "ios")]
mod library_task_ios;
#[cfg(target_os = "ios")]
mod song_fetch_ios;
mod library_server_commands;
#[cfg(any(target_os = "ios", target_os = "android"))]
mod server_fetch_commands;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod icloud;
#[cfg(stem_split)]
mod stem_split;
mod self_update;
mod shared_inbox;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod web_host;
#[cfg(target_os = "ios")]
mod ios_webview;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct OpenedFilePayload {
    pub name: String,
    /// The file's bytes. Empty for a song bundle (.mpak), which can hold hours of audio: it is handed over as `path`
    /// and `size` and the page reads it piece by piece with `read_opened_file_range`.
    pub data: Option<Vec<u8>>,
    pub path: Option<String>,
    pub size: u64,
}

/// Paths the operating system opened the app with; the only files `read_opened_file_range` will read.
static OPENED_PATHS: Mutex<Vec<std::path::PathBuf>> = Mutex::new(Vec::new());

pub struct OpenedFilesState(pub Mutex<Vec<OpenedFilePayload>>);
pub struct OpenedUrlsState(pub Mutex<Vec<String>>);

fn extract_deep_link_url(target: &str) -> Option<String> {
    let url = tauri::Url::parse(target).ok()?;
    if url.scheme() == "majestictab" {
        Some(url.to_string())
    } else {
        None
    }
}

/// A file another app shares in place (a Files folder, iCloud) can be read only while the app holds access to it. The
/// access is kept for the run of the app: a song bundle is read piece by piece afterwards.
#[cfg(target_os = "ios")]
fn hold_access(target: &str) {
    use objc2_foundation::{NSString, NSURL};
    if let Some(url) = NSURL::URLWithString(&NSString::from_str(target)) {
        let held = unsafe { url.startAccessingSecurityScopedResource() };
        stem_split::ios_log(&format!("opened file: access held {held}"));
    }
}

fn load_file_from_path_or_url(target: &str) -> Option<OpenedFilePayload> {
    #[cfg(target_os = "ios")]
    stem_split::ios_log(&format!("opened file: {target}"));
    #[cfg(target_os = "ios")]
    hold_access(target);
    let path = if let Ok(url) = tauri::Url::parse(target) {
        if url.scheme() == "file" {
            url.to_file_path().ok()?
        } else {
            std::path::PathBuf::from(target)
        }
    } else {
        std::path::PathBuf::from(target)
    };

    if !path.is_file() {
        #[cfg(target_os = "ios")]
        stem_split::ios_log(&format!("opened file: {} is not a file I can see ({:?})", path.display(), std::fs::metadata(&path).err()));
    }
    if path.is_file() {
        let name = path.file_name()?.to_string_lossy().into_owned();
        let size = std::fs::metadata(&path).ok()?.len();
        let is_bundle = path
            .extension()
            .map_or(false, |e| e.eq_ignore_ascii_case("mpak"));
        // A recording is large too: it is handed over the same way
        let is_audio = path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
            ["mp3", "m4a", "aac", "ogg", "opus", "flac", "wav"].contains(&e.to_ascii_lowercase().as_str())
        });
        if is_bundle || is_audio {
            OPENED_PATHS.lock().ok()?.push(path.clone());
            return Some(OpenedFilePayload {
                name,
                data: None,
                path: Some(path.to_string_lossy().into_owned()),
                size,
            });
        }
        let data = std::fs::read(&path).ok()?;
        Some(OpenedFilePayload { name, data: Some(data), path: None, size })
    } else {
        None
    }
}

/// Hands a link or file the system opened while the app is running to the page. It is also kept in state, for a page
/// that has not started listening yet.
#[cfg(not(target_os = "android"))]
fn deliver_opened(app: &tauri::AppHandle, target: &str) {
    // Something opened while the window was closed to the tray or menu bar
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    if background::is_hidden() {
        background::show(app);
    }
    if let Some(url) = extract_deep_link_url(target) {
        if let Some(state) = app.try_state::<OpenedUrlsState>() {
            if let Ok(mut lock) = state.0.lock() {
                lock.push(url.clone());
            }
        }
        let _ = app.emit("app-open-url", url);
    } else if let Some(payload) = load_file_from_path_or_url(target) {
        if let Some(state) = app.try_state::<OpenedFilesState>() {
            if let Ok(mut lock) = state.0.lock() {
                lock.push(payload.clone());
            }
        }
        let _ = app.emit("app-open-file", payload);
    }
}

#[tauri::command]
fn get_opened_file(state: tauri::State<'_, OpenedFilesState>) -> Option<OpenedFilePayload> {
    state.0.lock().ok()?.pop()
}

#[tauri::command]
fn get_opened_url(state: tauri::State<'_, OpenedUrlsState>) -> Option<String> {
    state.0.lock().ok()?.pop()
}

/// Reads `len` bytes from `start` of a file the app was opened with (see `OPENED_PATHS`), as raw bytes.
#[tauri::command]
fn read_opened_file_range(path: String, start: u64, len: u64) -> Result<tauri::ipc::Response, String> {
    use std::io::{Read, Seek, SeekFrom};
    let requested = std::path::PathBuf::from(&path);
    let allowed = OPENED_PATHS
        .lock()
        .map_err(|_| "state unavailable".to_string())?
        .iter()
        .any(|p| *p == requested);
    if !allowed {
        return Err("That file was not opened with the app".into());
    }
    let mut file = std::fs::File::open(&requested).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    file.take(len).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(buf))
}

/// Whether this is a desktop debug build (the `debug-tools` feature); the page shows the debug switches only then.
#[tauri::command]
fn is_debug_tools_enabled() -> bool {
    cfg!(all(feature = "debug-tools", not(any(target_os = "android", target_os = "ios"))))
}

/// iOS: hold off dimming and auto-lock (src/utils/screenAwake.js). Elsewhere the page does it.
#[tauri::command]
fn keep_screen_awake(app: tauri::AppHandle, on: bool) {
    #[cfg(target_os = "ios")]
    {
        let _ = app.run_on_main_thread(move || unsafe {
            use objc2::runtime::AnyObject;
            use objc2::{class, msg_send};
            let ui_app: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
            if !ui_app.is_null() {
                let _: () = msg_send![ui_app, setIdleTimerDisabled: on];
            }
        });
    }
    #[cfg(not(target_os = "ios"))]
    let _ = (app, on);
}

#[tauri::command]
fn configure_ios_main_window(_app: tauri::AppHandle) {
    #[cfg(target_os = "ios")]
    if let Some(main_win) = _app.get_webview_window("main") {
        ios_webview::configure_ios_webview(&main_win, 6.0, 5.0, 10.0);
    }
}

/// Quits, where closing the window may only hide it.
#[tauri::command]
fn app_quit(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg(target_os = "linux")]
fn is_gamescope_or_steam_deck() -> bool {
    // Only a real Gaming Mode (gamescope) session counts. Steam Deck hardware or Steam's own variables also show up
    // in Desktop Mode, where the window should stay a normal one with its fullscreen button.
    if std::env::var("GAMESCOPE_WAYLAND_DISPLAY").is_ok()
        || std::env::var("GAMESCOPE_WIDTH").is_ok()
        || std::env::var("GAMESCOPE_HEIGHT").is_ok()
    {
        return true;
    }

    if let Ok(desktop) = std::env::var("XDG_CURRENT_DESKTOP") {
        let l = desktop.to_lowercase();
        if l.contains("gamescope") {
            return true;
        }
    }

    false
}

#[cfg(target_os = "linux")]
extern "C" {
    fn g_set_prgname(prgname: *const std::ffi::c_char);
    fn g_set_application_name(application_name: *const std::ffi::c_char);
    fn gtk_window_set_default_icon_name(name: *const std::ffi::c_char);
}

#[cfg(target_os = "macos")]
fn setup_macos_mouse_navigation(app_handle: tauri::AppHandle) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};
    use std::ptr::NonNull;

    let app_handle = app_handle.clone();
    let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let event_ref = unsafe { event.as_ref() };
        let button = event_ref.buttonNumber();
        let event_type = event_ref.r#type();

        if button == 3 || button == 4 {
            if event_type == NSEventType::OtherMouseDown {
                let event_name = if button == 3 {
                    "mouse-nav-back"
                } else {
                    "mouse-nav-forward"
                };
                let _ = app_handle.emit(event_name, ());
            }
            std::ptr::null_mut()
        } else {
            event.as_ptr()
        }
    });

    unsafe {
        let mask = NSEventMask::OtherMouseDown | NSEventMask::OtherMouseUp;
        if let Some(token) = NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) {
            std::mem::forget(token);
        }
    }
}

/// Tauri's default menu bar with Open File at the top of the File menu. The page shows the picker (src/main.js).
#[cfg(target_os = "macos")]
fn macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    let menu = Menu::default(app)?;
    for item in menu.items()? {
        let Some(file) = item.as_submenu() else { continue };
        if file.text()? == "File" {
            let open = MenuItem::with_id(app, "open-file", "Open File\u{2026}", true, Some("CmdOrCtrl+O"))?;
            file.prepend_items(&[&open, &PredefinedMenuItem::separator(app)?])?;
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "ios")]
    library_task_ios::log_panics();

    #[cfg(all(stem_split, not(any(target_os = "android", target_os = "ios"))))]
    stem_split::run_helper_if_asked();

    // WebKitGTK writes AAC (stems, Cast to TV) with a GStreamer encoder, and passes over one ranked "none" as FFmpeg's is in
    // the Flatpak's runtime. Ranked lowest of those that count, so a better encoder that is there is still the one used
    #[cfg(target_os = "linux")]
    {
        let ranks = std::env::var("GST_PLUGIN_FEATURE_RANK").unwrap_or_default();
        if !ranks.contains("avenc_aac") {
            let ranks = if ranks.is_empty() { "avenc_aac:MARGINAL".to_string() } else { format!("{ranks},avenc_aac:MARGINAL") };
            // Before the webview, and any other thread, is started
            std::env::set_var("GST_PLUGIN_FEATURE_RANK", ranks);
        }
    }

    #[cfg(target_os = "linux")]
    unsafe {
        g_set_prgname(b"net.zathu.majestictab\0".as_ptr() as *const _);
        g_set_application_name(b"MajesticTab\0".as_ptr() as *const _);
        gtk_window_set_default_icon_name(b"net.zathu.majestictab\0".as_ptr() as *const _);
    }

    let mut context = tauri::generate_context!();
    #[cfg(feature = "debug-tools")]
    if let Some(window_config) = context.config_mut().app.windows.first_mut() {
        window_config.devtools = Some(true);
    }
    // Opened at login: the window is made hidden. The Mac App Store build can only tell later, so it always starts so.
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    if background::launched_at_login() || cfg!(all(target_os = "macos", not(feature = "login-entry"))) {
        if let Some(window_config) = context.config_mut().app.windows.first_mut() {
            window_config.visible = false;
        }
    }

    let initial_files: Vec<OpenedFilePayload> = std::env::args()
        .skip(1)
        .filter_map(|arg| load_file_from_path_or_url(&arg))
        .collect();
    let initial_urls: Vec<String> = std::env::args()
        .skip(1)
        .filter_map(|arg| extract_deep_link_url(&arg))
        .collect();

    let builder = tauri::Builder::default();
    // Windows and Linux start a new process for every link or file opened. Pass it to the running window instead. This must be
    // the first plugin. Dev builds skip it, so two copies can run side by side (Jam mode testing).
    #[cfg(all(any(target_os = "windows", target_os = "linux"), not(debug_assertions)))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        #[cfg(target_os = "windows")]
        if argv.iter().any(|arg| arg == background::QUIT_ARG) {
            app.exit(0);
            return;
        }
        for arg in argv.iter().skip(1) {
            // A relative file path is relative to the second process's folder, not ours
            let path = std::path::Path::new(&cwd).join(arg);
            if extract_deep_link_url(arg).is_none() && path.is_file() {
                deliver_opened(app, &path.to_string_lossy());
            } else {
                deliver_opened(app, arg);
            }
        }
        // The login item running again must not bring a hidden window up
        #[cfg(target_os = "windows")]
        if !argv.iter().any(|arg| arg == background::LOGIN_ARG) {
            background::show(app);
        }
        #[cfg(target_os = "linux")]
        if let Some(window) = app.get_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));

    let builder = builder
        .manage(OpenedFilesState(Mutex::new(initial_files)))
        .manage(OpenedUrlsState(Mutex::new(initial_urls)))
        .manage(jam::JamState::default())
        .manage(cast::CastState::default())
        // Launched with a file (open with, CLI argument), the window comes up without the webview holding keyboard
        // focus on macOS and Linux, so Space and the arrows do nothing until the first click. Hand it focus once loaded.
        .on_page_load(|webview, payload| {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if webview.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                #[cfg(any(target_os = "windows", target_os = "macos"))]
                if background::is_hidden() {
                    return;
                }
                let _ = webview.set_focus();
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let _ = (webview, payload);
        })
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|_app| {
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            background::setup(_app)?;

            #[cfg(target_os = "macos")]
            setup_macos_mouse_navigation(_app.handle().clone());

            #[cfg(feature = "debug-tools")]
            if let Some(main_wv) = _app.get_webview("main") {
                main_wv.open_devtools();
                #[cfg(target_os = "macos")]
                {
                    let _ = main_wv.with_webview(|wv| unsafe {
                        use objc2::msg_send;
                        use objc2::runtime::AnyObject;
                        let wk: *const AnyObject = wv.inner() as _;
                        let tool: *mut AnyObject = msg_send![wk, _inspector];
                        if !tool.is_null() {
                            let () = msg_send![tool, detach];
                        }
                    });
                }
                debug_bridge::start(_app.handle().clone());
            }

            #[cfg(target_os = "ios")]
            if let Some(main_win) = _app.get_webview_window("main") {
                ios_webview::configure_ios_webview(&main_win, 6.0, 5.0, 10.0);
            }

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let Some(window) = _app.get_window("main") {
                if let Some(icon) = _app.default_window_icon() {
                    let _ = window.set_icon(icon.clone());
                }
                // The Windows window starts hidden (tauri.windows.conf.json) and the page shows it once the splash has painted, so the
                // user never sees an empty undecorated window that cannot be moved. If the page never does, show it anyway.
                #[cfg(target_os = "windows")]
                {
                    let late = window.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(4));
                        if !late.is_visible().unwrap_or(true) && !background::is_hidden() {
                            let _ = late.show();
                        }
                    });
                }
                #[cfg(target_os = "linux")]
                if is_gamescope_or_steam_deck() {
                    let _ = window.set_decorations(false);
                    let _ = window.set_fullscreen(true);
                    if let Some(main_wv) = _app.get_webview("main") {
                        let _ = main_wv.eval(
                            "document.documentElement.classList.add('tauri-gamescope'); \
                            try { \
                                if (localStorage.getItem('gpDefaultView') === null) localStorage.setItem('gpDefaultView', 'page'); \
                                if (localStorage.getItem('txtDefaultView') === null) localStorage.setItem('txtDefaultView', 'page'); \
                                if (localStorage.getItem('pdfDefaultView') === null) localStorage.setItem('pdfDefaultView', 'page'); \
                                if (localStorage.getItem('landscapePageLayout') === null) localStorage.setItem('landscapePageLayout', 'single'); \
                            } catch {}"
                        );
                    }
                }
            }
            Ok(())
        });

    // Folder chooser for local incremental backups. Persisted scope keeps the chosen folder
    // writable after a restart; it must come after the fs plugin.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_persisted_scope::init());
    // The dev server's auto-reload script opens ws://127.0.0.1:<port>/__tauri_cli, but the page
    // now loads from localhost, so the browser's Origin no longer matches the Host and the CLI
    // answers 403 (a console error repeated every few seconds). Point the socket at the page host.
    #[cfg(debug_assertions)]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry, ()>::new("dev-reload-host")
            .js_init_script(
                r#"(function(){var W=window.WebSocket;if(!W||location.hostname!=='localhost')return;
function P(u,p){try{var x=new URL(u,location.href);if(x.hostname==='127.0.0.1'&&x.port===location.port){x.hostname='localhost';u=x.href}}catch(e){}
return p===undefined?new W(u):new W(u,p)}
P.prototype=W.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){P[k]=W[k]});window.WebSocket=P})();"#
                    .to_string(),
            )
            .build(),
    );

    // System navigation chrome for the library destinations (Liquid Glass on iOS 26+); see plugins/apple-nav.
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_apple_nav::init());

    // Folders chosen with Android's folder picker, reached by content URI (src/storage/safFolderStore.js).
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_android_fs::init());

    // Fold and hinge state for the iPhone Duo (tabletop mode); see plugins/ios-fold.
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_ios_fold::init());

    // The folder grant for a library folder chosen in the Files app (iOS); see plugins/ios-folder.
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_ios_folder::init());

    #[cfg(all(feature = "self-update", not(any(target_os = "android", target_os = "ios"))))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let builder = builder.on_window_event(background::on_window_event);
    #[cfg(all(feature = "login-entry", any(target_os = "windows", target_os = "macos")))]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec![background::LOGIN_ARG]),
    ));

    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu).on_menu_event(|app, event| {
        if event.id() == "open-file" {
            let _ = app.emit("menu-open-file", ());
        }
    });

    #[cfg(target_os = "macos")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        rig::rig_devices,
        rig::rig_apply,
        rig::rig_select,
        rig::rig_transpose,
        rig::rig_backing,
        rig::rig_status,
        rig::rig_listen,
        rig::rig_stop,
        rig::rig_measure,
        rig::rig_asio,
        rig::rig_hold,
        rig::rig_latency,
        rig::rig_pick_capture,
        rig::rig_capture_read,
        rig::rig_capture_write,
        #[cfg(stem_split)]
        stem_split::stem_split_status,
        #[cfg(stem_split)]
        stem_split::stem_split_begin,
        #[cfg(stem_split)]
        stem_split::stem_split_append,
        #[cfg(stem_split)]
        stem_split::stem_split_run,
        #[cfg(stem_split)]
        stem_split::stem_split_read,
        #[cfg(stem_split)]
        stem_split::stem_split_cancel,
        #[cfg(stem_split)]
        stem_split::stem_split_end,
        #[cfg(stem_split)]
        stem_split::stem_split_remove_model,
        #[cfg(stem_split)]
        stem_split::stem_split_model_begin,
        #[cfg(stem_split)]
        stem_split::stem_split_model_append,
        #[cfg(stem_split)]
        stem_split::stem_split_model_finish,
        #[cfg(stem_split)]
        stem_split::stem_split_default_model,
        #[cfg(stem_split)]
        stem_split::stem_split_note,
        erase::erase_private_files,
        cast::cast_discover,
        cast::cast_segment_put,
        cast::cast_start,
        cast::cast_reload,
        cast::cast_control,
        cast::cast_stop,
        cast::airplay_serve,
        cast::airplay_reload,
        jam::jam_now_ms,
        jam::jam_debug_autostart,
        keep_screen_awake,
        jam::jam_local_addresses,
        jam::jam_host_start,
        jam::jam_host_stop,
        jam::jam_host_send,
        jam::jam_host_kick,
        jam::jam_host_set_locked,
        jam::jam_discover,
        jam::jam_client_connect,
        jam::jam_client_send,
        jam::jam_client_disconnect,
        get_opened_file,
        get_opened_url,
        read_opened_file_range,
        shared_inbox::take_shared_files,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_access,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_path,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_list,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_read,
        #[cfg(target_os = "android")]
        library_source_saf::read_saf_file_range,
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        icloud::icloud_drive_root,
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        icloud::icloud_download,
        library_folder::library_folder_root,
        library_folder::library_folder_list,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_start,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_status,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_stop,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_split_state,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_cast_state,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_seed_put,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_allow_changes,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_remove,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_allow_http,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_require_code,
        library_server_commands::library_server_call,
        library_server_commands::library_server_read,
        library_server_commands::library_server_read_many,
        library_server_commands::library_server_write,
        library_server_commands::library_server_presence,
        library_read::library_read,
        library_read::library_read_available,
        library_read::library_read_cancel,
        library_read::library_rules,
        bulk_export::bulk_export_packs,
        bulk_export::bulk_export_bar_scores,
        bulk_export::bulk_export_cancel,
        bulk_export::export_song_pack,
        provider_commands::provider_step,
        provider_commands::provider_probe,
        provider_commands::provider_discard,
        bulk_fill::bulk_fill_run,
        bulk_fill::bulk_fill_cancel,
        bulk_fill::bulk_fill_cleanup,
        self_update::update_install_mode,
        self_update::update_auth_token,
        self_update::cpu_arch,
        self_update::install_update,
        configure_ios_main_window,
        is_debug_tools_enabled,
        app_quit,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_set,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_is_hidden,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_open_at_login,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_set_open_at_login,
        #[cfg(feature = "debug-tools")]
        debug_bridge::debug_bridge_result,
        #[cfg(feature = "debug-tools")]
        debug_restore::debug_restore_request,
        #[cfg(feature = "debug-tools")]
        debug_restore::debug_restore_data
    ]);

    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
    let builder = builder.manage(rig::Rig::default());

    #[cfg(not(target_os = "macos"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_devices,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_apply,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_select,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_transpose,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_backing,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_status,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_listen,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_stop,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_measure,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_asio,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_hold,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_latency,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
        rig::rig_pick_capture,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_capture_read,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        rig::rig_capture_write,
        #[cfg(target_os = "ios")]
        library_task_ios::library_task_begin,
        #[cfg(target_os = "ios")]
        library_task_ios::library_task_progress,
        #[cfg(target_os = "ios")]
        library_task_ios::library_task_end,
        #[cfg(target_os = "ios")]
        library_task_ios::native_log,
        #[cfg(target_os = "ios")]
        song_fetch_ios::song_fetch,
        library_server_commands::library_server_call,
        library_server_commands::library_server_read,
        library_server_commands::library_server_read_many,
        library_server_commands::library_server_write,
        library_server_commands::library_server_presence,
        #[cfg(any(target_os = "ios", target_os = "android"))]
        server_fetch_commands::server_fetch,
        #[cfg(any(target_os = "ios", target_os = "android"))]
        server_fetch_commands::server_fetch_wait,
        #[cfg(stem_split)]
        stem_split::stem_split_status,
        #[cfg(stem_split)]
        stem_split::stem_split_begin,
        #[cfg(stem_split)]
        stem_split::stem_split_append,
        #[cfg(stem_split)]
        stem_split::stem_split_run,
        #[cfg(stem_split)]
        stem_split::stem_split_read,
        #[cfg(stem_split)]
        stem_split::stem_split_cancel,
        #[cfg(stem_split)]
        stem_split::stem_split_end,
        #[cfg(stem_split)]
        stem_split::stem_split_remove_model,
        #[cfg(stem_split)]
        stem_split::stem_split_model_begin,
        #[cfg(stem_split)]
        stem_split::stem_split_model_append,
        #[cfg(stem_split)]
        stem_split::stem_split_model_finish,
        #[cfg(stem_split)]
        stem_split::stem_split_default_model,
        #[cfg(stem_split)]
        stem_split::stem_split_note,
        erase::erase_private_files,
        cast::cast_discover,
        cast::cast_segment_put,
        cast::cast_start,
        cast::cast_reload,
        cast::cast_control,
        cast::cast_stop,
        cast::airplay_serve,
        cast::airplay_reload,
        jam::jam_now_ms,
        jam::jam_debug_autostart,
        keep_screen_awake,
        jam::jam_local_addresses,
        jam::jam_host_start,
        jam::jam_host_stop,
        jam::jam_host_send,
        jam::jam_host_kick,
        jam::jam_host_set_locked,
        jam::jam_discover,
        jam::jam_client_connect,
        jam::jam_client_send,
        jam::jam_client_disconnect,
        get_opened_file,
        get_opened_url,
        read_opened_file_range,
        shared_inbox::take_shared_files,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_access,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_path,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_list,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        downloads::downloads_read,
        #[cfg(target_os = "android")]
        library_source_saf::read_saf_file_range,
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        icloud::icloud_drive_root,
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        icloud::icloud_download,
        library_folder::library_folder_root,
        library_folder::library_folder_list,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_start,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_status,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_stop,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_split_state,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_cast_state,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_seed_put,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_allow_changes,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_remove,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_allow_http,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        web_host::web_host_require_code,
        library_read::library_read,
        library_read::library_read_available,
        library_read::library_read_cancel,
        library_read::library_rules,
        bulk_export::bulk_export_packs,
        bulk_export::bulk_export_bar_scores,
        bulk_export::bulk_export_cancel,
        bulk_export::export_song_pack,
        provider_commands::provider_step,
        provider_commands::provider_probe,
        provider_commands::provider_discard,
        bulk_fill::bulk_fill_run,
        bulk_fill::bulk_fill_cancel,
        bulk_fill::bulk_fill_cleanup,
        self_update::update_install_mode,
        self_update::update_auth_token,
        self_update::cpu_arch,
        self_update::install_update,
        configure_ios_main_window,
        is_debug_tools_enabled,
        app_quit,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_set,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_is_hidden,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_open_at_login,
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        background::background_set_open_at_login,
        #[cfg(feature = "debug-tools")]
        debug_bridge::debug_bridge_result,
        #[cfg(feature = "debug-tools")]
        debug_restore::debug_restore_request,
        #[cfg(feature = "debug-tools")]
        debug_restore::debug_restore_data
    ]);

    let app = builder
        .build(context)
        .expect("error while building MajesticTab");

    app.run(|_app_handle, _event| {
        // The rig moved the app's sound to its output; give it back, or the sound server remembers the move
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos", target_os = "ios", target_os = "android"))]
        if matches!(_event, tauri::RunEvent::Exit) {
            rig::release(_app_handle);
        }
        // Opening the running app again (Finder, Spotlight, the Dock) brings its window back
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = _event {
            if background::is_hidden() {
                background::show(_app_handle);
            }
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let RunEvent::Opened { urls } = _event {
            for url in urls {
                deliver_opened(_app_handle, url.as_str());
            }
        }
    });
}

