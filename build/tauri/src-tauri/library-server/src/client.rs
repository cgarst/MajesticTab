//! One server: requests, retries, the limit on reads at once, the gathering of small reads, reads in pieces and uploads.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use bytes::Bytes;
use futures_util::stream::{self, StreamExt, TryStreamExt};
use serde_json::{json, Map, Value};
use tokio::sync::{oneshot, Semaphore};

use crate::{Error, Presence};

/// Reads shorter than this wait a moment to share a request.
const GATHERED: u64 = 1_048_576;
const GATHER: Duration = Duration::from_millis(10);
/// Smaller than the server's limit: pieces of this size side by side arrive fastest.
pub(crate) const READ_PIECE: u64 = 4 * 1_048_576;

/// What a client takes from the app around it.
pub struct Env {
    pub presence: Arc<Presence>,
    /// Where a failed request is noted. It never carries the address or the key.
    pub warn: Box<dyn Fn(&str) + Send + Sync>,
    /// How long a second of waiting before a retry is (shorter in tests).
    pub second: Duration,
}

impl Default for Env {
    fn default() -> Self {
        Env { presence: Arc::default(), warn: Box::new(|line| eprintln!("{line}")), second: Duration::from_secs(1) }
    }
}

/// The server's limits, from `hello`.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub parallel_reads: usize,
    pub read_bytes: u64,
    pub write_bytes: u64,
    pub batch_files: usize,
}

impl Limits {
    fn of(info: &Value) -> Self {
        let at = |name: &str, absent: u64| info["limits"][name].as_u64().filter(|n| *n > 0).unwrap_or(absent);
        Limits {
            parallel_reads: at("parallelReads", 1) as usize,
            read_bytes: at("readBytes", READ_PIECE),
            write_bytes: at("writeBytes", u64::MAX),
            batch_files: at("batchFiles", u64::MAX) as usize,
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Call {
    /// Changes nothing, so a lost reply is asked for again.
    pub safe: bool,
    /// When the app was left during the attempts, waits for it to be in front again and starts over.
    pub patient: bool,
    pub timeout: Option<Duration>,
}

const ONCE: Call = Call { safe: false, patient: false, timeout: None };
const SAFE: Call = Call { safe: true, patient: true, timeout: None };

struct Gathered {
    path: String,
    offset: u64,
    length: u64,
    answer: oneshot::Sender<Result<Value, Error>>,
}

impl Gathered {
    fn ask(&self) -> Value {
        json!({ "path": self.path, "offset": self.offset, "length": self.length })
    }
}

pub(crate) struct Item {
    pub version: String,
    pub size: u64,
    pub data: Vec<u8>,
}

fn decode(data: &Value) -> Result<Vec<u8>, Error> {
    BASE64.decode(data.as_str().unwrap_or_default()).map_err(|_| Error::new("The library server sent data that could not be read"))
}

fn is_json(path: &str) -> bool {
    path.ends_with(".json")
}

pub struct Client {
    url: String,
    key: String,
    http: reqwest::Client,
    env: Arc<Env>,
    info: Mutex<Option<Arc<Value>>>,
    /// One limit for every file being read at once, as the server limits its runs per person and not per file.
    turns: OnceLock<Semaphore>,
    gathering: Mutex<Vec<Gathered>>,
}

impl Client {
    pub fn new(url: impl Into<String>, key: impl Into<String>, env: Arc<Env>) -> Self {
        Client { url: url.into(), key: key.into(), http: reqwest::Client::new(), env, info: Mutex::default(), turns: OnceLock::new(), gathering: Mutex::default() }
    }

    fn scrub(&self, text: String) -> String {
        let host = reqwest::Url::parse(&self.url).ok().and_then(|u| u.host_str().map(str::to_string));
        [Some(self.url.clone()), Some(self.key.clone()), host].into_iter().flatten().filter(|s| !s.is_empty()).fold(text, |text, secret| text.replace(&secret, "<removed>"))
    }

    fn reason(&self, err: reqwest::Error) -> String {
        let err = err.without_url();
        let mut text = err.to_string();
        let mut source = std::error::Error::source(&err);
        while let Some(cause) = source {
            text = format!("{text}: {cause}");
            source = cause.source();
        }
        self.scrub(text)
    }

    /// One POST and its reply, unpacked. Status codes are not looked at: the protocol never relies on them.
    async fn post(&self, body: Bytes, timeout: Option<Duration>) -> Result<Value, String> {
        let mut request = self.http.post(&self.url).header("Content-Type", "text/plain;charset=utf-8").body(body);
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        let response = request.send().await.map_err(|e| self.reason(e))?;
        let bytes = response.bytes().await.map_err(|e| self.reason(e))?;
        let reply: Value = serde_json::from_slice(&bytes).map_err(|e| format!("not a reply of a library server: {e}"))?;
        let Some(packed) = reply["gz"].as_str() else { return Ok(reply) };
        let packed = BASE64.decode(packed).map_err(|e| e.to_string())?;
        serde_json::from_reader(std::io::BufReader::new(flate2::read::GzDecoder::new(&packed[..]))).map_err(|e| format!("a packed reply could not be read: {e}"))
    }

    pub(crate) async fn call(&self, op: &str, body: Map<String, Value>, how: Call) -> Result<Value, Error> {
        let mut request = Map::from_iter([("v".into(), json!(1)), ("key".into(), json!(self.key)), ("op".into(), json!(op)), ("gzip".into(), json!(true))]);
        request.extend(body);
        let request = Bytes::from(Value::Object(request).to_string());
        let presence = &self.env.presence;
        let (mut seen, mut away) = (presence.left(), presence.hidden());
        let mut attempt = 0;
        loop {
            attempt += 1;
            let mut reply = match self.post(request.clone(), how.timeout).await {
                Ok(reply) => reply,
                Err(reason) => {
                    let left = if presence.hidden() { ", app left" } else { "" };
                    (self.env.warn)(&format!("[library] a {op} request failed, attempt {attempt}{left}: {reason}"));
                    if how.safe && attempt < 3 {
                        tokio::time::sleep(self.env.second * attempt).await;
                        continue;
                    }
                    // the app was left during these attempts: once it is in front again, they start over
                    if how.safe && how.patient && (away || presence.left() != seen) {
                        presence.in_front().await;
                        (seen, away, attempt) = (presence.left(), false, 0);
                        continue;
                    }
                    return Err(Error::new(format!("The library server could not be reached: {reason}")));
                }
            };
            if reply["ok"] == true {
                return Ok(reply.take());
            }
            // a busy server did not run the request, so it is safe to send again
            if reply["error"]["code"] == "rate_limited" && attempt < 4 {
                tokio::time::sleep(self.env.second * reply["error"]["retryAfter"].as_u64().filter(|n| *n > 0).unwrap_or(5) as u32).await;
                continue;
            }
            return Err(Error::from_reply(&reply["error"]));
        }
    }

    /// What the server says about itself, asked now and kept.
    pub async fn hello(&self) -> Result<Arc<Value>, Error> {
        let info = Arc::new(self.call("hello", Map::new(), SAFE).await?);
        *self.info.lock().unwrap() = Some(info.clone());
        Ok(info)
    }

    /// A request that does nothing, to start the server before it is needed.
    pub async fn ping(&self) -> Result<(), Error> {
        self.call("hello", Map::new(), ONCE).await.map(drop)
    }

    async fn info(&self) -> Result<Arc<Value>, Error> {
        let kept = self.info.lock().unwrap().clone();
        match kept {
            Some(info) => Ok(info),
            None => self.hello().await,
        }
    }

    pub async fn limits(&self) -> Result<Limits, Error> {
        Ok(Limits::of(&*self.info().await?))
    }

    pub async fn stat(&self, path: &str) -> Result<Value, Error> {
        Ok(self.call("stat", Map::from_iter([("path".into(), json!(path))]), SAFE).await?["file"].take())
    }

    /// Every file under `prefix`, page by page.
    pub async fn list(&self, prefix: &str) -> Result<Vec<Value>, Error> {
        let mut files = Vec::new();
        let mut cursor = Value::Null;
        loop {
            let mut page = self.call("list", Map::from_iter([("prefix".into(), json!(prefix)), ("cursor".into(), cursor)]), SAFE).await?;
            if let Value::Array(more) = page["files"].take() {
                files.extend(more);
            }
            cursor = page["cursor"].take();
            if cursor.as_str().is_none_or(str::is_empty) {
                return Ok(files);
            }
        }
    }

    /// `delete`, `move` or `copy`, whose fields (`path` or `from` and `to`, and `ifVersion`) the caller gives. Sent once: a
    /// lost reply leaves it unknown whether it ran.
    pub async fn change(&self, op: &str, fields: Map<String, Value>) -> Result<Value, Error> {
        self.call(op, fields, ONCE).await
    }

    /// Every JSON file in one reply, where the server has it: [{ path, version, text }], or null.
    pub async fn details(&self) -> Result<Value, Error> {
        if self.info().await?["capabilities"]["details"] != true {
            return Ok(Value::Null);
        }
        let mut out = Value::Null;
        for _ in 0..5 {
            out = self.call("details", Map::new(), SAFE).await?;
            if out["missing"].as_u64().unwrap_or(0) == 0 {
                break;
            }
        }
        Ok(out["items"].take())
    }

    /// One `read` request of `items`, in turn with the other reads.
    async fn request_items(&self, items: Vec<Value>, packed: bool) -> Result<Vec<Value>, Error> {
        let parallel = self.limits().await?.parallel_reads;
        let _turn = self.turns.get_or_init(|| Semaphore::new(parallel)).acquire().await.map_err(|e| Error::new(e.to_string()))?;
        let mut body = Map::from_iter([("items".into(), Value::Array(items))]);
        // tabs, audio and packs are already compressed: asking the server to compress them only takes time
        if !packed {
            body.insert("gzip".into(), json!(false));
        }
        match self.call("read", body, SAFE).await?["items"].take() {
            Value::Array(items) => Ok(items),
            _ => Err(Error::new("The library server sent no items")),
        }
    }

    async fn request_one(&self, ask: Value, packed: bool) -> Result<Value, Error> {
        self.request_items(vec![ask], packed).await?.into_iter().next().ok_or_else(|| Error::new("The library server sent no items"))
    }

    /// Sends what was gathered, as few requests as the limits allow.
    async fn flush(self: Arc<Self>) {
        let waiting = std::mem::take(&mut *self.gathering.lock().unwrap());
        let Ok(limits) = self.limits().await else { return };
        let mut batches: Vec<Vec<Gathered>> = Vec::new();
        let mut room = 0;
        for one in waiting {
            let fits = batches.last().is_some_and(|b| b.len() < limits.batch_files && one.length <= room && is_json(&one.path) == is_json(&b[0].path));
            if !fits {
                batches.push(Vec::new());
                room = limits.read_bytes;
            }
            room = room.saturating_sub(one.length);
            batches.last_mut().expect("a batch was just pushed").push(one);
        }
        for group in batches {
            let client = self.clone();
            tokio::spawn(async move {
                let packed = is_json(&group[0].path);
                match client.request_items(group.iter().map(Gathered::ask).collect(), packed).await {
                    Ok(items) => {
                        let mut items = items.into_iter();
                        for one in group {
                            // the server may answer only the first ones; the rest are asked for again
                            let item = match items.next() {
                                Some(item) => Ok(item),
                                None => client.request_one(one.ask(), is_json(&one.path)).await,
                            };
                            let _ = one.answer.send(item);
                        }
                    }
                    Err(err) => {
                        for one in group {
                            let _ = one.answer.send(Err(err.clone()));
                        }
                    }
                }
            });
        }
    }

    async fn read_item(self: &Arc<Self>, path: &str, offset: u64, length: u64) -> Result<Item, Error> {
        self.limits().await?;
        let mut item = if length < GATHERED {
            // small reads asked for together (the entries of a pack) go in one request: each request costs seconds
            let (answer, answered) = oneshot::channel();
            let first = {
                let mut gathering = self.gathering.lock().unwrap();
                gathering.push(Gathered { path: path.into(), offset, length, answer });
                gathering.len() == 1
            };
            if first {
                let client = self.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(GATHER).await;
                    client.flush().await;
                });
            }
            answered.await.map_err(|_| Error::new("The library server could not be reached"))??
        } else {
            self.request_one(json!({ "path": path, "offset": offset, "length": length }), is_json(path)).await?
        };
        if item["error"].is_object() {
            return Err(Error::from_reply(&item["error"]));
        }
        Ok(Item { version: item["version"].take().as_str().unwrap_or_default().to_string(), size: item["size"].as_u64().unwrap_or(0), data: decode(&item["data"])? })
    }

    /// The bytes from `start` to `end` and their version, the first piece first and the rest side by side. None when the file
    /// changed meanwhile.
    async fn read_pieces(self: &Arc<Self>, path: &str, start: u64, end: Option<u64>, on_bytes: &(dyn Fn(u64) + Send + Sync)) -> Result<Option<(Vec<u8>, String)>, Error> {
        let limits = self.limits().await?;
        let piece = limits.read_bytes.min(READ_PIECE);
        let first = self.read_item(path, start, end.map_or(piece, |end| piece.min(end.saturating_sub(start)))).await?;
        let from = start.min(first.size);
        let to = end.unwrap_or(first.size).min(first.size).max(from);
        let length = (to - from) as usize;
        let got = first.data.len() as u64;
        let mut out = first.data;
        out.truncate(length);
        on_bytes(out.len() as u64);
        out.resize(length, 0);
        let (mut rest, version) = (Vec::new(), first.version);
        let mut at = from + got;
        while at < to {
            rest.push(at);
            at += piece;
        }
        let mut pieces = stream::iter(rest)
            .map(|at| {
                let version = &version;
                async move {
                    let want = piece.min(to - at);
                    let mut data = Vec::with_capacity(want as usize);
                    while (data.len() as u64) < want {
                        let done = data.len() as u64;
                        let mut next = self.read_item(path, at + done, want - done).await?;
                        if next.version != *version || next.data.is_empty() {
                            return Ok::<_, Error>(None);
                        }
                        next.data.truncate((want - done) as usize);
                        on_bytes(next.data.len() as u64);
                        data.extend(next.data);
                    }
                    Ok(Some((at, data)))
                }
            })
            .buffer_unordered(limits.parallel_reads);
        let mut same = true;
        while let Some(done) = pieces.try_next().await? {
            match done {
                Some((at, data)) => out[(at - from) as usize..][..data.len()].copy_from_slice(&data),
                None => same = false,
            }
        }
        drop(pieces);
        Ok(same.then_some((out, version)))
    }

    /// The bytes of the file, or of `start..end`, and the version they are of. `on_bytes` is told how many more have arrived.
    pub async fn read(self: &Arc<Self>, path: &str, start: u64, end: Option<u64>, on_bytes: &(dyn Fn(u64) + Send + Sync)) -> Result<(Vec<u8>, String), Error> {
        for _ in 0..3 {
            if let Some(out) = self.read_pieces(path, start, end, on_bytes).await? {
                return Ok(out);
            }
        }
        Err(Error::new(format!("{path} kept changing while it was being read")))
    }

    /// One batch of small files (at most `Limits::batch_files`) in as few requests as the server answers them in: every one
    /// that exists, with its bytes.
    pub async fn read_many(self: &Arc<Self>, paths: &[String]) -> Result<Vec<(String, Vec<u8>)>, Error> {
        let mut todo = paths;
        let mut out = Vec::new();
        while !todo.is_empty() {
            let asks = todo.iter().map(|path| json!({ "path": path })).collect();
            let items = self.call("read", Map::from_iter([("items".into(), Value::Array(asks))]), SAFE).await?["items"].take();
            let Value::Array(items) = items else { break };
            if items.is_empty() {
                break;
            }
            todo = &todo[items.len().min(todo.len())..];
            for item in items {
                if item["error"].is_object() {
                    continue;
                }
                let Some(path) = item["path"].as_str() else { continue };
                let mut data = decode(&item["data"])?;
                if (data.len() as u64) < item["size"].as_u64().unwrap_or(0) {
                    data = self.read(path, 0, None, &|_| {}).await?.0;
                }
                out.push((path.to_string(), data));
            }
        }
        Ok(out)
    }

    /// The bytes sent straight to the storage, where the server offers an address for that. False when they were not taken.
    async fn send_direct(&self, upload: &Value, data: Bytes) -> bool {
        let Some(url) = upload["url"].as_str() else { return false };
        let Ok(method) = reqwest::Method::from_bytes(upload["method"].as_str().unwrap_or("PUT").as_bytes()) else { return false };
        let mut request = self.http.request(method, url).body(data);
        for (name, value) in upload["headers"].as_object().into_iter().flatten() {
            if let Some(value) = value.as_str() {
                request = request.header(name, value);
            }
        }
        request.send().await.is_ok_and(|response| response.status().is_success())
    }

    async fn upload(&self, path: &str, data: Bytes, condition: Map<String, Value>) -> Result<Value, Error> {
        let begun = self.call("uploadBegin", Map::from_iter([("path".into(), json!(path)), ("size".into(), json!(data.len()))]), ONCE).await?;
        let id = Map::from_iter([("uploadId".into(), begun["uploadId"].clone())]);
        let sent = async {
            if !(begun["upload"].is_object() && self.send_direct(&begun["upload"], data.clone()).await) {
                let part = begun["partBytes"].as_u64().filter(|n| *n > 0).ok_or_else(|| Error::new("The library server gave no size for the parts of an upload"))? as usize;
                for offset in (0..data.len()).step_by(part) {
                    let mut body = id.clone();
                    body.insert("offset".into(), json!(offset));
                    body.insert("data".into(), json!(BASE64.encode(&data[offset..data.len().min(offset + part)])));
                    self.call("uploadPart", body, SAFE).await?;
                }
            }
            let mut body = id.clone();
            body.extend(condition);
            self.call("uploadCommit", body, SAFE).await
        }
        .await;
        if sent.is_err() {
            let _ = self.call("uploadAbort", id, ONCE).await;
        }
        sent
    }

    /// Writes one file and returns its version. `condition` is empty, or `{ "ifVersion": ... }`.
    pub async fn write(&self, path: &str, data: Vec<u8>, condition: Map<String, Value>) -> Result<String, Error> {
        let limits = self.limits().await?;
        let data = Bytes::from(data);
        let mut out = if data.len() as u64 > limits.write_bytes {
            self.upload(path, data, condition).await?
        } else {
            let mut body = Map::from_iter([("path".into(), json!(path)), ("data".into(), json!(BASE64.encode(&data)))]);
            body.extend(condition);
            self.call("write", body, ONCE).await?
        };
        Ok(out["version"].take().as_str().unwrap_or_default().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_server::serve;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn quick(warned: Arc<Mutex<Vec<String>>>) -> Arc<Env> {
        Arc::new(Env { second: Duration::from_millis(1), warn: Box::new(move |line| warned.lock().unwrap().push(line.into())), ..Env::default() })
    }

    #[tokio::test]
    async fn a_busy_server_is_asked_again_and_a_conflict_says_the_version() {
        let asked = Arc::new(AtomicUsize::new(0));
        let seen = asked.clone();
        let url = serve(move |_| match seen.fetch_add(1, Ordering::SeqCst) {
            0 => json!({ "ok": false, "error": { "code": "rate_limited", "retryAfter": 1 } }),
            _ => json!({ "ok": false, "error": { "code": "conflict", "message": "changed", "current": "v2" } }),
        })
        .await;
        let client = Client::new(url, "k", quick(Arc::default()));
        let err = client.change("delete", Map::new()).await.unwrap_err();
        assert_eq!(err, Error { code: Some("conflict".into()), message: "changed".into(), current: Some("v2".into()) });
        assert_eq!(asked.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_server_that_cannot_be_reached_is_tried_three_times_and_its_address_is_in_no_message() {
        // a port nothing listens on any more
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let warned = Arc::new(Mutex::new(Vec::new()));
        let client = Client::new(format!("http://127.0.0.1:{port}/secret-place"), "open sesame", quick(warned.clone()));
        let err = client.stat("a.json").await.unwrap_err();
        assert!(err.code.is_none() && err.message.starts_with("The library server could not be reached"), "{err}");
        let lines = warned.lock().unwrap().join("\n");
        assert_eq!(lines.lines().count(), 3, "{lines}");
        for secret in ["127.0.0.1", "secret-place", "open sesame"] {
            assert!(!lines.contains(secret) && !err.message.contains(secret), "{lines}\n{err}");
        }
    }
}
