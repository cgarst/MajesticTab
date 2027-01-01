//! Reading a .mpak (MusicPackSpec SPEC.md): opening one, the summary the library merge works from, and the rules of what its files mean
//! (which sync and beat file a recording has, a list of bar times on the played bars, the id of a pack that has none). Used natively and,
//! built as WebAssembly, by the page (wasm.rs). It reads the manifest, every score (to check its hash) and the sync and beat files, never
//! audio, and never writes. The warnings and errors are shown to people.
//!
//! A sync file that is a list of bar times (SPEC 9.1) is passed through as-is and placed on the score's played bars lazily when opened or exported.

use crate::check::{validate_beats, validate_manifest, validate_sync};
use crate::fail::{msg, Fail, R};
use crate::hash::sha256_hex;
use crate::jsval::*;
use crate::zip::*;
use serde_json::{json, Value};

/// A score of an opened pack, in `scores` order, primary first and then each one's alternates.
pub struct ScoreRead {
    pub id: String,
    /// The file's bytes, when they were asked to be kept and it is inside the archive
    pub bytes: Option<Vec<u8>>,
    pub external_path: Option<String>,
    pub sha256: Option<String>,
    /// How many warnings there were once this score was checked: where the warning of a score stored outside the archive belongs
    pub warnings_at: usize,
}

/// What opening read, for a caller that wants it (the page).
#[derive(Default)]
pub struct Kept {
    pub manifest_bytes: Vec<u8>,
    pub scores: Vec<ScoreRead>,
    /// (score id, recording id, the sync file), of the sync files that passed their checks
    pub syncs: Vec<(String, String, Vec<u8>)>,
    /// (recording id, the beat file)
    pub beats: Vec<(String, Vec<u8>)>,
}

pub struct Opened<S: ByteSource> {
    source: S,
    pub entries: Vec<ZipEntry>,
    limits: Limits,
    pub manifest: Value,
    pub warnings: Vec<String>,
    pub kept: Kept,
}

impl<S: ByteSource> Opened<S> {
    /// One entry read whole (`opened.file(path)`): a missing entry is an error.
    pub fn file(&mut self, path: &str, max_size: u64) -> R<Vec<u8>> {
        let Some(e) = self.entries.iter().find(|e| e.name == path).cloned() else { return msg(format!("missing entry {path}")) };
        read_entry_with(&mut self.source, &e, max_size, &self.limits)
    }
    pub(crate) fn has(&self, path: &str) -> bool {
        self.entries.iter().any(|e| e.name == path)
    }
    /// The scores, sync and beat files are read next: a source that is far away is asked for them together.
    fn prefetch_files(&mut self, scores: bool) {
        let mut wanted: Vec<(&str, u64)> = Vec::new();
        let empty = Obj::new();
        let m = self.manifest.as_object().unwrap_or(&empty);
        let scores = if scores { arr(m, "scores") } else { &[] };
        for t in scores.iter().filter_map(Value::as_object).flat_map(|x| std::iter::once(x).chain(arr(x, "alternates").iter().filter_map(Value::as_object))) {
            wanted.extend(s(t, "path").map(|p| (p, u64::MAX)));
        }
        for r in arr(m, "recordings").iter().filter_map(Value::as_object) {
            let syncs = r.get("sync").and_then(Value::as_object).into_iter().flat_map(|o| o.values());
            wanted.extend(syncs.chain(r.get("beats")).filter_map(Value::as_str).map(|p| (p, self.limits.max_sync)));
        }
        let ranges: Vec<(u64, u64)> = wanted
            .iter()
            .filter_map(|(p, max)| self.entries.iter().find(|e| e.name == *p && e.usize <= *max))
            .map(|e| (e.data_start, e.data_start + e.csize))
            .collect();
        self.source.prefetch(&ranges);
    }
}

fn sha_of(bytes: &[u8]) -> String {
    sha256_hex(bytes).unwrap()
}

/// The text of a JSON file: UTF-8 (a byte order mark is dropped). `None` when it is not valid UTF-8.
fn utf8_text(bytes: &[u8]) -> Option<&str> {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf][..]).unwrap_or(bytes);
    std::str::from_utf8(bytes).ok()
}

/// `text` with every `\uXXXX` escape of half a surrogate pair made U+FFFD. A program that cuts a title in the middle of an emoji writes
/// one, `JSON.parse` takes it, and serde_json does not.
fn without_lone_surrogates(text: &str) -> String {
    let b = text.as_bytes();
    let unit = |at: usize| -> Option<u16> {
        if b.get(at) != Some(&b'\\') || b.get(at + 1) != Some(&b'u') {
            return None;
        }
        u16::from_str_radix(text.get(at + 2..at + 6)?, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let (mut copied, mut i) = (0, 0);
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        match unit(i) {
            Some(0xd800..=0xdbff) if matches!(unit(i + 6), Some(0xdc00..=0xdfff)) => i += 12,
            Some(0xd800..=0xdfff) => {
                out.push_str(&text[copied..i]);
                out.push_str("\\ufffd");
                i += 6;
                copied = i;
            }
            _ => i += 2,
        }
    }
    out.push_str(&text[copied..]);
    out
}

/// `JSON.parse`, as far as serde_json goes with it
pub fn parse_json(text: &str) -> serde_json::Result<Value> {
    serde_json::from_str(text).or_else(|e| serde_json::from_str(&without_lone_surrogates(text)).map_err(|_| e))
}

/// A sync or beat file, or what is wrong with its text
fn parse_json_file(bytes: &[u8]) -> Result<Value, String> {
    let text = utf8_text(bytes).ok_or("not valid UTF-8")?;
    parse_json(text).map_err(|e| format!("not valid JSON: {e}"))
}

fn s<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}
fn arr<'a>(o: &'a Obj, k: &str) -> &'a [Value] {
    o.get(k).and_then(Value::as_array).map_or(&[], |a| a.as_slice())
}

pub fn open_mpak<S: ByteSource>(source: S) -> R<Opened<S>> {
    open_mpak_with(source, &LIMITS, false, true)
}

/// `keep` holds on to the scores' bytes and the sync and beat files (`kept`). Without `read_scores` the scores inside the archive are
/// only looked up, not read: their hashes are then for the caller to check when it reads one.
pub fn open_mpak_with<S: ByteSource>(mut source: S, limits: &Limits, keep: bool, read_scores: bool) -> R<Opened<S>> {
    let entries = read_directory_with(&mut source, limits)?;
    let Some(me) = entries.iter().find(|e| e.name == "manifest.json").cloned() else { return msg("missing manifest.json") };
    let mbytes = read_entry_with(&mut source, &me, limits.max_manifest, limits)?;
    if mbytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return msg("manifest has a byte order mark");
    }
    let manifest: Value = {
        let Ok(text) = std::str::from_utf8(&mbytes) else { return msg("manifest is not valid UTF-8") };
        match parse_json(text) {
            Ok(v) => v,
            Err(e) => return msg(format!("manifest is not valid JSON: {e}")),
        }
    };
    if let Some(v) = manifest.get("version").and_then(|v| v.as_f64()) {
        if v > 1.0 {
            return msg(format!("unsupported version {}", number_to_string(v)));
        }
    }
    let errs = validate_manifest(&manifest);
    if !errs.is_empty() {
        return msg(format!("invalid manifest:\n  {}", errs.join("\n  ")));
    }
    let mut opened = Opened { source, entries, limits: *limits, manifest: manifest.clone(), warnings: Vec::new(), kept: Kept::default() };
    if keep {
        opened.kept.manifest_bytes = mbytes;
    }
    opened.prefetch_files(read_scores);
    let m = manifest.as_object().unwrap();
    let scores = arr(m, "scores");
    let mut warnings: Vec<String> = Vec::new();

    // every score, primary first, then each one's alternates
    for t in scores.iter().filter_map(Value::as_object).flat_map(|x| std::iter::once(x).chain(arr(x, "alternates").iter().filter_map(Value::as_object))) {
        let mut read = ScoreRead { id: s(t, "id").unwrap_or("").to_string(), bytes: None, external_path: None, sha256: s(t, "sha256").map(str::to_string), warnings_at: 0 };
        if let Some(path) = s(t, "path").filter(|p| !p.is_empty()) {
            let Some(length) = opened.entries.iter().find(|e| e.name == path).map(|e| e.usize) else { return msg(format!("missing entry {path}")) };
            if read_scores {
                let bytes = opened.file(path, u64::MAX)?;
                if Some(sha_of(&bytes).as_str()) != s(t, "sha256") {
                    warnings.push(format!("score sha256 mismatch: {path}"));
                }
                if keep {
                    read.bytes = Some(bytes);
                }
            }
            if let Some(size) = t.get("size") {
                if as_f64(Some(size)) != Some(length as f64) {
                    warnings.push(format!("score size mismatch: {path}"));
                }
            }
        } else if let Some(ext) = s(t, "externalPath") {
            check_entry_name(ext)?;
            read.external_path = Some(ext.to_string());
        }
        if keep {
            read.warnings_at = warnings.len();
            opened.kept.scores.push(read);
        }
    }
    let primary = scores.first().and_then(Value::as_object).unwrap();
    let score_of = |id: &str| scores.iter().filter_map(Value::as_object).find(|t| s(t, "id") == Some(id));
    let entries_info = m.get("entries").and_then(Value::as_object);
    let mut checked: std::collections::HashSet<String> = std::collections::HashSet::new();
    // a sync or beat file listed in `entries` is checked against its size and hash; a mismatch is a warning
    let mut check_entry = |path: &str, bytes: &[u8], warnings: &mut Vec<String>| -> R<()> {
        let Some(map) = entries_info else { return Ok(()) };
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
                let (sf, sb) = match opened.file(sp, limits.max_sync) {
                    Ok(sb) => {
                        check_entry(sp, &sb, &mut warnings)?;
                        match parse_json_file(&sb) {
                            Ok(sf) => (sf, sb),
                            Err(e) => {
                                warnings.push(format!("{sp}: {e}"));
                                continue;
                            }
                        }
                    }
                    Err(Fail::Message(e)) => {
                        warnings.push(format!("{sp}: {e}"));
                        continue;
                    }
                    Err(f) => return Err(f),
                };
                let format = t.and_then(|t| s(t, "format"));
                let se = validate_sync(&sf, format);
                if !se.is_empty() {
                    warnings.push(format!("{sp}: {}", se.join("; ")));
                    continue;
                }
                if s(sf.as_object().unwrap(), "recording") != Some(rid) {
                    warnings.push(format!("{sp}: recording id mismatch"));
                    continue;
                }
                if s(sf.as_object().unwrap(), "score") != Some(sid.as_str()) {
                    warnings.push(format!("{sp}: score id mismatch"));
                    continue;
                }
                if keep {
                    opened.kept.syncs.push((sid.clone(), rid.to_string(), sb));
                }
            }
        }
        if let Some(beats) = r.get("beats") {
            let path = beats.as_str().unwrap_or("");
            if !opened.has(path) {
                warnings.push(format!("{rid}: missing beat file {path}"));
            } else {
                match opened.file(path, limits.max_sync) {
                    Ok(bb) => {
                        check_entry(path, &bb, &mut warnings)?;
                        match parse_json_file(&bb) {
                            Ok(bf) => {
                                let be = validate_beats(&bf);
                                if !be.is_empty() {
                                    warnings.push(format!("{path}: {}", be.join("; ")));
                                } else if s(bf.as_object().unwrap(), "recording") != Some(rid) {
                                    warnings.push(format!("{path}: recording id mismatch"));
                                } else if keep {
                                    opened.kept.beats.push((rid.to_string(), bb));
                                }
                            }
                            Err(e) => warnings.push(format!("{path}: {e}")),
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
pub(crate) fn flatten_stem_layer(recordings: &[Value]) -> Vec<Value> {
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

/// The summary of a pack as the merge reads it: scores and recordings with their sync files, plus the warnings.
pub fn read_pack_summary<S: ByteSource>(source: S) -> R<Value> {
    read_pack_summary_with(source, true)
}

/// The same; without `read_scores` the score files are only looked up (see `open_mpak_with`).
pub fn read_pack_summary_with<S: ByteSource>(source: S, read_scores: bool) -> R<Value> {
    let mut opened = open_mpak_with(source, &LIMITS, false, read_scores)?;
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
                    Ok(bytes) => match parse_json_file(&bytes) {
                        Ok(doc) if doc.is_object() || doc.is_array() => {
                            sync.insert(score_id.clone(), doc);
                        }
                        Ok(_) => {}
                        Err(e) => warnings.push(format!("{sync_path}: {e}")),
                    },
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

// ---- what the files mean

fn ms(v: f64) -> Value {
    // a whole number is written without a fraction, as the page writes it
    if v.fract() == 0.0 && v.abs() < 9e15 {
        json!(v as i64)
    } else {
        json!(v)
    }
}

/// Whether a sync file is a list of bar times: its points are bare numbers, the start of each played bar in seconds (SPEC section 9.1).
pub fn is_bar_times(data: &Value) -> bool {
    data.get("anchorType").and_then(Value::as_str) == Some("bar") && is_num(data.get("points").and_then(|p| p.get(0)))
}

/// Puts a list of bar times (SPEC section 9.1) on the played bars of the score it is for, `[{ barIndex, occurrence }]` with repeats
/// expanded: the n-th time is the start of the n-th played bar. `None` when the list has more times than the score has played bars (or
/// there are none), because it was made for another layout. A file that already has object points is returned as it is. The `offsetMs`
/// that `resolve_sync` left on the file is applied here, and times below 0 are dropped afterwards.
pub fn place_times(data: &Value, played: &[(u64, u64)]) -> Option<Value> {
    if !is_bar_times(data) {
        return Some(data.clone());
    }
    let times = data.get("points")?.as_array()?;
    if played.is_empty() || times.len() > played.len() {
        return None;
    }
    let offset = data.get("offsetMs").and_then(Value::as_f64).unwrap_or(0.0);
    let points: Vec<Value> = times
        .iter()
        .zip(played)
        .filter_map(|(t, bar)| {
            // a time that is not a number is kept as null, for the check of the sync file to refuse
            let at = t.as_f64().map(|t| (t * 1000.0 + 0.5).floor() + offset);
            if at.is_some_and(|at| at < 0.0) {
                return None;
            }
            Some(json!({ "timeMs": at.map(|at| at as i64), "bar": bar.0, "occurrence": bar.1, "pos": 0 }))
        })
        .collect();
    let mut out = data.as_object()?.clone();
    out.shift_remove("offsetMs");
    out.insert("points".into(), Value::Array(points));
    Some(Value::Object(out))
}

/// The recording `id`, or the one whose stems have it (a stem uses the recording that holds it)
fn recording_of<'a>(recordings: &'a [Value], id: &str) -> Option<&'a Obj> {
    let objects = || recordings.iter().filter_map(Value::as_object);
    objects().find(|r| s(r, "id") == Some(id)).or_else(|| objects().find(|r| arr(r, "stems").iter().any(|st| st.get("id").and_then(Value::as_str) == Some(id))))
}

/// Follows `syncFrom` (and `stemOf`, of packs from before the stem layer) from the recording `id` to the first one that has the wanted
/// file, adding up the offsets on the way.
fn resolve<'a>(recordings: &[Value], id: &str, own: impl Fn(&str) -> Option<&'a Value>) -> Option<(&'a Value, f64)> {
    let mut cur = recording_of(recordings, id);
    let mut offset = 0.0;
    for _ in 0..=recordings.len() {
        let rec = cur?;
        if let Some(found) = s(rec, "id").and_then(&own) {
            return Some((found, offset));
        }
        let from = s(rec, "syncFrom").filter(|f| !f.is_empty());
        if from.is_some() {
            offset += rec.get("syncOffsetMs").and_then(Value::as_f64).unwrap_or(0.0);
        }
        let next = from.or_else(|| s(rec, "stemOf"))?;
        cur = recordings.iter().filter_map(Value::as_object).find(|r| s(r, "id") == Some(next));
    }
    None
}

fn moved(list: &[Value], offset: f64) -> Value {
    let out = list.iter().filter_map(|x| {
        let at = x.get("timeMs").and_then(Value::as_f64)? + offset;
        let mut x = x.as_object()?.clone();
        x.insert("timeMs".into(), ms(at));
        (at >= 0.0).then_some(Value::Object(x))
    });
    Value::Array(out.collect())
}

/// The sync points of a recording for one score, on the recording's own timeline (SPEC section 9): its own file, else `syncFrom` (plus
/// `syncOffsetMs`), else nothing. `own` is the score's checked sync files by recording id.
pub fn resolve_sync(recordings: &[Value], own: &Obj, id: &str) -> Option<Value> {
    let (found, offset) = resolve(recordings, id, |rec| own.get(rec))?;
    let mut out = found.as_object()?.clone();
    out.insert("recording".into(), json!(id));
    // A list of bar times names no bars yet: the offset is kept beside it and applied by `place_times`, because dropping a time below 0
    // here would move every later number to another bar.
    if is_bar_times(found) {
        out.insert("offsetMs".into(), ms(offset));
    } else {
        out.insert("points".into(), moved(found.get("points")?.as_array()?, offset));
    }
    Some(Value::Object(out))
}

/// The beat file of a recording (SPEC section 7): its own, else `syncFrom` (plus `syncOffsetMs`). `own` is the checked beat files by
/// recording id.
pub fn resolve_beats(recordings: &[Value], own: &Obj, id: &str) -> Option<Value> {
    let (found, offset) = resolve(recordings, id, |rec| own.get(rec))?;
    let mut out = found.as_object()?.clone();
    out.insert("recording".into(), json!(id));
    out.insert("beats".into(), moved(found.get("beats")?.as_array()?, offset));
    if let Some(sections) = found.get("sections").and_then(Value::as_array) {
        out.insert("sections".into(), moved(sections, offset));
    }
    Some(Value::Object(out))
}

/// The namespace of the derived pack id (SPEC section 4, "Pack identity").
const PACK_ID_NAMESPACE: [u8; 16] = [0x03, 0x92, 0x49, 0x35, 0x95, 0x20, 0x4f, 0x8c, 0x91, 0xcd, 0xeb, 0xd5, 0xf6, 0xcf, 0x57, 0xc5];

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

/// The `id` a tool gives a pack that has none: the UUID version 5 (RFC 4122) of the primary score's `sha256` (64 lowercase hex characters,
/// as UTF-8) in PACK_ID_NAMESPACE. Two tools that do this for the same file choose the same id.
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
