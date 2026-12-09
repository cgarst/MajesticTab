//! Lets the person choose any folder in the Files app (iCloud Drive, Dropbox, a sync tool's folder, On My iPhone) as the folder library.
//! The Swift side holds the folder grant: the picker, a bookmark kept across launches, security-scoped access while the app runs, and
//! NSFileCoordinator for the two things that must be coordinated with a cloud provider (fetching a file that is not on the device, and
//! replacing a file). Once access is started the folder has an ordinary path, so the fs plugin and library_folder.rs work on it unchanged.
//! Other platforms get an empty plugin.
use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_ios_folder);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("ios-folder")
        .setup(|_app, api| {
            #[cfg(target_os = "ios")]
            let _handle = api.register_ios_plugin(init_plugin_ios_folder)?;
            #[cfg(not(target_os = "ios"))]
            let _ = api;
            Ok(())
        })
        .build()
}
