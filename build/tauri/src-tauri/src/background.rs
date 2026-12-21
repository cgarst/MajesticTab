//! Keeping the app running once its window is closed (Windows and macOS): the tray or menu bar icon, hiding in place of
//! closing, and opening at login. The page owns the setting (src/desktopBackground.js) and passes it on at each launch.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

/// What the login item starts the app with: the window stays hidden.
pub const LOGIN_ARG: &str = "--background";
/// What a second launch passes to quit the running app (build/build-windows.ps1).
#[cfg(target_os = "windows")]
pub const QUIT_ARG: &str = "--quit";
const TRAY_ID: &str = "background";

static KEEP: AtomicBool = AtomicBool::new(false);
static HIDDEN: AtomicBool = AtomicBool::new(false);

/// Whether the system opened the app at login. The Mac App Store build learns it only while it is launching (`setup`).
pub fn launched_at_login() -> bool {
    if std::env::args().skip(1).any(|arg| arg == LOGIN_ARG) {
        return true;
    }
    #[cfg(not(feature = "login-entry"))]
    return crate::login_item::started_by_it();
    #[cfg(feature = "login-entry")]
    false
}

/// Whether the window is out of sight on purpose: nothing that runs at start may show it then.
pub fn is_hidden() -> bool {
    HIDDEN.load(Ordering::SeqCst)
}

/// A login launch has its icon before the page loads, so the app can be reached and quit even if the page never runs.
pub fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    if !launched_at_login() {
        // The Mac App Store build's window is made hidden, since this is not known any earlier (lib.rs)
        #[cfg(all(target_os = "macos", not(feature = "login-entry")))]
        if let Some(window) = app.get_window("main") {
            window.show()?;
        }
        return Ok(());
    }
    KEEP.store(true, Ordering::SeqCst);
    HIDDEN.store(true, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    add_tray(app.handle())
}

fn add_tray(app: &AppHandle) -> tauri::Result<()> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let open = MenuItem::with_id(app, "background-open", "Open MajesticTab", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "background-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("MajesticTab")
        .menu(&menu)
        // A menu bar icon opens its menu; a tray icon opens the app and keeps the menu for the right button
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "background-open" => show(app),
            "background-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if cfg!(target_os = "windows") {
                if let TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, button_state: tauri::tray::MouseButtonState::Up, .. } = event {
                    show(tray.app_handle());
                }
            }
        });
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon(tauri::include_image!("icons/macos/tray.png")).icon_as_template(true);
    }
    #[cfg(target_os = "windows")]
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

pub fn show(app: &AppHandle) {
    HIDDEN.store(false, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if let Some(webview) = app.get_webview("main") {
        let _ = webview.set_focus();
    }
}

fn hide(window: &tauri::Window) {
    HIDDEN.store(true, Ordering::SeqCst);
    let app = window.app_handle();
    let _ = app.emit("window-hidden", ());
    // A fullscreen window on macOS leaves its empty space behind when hidden, so it leaves fullscreen first
    #[cfg(target_os = "macos")]
    if window.is_fullscreen().unwrap_or(false) {
        let _ = window.set_fullscreen(false);
        let window = window.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(900));
            let app = window.app_handle().clone();
            let _ = app.clone().run_on_main_thread(move || {
                if is_hidden() {
                    let _ = window.hide();
                    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                }
            });
        });
        return;
    }
    let _ = window.hide();
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == "main" && KEEP.load(Ordering::SeqCst) {
            api.prevent_close();
            hide(window);
        }
    }
}

/// The setting, from the page.
#[tauri::command]
pub fn background_set(app: AppHandle, keep: bool) -> Result<(), String> {
    if keep {
        add_tray(&app).map_err(|e| e.to_string())?;
        KEEP.store(true, Ordering::SeqCst);
    } else {
        KEEP.store(false, Ordering::SeqCst);
        // Without the icon a hidden window could not be reached
        if is_hidden() {
            show(&app);
        }
        app.remove_tray_by_id(TRAY_ID);
    }
    Ok(())
}

#[tauri::command]
pub fn background_is_hidden() -> bool {
    is_hidden()
}

/// Whether the app opens at login; None where that cannot be set.
/// Off the main thread: the store's calls wait for the system.
#[tauri::command(async)]
pub fn background_open_at_login(app: AppHandle) -> Option<bool> {
    #[cfg(feature = "login-entry")]
    {
        use tauri_plugin_autostart::ManagerExt;
        return app.autolaunch().is_enabled().ok();
    }
    #[cfg(not(feature = "login-entry"))]
    {
        let _ = app;
        crate::login_item::status()
    }
}

#[tauri::command(async)]
pub fn background_set_open_at_login(app: AppHandle, on: bool) -> Result<(), String> {
    #[cfg(feature = "login-entry")]
    {
        use tauri_plugin_autostart::ManagerExt;
        let login = app.autolaunch();
        return if on { login.enable() } else { login.disable() }.map_err(|e| e.to_string());
    }
    #[cfg(not(feature = "login-entry"))]
    {
        let _ = app;
        crate::login_item::set(on)
    }
}
