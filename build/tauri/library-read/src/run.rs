//! One whole read of a library, as the app runs it (src-tauri/src/library_read.rs), a browser on Remote access gets it (web-core) and the
//! tests run it (the CLI's `read`): list the folder, reconcile it with the state the last read left, then gather what each song folder holds
//! (gather.rs) and merge it into the song's view (merge.rs), which the page receives as it is made.

use crate::docs::{parse_song_json, text_of};
use crate::fail::Fail;
use crate::gather::gather_song_inputs;
use crate::merge::build_song_view;
use crate::hash::sha256_hex;
use crate::jsval::*;
use crate::reconcile::{reconcile_with_batch, HashOutcome, Options, Reconciled, RootOut, State};
use crate::source::{Entry, Source};
use serde_json::{json, Value};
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
    /// One song folder's view (see `finished_song`), or why it could not be read: the rest of the library is read all the same.
    Song { path: &'a str, song: Result<Value, String> },
    /// `done` of `total` song folders are read.
    Progress { done: usize, total: usize },
}

pub enum Finish {
    /// The score hashes after the read (the reconcile's table plus those the merge hashed).
    Done { hashes: BTreeMap<String, String> },
    Cancelled,
}

/// The message the page gets for a song folder: `{ type: 'song', path, view, upkeep, usesBooks }`, or `{ type: 'song', path, error }`.
pub fn song_message(path: &str, song: Result<Value, String>) -> Value {
    let mut message = match song {
        Ok(v) => v,
        Err(why) => json!({ "error": why }),
    };
    message["type"] = json!("song");
    message["path"] = json!(path);
    message
}

/// A song folder's view from what was gathered of it, with what the page keeps beside the view: `upkeep` (what the read found lacking in the
/// folder's files, for the page to write) and `usesBooks` (the view depends on the album's books, so it is read again when one changes).
fn finished_song(root: &RootOut, mut inputs: Value) -> Value {
    let kind = if root.kind == "book" { "book" } else { "song" };
    inputs["path"] = json!(root.path);
    inputs["kind"] = json!(kind);
    inputs["files"] = root.files.iter().map(|f| json!({ "rel": f.rel, "size": f.size })).collect();
    inputs["parts"] = json!(root.parts);
    inputs["scoreHashes"] = json!(root.score_hashes);
    let uses_books = inputs["albumBooks"].as_array().is_some_and(|a| !a.is_empty()) || wants_album_book(&inputs["songJson"]["doc"]);
    json!({ "view": build_song_view(&inputs), "upkeep": upkeep(root, kind, &inputs), "usesBooks": uses_books })
}

/// Whether song.json names a page range, which may be of one of the album's books.
pub(crate) fn wants_album_book(doc: &Value) -> bool {
    doc.get("tabs").and_then(Value::as_object).is_some_and(|t| t.values().any(|e| is_str(e.get("book")) || e.get("startPage").is_some_and(|v| !v.is_null())))
}

/// What the page's migrations write after a read (folderLibrary.js), or null when there is nothing:
/// `scores` [{ file, size, sha256 }] and `packs` [{ file, size, summary }] (stubs for sync points) that song.json's index lacks, `legacy` (it still has the earlier
/// index with every sync point), and `autoMap`: the sync files with automatic points and no `autoMapVersion`.
fn upkeep(root: &RootOut, kind: &str, inputs: &Value) -> Value {
    let song_json = &inputs["songJson"];
    let doc = &song_json["doc"];
    let (mut scores, mut packs, mut legacy) = (Vec::new(), Vec::new(), false);
    // never for a song.json that cannot be read or may not be written
    if kind == "song" && (song_json.is_null() || (truthy(doc) && !truthy(&song_json["readOnly"]))) {
        let size_of = |rel: &str| root.files.iter().find(|f| f.rel == rel).map(|f| f.size);
        let index = &doc["index"];
        legacy = index.get("packs").is_some();
        for (rel, sha256) in &root.score_hashes {
            let Some(size) = size_of(rel) else { continue };
            let have = &index["scores"][rel];
            if !(num_eq(have.get("size"), size as f64) && have["sha256"].as_str() == Some(sha256)) {
                scores.push(json!({ "file": rel, "size": size, "sha256": sha256 }));
            }
        }
        for p in inputs["packs"].as_array().into_iter().flatten() {
            let (Some(rel), summary) = (p["rel"].as_str(), &p["summary"]) else { continue };
            let Some(size) = size_of(rel).filter(|_| summary.is_object()) else { continue };
            let have = &index["packSummaries"][rel];
            if !(num_eq(have.get("size"), size as f64) && truthy(&have["summary"])) {
                packs.push(json!({ "file": rel, "size": size, "summary": crate::rules::slim_summary(summary) }));
            }
        }
    }
    let auto_map: Vec<&String> = [&inputs["syncData"], &inputs["tabSyncData"]]
        .into_iter()
        .filter_map(Value::as_object)
        .flatten()
        .filter(|(_, data)| {
            !truthy(&data["error"])
                && !(is_int(data.get("autoMapVersion")) && as_f64(data.get("autoMapVersion")).is_some_and(|v| v >= 1.0))
                && data["points"].as_array().is_some_and(|p| p.iter().any(|p| p["source"].as_str() == Some("auto")))
        })
        .map(|(rel, _)| rel)
        .collect();
    if scores.is_empty() && packs.is_empty() && !legacy && auto_map.is_empty() {
        return Value::Null;
    }
    json!({ "scores": scores, "packs": packs, "legacy": legacy, "autoMap": auto_map })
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
            return Ok(HashOutcome::Unavailable("not on this device".into()));
        }
        let file = source.open(path).map_err(|e| format!("{path}: {e}"))?;
        sha256_hex(file).map(HashOutcome::Hash).map_err(|e| format!("{path}: {e}"))
    };
    // A score that cannot be fetched or read is left without its hash (the view says `hashPending`), and the rest of the library is read
    let hash_or_skip = |path: &str, entry: &Entry| -> Result<HashOutcome, String> { Ok(hash_one(path, entry).unwrap_or_else(HashOutcome::Unavailable)) };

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

    let Some((result, _unread)) = reconcile_with_batch(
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
                            hash_or_skip(&entry.path, entry)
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
                    let song = match gather_song_inputs(i, &result.roots, source, &mut local_hashes, &mut local_hasher, &is_remote, preloaded) {
                        Ok(inputs) => Ok(finished_song(&result.roots[i], inputs)),
                        Err(Fail::Unavailable(why)) | Err(Fail::Message(why)) => Err(why),
                    };
                    let mut em = emit.lock().unwrap();
                    em(Event::Song { path, song });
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
        let mut pack_ids = Value::Null;
        let finish = run(
            &src,
            None,
            &BTreeMap::new(),
            &mut |ev| {
                if let Event::Song { song: Ok(v), .. } = ev {
                    pack_ids = v["view"]["packIds"].clone();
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
        assert_eq!(pack_ids, serde_json::json!(["p1"]));
    }

    #[test]
    fn a_song_that_cannot_be_read_does_not_fail_the_library() {
        struct Failing(PathSource);
        impl Source for Failing {
            fn list(&self) -> Result<Vec<Entry>, String> {
                self.0.list()
            }
            fn open(&self, path: &str) -> std::io::Result<std::fs::File> {
                if path.contains("Broken") {
                    return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "no"));
                }
                self.0.open(path)
            }
        }
        let dir = std::env::temp_dir().join(format!("library-read-skip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for song in ["Broken", "Fine"] {
            std::fs::create_dir_all(dir.join(song)).unwrap();
            std::fs::write(dir.join(song).join("a.gp5"), song).unwrap();
            std::fs::write(dir.join(song).join("song.json"), b"{}").unwrap();
        }
        let mut songs = std::collections::BTreeMap::new();
        let finish = run(&Failing(PathSource::new(&dir, false)), None, &BTreeMap::new(), &mut |ev| {
            if let Event::Song { path, song } = ev {
                songs.insert(path.to_string(), song_message(path, song));
            }
        }, &mut || false).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(matches!(finish, Finish::Done { hashes } if hashes.len() == 1));
        assert!(songs["Broken"]["error"].as_str().unwrap().contains("song.json"));
        assert_eq!(songs["Fine"]["view"]["scores"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn upkeep_names_what_song_json_lacks() {
        let dir = std::env::temp_dir().join(format!("library-read-upkeep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Song/sync")).unwrap();
        std::fs::write(dir.join("Song/a.gp5"), b"score").unwrap();
        std::fs::write(dir.join("Song/sync/auto.json"), br#"{"version":1,"anchorType":"bar","points":[{"source":"auto"}]}"#).unwrap();
        std::fs::write(dir.join("Song/sync/done.json"), br#"{"version":1,"anchorType":"bar","autoMapVersion":1,"points":[{"source":"auto"}]}"#).unwrap();
        std::fs::write(dir.join("Song/sync/hand.json"), br#"{"version":1,"anchorType":"bar","points":[{"source":"manual"}]}"#).unwrap();
        std::fs::write(dir.join("Song/song.json"), br#"{"format":"majestictab_song","version":1,"sync":[{"file":"sync/auto.json"},{"file":"sync/done.json"},{"file":"sync/hand.json"}]}"#).unwrap();
        let read = || {
            let mut out = Value::Null;
            run(&PathSource::new(&dir, false), None, &BTreeMap::new(), &mut |ev| {
                if let Event::Song { song: Ok(v), .. } = ev {
                    out = v["upkeep"].clone();
                }
            }, &mut || false).unwrap();
            out
        };
        let first = read();
        assert_eq!(first["scores"][0]["file"], "a.gp5");
        assert_eq!(first["autoMap"], serde_json::json!(["sync/auto.json"]));
        let index = serde_json::json!({ "scores": { "a.gp5": { "size": 5, "sha256": first["scores"][0]["sha256"] } } });
        std::fs::write(dir.join("Song/song.json"), serde_json::to_vec(&serde_json::json!({ "format": "majestictab_song", "version": 1, "index": index })).unwrap()).unwrap();
        let second = read();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(second.is_null(), "{second}");
    }
}
