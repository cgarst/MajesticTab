//! Native bulk export (port of `src/storage/folderExport.js`):
//!   - `export_files`: every visible file in the library tree, as a Stored ZIP.
//!   - `export_packs`: one spec-valid `.mpak` per song view, bundled into one Stored ZIP.
//! Streams directly into a `ZipWriter` on disk so large libraries never sit in memory.

use crate::hash::sha256_hex;
use crate::names::is_invisible_file;
use crate::source::Source;
use crate::task::{Outcome, TaskSink};
use crate::zip::{read_directory, read_entry, FileSource, ZipEntry};
use crate::zip_write::ZipWriter;
use crate::fail::Fail;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const EXCLUDED_TOP: &[&str] = &["packs", "blobs", "manifests", "soundfonts", "classtab", "library.json", "tombstones.json"];
const PACK_ID_NAMESPACE: [u8; 16] = [0x03, 0x92, 0x49, 0x35, 0x95, 0x20, 0x4f, 0x8c, 0x91, 0xcd, 0xeb, 0xd5, 0xf6, 0xcf, 0x57, 0xc5];
const ANCHOR_FORMATS: &[(&str, &str)] = &[
    ("gp3", "bar"), ("gp4", "bar"), ("gp5", "bar"), ("gp", "bar"), ("gpx", "bar"),
    ("musicxml", "bar"), ("mxl", "bar"), ("mscz", "bar"),
    ("midi", "tick"), ("abc", "text"), ("alphatex", "bar"), ("pdf", "pdf"), ("txt", "text"),
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedItem {
    pub path: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub exported: usize,
    pub failed: Vec<FailedItem>,
    pub skipped: Vec<FailedItem>,
    pub warnings: Vec<Value>,
    pub cancelled: bool,
}

fn top_segment(path: &str) -> &str {
    match path.find('/') {
        Some(i) => &path[..i],
        None => path,
    }
}

fn tree_skip_reason(path: &str) -> Option<&'static str> {
    if is_invisible_file(path) {
        return Some("a system file");
    }
    if EXCLUDED_TOP.contains(&top_segment(path)) {
        return Some("not part of the song tree");
    }
    if path.starts_with("_library/recents/") {
        return Some("recents are kept in cache");
    }
    None
}

fn anchor_for_format(fmt: &str) -> Option<&'static str> {
    ANCHOR_FORMATS.iter().find(|(k, _)| *k == fmt).map(|(_, v)| *v)
}

fn base_name(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[i + 1..],
        None => path,
    }
}

fn safe_entry_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20 { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim_start_matches(['.', ' ']);
    let s: String = trimmed.chars().take(120).collect();
    if s.is_empty() { "file".into() } else { s }
}

fn make_id(raw: &str, used: &mut HashSet<String>, fallback: &str) -> String {
    let base: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
        .take(56)
        .collect();
    let id = if base.is_empty() { fallback.to_string() } else { base };
    let mut out = id.clone();
    let mut n = 2usize;
    while used.contains(&out) {
        out = format!("{id}-{n}");
        n += 1;
    }
    used.insert(out.clone());
    out
}

fn is_valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter().enumerate().all(|(i, &c)| matches!(i, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
}

/// Standard SHA-1 (RFC 3174) used solely for UUIDv5 `derivedPackId`.
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, val) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&val.to_be_bytes());
    }
    out
}

pub fn derived_pack_id(score_sha256: &str) -> String {
    let mut input = Vec::with_capacity(16 + score_sha256.len());
    input.extend_from_slice(&PACK_ID_NAMESPACE);
    input.extend_from_slice(score_sha256.to_ascii_lowercase().as_bytes());
    let digest = sha1(&input);
    let mut b = [0u8; 16];
    b.copy_from_slice(&digest[..16]);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

fn iso_now(now_ms: u64) -> String {
    let secs = (now_ms / 1000) as i64;
    let ms = now_ms % 1000;
    // Civil date from Unix days (Howard Hinnant's algorithm)
    let days = secs.div_euclid(86_400) + 719_468;
    let rem = secs.rem_euclid(86_400);
    let era = if days >= 0 { days } else { days - 146_096 } / 146_097;
    let doe = (days - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{ms:03}Z")
}

fn now_ms_fallback() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn should_cancel(cancel: &AtomicBool, sink: &mut dyn TaskSink) -> bool {
    if cancel.load(Ordering::SeqCst) {
        return true;
    }
    if sink.cancelled() {
        cancel.store(true, Ordering::SeqCst);
        return true;
    }
    false
}

/// Exports every visible file in the library tree into a Stored ZIP at `out_path`.
pub fn export_files<F>(
    source: &dyn Source,
    out_path: &Path,
    sink: &mut dyn TaskSink,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> Result<ExportSummary, String>
where
    F: FnMut(usize, usize, &str),
{
    sink.begin("Exporting library", "Listing files…");
    let listed = source.list().map_err(|e| {
        sink.end(Outcome::Error, &e);
        e
    })?;
    let mut files: Vec<_> = listed
        .into_iter()
        .filter(|e| !e.path.starts_with("_library/") && tree_skip_reason(&e.path).is_none())
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));

    let total = files.len();
    if total == 0 {
        sink.end(Outcome::Done, "No library files found");
        return Ok(ExportSummary { exported: 0, failed: vec![], skipped: vec![], warnings: vec![], cancelled: false });
    }

    let out_file = File::create(out_path).map_err(|e| {
        let msg = format!("Could not create export file: {e}");
        sink.end(Outcome::Error, &msg);
        msg
    })?;
    let mut zip = ZipWriter::new(out_file).map_err(|e| {
        let msg = format!("Could not start ZIP: {e}");
        sink.end(Outcome::Error, &msg);
        msg
    })?;

    let mut exported = 0usize;
    let mut failed = Vec::new();
    for (idx, entry) in files.iter().enumerate() {
        if should_cancel(cancel, sink) {
            drop(zip);
            let _ = fs::remove_file(out_path);
            sink.end(Outcome::Cancelled, "Export cancelled");
            return Ok(ExportSummary { exported, failed, skipped: vec![], warnings: vec![], cancelled: true });
        }
        let n = idx + 1;
        let pct = ((n * 100) / total).min(100) as u8;
        sink.update(&format!("{n} of {total} files"), pct, false);
        on_progress(n, total, &entry.path);
        match source.open(&entry.path) {
            Ok(mut f) => match zip.add_reader(&entry.path, &mut f) {
                Ok(()) => exported += 1,
                Err(e) => failed.push(FailedItem { path: entry.path.clone(), reason: e.to_string() }),
            },
            Err(e) => failed.push(FailedItem { path: entry.path.clone(), reason: e.to_string() }),
        }
    }

    zip.finish().map_err(|e| {
        let msg = format!("Could not finish ZIP: {e}");
        sink.end(Outcome::Error, &msg);
        msg
    })?;
    sink.end(Outcome::Done, &format!("Exported {exported} {}", if exported == 1 { "file" } else { "files" }));
    Ok(ExportSummary { exported, failed, skipped: vec![], warnings: vec![], cancelled: false })
}

struct OpenedPack {
    file: FileSource,
    entries: Vec<ZipEntry>,
    manifest: Value,
}

fn fail_str(f: Fail) -> String {
    match f {
        Fail::Message(s) | Fail::NeedsJs(s) => s,
    }
}

impl OpenedPack {
    fn open(source: &dyn Source, path: &str) -> Result<Self, String> {
        let f = source.open_seekable(path).map_err(|e| format!("{path}: {e}"))?;
        let mut fs_src = FileSource::new(f).map_err(|e| format!("{path}: {e}"))?;
        let entries = read_directory(&mut fs_src).map_err(fail_str)?;
        let man_entry = entries.iter().find(|e| e.name == "manifest.json").ok_or_else(|| format!("{path}: missing manifest.json"))?.clone();
        let man_bytes = read_entry(&mut fs_src, &man_entry, 1 << 20).map_err(fail_str)?;
        let manifest: Value = serde_json::from_slice(&man_bytes).map_err(|e| format!("{path}: invalid manifest: {e}"))?;
        Ok(OpenedPack { file: fs_src, entries, manifest })
    }

    fn read_path(&mut self, archive_path: &str) -> Result<Vec<u8>, String> {
        let entry = self.entries.iter().find(|e| e.name == archive_path).ok_or_else(|| format!("missing {archive_path} in pack"))?.clone();
        read_entry(&mut self.file, &entry, u64::MAX).map_err(fail_str)
    }

    fn score_bytes(&mut self, score_id: &str) -> Result<Vec<u8>, String> {
        let scores = self.manifest.get("scores").and_then(|v| v.as_array()).ok_or_else(|| "pack has no scores".to_string())?;
        let path = scores
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(score_id))
            .and_then(|s| s.get("path").and_then(|v| v.as_str()))
            .ok_or_else(|| format!("score {score_id} not in pack"))?
            .to_string();
        self.read_path(&path)
    }
}

fn build_song_mpak(
    source: &dyn Source,
    view: &Value,
    mpak_path: &Path,
    now_ms: u64,
    warnings: &mut Vec<Value>,
) -> Result<(), String> {
    let view_path = view.get("path").and_then(|v| v.as_str()).ok_or_else(|| "missing view path".to_string())?;
    let mut warn = |code: &str, extra: Value| {
        let mut m = Map::new();
        m.insert("path".into(), Value::String(view_path.to_string()));
        m.insert("code".into(), Value::String(code.to_string()));
        if let Value::Object(obj) = extra {
            for (k, v) in obj {
                m.insert(k, v);
            }
        }
        warnings.push(Value::Object(m));
    };

    let mut used_archive: HashSet<String> = HashSet::new();
    let mut archive_path = |dir: &str, name: &str| -> String {
        let safe = safe_entry_name(name);
        let mut p = format!("{dir}/{safe}");
        let mut n = 2usize;
        while used_archive.contains(&p.to_ascii_lowercase()) {
            p = format!("{dir}/{n}-{safe}");
            n += 1;
        }
        used_archive.insert(p.to_ascii_lowercase());
        p
    };

    enum ArchiveData {
        Bytes(Vec<u8>),
        PackEntry { pack_rel: String, entry_path: String },
        StoreFile(String),
    }

    let mut files: Vec<(String, ArchiveData)> = Vec::new();
    let mut packs: HashMap<String, OpenedPack> = HashMap::new();

    // 1. Scores (defaultTab first)
    let default_tab = view.get("defaultTab").and_then(|v| v.as_str()).unwrap_or("");
    let mut ordered_scores: Vec<&Value> = view.get("scores").and_then(|v| v.as_array()).map(|a| a.iter().collect()).unwrap_or_default();
    ordered_scores.sort_by_key(|s| if s.get("sha256").and_then(|v| v.as_str()) == Some(default_tab) { 0 } else { 1 });

    let mut score_ids = HashSet::new();
    let mut score_id_by_sha: HashMap<String, String> = HashMap::new();
    let mut score_format: HashMap<String, String> = HashMap::new();
    let mut manifest_scores: Vec<Value> = Vec::new();

    for sc in ordered_scores {
        let fmt = sc.get("format").and_then(|v| v.as_str()).unwrap_or("");
        let sha_raw = sc.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
        if anchor_for_format(fmt).is_none() {
            warn("score-format-unknown", json!({ "sha256": sha_raw, "format": fmt }));
            continue;
        }
        if let Some(alts) = sc.get("alternates").and_then(|v| v.as_array()) {
            if !alts.is_empty() {
                warn("alternates-not-exported", json!({ "sha256": sha_raw, "count": alts.len() }));
            }
        }
        let want = if sha_raw.starts_with("file:") || sha_raw.is_empty() { None } else { Some(sha_raw) };
        let mut bytes: Option<Vec<u8>> = None;
        let mut used_src: Option<&Value> = None;

        if let Some(sources) = sc.get("sources").and_then(|v| v.as_array()) {
            for src in sources {
                let kind = src.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                let got = match kind {
                    "loose" | "tab-folder" => {
                        let rel = src.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let full = format!("{view_path}/{rel}");
                        source.open(&full).and_then(|mut f| {
                            let mut v = Vec::new();
                            f.read_to_end(&mut v)?;
                            Ok(v)
                        }).map_err(|e| e.to_string())
                    }
                    "pack" => {
                        let pack_rel = src.get("pack").and_then(|v| v.as_str()).unwrap_or("");
                        let score_id = src.get("packScoreId").and_then(|v| v.as_str()).unwrap_or("");
                        let full = format!("{view_path}/{pack_rel}");
                        if !packs.contains_key(pack_rel) {
                            match OpenedPack::open(source, &full) {
                                Ok(p) => { packs.insert(pack_rel.to_string(), p); }
                                Err(e) => {
                                    warn("score-unreadable", json!({ "sha256": sha_raw, "source": pack_rel, "reason": e }));
                                    continue;
                                }
                            }
                        }
                        packs.get_mut(pack_rel).unwrap().score_bytes(score_id)
                    }
                    "book" => {
                        let book = src.get("book").and_then(|v| v.as_str()).unwrap_or("");
                        let pdf = src.get("pdf").and_then(|v| v.as_str()).unwrap_or("");
                        if pdf.is_empty() { continue; }
                        let full = format!("{book}/{pdf}");
                        source.open(&full).and_then(|mut f| {
                            let mut v = Vec::new();
                            f.read_to_end(&mut v)?;
                            Ok(v)
                        }).map_err(|e| e.to_string())
                    }
                    _ => continue,
                };
                match got {
                    Ok(buf) => {
                        let actual = sha256_hex(&buf[..]).map_err(|e| e.to_string())?;
                        if let Some(w) = want {
                            if actual != w {
                                let src_name = src.get("path").or_else(|| src.get("pack")).and_then(|v| v.as_str()).unwrap_or("");
                                warn("score-hash-differs", json!({ "sha256": sha_raw, "source": src_name }));
                                continue;
                            }
                        }
                        bytes = Some(buf);
                        used_src = Some(src);
                        break;
                    }
                    Err(e) => {
                        let src_name = src.get("path").or_else(|| src.get("pack")).and_then(|v| v.as_str()).unwrap_or("");
                        warn("score-unreadable", json!({ "sha256": sha_raw, "source": src_name, "reason": e }));
                    }
                }
            }
        }
        let Some(buf) = bytes else {
            warn("score-skipped", json!({ "sha256": sha_raw, "reason": "its file could not be read" }));
            continue;
        };
        let used_src = used_src.unwrap();
        let sha = match want {
            Some(w) => w.to_string(),
            None => sha256_hex(&buf[..]).map_err(|e| e.to_string())?,
        };
        let raw_id = if manifest_scores.is_empty() { "main".to_string() } else { format!("s{}", manifest_scores.len() + 1) };
        let id = make_id(&raw_id, &mut score_ids, "main");
        let ext = match fmt {
            "alphatex" => "atex",
            "midi" => "mid",
            other => other,
        };
        let fname = used_src.get("path").and_then(|v| v.as_str()).map(base_name).map(str::to_string).unwrap_or_else(|| format!("{id}.{ext}"));
        let arch_path = archive_path("score", &fname);
        let size = buf.len() as u64;
        files.push((arch_path.clone(), ArchiveData::Bytes(buf)));

        let mut entry = Map::new();
        entry.insert("id".into(), Value::String(id.clone()));
        entry.insert("path".into(), Value::String(arch_path));
        entry.insert("format".into(), Value::String(fmt.to_string()));
        entry.insert("sha256".into(), Value::String(sha.clone()));
        entry.insert("size".into(), json!(size));
        if let Some(label) = sc.get("label").and_then(|v| v.as_str()) {
            if !label.is_empty() {
                entry.insert("label".into(), Value::String(label.to_string()));
            }
        }
        if used_src.get("kind").and_then(|v| v.as_str()) == Some("book") {
            if let Some(range) = sc.get("bookRange") {
                if let Some(sp) = range.get("startPage").and_then(|v| v.as_i64()) {
                    entry.insert("startPage".into(), json!(sp));
                }
                if let Some(ep) = range.get("endPage").and_then(|v| v.as_i64()) {
                    entry.insert("endPage".into(), json!(ep));
                }
                warn("book-pdf-whole", json!({ "sha256": sha }));
            }
        }
        manifest_scores.push(Value::Object(entry));
        score_id_by_sha.insert(sha.clone(), id.clone());
        if !sha_raw.is_empty() && sha_raw != sha {
            score_id_by_sha.insert(sha_raw.to_string(), id.clone());
        }
        score_format.insert(id, fmt.to_string());
    }

    if manifest_scores.is_empty() {
        return Err("nothing to export: this song has no score that could be read".into());
    }

    // 2. Audio & Recordings
    struct AudioMeta {
        path: String,
        size: u64,
        sha256: String,
    }

    struct PackState<'a> {
        source: &'a dyn Source,
        view_path: &'a str,
        used_archive: &'a mut HashSet<String>,
        files: &'a mut Vec<(String, ArchiveData)>,
        packs: &'a mut HashMap<String, OpenedPack>,
        warnings: &'a mut Vec<Value>,
        audio_by_key: HashMap<String, AudioMeta>,
        sync_entries: HashMap<String, Value>,
    }

    impl<'a> PackState<'a> {
        fn warn(&mut self, code: &str, extra: Value) {
            let mut m = Map::new();
            m.insert("path".into(), Value::String(self.view_path.to_string()));
            m.insert("code".into(), Value::String(code.to_string()));
            if let Value::Object(obj) = extra {
                for (k, v) in obj {
                    m.insert(k, v);
                }
            }
            self.warnings.push(Value::Object(m));
        }

        fn archive_path(&mut self, dir: &str, name: &str) -> String {
            let safe = safe_entry_name(name);
            let mut p = format!("{dir}/{safe}");
            let mut n = 2usize;
            while self.used_archive.contains(&p.to_ascii_lowercase()) {
                p = format!("{dir}/{n}-{safe}");
                n += 1;
            }
            self.used_archive.insert(p.to_ascii_lowercase());
            p
        }

        fn embed_audio(&mut self, src: &Value, mut pack_rel: Option<String>, pack_is_fallback: bool) -> Result<AudioMeta, String> {
            let src_sha = src.get("sha256").and_then(|v| v.as_str());
            let src_path = src.get("path").and_then(|v| v.as_str()).ok_or_else(|| "missing audio path".to_string())?;
            let identity = match src_sha {
                Some(s) if !s.is_empty() => format!("a:{s}"),
                _ => format!("{}#{src_path}", pack_rel.as_deref().unwrap_or("")),
            };
            if let Some(existing) = self.audio_by_key.get(&identity) {
                return Ok(AudioMeta { path: existing.path.clone(), size: existing.size, sha256: existing.sha256.clone() });
            }
            if pack_rel.is_some() && pack_is_fallback {
                let folder_path = format!("{}/{src_path}", self.view_path);
                if self.source.open(&folder_path).is_ok() {
                    pack_rel = None;
                }
            }
            let (data_ref, size, sha) = if let Some(pr) = pack_rel {
                let full = format!("{}/{pr}", self.view_path);
                if !self.packs.contains_key(&pr) {
                    self.packs.insert(pr.clone(), OpenedPack::open(self.source, &full)?);
                }
                let pack = self.packs.get_mut(&pr).unwrap();
                let entry = pack.entries.iter().find(|e| e.name == src_path).ok_or_else(|| format!("{src_path} not in {pr}"))?.clone();
                let sz = entry.usize;
                let computed_sha = match src_sha {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => {
                        let bytes = pack.read_path(src_path)?;
                        sha256_hex(&bytes[..]).map_err(|e| e.to_string())?
                    }
                };
                (ArchiveData::PackEntry { pack_rel: pr, entry_path: src_path.to_string() }, sz, computed_sha)
            } else {
                let full = format!("{}/{src_path}", self.view_path);
                let mut f = self.source.open(&full).map_err(|_| format!("{src_path} is gone"))?;
                let sz = f.metadata().map_err(|e| e.to_string())?.len();
                let computed_sha = match src_sha {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => sha256_hex(&mut f).map_err(|e| e.to_string())?,
                };
                (ArchiveData::StoreFile(full), sz, computed_sha)
            };
            let arch = self.archive_path("audio", base_name(src_path));
            self.files.push((arch.clone(), data_ref));
            let meta = AudioMeta { path: arch.clone(), size, sha256: sha.clone() };
            self.audio_by_key.insert(identity, AudioMeta { path: arch, size, sha256: sha });
            Ok(meta)
        }

        fn spec_sources(&mut self, sources: Option<&Vec<Value>>, pack_rel: Option<&str>, rec_id: &str, pack_is_fallback: bool) -> Vec<Value> {
            let mut out = Vec::new();
            let Some(arr) = sources else { return out; };
            for src in arr {
                let ty = src.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if ty == "youtube" {
                    if let Some(vid) = src.get("videoId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        let mut obj = Map::new();
                        obj.insert("type".into(), json!("youtube"));
                        obj.insert("videoId".into(), json!(vid));
                        if let Some(off) = src.get("offsetMs") { obj.insert("offsetMs".into(), off.clone()); }
                        out.push(Value::Object(obj));
                        continue;
                    }
                } else if ty == "url" {
                    if let Some(url) = src.get("url").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        let mut obj = Map::new();
                        obj.insert("type".into(), json!("url"));
                        obj.insert("url".into(), json!(url));
                        if let Some(m) = src.get("mime") { obj.insert("mime".into(), m.clone()); }
                        if let Some(off) = src.get("offsetMs") { obj.insert("offsetMs".into(), off.clone()); }
                        out.push(Value::Object(obj));
                        continue;
                    }
                } else if ty == "file" && src.get("path").and_then(|v| v.as_str()).is_some() {
                    let key = src.get("key").and_then(|v| v.as_str()).unwrap_or("");
                    let pack_of = if let Some(rest) = key.strip_prefix("pf:") {
                        rest.find('#').map(|i| rest[..i].to_string())
                    } else {
                        None
                    };
                    let effective_pack = pack_of.clone().or_else(|| pack_rel.map(str::to_string));
                    let fallback = pack_of.is_none() && pack_is_fallback;
                    match self.embed_audio(src, effective_pack, fallback) {
                        Ok(meta) => {
                            let mut obj = Map::new();
                            obj.insert("type".into(), json!("file"));
                            obj.insert("path".into(), json!(meta.path));
                            obj.insert("size".into(), json!(meta.size));
                            obj.insert("sha256".into(), json!(meta.sha256));
                            if let Some(m) = src.get("mime") { obj.insert("mime".into(), m.clone()); }
                            if let Some(off) = src.get("offsetMs") { obj.insert("offsetMs".into(), off.clone()); }
                            if let Some(dur) = src.get("durationMs") { obj.insert("durationMs".into(), dur.clone()); }
                            out.push(Value::Object(obj));
                            continue;
                        }
                        Err(e) => {
                            let p = src.get("path").and_then(|v| v.as_str()).unwrap_or("");
                            self.warn("source-skipped", json!({ "recording": rec_id, "path": p, "reason": e }));
                            continue;
                        }
                    }
                }
                self.warn("source-not-exported", json!({ "recording": rec_id, "type": ty }));
            }
            out
        }

        fn export_syncs(
            &mut self,
            rec_id: &str,
            syncs: Option<&Vec<Value>>,
            score_id_by_sha: &HashMap<String, String>,
            score_format: &HashMap<String, String>,
        ) -> Option<Value> {
            let mut sync_map = Map::new();
            for s in syncs? {
                let s_score = s.get("score").and_then(|v| v.as_str()).unwrap_or("");
                let Some(score_id) = score_id_by_sha.get(s_score).cloned() else {
                    self.warn("sync-score-missing", json!({ "recording": rec_id }));
                    continue;
                };
                if sync_map.contains_key(&score_id) {
                    continue;
                }
                let Some(raw) = s.get("data").and_then(|v| v.as_object()) else { continue; };
                let anchor_type = raw.get("anchorType").and_then(|v| v.as_str()).unwrap_or("");
                let fmt = score_format.get(&score_id).map(String::as_str).unwrap_or("");
                if anchor_for_format(fmt) != Some(anchor_type) {
                    self.warn("sync-invalid", json!({ "recording": rec_id, "score": score_id, "reason": format!("anchorType {anchor_type} does not match score format {fmt}") }));
                    continue;
                }
                let mut out = Map::new();
                out.insert("version".into(), json!(1));
                out.insert("recording".into(), json!(rec_id));
                out.insert("score".into(), json!(score_id));
                out.insert("anchorType".into(), json!(anchor_type));
                for k in ["updatedAt", "revisionId", "videoId"] {
                    if let Some(v) = raw.get(k) {
                        out.insert(k.into(), v.clone());
                    }
                }
                if let Some(pts) = raw.get("points") {
                    out.insert("points".into(), pts.clone());
                }
                let text = format!("{}\n", serde_json::to_string_pretty(&Value::Object(out)).unwrap_or_default());
                let bytes = text.into_bytes();
                let sha = sha256_hex(&bytes[..]).unwrap_or_default();
                let arch = self.archive_path("sync", &format!("{rec_id}-{score_id}.json"));
                self.sync_entries.insert(arch.clone(), json!({ "size": bytes.len(), "sha256": sha }));
                self.files.push((arch.clone(), ArchiveData::Bytes(bytes)));
                sync_map.insert(score_id, Value::String(arch));
            }
            if sync_map.is_empty() { None } else { Some(Value::Object(sync_map)) }
        }
    }

    drop(warn);
    drop(archive_path);
    let mut ctx = PackState {
        source,
        view_path,
        used_archive: &mut used_archive,
        files: &mut files,
        packs: &mut packs,
        warnings,
        audio_by_key: HashMap::new(),
        sync_entries: HashMap::new(),
    };

    let selected_orig = view.get("selected").and_then(|s| s.get("original")).and_then(|v| v.as_str()).unwrap_or("");
    let pick_vals: Vec<&str> = view
        .get("selected")
        .and_then(|s| s.as_object())
        .map(|m| m.values().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let default_stems: Vec<&str> = if selected_orig.is_empty() {
        view.get("stemDefault")
            .and_then(|d| d.get("parts"))
            .and_then(|p| p.as_array())
            .map(|a| a.iter().filter_map(|x| x.get("id").and_then(|v| v.as_str())).collect())
            .unwrap_or_default()
    } else {
        vec![]
    };
    let mut recs: Vec<&Value> = view.get("recordings").and_then(|v| v.as_array()).map(|a| a.iter().collect()).unwrap_or_default();
    recs.sort_by_key(|r| {
        let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id == selected_orig || default_stems.contains(&id) {
            0
        } else if pick_vals.contains(&id) {
            1
        } else {
            2
        }
    });

    let mut rec_ids = HashSet::new();
    let mut id_map: HashMap<String, String> = HashMap::new();
    let mut manifest_recs: Vec<(Value, Option<(String, Option<i64>)>)> = Vec::new();

    for rec in recs {
        let orig_id = rec.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let role = rec.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let is_stem_group = rec.get("stemGroup").and_then(|v| v.as_bool()).unwrap_or(false)
            || (role == "stem" && rec.get("stems").and_then(|v| v.as_array()).is_some_and(|a| !a.is_empty()));
        if is_stem_group {
            let mut lead_id: Option<String> = None;
            let mut lead_has_sync = false;
            if let Some(stems) = rec.get("stems").and_then(|v| v.as_array()) {
                for st in stems {
                    let st_label = st.get("label").or_else(|| st.get("id")).and_then(|v| v.as_str()).unwrap_or("");
                    let id = make_id(&format!("{orig_id}-{st_label}"), &mut rec_ids, "stem");
                    let sources = ctx.spec_sources(st.get("sources").and_then(|v| v.as_array()), None, &id, false);
                    if sources.is_empty() {
                        continue;
                    }
                    let mut out = Map::new();
                    out.insert("id".into(), json!(id));
                    out.insert("role".into(), json!("stem"));
                    out.insert("label".into(), json!(st.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&id)));
                    out.insert("sources".into(), Value::Array(sources));
                    if let Some(inst) = st.get("stem").and_then(|s| s.get("instrument")).and_then(|v| v.as_str()) {
                        out.insert("stem".into(), json!({ "instrument": inst }));
                    }
                    if lead_id.is_none() {
                        lead_id = Some(id.clone());
                        if let Some(sync) = ctx.export_syncs(&id, rec.get("syncs").and_then(|v| v.as_array()), &score_id_by_sha, &score_format) {
                            out.insert("sync".into(), sync);
                            lead_has_sync = true;
                        }
                        id_map.insert(orig_id.to_string(), id);
                    } else if lead_has_sync {
                        out.insert("syncFrom".into(), json!(lead_id.as_ref().unwrap()));
                    }
                    manifest_recs.push((Value::Object(out), None));
                }
            }
            continue;
        }

        let pack_origin = rec
            .get("origins")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().find(|o| o.get("kind").and_then(|v| v.as_str()) == Some("pack")))
            .and_then(|o| o.get("pack").and_then(|v| v.as_str()));
        let id = make_id(orig_id, &mut rec_ids, "rec");
        id_map.insert(orig_id.to_string(), id.clone());
        let mut out = Map::new();
        out.insert("id".into(), json!(id));
        out.insert("role".into(), json!(if role.is_empty() { "alternate" } else { role }));
        if let Some(label) = rec.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            out.insert("label".into(), json!(label));
        }
        let sources = ctx.spec_sources(rec.get("sources").and_then(|v| v.as_array()), pack_origin, &id, true);
        out.insert("sources".into(), Value::Array(sources));
        if let (Some(stems_arr), Some(po)) = (rec.get("stems").and_then(|v| v.as_array()), pack_origin) {
            let mut stems = Vec::new();
            for st in stems_arr {
                let st_id = st.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let s_sources = ctx.spec_sources(st.get("sources").and_then(|v| v.as_array()), Some(po), &id, false);
                if !s_sources.is_empty() && is_valid_id(st_id) {
                    let mut st_obj = Map::new();
                    st_obj.insert("id".into(), json!(st_id));
                    if let Some(l) = st.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        st_obj.insert("label".into(), json!(l));
                    }
                    st_obj.insert("sources".into(), Value::Array(s_sources));
                    if let Some(st_meta) = st.get("stem") {
                        st_obj.insert("stem".into(), st_meta.clone());
                    }
                    stems.push(Value::Object(st_obj));
                }
            }
            if !stems.is_empty() {
                out.insert("stems".into(), Value::Array(stems));
            }
        }
        if let Some(sync) = ctx.export_syncs(&id, rec.get("syncs").and_then(|v| v.as_array()), &score_id_by_sha, &score_format) {
            out.insert("sync".into(), sync);
        }
        let sync_from = rec.get("syncFrom").and_then(|v| v.as_str()).map(|from| {
            let off = rec.get("syncOffsetMs").and_then(|v| v.as_i64());
            (from.to_string(), off)
        });
        manifest_recs.push((Value::Object(out), sync_from));
    }

    // Resolve syncFrom references and drop empty recordings
    let mut keep_recs: Vec<Value> = Vec::new();
    for (mut rec_val, sync_from) in manifest_recs {
        let rec_id = rec_val.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if let Some((from, offset)) = sync_from {
            if let Some(mapped) = id_map.get(&from).filter(|m| *m != &rec_id) {
                let obj = rec_val.as_object_mut().unwrap();
                obj.insert("syncFrom".into(), json!(mapped));
                if let Some(off) = offset {
                    obj.insert("syncOffsetMs".into(), json!(off));
                }
            } else {
                ctx.warn("syncFrom-dropped", json!({ "recording": rec_id }));
            }
        }
        let has_content = rec_val.get("sources").and_then(|v| v.as_array()).is_some_and(|a| !a.is_empty())
            || rec_val.get("sync").is_some()
            || rec_val.get("stems").is_some()
            || rec_val.get("syncFrom").is_some();
        if has_content {
            keep_recs.push(rec_val);
        } else {
            ctx.warn("recording-skipped", json!({ "recording": rec_id, "reason": "nothing of it could be exported" }));
        }
    }
    let kept_ids: HashSet<String> = keep_recs.iter().filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(str::to_string)).collect();
    for r in &mut keep_recs {
        let obj = r.as_object_mut().unwrap();
        if let Some(sf) = obj.get("syncFrom").and_then(|v| v.as_str()).map(str::to_string) {
            if !kept_ids.contains(&sf) {
                obj.remove("syncFrom");
                obj.remove("syncOffsetMs");
                let rid = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                ctx.warn("syncFrom-dropped", json!({ "recording": rid }));
            }
        }
    }
    let sync_entries = ctx.sync_entries;

    // 3. Manifest
    let mut song = Map::new();
    if let Some(t) = view.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) { song.insert("title".into(), json!(t)); }
    if let Some(a) = view.get("artist").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) { song.insert("artist".into(), json!(a)); }
    if let Some(al) = view.get("album").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) { song.insert("album".into(), json!(al)); }
    if let Some(y) = view.get("year").and_then(|v| v.as_i64()) { song.insert("year".into(), json!(y)); }
    if let Some(tn) = view.get("trackNumber").and_then(|v| v.as_i64()).filter(|&n| n >= 0) { song.insert("trackNumber".into(), json!(tn)); }
    let mut ids = Map::new();
    if let Some(isrc) = view.get("ids").and_then(|i| i.get("isrc")).and_then(|v| v.as_str()) {
        ids.insert("isrc".into(), json!(isrc));
    }
    let mut mb = Map::new();
    if let Some(mb_obj) = view.get("ids").and_then(|i| i.get("musicbrainz")).and_then(|v| v.as_object()) {
        for k in ["recording", "artist", "release", "releaseGroup"] {
            if let Some(v) = mb_obj.get(k).and_then(|v| v.as_str()).filter(|s| is_uuid(s)) {
                mb.insert(k.into(), json!(v));
            }
        }
    }
    if !mb.is_empty() { ids.insert("musicbrainz".into(), Value::Object(mb)); }
    if !ids.is_empty() { song.insert("ids".into(), Value::Object(ids)); }

    let one_pack_id = view
        .get("packIds")
        .and_then(|v| v.as_array())
        .filter(|a| a.len() == 1)
        .and_then(|a| a[0].as_str())
        .filter(|s| is_valid_id(s))
        .map(str::to_string);
    let primary_sha = manifest_scores[0].get("sha256").and_then(|v| v.as_str()).unwrap_or("");
    let pack_id = one_pack_id.unwrap_or_else(|| derived_pack_id(primary_sha));

    let wanted_syncs: HashSet<String> = keep_recs
        .iter()
        .filter_map(|r| r.get("sync").and_then(|v| v.as_object()))
        .flat_map(|m| m.values().filter_map(|v| v.as_str().map(str::to_string)))
        .collect();

    let mut manifest = Map::new();
    manifest.insert("format".into(), json!("mpak"));
    manifest.insert("version".into(), json!(1));
    manifest.insert("id".into(), json!(pack_id));
    manifest.insert("createdAt".into(), json!(iso_now(now_ms)));
    manifest.insert("generator".into(), json!({ "name": "MajesticTab" }));
    manifest.insert("song".into(), Value::Object(song));
    manifest.insert("scores".into(), Value::Array(manifest_scores));
    if !keep_recs.is_empty() {
        manifest.insert("recordings".into(), Value::Array(keep_recs));
    }
    if !wanted_syncs.is_empty() {
        let mut entries = Map::new();
        for p in &wanted_syncs {
            if let Some(meta) = sync_entries.get(p) {
                entries.insert(p.clone(), meta.clone());
            }
        }
        manifest.insert("entries".into(), Value::Object(entries));
    }

    let manifest_bytes = format!("{}\n", serde_json::to_string_pretty(&Value::Object(manifest)).map_err(|e| e.to_string())?).into_bytes();

    // 4. Write the .mpak to `mpak_path`
    let mpak_file = File::create(mpak_path).map_err(|e| e.to_string())?;
    let mut writer = ZipWriter::new(mpak_file).map_err(|e| e.to_string())?;
    writer.add_bytes("manifest.json", &manifest_bytes).map_err(|e| e.to_string())?;
    for (arch_path, data) in files {
        if arch_path.starts_with("sync/") && !wanted_syncs.contains(&arch_path) {
            continue;
        }
        match data {
            ArchiveData::Bytes(b) => writer.add_bytes(&arch_path, &b).map_err(|e| e.to_string())?,
            ArchiveData::StoreFile(full) => {
                let mut f = source.open(&full).map_err(|e| e.to_string())?;
                writer.add_reader(&arch_path, &mut f).map_err(|e| e.to_string())?;
            }
            ArchiveData::PackEntry { pack_rel, entry_path } => {
                let bytes = packs.get_mut(&pack_rel).unwrap().read_path(&entry_path)?;
                writer.add_bytes(&arch_path, &bytes).map_err(|e| e.to_string())?;
            }
        }
    }
    writer.finish().map_err(|e| e.to_string())?;
    Ok(())
}

/// Exports song views as `.mpak` files bundled into one Stored ZIP at `out_path`.
pub fn export_packs<F>(
    source: &dyn Source,
    views: &[Value],
    out_path: &Path,
    now_ms: Option<u64>,
    sink: &mut dyn TaskSink,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> Result<ExportSummary, String>
where
    F: FnMut(usize, usize, &str),
{
    let total = views.len();
    if total == 0 {
        return Ok(ExportSummary { exported: 0, failed: vec![], skipped: vec![], warnings: vec![], cancelled: false });
    }
    sink.begin("Exporting song packs", &format!("0 of {total}"));
    let now = now_ms.unwrap_or_else(now_ms_fallback);

    let out_file = File::create(out_path).map_err(|e| {
        let msg = format!("Could not create export file: {e}");
        sink.end(Outcome::Error, &msg);
        msg
    })?;
    let mut zip = ZipWriter::new(out_file).map_err(|e| {
        let msg = format!("Could not start ZIP: {e}");
        sink.end(Outcome::Error, &msg);
        msg
    })?;

    let tmp_mpak = out_path.with_extension("mpak.tmp");
    let mut exported = 0usize;
    let mut failed = Vec::new();
    let mut skipped = Vec::new();
    let mut warnings = Vec::new();

    for (idx, view) in views.iter().enumerate() {
        if should_cancel(cancel, sink) {
            drop(zip);
            let _ = fs::remove_file(&tmp_mpak);
            let _ = fs::remove_file(out_path);
            sink.end(Outcome::Cancelled, "Export cancelled");
            return Ok(ExportSummary { exported, failed, skipped, warnings, cancelled: true });
        }
        let path = view.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let n = idx + 1;
        let pct = ((n * 100) / total).min(100) as u8;
        sink.update(&format!("{n} of {total} songs"), pct, false);
        on_progress(n, total, path);

        if view.get("kind").and_then(|v| v.as_str()) == Some("book") {
            skipped.push(FailedItem { path: path.to_string(), reason: "a book is not a song".into() });
            continue;
        }
        match build_song_mpak(source, view, &tmp_mpak, now, &mut warnings) {
            Ok(()) => {
                let mut f = File::open(&tmp_mpak).map_err(|e| e.to_string())?;
                f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
                match zip.add_reader(&format!("{path}.mpak"), &mut f) {
                    Ok(()) => exported += 1,
                    Err(e) => failed.push(FailedItem { path: path.to_string(), reason: e.to_string() }),
                }
            }
            Err(reason) => failed.push(FailedItem { path: path.to_string(), reason }),
        }
    }
    let _ = fs::remove_file(&tmp_mpak);
    zip.finish().map_err(|e| {
        let msg = format!("Could not finish ZIP: {e}");
        sink.end(Outcome::Error, &msg);
        msg
    })?;
    sink.end(Outcome::Done, &format!("Exported {exported} {}", if exported == 1 { "song" } else { "songs" }));
    Ok(ExportSummary { exported, failed, skipped, warnings, cancelled: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derived_pack_id_matches_rfc4122_v5() {
        let sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let id = derived_pack_id(sha);
        assert!(is_uuid(&id));
        assert_eq!(&id[14..15], "5"); // version 5
    }

    #[test]
    fn iso_date_format() {
        assert_eq!(iso_now(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_now(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
    }
}
