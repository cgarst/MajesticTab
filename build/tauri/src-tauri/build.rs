// tauri.conf.json is the only place the app version is set.
fn app_version() -> String {
    let conf = std::fs::read_to_string("tauri.conf.json").expect("read tauri.conf.json");
    let rest = &conf[conf.find("\"version\"").expect("version in tauri.conf.json")..];
    let rest = &rest[rest.find(':').unwrap() + 1..];
    let rest = &rest[rest.find('"').unwrap() + 1..];
    rest[..rest.find('"').unwrap()].to_string()
}

fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rustc-env=MAJESTICTAB_VERSION={}", app_version());
    println!("cargo:rerun-if-changed=../frontend-dist");
    println!("cargo:rerun-if-changed=../flatpak");
    // Android 15+ devices may use 16 KB pages, and Google Play requires 16 KB
    // aligned LOAD segments. NDK r27 links at 4 KB by default.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        // Play pairs the native debug symbols zip with the bundle by GNU build ID.
        println!("cargo:rustc-link-arg-cdylib=-Wl,--build-id=sha1");
    }
    // cpal (NAM Rig) links Core Audio's process tap functions, which arrived in macOS 14.2 and which the app never
    // calls. Linked weakly, or an older macOS refuses to start the app
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg-bins=-Wl,-weak_framework,CoreAudio");
    }
    // Where the app can split a recording into stems: the feature, on a target ONNX Runtime is built for and the
    // separator's dependencies are declared for (Cargo.toml)
    println!("cargo:rustc-check-cfg=cfg(stem_split)");
    let target = |name: &str| std::env::var(name).unwrap_or_default();
    if std::env::var_os("CARGO_FEATURE_STEM_SPLIT").is_some()
        && matches!(
            (target("CARGO_CFG_TARGET_OS").as_str(), target("CARGO_CFG_TARGET_ARCH").as_str()),
            ("windows", "x86_64") | ("macos", "aarch64") | ("linux", "x86_64") | ("linux", "aarch64") | ("ios", "aarch64") | ("android", "aarch64") | ("android", "x86_64")
        )
    {
        println!("cargo:rustc-cfg=stem_split");
        // ONNX Runtime's WebGPU backend is linked to libwebgpu_dawn.so: beside the program in a build folder, in ../lib
        // in a package
        if target("CARGO_CFG_TARGET_OS") == "linux" && target("CARGO_CFG_TARGET_ARCH") == "x86_64" {
            println!("cargo:rustc-link-arg-bins=-Wl,-rpath,$ORIGIN:$ORIGIN/../lib");
        }
    }
    tauri_build::build()
}
