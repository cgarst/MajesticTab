//! The server container (docs: ../README.md): serves a library folder to browsers on the network, the way the desktop
//! app's Remote access does (the `web-core` crate), splits recordings into stems itself and casts to a TV.
//!
//!   majestictab-server                    serve
//!   majestictab-server devices            list the signed-in browsers
//!   majestictab-server devices remove ID  sign one out
//!   majestictab-server health             exit 0 while the server answers (the container's health check)

mod config;
mod split;
mod tv;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use web_core::host::{self, Allow, Asset, Endpoint, Host, Options, Reply};

use config::Config;

struct Server {
    web: PathBuf,
    splits: split::Splits,
    tv: Option<Arc<tv::Tv>>,
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

impl Host for Server {
    fn asset(&self, path: &str) -> Option<Asset> {
        // web-core has refused ".." and backslashes
        std::fs::read(self.web.join(path.trim_start_matches('/'))).ok().map(|bytes| (bytes, mime(path).to_string()))
    }

    fn code_changed(&self, code: &str) {
        println!("Pairing code: {code}");
    }

    fn can(&self) -> Value {
        // "browser": the page draws the video and the server takes it to the TV
        json!({ "split": "server", "cast": self.tv.as_ref().map(|_| "browser") })
    }

    /// The server keeps nothing outside the library: a browser starts with its own settings and recents.
    fn seed(&self, _part: &str) -> Result<String, String> {
        Ok("{}".into())
    }

    fn unknown_name(&self, host: &str) -> String {
        format!("Not allowed: add the name in \"{host}\" to MT_HOSTNAMES on the server, or have the proxy pass the Host header on.")
    }

    fn changes_off(&self) -> &'static str {
        "Changes are off. Set MT_ALLOW_CHANGES on the server to allow them."
    }

    fn endpoint(&self, name: &str) -> Option<Endpoint> {
        split::endpoint(name).or_else(|| self.tv.as_ref().and_then(|_| tv::endpoint(name)))
    }

    fn call(&self, name: &str, params: &HashMap<String, String>, body: Vec<u8>) -> Reply {
        match &self.tv {
            Some(tv) if name.starts_with("tv_") => tv.call(name, params, body),
            _ => self.splits.call(name, params, body),
        }
    }
}

fn serve(config: Config) -> Result<(), String> {
    if !config.web.join("index.html").is_file() {
        return Err(format!("There is no frontend in {}", config.web.display()));
    }
    std::fs::create_dir_all(&config.config).map_err(|e| format!("{}: {e}", config.config.display()))?;
    let splits = split::Splits::start(&config.library, &config.config)?;
    let options = Options {
        root: config.library.clone(),
        devices_file: config.devices_file(),
        certificate_file: config.config.join("web-cert.json"),
        port: config.port,
        allow: Allow { changes: config.allow_changes, http: !config.https_only, code: true },
        password: config.password.clone(),
        hostnames: config.hostnames.clone(),
        behind_proxy: true,
    };
    let tv = config.cast_port.map(|port| tv::Tv::start(port, config.cast_address, &config.cast_tvs));
    let running = host::start(options, Arc::new(Server { web: config.web, splits, tv: tv.clone() }))?;
    // Another port would not be the one the container publishes
    if config.port != 0 && running.port() != config.port {
        return Err(format!("Port {} is taken", config.port));
    }
    println!("Serving {} on port {}", config.library.display(), running.port());
    println!("Sign-in: {}", if config.password.is_some() { "password" } else { "pairing code" });
    println!("HTTP: {}", if config.https_only { "sent to HTTPS" } else { "served" });
    println!("Changes: {}", if config.allow_changes { "allowed" } else { "off" });
    if let Some(port) = config.cast_port {
        println!("Cast to TV: on, video on port {port}");
        if !config.cast_tvs.is_empty() {
            println!("TVs: {}", config.cast_tvs.iter().map(|t| format!("{} ({})", t.name, t.address)).collect::<Vec<_>>().join(", "));
        }
    }
    wait_for_stop();
    drop(running);
    if let Some(tv) = tv {
        tv.stop();
        // The word to the TV is sent from its own thread
        std::thread::sleep(Duration::from_millis(500));
    }
    Ok(())
}

/// As the first process of a container, a signal nothing waits for is ignored.
fn wait_for_stop() {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    runtime.block_on(async {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut term = signal(SignalKind::terminate()).expect("a signal handler");
            tokio::select! {
                _ = term.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    });
}

fn devices(config: &Config, args: &[String]) -> Result<(), String> {
    let file = config.devices_file();
    match args {
        [] => {
            let all = host::devices(&file);
            if all.is_empty() {
                println!("No browser is signed in.");
            }
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
            for d in all {
                let ago = now.saturating_sub(d.last_seen) / 1000;
                let used = match ago {
                    0..=3599 => format!("{} min ago", ago / 60),
                    3600..=172_799 => format!("{} h ago", ago / 3600),
                    _ => format!("{} days ago", ago / 86_400),
                };
                println!("{}  {}  last used {used}", d.id, d.name);
            }
            Ok(())
        }
        [remove, id] if remove == "remove" => {
            if host::remove_device(&file, id)? {
                println!("Signed out.");
                Ok(())
            } else {
                Err("No browser has that id".into())
            }
        }
        _ => Err("Use: devices [remove ID]".into()),
    }
}

/// Asks the server on this machine whether it is up.
fn health(port: u16) -> Result<(), String> {
    let text = |e: std::io::Error| e.to_string();
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = std::net::TcpStream::connect_timeout(&address, Duration::from_secs(5)).map_err(text)?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(text)?;
    stream.write_all(b"GET /__web/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").map_err(text)?;
    let mut answer = [0u8; 12];
    stream.read_exact(&mut answer).map_err(text)?;
    if answer.ends_with(b"200") { Ok(()) } else { Err("The server did not answer with 200".into()) }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // The process the model runs in (split.rs)
    if args.first().is_some_and(|a| a == split::WORKER) {
        split::work(&args[1..]);
    }
    let run = || -> Result<(), String> {
        let config = Config::from_env(|name| std::env::var(name).ok())?;
        match args.split_first() {
            None => serve(config),
            Some((command, rest)) if command == "devices" => devices(&config, rest),
            Some((command, [])) if command == "health" => health(config.port),
            _ => Err("Use: majestictab-server [devices [remove ID] | health]".into()),
        }
    };
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
