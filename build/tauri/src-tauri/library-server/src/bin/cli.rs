//! The library client driven over stdin and stdout, for the node tests (tests/storage/nativeServerHarness.mjs): what the app's
//! commands do, without the app. Not part of any build of the app.
//!
//! One JSON object a line. In: `{ "id", "cmd", "args", "body"? }`, `body` in base64. Out: `{ "id", "ok" }`, `{ "id", "data" }`
//! (base64), `{ "id", "err" }`, `{ "id", "got" }` for bytes arriving, and `{ "warn" }`.

use std::io::{BufRead, Write};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use library_server::api::Library;
use library_server::{Env, Error};
use serde_json::{json, Value};

fn say(line: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

enum Answer {
    Json(Value),
    Bytes(Vec<u8>),
}

async fn run(library: &Library, id: Value, cmd: &str, args: &Value, body: Vec<u8>) -> Result<Answer, Error> {
    let text = |name: &str| args[name].as_str().unwrap_or_default();
    let (url, key) = (text("url"), text("key"));
    match cmd {
        "library_server_call" => library.call(url, key, text("op"), args["args"].clone()).await.map(Answer::Json),
        "library_server_read" => {
            let got = move |n| say(json!({ "id": id, "got": n }));
            library.read(url, key, text("path"), args["start"].as_u64().unwrap_or(0), args["end"].as_u64(), &got).await.map(Answer::Bytes)
        }
        "library_server_read_many" => {
            let paths = serde_json::from_value(args["paths"].clone()).map_err(|e| Error::new(e.to_string()))?;
            library.read_many(url, key, paths).await.map(Answer::Bytes)
        }
        "library_server_write" => library.write(url, key, text("path"), body, args).await.map(Answer::Json),
        _ => Err(Error::new(format!("no such command: {cmd}"))),
    }
}

#[tokio::main]
async fn main() {
    let second = std::env::var("MT_SECOND_MS").ok().and_then(|v| v.parse().ok()).map_or(Duration::from_secs(1), Duration::from_millis);
    let library = Arc::new(Library::new(Env { second, warn: Box::new(|line| say(json!({ "warn": line }))), ..Env::default() }));
    let (send, mut lines) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                return;
            }
        }
    });
    while let Some(line) = lines.recv().await {
        let Ok(mut request) = serde_json::from_str::<Value>(&line) else { continue };
        let cmd = request["cmd"].as_str().unwrap_or_default().to_string();
        let (id, args) = (request["id"].take(), request["args"].take());
        // told in the order the page says it, before anything asked after it
        if cmd == "library_server_presence" {
            library.set_hidden(args["hidden"] == true);
            say(json!({ "id": id, "ok": null }));
            continue;
        }
        let body = BASE64.decode(request["body"].as_str().unwrap_or_default()).unwrap_or_default();
        let library = library.clone();
        tokio::spawn(async move {
            match run(&library, id.clone(), &cmd, &args, body).await {
                Ok(Answer::Json(out)) => say(json!({ "id": id, "ok": out })),
                Ok(Answer::Bytes(out)) => say(json!({ "id": id, "data": BASE64.encode(out) })),
                Err(err) => say(json!({ "id": id, "err": err })),
            }
        });
    }
}
