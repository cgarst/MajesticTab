//! Opening a .mpak and the summary the library merge works from: a port of `openMpak` (src/mpak/core/mpak.js) as far as the summary
//! reader uses it, and of src/storage/songFolderPackReader.js. It reads the manifest, every score (to check its hash, as the JavaScript
//! does) and the sync and beat files, never audio, and never writes. Warnings and errors are the JavaScript texts, in the same order.
//!
//! Left to the JavaScript code (`Fail::NeedsJs`): a pack whose manifest, sync or beat file is not valid UTF-8 or JSON (the page's
//! error text is the engine's own), an entry that cannot be inflated, and a sync file that is a list of bar times (SPEC 9.1): placing
//! those on the score's played bars needs the notation library's reading of the score, which is not here.

use crate::check::{validate_beats, validate_manifest, validate_sync};
use crate::fail::{msg, needs_js, Fail, R};
use crate::hash::sha256_hex;
use crate::jsval::*;
use crate::zip::*;
use serde_json::{json, Value};

pub struct Opened<S: ByteSource> {
    source: S,
    entries: Vec<ZipEntry>,
    pub manifest: Value,
    pub warnings: Vec<String>,
}

impl<S: ByteSource> Opened<S> {
    /// One entry read whole (`opened.file(path)`): a missing entry is an error with the JavaScript text.
    pub fn file(&mut self, path: &str, max_size: u64) -> R<Vec<u8>> {
        let Some(e) = self.entries.iter().find(|e| e.name == path).cloned() else { return msg(format!("missing entry {path}")) };
        read_entry(&mut self.source, &e, max_size)
    }
    fn has(&self, path: &str) -> bool {
        self.entries.iter().any(|e| e.name == path)
    }
}

fn sha_of(bytes: &[u8]) -> String {
    sha256_hex(bytes).unwrap()
}

/// The text of a file as the page decodes it for a JSON file: UTF-8 (a byte order mark is dropped). `None` when it is not valid UTF-8.
fn utf8_text(bytes: &[u8]) -> Option<&str> {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf][..]).unwrap_or(bytes);
    std::str::from_utf8(bytes).ok()
}

fn parse_json_file(bytes: &[u8], what: &str) -> R<Value> {
    let Some(text) = utf8_text(bytes) else { return needs_js(format!("{what} is not valid UTF-8")) };
    match serde_json::from_str(text) {
        Ok(v) => Ok(v),
        Err(_) => needs_js(format!("{what} is not JSON this reader accepts")),
    }
}

fn s<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}
fn arr<'a>(o: &'a Obj, k: &str) -> &'a [Value] {
    o.get(k).and_then(Value::as_array).map_or(&[], |a| a.as_slice())
}

pub fn open_mpak<S: ByteSource>(mut source: S) -> R<Opened<S>> {
    let entries = read_directory(&mut source)?;
    let Some(me) = entries.iter().find(|e| e.name == "manifest.json").cloned() else { return msg("missing manifest.json") };
    let mbytes = read_entry(&mut source, &me, MAX_MANIFEST)?;
    if mbytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return msg("manifest has a byte order mark");
    }
    let manifest: Value = {
        let Ok(text) = std::str::from_utf8(&mbytes) else { return needs_js("manifest is not valid UTF-8") };
        match serde_json::from_str(text) {
            Ok(v) => v,
            Err(_) => return needs_js("manifest is not JSON this reader accepts"),
        }
    };
    if let Some(v) = manifest.get("version").and_then(|v| v.as_f64()) {
        if v > 1.0 {
            return msg(format!("unsupported version {}", number_to_string(v)));
        }
    }
    match validate_manifest(&manifest) {
        Err(()) => return needs_js("manifest uses a name every JavaScript object has"),
        Ok(errs) if !errs.is_empty() => return msg(format!("invalid manifest:\n  {}", errs.join("\n  "))),
        Ok(_) => {}
    }
    let mut opened = Opened { source, entries, manifest: manifest.clone(), warnings: Vec::new() };
    let m = manifest.as_object().unwrap();
    let scores = arr(m, "scores");
    let mut warnings: Vec<String> = Vec::new();

    // every score, primary first, then each one's alternates
    for t in scores.iter().filter_map(Value::as_object).flat_map(|x| std::iter::once(x).chain(arr(x, "alternates").iter().filter_map(Value::as_object))) {
        if let Some(path) = s(t, "path").filter(|p| !p.is_empty()) {
            let bytes = opened.file(path, u64::MAX)?;
            if Some(sha_of(&bytes).as_str()) != s(t, "sha256") {
                warnings.push(format!("score sha256 mismatch: {path}"));
            }
            if let Some(size) = t.get("size") {
                if as_f64(Some(size)) != Some(bytes.len() as f64) {
                    warnings.push(format!("score size mismatch: {path}"));
                }
            }
        } else if let Some(ext) = s(t, "externalPath") {
            check_entry_name(ext)?;
        }
    }
    let primary = scores.first().and_then(Value::as_object).unwrap();
    let score_of = |id: &str| scores.iter().filter_map(Value::as_object).find(|t| s(t, "id") == Some(id));
    let entries_info = m.get("entries").and_then(Value::as_object);
    let mut checked: std::collections::HashSet<String> = std::collections::HashSet::new();
    // a sync or beat file listed in `entries` is checked against its size and hash; a mismatch is a warning
    let mut check_entry = |path: &str, bytes: &[u8], warnings: &mut Vec<String>| -> R<()> {
        let Some(map) = entries_info else { return Ok(()) };
        if is_object_prototype_name(path) {
            return needs_js("an entry named like a JavaScript object member");
        }
        let Some(info) = map.get(path).and_then(Value::as_object) else { return Ok(()) };
        if !checked.insert(path.to_string()) {
            return Ok(());
        }
        if as_f64(info.get("size")) != Some(bytes.len() as f64) {
            warnings.push(format!("{path}: size differs from the manifest"));
        } else if s(info, "sha256") != Some(sha_of(bytes).as_str()) {
            warnings.push(format!("{path}: sha256 differs from the manifest"));
        }
        Ok(())
    };
    for r in arr(m, "recordings").iter().filter_map(Value::as_object) {
        let rid = s(r, "id").unwrap_or("undefined");
        if let Some(Value::Object(sync)) = r.get("sync") {
            for (sid, sp) in js_entries(sync) {
                let sp = sp.as_str().unwrap_or("");
                let t = score_of(sid);
                if !opened.has(sp) {
                    warnings.push(format!("{rid}: missing sync file {sp}"));
                    continue;
                }
                let sf = match opened.file(sp, MAX_SYNC) {
                    Ok(sb) => {
                        check_entry(sp, &sb, &mut warnings)?;
                        parse_json_file(&sb, sp)?
                    }
                    Err(Fail::Message(e)) => {
                        warnings.push(format!("{sp}: {e}"));
                        continue;
                    }
                    Err(f) => return Err(f),
                };
                let format = t.and_then(|t| s(t, "format"));
                match validate_sync(&sf, format) {
                    Err(()) => return needs_js("sync file uses a name every JavaScript object has"),
                    Ok(se) if !se.is_empty() => {
                        warnings.push(format!("{sp}: {}", se.join("; ")));
                        continue;
                    }
                    Ok(_) => {}
                }
                if s(sf.as_object().unwrap(), "recording") != Some(rid) {
                    warnings.push(format!("{sp}: recording id mismatch"));
                    continue;
                }
                if s(sf.as_object().unwrap(), "score") != Some(sid.as_str()) {
                    warnings.push(format!("{sp}: score id mismatch"));
                }
            }
        }
        if let Some(beats) = r.get("beats") {
            let path = beats.as_str().unwrap_or("");
            if !opened.has(path) {
                warnings.push(format!("{rid}: missing beat file {path}"));
            } else {
                match opened.file(path, MAX_SYNC) {
                    Ok(bb) => {
                        check_entry(path, &bb, &mut warnings)?;
                        let bf = parse_json_file(&bb, path)?;
                        let be = validate_beats(&bf);
                        if !be.is_empty() {
                            warnings.push(format!("{path}: {}", be.join("; ")));
                        } else if s(bf.as_object().unwrap(), "recording") != Some(rid) {
                            warnings.push(format!("{path}: recording id mismatch"));
                        }
                    }
                    Err(Fail::Message(e)) => warnings.push(format!("{path}: {e}")),
                    Err(f) => return Err(f),
                }
            }
        }
        let stem_sources = arr(r, "stems").iter().filter_map(Value::as_object).flat_map(|st| arr(st, "sources").iter());
        for src in arr(r, "sources").iter().chain(stem_sources).filter_map(Value::as_object) {
            if s(src, "type") == Some("embedded") {
                let holder = match src.get("score").filter(|v| !v.is_null()).and_then(Value::as_str) {
                    Some(id) => score_of(id),
                    None => Some(primary),
                };
                let format = holder.and_then(|h| s(h, "format")).unwrap_or("undefined");
                if format != "gp" {
                    warnings.push(format!("{rid}: embedded source on a {format} score, skipped"));
                }
            }
            if s(src, "type") == Some("file") {
                let path = s(src, "path").unwrap_or("undefined");
                match opened.entries.iter().find(|e| e.name == path) {
                    None => warnings.push(format!("{rid}: missing audio file {path}")),
                    Some(e) => {
                        if let Some(size) = src.get("size") {
                            if as_f64(Some(size)) != Some(e.usize as f64) {
                                warnings.push(format!("{rid}: audio size differs from the manifest: {path}"));
                            }
                        }
                    }
                }
            }
        }
    }
    opened.warnings = warnings;
    Ok(opened)
}

/// `isBarTimes`: a bar-anchored sync file whose points are bare numbers
fn is_bar_times(sync: &Value) -> bool {
    sync.get("anchorType").and_then(Value::as_str) == Some("bar") && sync.get("points").and_then(Value::as_array).is_some_and(|p| p.first().is_some_and(Value::is_number))
}

fn pick(o: &Obj, keys: &[&str]) -> Obj {
    let mut out = Obj::new();
    for k in keys {
        if let Some(v) = o.get(*k) {
            out.insert((*k).to_string(), v.clone());
        }
    }
    out
}

/// `flattenStemLayer`: each nested stem as a recording of its own, after the mix that holds it
fn flatten_stem_layer(recordings: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for rec in recordings {
        let stems: Vec<&Obj> = rec.get("stems").and_then(Value::as_array).map_or(Vec::new(), |a| a.iter().filter_map(Value::as_object).collect());
        let Some(ro) = rec.as_object().filter(|_| !stems.is_empty()) else {
            out.push(rec.clone());
            continue;
        };
        let mut mix = ro.clone();
        mix.shift_remove("stems");
        out.push(Value::Object(mix));
        for st in stems {
            let mut x = st.clone();
            x.insert("role".into(), json!("stem"));
            x.insert("stemOf".into(), ro.get("id").cloned().unwrap_or(Value::Null));
            if !x.get("sources").is_some_and(truthy) {
                x.insert("sources".into(), json!([]));
            }
            out.push(Value::Object(x));
        }
    }
    out
}

/// The summary of a pack as the merge reads it (`readPackSummary`): scores and recordings with their sync files, plus the warnings.
pub fn read_pack_summary<S: ByteSource>(source: S) -> R<Value> {
    let mut opened = open_mpak(source)?;
    let manifest = opened.manifest.clone();
    let m = manifest.as_object().unwrap();
    let mut warnings = opened.warnings.clone();
    let scores: Vec<Value> = arr(m, "scores")
        .iter()
        .filter_map(Value::as_object)
        .map(|t| {
            let mut o = pick(t, &["id", "sha256", "format", "path", "externalPath", "size", "label", "startPage", "endPage"]);
            let alternates: Vec<Value> = arr(t, "alternates").iter().filter_map(Value::as_object).map(|a| Value::Object(pick(a, &["id", "sha256", "format"]))).collect();
            o.insert("alternates".into(), Value::Array(alternates));
            Value::Object(o)
        })
        .collect();
    let mut recordings: Vec<Value> = Vec::new();
    for rec in flatten_stem_layer(arr(m, "recordings")) {
        let Some(r) = rec.as_object() else { continue };
        let mut sync = Obj::new();
        if let Some(Value::Object(map)) = r.get("sync") {
            for (score_id, sync_path) in js_entries(map) {
                let sync_path = sync_path.as_str().unwrap_or("");
                match opened.file(sync_path, u64::MAX) {
                    Ok(bytes) => {
                        let doc = parse_json_file(&bytes, sync_path)?;
                        if is_bar_times(&doc) {
                            return needs_js("a sync file that is a list of bar times needs the score's played bars");
                        }
                        if truthy(&doc) {
                            sync.insert(score_id.clone(), doc);
                        } else {
                            warnings.push(format!("{sync_path}: the list of bar times does not fit the bars the score plays"));
                        }
                    }
                    Err(Fail::Message(e)) => warnings.push(format!("{sync_path}: {e}")),
                    Err(f) => return Err(f),
                }
            }
        }
        let mut o = pick(r, &["id", "role", "label", "stems", "stem", "stemOf", "stemsComplete", "syncFrom", "syncOffsetMs"]);
        o.insert("sources".into(), if r.get("sources").is_some_and(truthy) { r["sources"].clone() } else { json!([]) });
        o.insert("sync".into(), Value::Object(sync));
        recordings.push(Value::Object(o));
    }
    let song = m.get("song").and_then(Value::as_object);
    let mut summary = Obj::new();
    summary.insert("id".into(), m.get("id").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null));
    for k in ["title", "artist"] {
        if let Some(v) = song.and_then(|s| s.get(k)) {
            summary.insert(k.into(), v.clone());
        }
    }
    summary.insert("scores".into(), Value::Array(scores));
    summary.insert("recordings".into(), Value::Array(recordings));
    summary.insert("warnings".into(), json!(warnings));
    Ok(Value::Object(summary))
}
