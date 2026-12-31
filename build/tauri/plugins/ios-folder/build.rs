fn main() {
    // Commands are handled by the Swift plugin (see ios/Sources), so there is no Rust handler. The names are single words: the Swift side
    // finds each by its command name as it is sent, so nothing has to translate a snake_case name.
    tauri_plugin::Builder::new(&["pick", "keep", "restore", "stop", "forget", "fetch", "replace", "move", "remove", "export", "choose", "save", "select", "drop", "share"])
        .ios_path("ios")
        .build();
}
