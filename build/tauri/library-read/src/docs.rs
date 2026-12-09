//! song.json, book.json and stems.json: reading and checking, a port of src/storage/songJson.js (`parseFormatFile`, `parseSongJson`),
//! bookJson.js and stemsJson.js. Only the read side: Rust never writes these files. Problems are listed in the order and with the texts
//! the JavaScript gives, because the library shows them. A file that is not JSON this reader accepts is left to the JavaScript code.

use crate::fail::R;
use crate::jsval::*;
use crate::names::check_store_path;
use serde_json::{json, Value};

fn sha_key(k: &str) -> bool {
    k.len() == 64 && k.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `isInsideFolder`
pub fn is_inside_folder(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::String(p)) if !p.is_empty() && !p.starts_with('/') && check_store_path(p).is_none())
}

pub struct Parsed {
    pub doc: Option<Obj>,
    pub problems: Vec<String>,
    pub read_only: bool,
}

impl Parsed {
    pub fn to_value(&self, version: Option<&str>) -> Value {
        let mut o = Obj::new();
        o.insert("doc".into(), self.doc.clone().map_or(Value::Null, Value::Object));
        o.insert("problems".into(), json!(self.problems));
        o.insert("readOnly".into(), json!(self.read_only));
        if let Some(v) = version {
            o.insert("version".into(), json!(v));
        }
        Value::Object(o)
    }
}

/// The text of a small JSON file the way the page reads it (`readText`): UTF-8 with a byte order mark dropped and bad bytes replaced.
pub fn text_of(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_prefix(&[0xef, 0xbb, 0xbf][..]).unwrap_or(bytes)).into_owned()
}

/// `parseFormatFile`
pub fn parse_format_file(text: &str, format: &str, version: f64) -> R<Parsed> {
    let Ok(raw) = serde_json::from_str::<Value>(text) else { return Ok(Parsed { doc: None, problems: vec!["not-json".into()], read_only: true }) };
    let Value::Object(raw) = raw else { return Ok(Parsed { doc: None, problems: vec!["not-an-object".into()], read_only: true }) };
    if raw.get("format").and_then(Value::as_str) != Some(format) {
        return Ok(Parsed { doc: None, problems: vec!["wrong-format".into()], read_only: true });
    }
    let mut problems = Vec::new();
    let mut read_only = false;
    let v = raw.get("version");
    if !(matches!(v, Some(Value::Number(_))) && is_int(v) && as_f64(v).unwrap() >= 1.0) {
        problems.push("bad-version".to_string());
    } else if as_f64(v).unwrap() > version {
        problems.push("newer-version".to_string());
        read_only = true;
    }
    Ok(Parsed { doc: Some(raw), problems, read_only })
}

fn ensure_array(doc: &mut Obj, key: &str, problems: &mut Vec<String>) {
    if !matches!(doc.get(key), Some(Value::Array(_))) {
        if doc.contains_key(key) {
            problems.push(format!("{key}-not-an-array"));
        }
        doc.insert(key.into(), json!([]));
    }
}

/// `parseSongJson`
pub fn parse_song_json(text: &str) -> R<Parsed> {
    let mut parsed = parse_format_file(text, "majestictab_song", 1.0)?;
    let Some(doc) = parsed.doc.as_mut() else { return Ok(parsed) };
    let problems = &mut parsed.problems;
    if !matches!(doc.get("tabs"), Some(Value::Object(_))) {
        if doc.contains_key("tabs") {
            problems.push("tabs-not-an-object".into());
        }
        doc.insert("tabs".into(), json!({}));
    }
    for key in ["recordings", "sync", "removed", "ignored"] {
        ensure_array(doc, key, problems);
    }
    if doc.contains_key("selected") && !is_obj(doc.get("selected")) {
        problems.push("selected-not-an-object".into());
        doc.insert("selected".into(), json!({}));
    }
    if doc.contains_key("song") && !is_obj(doc.get("song")) {
        problems.push("song-not-an-object".into());
        doc.shift_remove("song");
    }
    let tabs = doc["tabs"].as_object().unwrap();
    for key in js_keys(tabs) {
        let file_key = key.strip_prefix("file:").is_some_and(|rest| !rest.is_empty() && !rest.contains('/'));
        let known = sha_key(key) || file_key;
        if !known && !is_obj(tabs.get(key)) {
            problems.push(format!("tab-entry-not-an-object:{key}"));
        } else if !known {
            problems.push(format!("tab-key-not-sha256:{key}"));
        }
    }
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for rec in doc["recordings"].as_array().unwrap() {
        let id = rec.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
        let (Some(r), Some(id)) = (rec.as_object(), id) else {
            problems.push("recording-without-id".into());
            continue;
        };
        if !ids.insert(id.to_string()) {
            problems.push(format!("duplicate-recording-id:{id}"));
        }
        if !((1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')) {
            problems.push(format!("recording-id-not-spec-safe:{id}"));
        }
        if let Some(Value::Array(sources)) = r.get("sources") {
            for src in sources {
                if is_obj(Some(src)) && src.get("type").and_then(Value::as_str) == Some("file") && !is_inside_folder(src.get("path")) {
                    problems.push(format!("unsafe-path:{}", to_js_string(src.get("path"))));
                }
            }
        }
    }
    for entry in doc["sync"].as_array().unwrap() {
        let file = entry.get("file");
        let ok = is_obj(Some(entry)) && matches!(file, Some(Value::String(f)) if is_inside_folder(file) && f.starts_with("sync/"));
        if !ok {
            problems.push(format!("sync-file-outside-sync-folder:{}", if is_obj(Some(entry)) { to_js_string(file) } else { to_js_string(Some(entry)) }));
        }
    }
    for rec in ["original", "backing", "solo"] {
        if let Some(Value::String(id)) = doc.get("selected").and_then(|s| s.get(rec)) {
            if !ids.contains(id) {
                problems.push(format!("selected-unknown-recording:{id}"));
            }
        }
    }
    Ok(parsed)
}

/// `parseBookJson`
pub fn parse_book_json(text: &str) -> R<Parsed> {
    let mut parsed = parse_format_file(text, "majestictab_book", 1.0)?;
    let Some(doc) = parsed.doc.as_mut() else { return Ok(parsed) };
    let problems = &mut parsed.problems;
    if !matches!(doc.get("pdfs"), Some(Value::Object(_))) {
        if doc.contains_key("pdfs") {
            problems.push("pdfs-not-an-object".into());
        }
        doc.insert("pdfs".into(), json!({}));
    }
    ensure_array(doc, "ignored", problems);
    if doc.contains_key("book") && !is_obj(doc.get("book")) {
        problems.push("book-not-an-object".into());
        doc.shift_remove("book");
    }
    for key in js_keys(doc["pdfs"].as_object().unwrap()) {
        if !sha_key(key) {
            problems.push(format!("pdf-key-not-sha256:{key}"));
        }
    }
    Ok(parsed)
}

/// `checkStemEntry`
fn check_stem_entry(e: &Value) -> Vec<String> {
    let Some(o) = e.as_object() else { return vec!["stem-not-an-object".into()] };
    let mut out = Vec::new();
    let file = o.get("file");
    let file_text = to_js_string(file);
    match file {
        Some(Value::String(f)) if !f.is_empty() => {
            if f.contains('/') || !is_inside_folder(file) {
                out.push(format!("stem-file-not-in-folder:{f}"));
            }
        }
        _ => out.push("stem-without-file".into()),
    }
    if let Some(v) = o.get("sha256") {
        if !matches!(v, Value::String(s) if sha_key(s)) {
            out.push(format!("stem-sha256-bad:{file_text}"));
        }
    }
    if let Some(v) = o.get("size") {
        if !(is_int(Some(v)) && as_f64(Some(v)).unwrap() >= 0.0) {
            out.push(format!("stem-size-bad:{file_text}"));
        }
    }
    for k in ["name", "instrument"] {
        if let Some(v) = o.get(k) {
            if !v.is_string() {
                out.push(format!("stem-{k}-bad:{file_text}"));
            }
        }
    }
    out
}

/// `parseStemsJson`
pub fn parse_stems_json(text: &str) -> R<Parsed> {
    let mut parsed = parse_format_file(text, "majestictab_stems", 1.0)?;
    let Some(doc) = parsed.doc.as_mut() else { return Ok(parsed) };
    let problems = &mut parsed.problems;
    ensure_array(doc, "stems", problems);
    if let Some(mix) = doc.get("mix") {
        if !matches!(mix, Value::String(s) if !s.is_empty()) {
            problems.push("mix-not-a-recording-id".into());
            doc.shift_remove("mix");
        }
    }
    let mut seen = std::collections::HashSet::new();
    for e in doc["stems"].as_array().unwrap() {
        problems.extend(check_stem_entry(e));
        if let Some(f) = e.get("file").and_then(Value::as_str).filter(|_| e.is_object()) {
            if !seen.insert(f.to_string()) {
                problems.push(format!("duplicate-stem-file:{f}"));
            }
        }
    }
    Ok(parsed)
}

/// `checkSyncData` (songFolderMerge.js): the shape of a sync file, as a short reason, or None when it is fine.
pub fn check_sync_data(data: &Value) -> Option<&'static str> {
    let Some(o) = data.as_object() else { return Some("not an object") };
    if !num_eq(o.get("version"), 1.0) {
        return Some("unsupported version");
    }
    if !matches!(o.get("anchorType").and_then(Value::as_str), Some("bar" | "tick" | "pdf" | "text")) {
        return Some("unknown anchorType");
    }
    if !matches!(o.get("points"), Some(Value::Array(_))) {
        return Some("points is not an array");
    }
    None
}
