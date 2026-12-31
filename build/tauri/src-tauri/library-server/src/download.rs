//! Downloads the files of a song from the server outside the page: iOS may suspend it once the app is left, and Android need not
//! have it in the loop. The page names every file at once; each arrives whole in a folder of the media cache, where the page
//! takes it over (src/storage/mediaCache.js). The app's commands, and iOS's background task, are src-tauri's
//! library_server_commands.rs and server_fetch_commands.rs.

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::sync::watch;

use crate::client::{Call, READ_PIECE};
use crate::{Client, Error};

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
    client: Arc<Client>,
    dir: PathBuf,
    wanted: Wanted,
    file: Mutex<File>,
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

    fn write_at(&self, data: &[u8], offset: u64) -> std::io::Result<()> {
        let mut file = self.file.lock().unwrap();
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(data)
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
    /// Queues `files` ahead of what is still waiting (the song opened last is the one wanted) and returns once they are
    /// queued. Call on the async runtime.
    pub async fn add(self: &Arc<Self>, client: Arc<Client>, dir: PathBuf, files: Vec<Wanted>) -> Result<(), Error> {
        let limits = client.limits().await?;
        let (parallel, piece) = (limits.parallel_reads.clamp(1, 16), limits.read_bytes.min(READ_PIECE));
        std::fs::create_dir_all(&dir).map_err(|e| Error::new(e.to_string()))?;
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
            let Ok(file) = File::create(dir.join(format!("{}.part", wanted.name))) else {
                state.send_modify(|s| s.done = Some(false));
                continue;
            };
            let count = wanted.size.div_ceil(piece) as usize;
            let job = Arc::new(Job { client: client.clone(), dir: dir.clone(), wanted, file: Mutex::new(file), pieces_left: AtomicUsize::new(count), failed: AtomicBool::new(false), state });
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
        while queue.workers < parallel && queue.workers < queue.pieces.len() {
            queue.workers += 1;
            tokio::spawn(self.clone().work());
        }
        Ok(())
    }

    async fn work(self: Arc<Self>) {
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
            if !fetch_piece(&job, offset, length).await {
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
async fn fetch_piece(job: &Job, offset: u64, length: u64) -> bool {
    // not patient: a download goes on while the app is left, so it does not wait for it to be in front
    let how = Call { safe: true, patient: false, timeout: Some(Duration::from_secs(120)) };
    let mut done = 0;
    while done < length {
        let ask = json!({ "path": job.wanted.path, "offset": offset + done, "length": length - done });
        let body = Map::from_iter([("gzip".into(), json!(false)), ("items".into(), Value::Array(vec![ask]))]);
        let Ok(reply) = job.client.call("read", body, how).await else { return false };
        let item = &reply["items"][0];
        // changed since the page's list: the page reads it itself
        if !item["error"].is_null() || item["version"].as_str() != Some(job.wanted.version.as_str()) {
            return false;
        }
        let Ok(data) = BASE64.decode(item["data"].as_str().unwrap_or_default()) else { return false };
        if data.is_empty() || data.len() as u64 > length - done || job.write_at(&data, offset + done).is_err() {
            return false;
        }
        done += data.len() as u64;
        job.state.send_modify(|s| s.got += data.len() as u64);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_server::serve;
    use crate::Env;

    fn wanted(name: &str, path: &str, version: &str, size: usize) -> Wanted {
        Wanted { name: name.into(), path: path.into(), version: version.into(), size: size as u64 }
    }

    #[tokio::test]
    async fn downloads_in_pieces_and_leaves_nothing_of_a_file_it_cannot_have() {
        // a server holding one file, "a/song.m4a", that answers at most 700 bytes a request
        let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        let held = data.clone();
        let url = serve(move |body| {
            if body["op"] == "hello" {
                return json!({ "ok": true, "limits": { "parallelReads": 3, "readBytes": 1500 } });
            }
            let item = &body["items"][0];
            if item["path"] != "a/song.m4a" {
                return json!({ "ok": true, "items": [{ "error": { "code": "not_found" } }] });
            }
            let start = item["offset"].as_u64().unwrap() as usize;
            let length = (item["length"].as_u64().unwrap() as usize).min(700);
            let part = &held[start..(start + length).min(held.len())];
            json!({ "ok": true, "items": [{ "version": "v1", "size": held.len(), "data": BASE64.encode(part) }] })
        })
        .await;
        let dir = std::env::temp_dir().join(format!("mt-server-fetch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let downloader = Arc::new(Downloader::default());
        let client = Arc::new(Client::new(url, "k", Arc::new(Env::default())));
        let files = vec![wanted("whole", "a/song.m4a", "v1", data.len()), wanted("changed", "a/song.m4a", "v0", data.len()), wanted("gone", "a/other.m4a", "v1", 5)];
        downloader.add(client, dir.clone(), files).await.unwrap();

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
