fn main() {
    tauri_plugin::Builder::new(&["authorize", "pick"])
        .android_path("android")
        .ios_path("ios")
        .build();
}