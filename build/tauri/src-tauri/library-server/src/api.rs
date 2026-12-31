//! The operations as the page's store asks for them: by name, with JSON arguments, and bytes framed for the trip back. The
//! app's commands (src-tauri) and the command line tool the node tests drive (src/bin/cli.rs) both come through here, so what is
//! tested is what runs.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use crate::{Client, Env, Error};

/// One client per server address and key, so every read shares the server's limit.
pub struct Library {
    env: Arc<Env>,
    clients: Mutex<HashMap<(String, String), Arc<Client>>>,
}

/// `[header length, u32 little-endian][header as JSON][bytes]`: what a read and the bytes it returns go back in together.
fn framed(header: Value, parts: &[&[u8]]) -> Vec<u8> {
    let header = header.to_string();
    let mut out = Vec::with_capacity(4 + header.len() + parts.iter().map(|p| p.len()).sum::<usize>());
    out.extend((header.len() as u32).to_le_bytes());
    out.extend(header.as_bytes());
    parts.iter().for_each(|p| out.extend_from_slice(p));
    out
}

/// The fields of `args` named in `names`, those that are there: an absent `ifVersion` and a null one mean different things.
fn fields(args: &Value, names: &[&str]) -> Map<String, Value> {
    names.iter().filter_map(|name| Some((name.to_string(), args.get(name)?.clone()))).collect()
}

impl Library {
    pub fn new(env: Env) -> Self {
        Library { env: Arc::new(env), clients: Mutex::default() }
    }

    pub fn client(&self, url: &str, key: &str) -> Arc<Client> {
        self.clients.lock().unwrap().entry((url.into(), key.into())).or_insert_with(|| Arc::new(Client::new(url, key, self.env.clone()))).clone()
    }

    pub fn set_hidden(&self, hidden: bool) {
        self.env.presence.set_hidden(hidden);
    }

    /// Every operation whose arguments and answer are JSON.
    pub async fn call(&self, url: &str, key: &str, op: &str, args: Value) -> Result<Value, Error> {
        let client = self.client(url, key);
        let text = |name: &str| args[name].as_str().unwrap_or_default();
        match op {
            "hello" => Ok((*client.hello().await?).clone()),
            "ping" => client.ping().await.map(|()| Value::Null),
            "stat" => client.stat(text("path")).await,
            "list" => client.list(text("prefix")).await.map(Value::Array),
            "details" => client.details().await,
            "delete" => client.change(op, fields(&args, &["path", "ifVersion"])).await,
            "move" | "copy" => client.change(op, fields(&args, &["from", "to", "ifVersion"])).await,
            _ => Err(Error::new(format!("Unknown operation: {op}"))),
        }
    }

    /// Framed `{ "version" }` and the bytes.
    pub async fn read(&self, url: &str, key: &str, path: &str, start: u64, end: Option<u64>, on_bytes: &(dyn Fn(u64) + Send + Sync)) -> Result<Vec<u8>, Error> {
        let (bytes, version) = self.client(url, key).read(path, start, end, on_bytes).await?;
        Ok(framed(json!({ "version": version }), &[&bytes]))
    }

    /// Framed `{ "files": [{ "path", "length" }] }` and their bytes one after another.
    pub async fn read_many(&self, url: &str, key: &str, paths: Vec<String>) -> Result<Vec<u8>, Error> {
        let files = self.client(url, key).read_many(&paths).await?;
        let listed: Vec<Value> = files.iter().map(|(path, data)| json!({ "path": path, "length": data.len() })).collect();
        Ok(framed(json!({ "files": listed }), &files.iter().map(|(_, data)| data.as_slice()).collect::<Vec<_>>()))
    }

    /// `{ "version" }`. `args` may hold `ifVersion`.
    pub async fn write(&self, url: &str, key: &str, path: &str, data: Vec<u8>, args: &Value) -> Result<Value, Error> {
        let version = self.client(url, key).write(path, data, fields(args, &["ifVersion"])).await?;
        Ok(json!({ "version": version }))
    }
}
