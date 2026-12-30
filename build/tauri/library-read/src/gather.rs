//! What `loadSongView` (src/storage/songFolderMerge.js) reads for one song folder, before it merges: song.json, each pack's summary, the
//! sync files, stems.json of the stem groups and the book a slice belongs to. The merge itself (`buildSongView`) stays in JavaScript and
//! is handed this; `gatherSongInputs` in the same JavaScript file does the same reads through a store, and
//! tests/libraryReadParity.test.mjs compares the two. A read that cannot be done exactly as the JavaScript does it is `Fail::NeedsJs`
//! for the whole folder, and the JavaScript reads that one.

use crate::docs::*;
use crate::fail::{msg, needs_js, Fail, R};
use crate::jsval::*;
use crate::mpak::read_pack_summary;
use crate::names::*;
use crate::reconcile::{HashOutcome, RootOut};
use crate::source::Source;
use crate::zip::FileSource;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Read;

pub type Hasher<'a> = &'a mut dyn FnMut(&str, &crate::source::Entry) -> Result<HashOutcome, String>;

fn hash_key(f: &crate::reconcile::FileOut) -> String {
    format!("{}\u{0}{}\u{0}{}", f.path, f.size, f.version)
}

/// A small file's bytes, or None when it is not there.
fn read_small(source: &dyn Source, path: &str, remote: &dyn Fn(&str) -> bool) -> R<Option<Vec<u8>>> {
    if remote(path) && !source.fetch(path).map_err(Fail::Message)? {
        return needs_js(format!("{path} is not on this device"));
    }
    match source.open(path) {
        Ok(mut f) => {
            let mut out = Vec::new();
            match f.read_to_end(&mut out) {
                Ok(_) => Ok(Some(out)),
                Err(e) => msg(format!("{path}: {e}")),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => msg(format!("{path}: {e}")),
    }
}

fn version_of(root: &RootOut, rel: &str) -> R<String> {
    match root.files.iter().find(|f| f.rel == rel) {
        Some(f) => Ok(f.version.clone()),
        None => msg(format!("{rel} is not in the listing")),
    }
}

/// `readFormatFile`: Some(value) as `{ doc, problems, readOnly, version }`, or None when the file is not there
fn read_doc(source: &dyn Source, root: &RootOut, rel_in_root: &str, parse: fn(&str) -> R<Parsed>, remote: &dyn Fn(&str) -> bool) -> R<Option<Parsed>> {
    let path = format!("{}/{rel_in_root}", root.path);
    let Some(bytes) = read_small(source, &path, remote)? else { return Ok(None) };
    Ok(Some(parse(&text_of(&bytes))?))
}

fn read_book(source: &dyn Source, br: &RootOut, hashes: &mut BTreeMap<String, String>, hasher: Hasher, remote: &dyn Fn(&str) -> bool) -> R<Value> {
    let stored = if br.parts.book_json { read_doc(source, br, "book.json", parse_book_json, remote)? } else { None };
    let wanted = stored.as_ref().and_then(|p| p.doc.as_ref()).and_then(|d| d.get("pdfs")).and_then(Value::as_object).map_or(0, |o| o.len());
    let mut pdfs = Vec::new();
    for rel in &br.parts.pdfs {
        let f = br.files.iter().find(|x| &x.rel == rel).unwrap();
        let key = hash_key(f);
        let mut sha = hashes.get(&key).filter(|s| !s.is_empty()).cloned();
        // book.json's index, like song.json's: the fingerprint of a PDF of this size, without reading it
        if sha.is_none() {
            let recorded = stored.as_ref().and_then(|p| p.doc.as_ref()).and_then(|d| d.get("index")).and_then(|i| i.get("scores")).and_then(|s| s.get(rel.as_str()));
            sha = recorded
                .filter(|e| e.get("size").and_then(Value::as_u64) == Some(f.size))
                .and_then(|e| e.get("sha256").and_then(Value::as_str))
                .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                .map(str::to_string);
            if let Some(h) = &sha {
                hashes.insert(key.clone(), h.clone());
            }
        }
        if sha.is_none() && wanted > 0 {
            if remote(&f.path) && !source.fetch(&f.path).map_err(Fail::Message)? {
                return needs_js(format!("{} is not on this device", f.path));
            }
            let entry = crate::source::Entry { path: f.path.clone(), size: f.size, version: f.version.clone(), modified_time: f.modified_time.clone(), remote_only: false, sha256: None };
            match hasher(&f.path, &entry) {
                Ok(HashOutcome::Hash(h)) => {
                    hashes.insert(key, h.clone());
                    sha = Some(h);
                }
                Ok(HashOutcome::NeedsJs(why)) => return needs_js(why),
                Err(e) => return msg(e),
            }
        }
        pdfs.push(json!({ "rel": rel, "sha256": sha }));
    }
    Ok(json!({ "path": br.path, "doc": stored.and_then(|p| p.doc).map_or(Value::Null, Value::Object), "pdfs": pdfs }))
}

/// Everything `loadSongView` reads for `roots[index]`. `hashes` is the score hash table (a book's PDF is hashed here when song.json names a
/// page range of it, and the hash is remembered). `remote` says a file's bytes are not on this device.
pub fn gather_song_inputs(index: usize, roots: &[RootOut], source: &dyn Source, hashes: &mut BTreeMap<String, String>, hasher: Hasher, remote: &dyn Fn(&str) -> bool) -> R<Value> {
    gather_song_inputs_with_song_json(index, roots, source, hashes, hasher, remote, None)
}

pub fn gather_song_inputs_with_song_json(
    index: usize,
    roots: &[RootOut],
    source: &dyn Source,
    hashes: &mut BTreeMap<String, String>,
    hasher: Hasher,
    remote: &dyn Fn(&str) -> bool,
    preloaded_song_json: Option<Value>,
) -> R<Value> {
    let root = &roots[index];
    let song_value = match preloaded_song_json {
        Some(v) => v,
        None => {
            let song_json = if root.parts.song_json { read_doc(source, root, "song.json", parse_song_json, remote)? } else { None };
            match &song_json {
                Some(p) => p.to_value(Some(&version_of(root, "song.json")?)),
                None => Value::Null,
            }
        }
    };
    let song_doc_obj = song_value.as_object().and_then(|o| o.get("doc")).and_then(Value::as_object);
    let index = song_doc_obj.and_then(|d| d.get("index")).and_then(Value::as_object);
    // `packSummaries` holds sync stubs (src/storage/packSyncs.js). The earlier `packs`, with every point, is still read until the page rewrites it.
    let indexed_packs = index.and_then(|i| i.get("packSummaries").or_else(|| i.get("packs"))).and_then(Value::as_object);
    let mut packs = Vec::new();
    for rel in &root.parts.mpak {
        let f = root.files.iter().find(|x| &x.rel == rel).unwrap();
        if let Some(entry) = indexed_packs.and_then(|m| m.get(rel.as_str())).and_then(Value::as_object) {
            if entry.get("size").and_then(Value::as_u64) == Some(f.size) {
                if let Some(summary) = entry.get("summary").filter(|v| v.is_object()) {
                    packs.push(json!({ "rel": rel, "summary": summary.clone() }));
                    continue;
                }
            }
        }
        if remote(&f.path) && !source.fetch(&f.path).map_err(Fail::Message)? {
            return needs_js(format!("{} is not on this device", f.path));
        }
        let opened = match source.open_seekable(&f.path) {
            Ok(file) => FileSource::new(file),
            Err(e) => {
                packs.push(json!({ "rel": rel, "summary": null, "error": format!("{}: {e}", f.path) }));
                continue;
            }
        };
        let opened = match opened {
            Ok(s) => s,
            Err(e) => {
                packs.push(json!({ "rel": rel, "summary": null, "error": format!("{}: {e}", f.path) }));
                continue;
            }
        };
        match read_pack_summary(opened) {
            Ok(summary) => packs.push(json!({ "rel": rel, "summary": summary })),
            Err(Fail::Message(m)) => packs.push(json!({ "rel": rel, "summary": null, "error": m })),
            Err(f) => return Err(f),
        }
    }
    let read_sync = |rel: &str| -> R<Value> {
        let path = format!("{}/{rel}", root.path);
        let bytes = match read_small(source, &path, remote) {
            Ok(Some(b)) => b,
            Ok(None) => return Ok(json!({ "error": "missing" })),
            Err(Fail::Message(e) | Fail::NeedsJs(e)) => return Ok(json!({ "error": e })),
        };
        let data = match serde_json::from_str::<Value>(&text_of(&bytes)) {
            Ok(d) => d,
            Err(e) => return Ok(json!({ "error": e.to_string() })),
        };
        if !truthy(&data) {
            return Ok(json!({ "error": "missing" }));
        }
        Ok(match check_sync_data(&data) {
            Some(err) => json!({ "error": err }),
            None => data,
        })
    };
    let mut sync_data = Obj::new();
    if let Some(Value::Array(entries)) = song_doc_obj.and_then(|d| d.get("sync")) {
        for e in entries {
            let Some(file) = e.get("file").and_then(Value::as_str).filter(|_| e.is_object()) else { continue };
            if sync_data.contains_key(file) || !root.files.iter().any(|f| f.rel == file) {
                continue;
            }
            sync_data.insert(file.to_string(), read_sync(file)?);
        }
    }
    let mut tab_sync_data = Obj::new();
    for t in &root.parts.tab_folders {
        for file in &t.sync {
            tab_sync_data.insert(file.clone(), read_sync(file)?);
        }
    }
    let mut stems_data = Obj::new();
    for g in &root.parts.stem_groups {
        if g.stems_json.is_none() {
            continue;
        }
        let rel = format!("{}/stems.json", g.dir);
        let value = match read_doc(source, root, &rel, parse_stems_json, remote) {
            Ok(None) => json!({ "error": "missing" }),
            Ok(Some(p)) if p.doc.is_none() => json!({ "error": p.problems.join(",") }),
            Ok(Some(p)) => json!({ "doc": p.doc, "problems": p.problems, "readOnly": p.read_only }),
            Err(Fail::Message(e)) => json!({ "error": e }),
            Err(f) => return Err(f),
        };
        stems_data.insert(g.dir.clone(), value);
    }
    let book_doc = if root.kind == "book" && root.parts.book_json {
        read_doc(source, root, "book.json", parse_book_json, remote)?.and_then(|p| p.doc).map_or(Value::Null, Value::Object)
    } else {
        Value::Null
    };
    let by_path: BTreeMap<&str, &RootOut> = roots.iter().map(|r| (r.path.as_str(), r)).collect();
    let book_root = root.parent_book.as_deref().and_then(|p| by_path.get(p)).copied();
    let book = match (&root.parent_book, book_root) {
        (Some(_), Some(br)) => read_book(source, br, hashes, hasher, remote)?,
        _ => Value::Null,
    };
    // the album's books are read only when song.json names a page range a score of the folder does not hold
    let own_keys: std::collections::HashSet<&String> = root.score_hashes.values().collect();
    let tabs = song_doc_obj.and_then(|d| d.get("tabs")).and_then(Value::as_object);
    let wants_book = root.parent_book.is_none()
        && root.kind != "book"
        && tabs.is_some_and(|t| {
            js_entries(t).into_iter().any(|(k, e)| {
                is_obj(Some(e)) && (is_str(e.get("book")) || e.get("startPage").is_some_and(|v| !v.is_null())) && !own_keys.contains(k)
            })
        });
    let mut album_books = Vec::new();
    if wants_book {
        let album = parent_of(&root.path);
        for b in roots.iter().filter(|b| b.kind == "book" && book_home(&b.path).is_some_and(|a| a == album)) {
            album_books.push(read_book(source, b, hashes, hasher, remote)?);
        }
    }
    Ok(json!({
        "songJson": song_value, "packs": packs, "syncData": sync_data, "tabSyncData": tab_sync_data, "stemsData": stems_data,
        "bookDoc": book_doc, "book": book, "albumBooks": album_books,
    }))
}

/// For `<Album>/Books/<name>` the album folder (`^(.*)\/Books\/[^/]+$` in folderLibrary.js)
fn book_home(path: &str) -> Option<&str> {
    let (rest, name) = path.rsplit_once('/')?;
    if name.is_empty() {
        return None;
    }
    rest.strip_suffix("/Books")
}
