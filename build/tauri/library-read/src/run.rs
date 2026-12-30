//! One whole read of a library, the way the app runs it (src-tauri/src/library_read.rs) and the parity tests run it (the CLI's `gather`): list the
//! folder, reconcile it with the state the last read left, then gather what the merge needs of every song folder. The merge itself
//! (src/storage/songFolderMerge.js, buildViewFromInputs) stays in JavaScript, which receives these inputs as they are read.

use crate::docs::{parse_song_json, text_of};
use crate::fail::Fail;
use crate::gather::gather_song_inputs_with_song_json;
use crate::hash::sha256_hex;
use crate::reconcile::{reconcile_with_batch, HashOutcome, Options, Reconciled, State};
use crate::source::{Entry, Source};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

const READ_WORKERS: usize = 6;

pub enum Event<'a> {
    /// The folder is listed: how many files were found.
    Listed(usize),
    /// Another score was hashed (the long part of a first read, before any song is read): `done` of `total` so far.
    Hashed { done: usize, total: usize },
    /// The reconcile: roots, issues, unfiled files, renames, and the state to keep (its hash table is completed by `Finish::Done`).
    Reconciled(&'a Reconciled),
    /// What the merge needs of one song folder, or why the JavaScript has to read it.
    Song { path: &'a str, inputs: Result<Value, String> },
    /// `done` of `total` song folders are read.
    Progress { done: usize, total: usize },
}

pub enum Finish {
    /// The score hashes after the read (the reconcile's table plus those the merge hashed).
    Done { hashes: BTreeMap<String, String> },
    /// Rust cannot read this library whole; the JavaScript read does it all.
    NeedsJs(String),
    Cancelled,
}

/// `known`: song folders the caller already holds a view of, by path, with the fingerprint it was built from; a folder whose fingerprint is still that is not read
/// again (no `Song` event for it: the caller uses its own view).
pub fn run(source: &(dyn Source + Sync), state: Option<State>, known: &BTreeMap<String, String>, emit: &mut (dyn FnMut(Event) + Send), cancelled: &mut (dyn FnMut() -> bool + Send)) -> Result<Finish, String> {
    let emit = Mutex::new(emit);
    let cancelled = Mutex::new(cancelled);
    let is_cancelled = || cancelled.lock().unwrap()();

    let listing = source.list_with_progress(&mut |found| (emit.lock().unwrap())(Event::Listed(found))).map_err(|e| e.to_string())?;
    (emit.lock().unwrap())(Event::Listed(listing.len()));
    let remote_paths: std::collections::HashSet<String> = listing.iter().filter(|e| e.remote_only).map(|e| e.path.clone()).collect();

    let is_sha256 = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    let given: HashMap<String, String> = listing.iter().filter_map(|e| Some((e.path.clone(), e.sha256.clone().filter(|h| is_sha256(h))?))).collect();
    let hash_one = |path: &str, entry: &Entry| -> Result<HashOutcome, String> {
        if let Some(sha) = given.get(path) {
            return Ok(HashOutcome::Hash(sha.clone()));
        }
        if entry.remote_only && !source.fetch(path)? {
            return Ok(HashOutcome::NeedsJs("not on this device".into()));
        }
        let file = source.open(path).map_err(|e| format!("{path}: {e}"))?;
        sha256_hex(file).map(HashOutcome::Hash).map_err(|e| format!("{path}: {e}"))
    };

    let song_json_entries: HashMap<String, Entry> = listing
        .iter()
        .filter_map(|e| e.path.strip_suffix("/song.json").map(|dir| (dir.to_string(), e.clone())))
        .collect();
    let song_json_by_dir: Mutex<HashMap<String, Value>> = Mutex::new(HashMap::new());
    let read_song_json_for_dir = |dir: &str| -> Option<Value> {
        let sj_entry = song_json_entries.get(dir)?;
        if sj_entry.remote_only && !source.fetch(&sj_entry.path).ok()? {
            return None;
        }
        let mut file = source.open(&sj_entry.path).ok()?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        let parsed = parse_song_json(&text_of(&bytes)).ok()?;
        Some(parsed.to_value(Some(&sj_entry.version)))
    };

    let Some((result, needs_js)) = reconcile_with_batch(
        listing,
        Options { range_read: true, cheap_list: true, state },
        &mut |to_hash| {
            let total = to_hash.len();
            if total == 0 {
                return Ok(Some(HashMap::new()));
            }
            (emit.lock().unwrap())(Event::Hashed { done: 0, total });

            // Preload song.json once per song folder that has unhashed scores so we can reuse any indexed score hashes.
            let mut dirs: Vec<String> = to_hash.iter().filter_map(|(_, _, d)| d.clone()).collect();
            dirs.sort();
            dirs.dedup();
            if !dirs.is_empty() {
                let sj_next = AtomicUsize::new(0);
                let sj_workers = READ_WORKERS.min(dirs.len());
                std::thread::scope(|s| {
                    for _ in 0..sj_workers {
                        s.spawn(|| loop {
                            let i = sj_next.fetch_add(1, Ordering::Relaxed);
                            if i >= dirs.len() {
                                return;
                            }
                            let dir = &dirs[i];
                            if let Some(val) = read_song_json_for_dir(dir) {
                                song_json_by_dir.lock().unwrap().insert(dir.clone(), val);
                            }
                        });
                    }
                });
            }
            let next = AtomicUsize::new(0);
            let done_count = AtomicUsize::new(0);
            let stop = AtomicBool::new(false);
            let aborted = AtomicBool::new(false);
            let out: Mutex<HashMap<String, HashOutcome>> = Mutex::new(HashMap::with_capacity(total));
            let err: Mutex<Option<String>> = Mutex::new(None);
            let workers = READ_WORKERS.min(total);

            std::thread::scope(|s| {
                for _ in 0..workers {
                    s.spawn(|| loop {
                        if stop.load(Ordering::Relaxed) {
                            return;
                        }
                        if is_cancelled() {
                            aborted.store(true, Ordering::Relaxed);
                            stop.store(true, Ordering::Relaxed);
                            return;
                        }
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= total {
                            return;
                        }
                        let (key, entry, song_dir) = &to_hash[i];
                        let indexed = song_dir.as_deref().and_then(|dir| {
                            let rel = entry.path.strip_prefix(dir)?.strip_prefix('/')?;
                            let guard = song_json_by_dir.lock().unwrap();
                            let rec = guard.get(dir)?.as_object()?.get("doc")?.as_object()?.get("index")?.as_object()?.get("scores")?.as_object()?.get(rel)?.as_object()?;
                            if rec.get("size").and_then(Value::as_u64) == Some(entry.size) {
                                let sha = rec.get("sha256").and_then(Value::as_str)?;
                                if is_sha256(sha) {
                                    return Some(sha.to_string());
                                }
                            }
                            None
                        });
                        let outcome = if let Some(sha) = indexed {
                            Ok(HashOutcome::Hash(sha))
                        } else {
                            hash_one(&entry.path, entry)
                        };
                        match outcome {
                            Ok(outcome) => {
                                out.lock().unwrap().insert(key.clone(), outcome);
                                let done = done_count.fetch_add(1, Ordering::Relaxed) + 1;
                                (emit.lock().unwrap())(Event::Hashed { done, total });
                            }
                            Err(e) => {
                                let mut g = err.lock().unwrap();
                                if g.is_none() {
                                    *g = Some(e);
                                }
                                stop.store(true, Ordering::Relaxed);
                                return;
                            }
                        }
                    });
                }
            });

            if let Some(e) = err.into_inner().unwrap() {
                return Err(e);
            }
            if aborted.load(Ordering::Relaxed) {
                return Ok(None);
            }
            Ok(Some(out.into_inner().unwrap()))
        },
    )? else {
        return Ok(Finish::Cancelled);
    };
    if let Some(first) = needs_js.first() {
        return Ok(Finish::NeedsJs(format!("{}: {}", first.path, first.reason)));
    }
    (emit.lock().unwrap())(Event::Reconciled(&result));
    let mut hashes = result.state.hashes.clone();
    let todo: Vec<usize> = result.roots.iter().enumerate().filter(|(_, r)| !r.hidden && r.kind != "both-markers").map(|(i, _)| i).collect();
    if todo.is_empty() {
        return Ok(Finish::Done { hashes });
    }

    let next = AtomicUsize::new(0);
    let done_count = AtomicUsize::new(0);
    let aborted = AtomicBool::new(false);
    let extra_hashes: Mutex<Vec<BTreeMap<String, String>>> = Mutex::new(Vec::new());
    let workers = READ_WORKERS.min(todo.len());
    let is_remote = |p: &str| remote_paths.contains(p);

    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| {
                let mut local_hashes = hashes.clone();
                let initial_len = local_hashes.len();
                let mut local_hasher = |path: &str, entry: &Entry| hash_one(path, entry);
                loop {
                    if aborted.load(Ordering::Relaxed) {
                        break;
                    }
                    if is_cancelled() {
                        aborted.store(true, Ordering::Relaxed);
                        break;
                    }
                    let pos = next.fetch_add(1, Ordering::Relaxed);
                    if pos >= todo.len() {
                        break;
                    }
                    let i = todo[pos];
                    let path = result.roots[i].path.as_str();
                    if known.get(path).is_some_and(|f| *f == result.roots[i].fingerprint) {
                        let done = done_count.fetch_add(1, Ordering::Relaxed) + 1;
                        (emit.lock().unwrap())(Event::Progress { done, total: todo.len() });
                        continue;
                    }
                    let preloaded = song_json_by_dir.lock().unwrap().remove(path);
                    let inputs = match gather_song_inputs_with_song_json(i, &result.roots, source, &mut local_hashes, &mut local_hasher, &is_remote, preloaded) {
                        Ok(v) => Ok(v),
                        Err(Fail::NeedsJs(why)) | Err(Fail::Message(why)) => Err(why),
                    };
                    let mut em = emit.lock().unwrap();
                    em(Event::Song { path, inputs });
                    let done = done_count.fetch_add(1, Ordering::Relaxed) + 1;
                    em(Event::Progress { done, total: todo.len() });
                }
                if local_hashes.len() > initial_len {
                    extra_hashes.lock().unwrap().push(local_hashes);
                }
            });
        }
    });

    if aborted.load(Ordering::Relaxed) {
        return Ok(Finish::Cancelled);
    }
    for map in extra_hashes.into_inner().unwrap() {
        for (k, v) in map {
            hashes.entry(k).or_insert(v);
        }
    }
    Ok(Finish::Done { hashes })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_source::PathSource;

    #[test]
    fn remote_only_file_is_fetched_and_hashed_when_fetcher_is_present() {
        let dir = std::env::temp_dir().join(format!("library-read-fetch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let song_dir = dir.join("Band/Album/Song");
        std::fs::create_dir_all(&song_dir).unwrap();
        std::fs::write(song_dir.join(".Tune.gp5.icloud"), b"stub").unwrap();
        let src = PathSource::with_fetcher(&dir, true, |p| {
            std::fs::write(p, b"real score bytes").map_err(|e| e.to_string())
        });
        let finish = run(&src, None, &BTreeMap::new(), &mut |_| {}, &mut || false).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(matches!(finish, Finish::Done { hashes } if hashes.len() == 1));
    }

    #[test]
    fn song_json_index_skips_opening_matching_scores_and_packs() {
        struct CountingSource {
            inner: PathSource,
            opened: Mutex<Vec<String>>,
        }
        impl Source for CountingSource {
            fn list(&self) -> Result<Vec<Entry>, String> {
                self.inner.list()
            }
            fn open(&self, path: &str) -> std::io::Result<std::fs::File> {
                self.opened.lock().unwrap().push(path.to_string());
                self.inner.open(path)
            }
        }

        let dir = std::env::temp_dir().join(format!("library-read-index-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let song_dir = dir.join("Band/Album/Song");
        std::fs::create_dir_all(&song_dir).unwrap();
        std::fs::write(song_dir.join("Cached.gp5"), b"cached-score").unwrap();
        std::fs::write(song_dir.join("Changed.gp5"), b"changed-score").unwrap();
        std::fs::write(song_dir.join("Pack.mpak"), b"not-a-real-zip").unwrap();
        let cached_sha = "a".repeat(64);
        let stale_sha = "b".repeat(64);
        let song_json = serde_json::json!({
            "format": "majestictab_song",
            "version": 1,
            "index": {
                "scores": {
                    "Cached.gp5": { "size": 12, "sha256": cached_sha },
                    "Changed.gp5": { "size": 999, "sha256": stale_sha }
                },
                "packs": {
                    "Pack.mpak": { "size": 14, "summary": { "id": "p1", "scores": [], "recordings": [], "warnings": [] } }
                }
            }
        });
        std::fs::write(song_dir.join("song.json"), serde_json::to_vec(&song_json).unwrap()).unwrap();

        let src = CountingSource { inner: PathSource::new(&dir, false), opened: Mutex::new(Vec::new()) };
        let mut gathered_packs = None;
        let finish = run(
            &src,
            None,
            &BTreeMap::new(),
            &mut |ev| {
                if let Event::Song { inputs: Ok(v), .. } = ev {
                    gathered_packs = v.get("packs").cloned();
                }
            },
            &mut || false,
        )
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(matches!(finish, Finish::Done { .. }));
        let opened = src.opened.into_inner().unwrap();
        assert_eq!(opened.iter().filter(|p| p.ends_with("Cached.gp5")).count(), 0);
        assert_eq!(opened.iter().filter(|p| p.ends_with("Pack.mpak")).count(), 0);
        assert_eq!(opened.iter().filter(|p| p.ends_with("Changed.gp5")).count(), 1);
        assert_eq!(opened.iter().filter(|p| p.ends_with("song.json")).count(), 1);
        assert_eq!(gathered_packs.unwrap()[0]["summary"]["id"], "p1");
    }
}
