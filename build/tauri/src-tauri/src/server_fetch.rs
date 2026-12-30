//! Downloads the files of a song from a library server (src/storage/httpLibraryStore.js, the MajesticTab Library Protocol) outside
//! the page: iOS may suspend it once the app is left, and Android need not have it in the loop. The page names every file at once; each arrives whole in a folder of the
//! media cache, where the page takes it over (src/storage/mediaCache.js). Nothing here is for one system, so it is tested on any Unix;
//! the commands, and iOS's background task, are server_fetch_commands.rs.

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
// The app's usual client checks certificates through Android's own verifier, which the app never sets up; the one behind the page's
// requests (tauri-plugin-http) brings its roots with it
#[cfg(target_os = "android")]
use tauri_plugin_http::reqwest;
use tokio::sync::watch;

pub struct Server {
    pub url: String,
    pub key: String,
}

#[derive(Deserialize)]
pub struct Wanted {
    /// The file's name in the folder: the media cache's key for the whole file.
    pub name: String,
    pub path: String,
    pub version: String,
    pub size: u64,
}

#[derive(Clone, Copy, Default)]
struct State {
    got: u64,
    done: Option<bool>,
}

struct Job {
    server: Arc<Server>,
    dir: PathBuf,
    wanted: Wanted,
    file: File,
    pieces_left: AtomicUsize,
    failed: AtomicBool,
    state: watch::Sender<State>,
}

impl Job {
    fn part(&self) -> PathBuf {
        self.dir.join(format!("{}.part", self.wanted.name))
    }

    fn finish(&self, ok: bool) {
        let ok = ok && std::fs::rename(self.part(), self.dir.join(&self.wanted.name)).is_ok();
        if !ok {
            self.failed.store(true, Ordering::SeqCst);
            let _ = std::fs::remove_file(self.part());
        }
        self.state.send_modify(|s| s.done = Some(ok));
    }
}

struct Piece {
    job: Arc<Job>,
    offset: u64,
    length: u64,
}

#[derive(Default)]
struct Queue {
    pieces: VecDeque<Piece>,
    files: HashMap<String, watch::Receiver<State>>,
    workers: usize,
}

#[derive(Default)]
pub struct Downloader {
    queue: Mutex<Queue>,
}

impl Downloader {
    /// Queues `files` ahead of what is still waiting (the song opened last is the one wanted) and returns at once. Call on the
    /// async runtime. `parallel` and `piece` are the server's limits.
    pub fn add(self: &Arc<Self>, server: Server, dir: PathBuf, files: Vec<Wanted>, parallel: usize, piece: u64) -> Result<(), String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let server = Arc::new(server);
        let piece = piece.max(1);
        let mut queue = self.queue.lock().unwrap();
        let mut pieces = Vec::new();
        for wanted in files {
            if queue.files.get(&wanted.name).is_some_and(|f| f.borrow().done.is_none()) {
                continue;
            }
            let (state, watched) = watch::channel(State::default());
            queue.files.insert(wanted.name.clone(), watched);
            // left by an earlier run that the page did not take over
            if std::fs::metadata(dir.join(&wanted.name)).is_ok_and(|m| m.len() == wanted.size) {
                state.send_modify(|s| *s = State { got: wanted.size, done: Some(true) });
                continue;
            }
            let part = dir.join(format!("{}.part", wanted.name));
            let Ok(file) = File::create(part) else {
                state.send_modify(|s| s.done = Some(false));
                continue;
            };
            let count = wanted.size.div_ceil(piece) as usize;
            let job = Arc::new(Job { server: server.clone(), dir: dir.clone(), wanted, file, pieces_left: AtomicUsize::new(count), failed: AtomicBool::new(false), state });
            if count == 0 {
                job.finish(true);
            }
            for i in 0..count as u64 {
                let offset = i * piece;
                pieces.push(Piece { job: job.clone(), offset, length: piece.min(job.wanted.size - offset) });
            }
        }
        for one in pieces.into_iter().rev() {
            queue.pieces.push_front(one);
        }
        while queue.workers < parallel.max(1) && queue.workers < queue.pieces.len() {
            queue.workers += 1;
            tokio::spawn(self.clone().work());
        }
        Ok(())
    }

    async fn work(self: Arc<Self>) {
        let client = reqwest::Client::builder().timeout(Duration::from_secs(120)).build().unwrap_or_default();
        loop {
            let next = {
                let mut queue = self.queue.lock().unwrap();
                let next = queue.pieces.pop_front();
                if next.is_none() {
                    queue.workers -= 1;
                }
                next
            };
            let Some(Piece { job, offset, length }) = next else { return };
            if job.failed.load(Ordering::SeqCst) {
                continue;
            }
            if !fetch_piece(&client, &job, offset, length).await {
                if !job.failed.swap(true, Ordering::SeqCst) {
                    job.finish(false);
                }
            } else if job.pieces_left.fetch_sub(1, Ordering::SeqCst) == 1 && !job.failed.load(Ordering::SeqCst) {
                job.finish(true);
            }
        }
    }

    /// Waits for the file `name`, telling `on_bytes` how many of its bytes are here. False when it could not be downloaded or was
    /// never asked for.
    pub async fn wait(&self, name: &str, mut on_bytes: impl FnMut(u64)) -> bool {
        let Some(mut watched) = self.queue.lock().unwrap().files.get(name).cloned() else { return false };
        loop {
            let State { got, done } = *watched.borrow_and_update();
            on_bytes(got);
            if let Some(ok) = done {
                return ok;
            }
            if watched.changed().await.is_err() {
                // the sender goes with its job: what it said last stands
                return watched.borrow().done.unwrap_or(false);
            }
        }
    }

    /// How many of the files `names` are still on their way, None when none are.
    pub fn pending(&self, names: &[String]) -> Option<usize> {
        let queue = self.queue.lock().unwrap();
        let left = names.iter().filter(|n| queue.files.get(*n).is_some_and(|f| f.borrow().done.is_none())).count();
        (left > 0).then_some(left)
    }

    /// Bytes here of the files `names`.
    pub fn got(&self, names: &[String]) -> u64 {
        let queue = self.queue.lock().unwrap();
        names.iter().filter_map(|n| queue.files.get(n)).map(|f| f.borrow().got).sum()
    }
}

/// Fetches `length` bytes at `offset` into the job's file; the server may answer with fewer, so asks for the rest.
async fn fetch_piece(client: &reqwest::Client, job: &Job, offset: u64, length: u64) -> bool {
    let mut done = 0;
    while done < length {
        let Some(item) = read(client, &job.server, &job.wanted.path, offset + done, length - done).await else { return false };
        // changed since the page's list: the page reads it itself
        if item["version"].as_str() != Some(job.wanted.version.as_str()) {
            return false;
        }
        let Ok(data) = base64::engine::general_purpose::STANDARD.decode(item["data"].as_str().unwrap_or_default()) else { return false };
        if data.is_empty() || data.len() as u64 > length - done || job.file.write_all_at(&data, offset + done).is_err() {
            return false;
        }
        done += data.len() as u64;
        job.state.send_modify(|s| s.got += data.len() as u64);
    }
    true
}

/// One `read` request of one item, asked again after a lost reply or a busy server. None when it cannot be had.
async fn read(client: &reqwest::Client, server: &Server, path: &str, offset: u64, length: u64) -> Option<Value> {
    let body = json!({ "v": 1, "key": server.key, "op": "read", "gzip": false, "items": [{ "path": path, "offset": offset, "length": length }] }).to_string();
    let mut attempt = 0;
    loop {
        attempt += 1;
        let sent = client.post(&server.url).header("Content-Type", "text/plain;charset=utf-8").body(body.clone()).send().await;
        let reply: Option<Value> = match sent {
            Ok(response) => response.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok()),
            Err(_) => None,
        };
        let wait = match reply {
            Some(mut reply) if reply["ok"] == true => {
                let item = reply["items"][0].take();
                return (item.is_object() && item["error"].is_null()).then_some(item);
            }
            Some(reply) if reply["error"]["code"] == "rate_limited" && attempt < 4 => reply["error"]["retryAfter"].as_u64().unwrap_or(5),
            None if attempt < 3 => attempt,
            _ => return None,
        };
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A server holding one file, "a/song.m4a", that answers at most `most` bytes a request.
    async fn serve(data: Vec<u8>, most: usize) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let data = data.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 4096];
                    let body: Value = loop {
                        let n = socket.read(&mut buffer).await.unwrap();
                        if n == 0 {
                            return;
                        }
                        request.extend_from_slice(&buffer[..n]);
                        let text = String::from_utf8_lossy(&request);
                        if let Some((_, body)) = text.split_once("\r\n\r\n") {
                            if let Ok(body) = serde_json::from_str(body) {
                                break body;
                            }
                        }
                    };
                    let item = &body["items"][0];
                    let start = item["offset"].as_u64().unwrap() as usize;
                    let length = (item["length"].as_u64().unwrap() as usize).min(most);
                    let reply = if item["path"] == "a/song.m4a" {
                        let part = &data[start..(start + length).min(data.len())];
                        json!({ "ok": true, "items": [{ "version": "v1", "size": data.len(), "data": base64::engine::general_purpose::STANDARD.encode(part) }] })
                    } else {
                        json!({ "ok": true, "items": [{ "error": { "code": "not_found" } }] })
                    }
                    .to_string();
                    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", reply.len());
                    socket.write_all(format!("{head}{reply}").as_bytes()).await.unwrap();
                });
            }
        });
        url
    }

    fn wanted(name: &str, path: &str, version: &str, size: usize) -> Wanted {
        Wanted { name: name.into(), path: path.into(), version: version.into(), size: size as u64 }
    }

    #[tokio::test]
    async fn downloads_in_pieces_and_leaves_nothing_of_a_file_it_cannot_have() {
        let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        let url = serve(data.clone(), 700).await;
        let dir = std::env::temp_dir().join(format!("mt-server-fetch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let downloader = Arc::new(Downloader::default());
        let files = vec![wanted("whole", "a/song.m4a", "v1", data.len()), wanted("changed", "a/song.m4a", "v0", data.len()), wanted("gone", "a/other.m4a", "v1", 5)];
        downloader.add(Server { url, key: "k".into() }, dir.clone(), files, 3, 1500).unwrap();

        let mut got = 0;
        assert!(downloader.wait("whole", |n| got = n).await);
        assert_eq!(got, data.len() as u64);
        assert_eq!(std::fs::read(dir.join("whole")).unwrap(), data);
        assert!(!downloader.wait("changed", |_| {}).await);
        assert!(!downloader.wait("gone", |_| {}).await);
        assert!(!downloader.wait("never asked", |_| {}).await);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
