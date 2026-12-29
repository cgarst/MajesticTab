// System navigation chrome for iPhone and iPad (ios/Sources). The page calls the Swift plugin directly, so there are no
// Rust commands; the app depends on this crate on iOS only.
use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_apple_nav);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("apple-nav")
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_apple_nav)?;
            Ok(())
        })
        .build()
}
