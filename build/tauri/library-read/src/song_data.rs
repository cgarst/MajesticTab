//! What an export needs beyond what a song view holds: the files of the library, the sync points behind a view's stubs
//! (src/storage/packSyncs.js), lists of bar times (src/storage/barTimeSyncs.js), provenance (src/provenance.js) and the song's rig
//! (src/rig/rigFile.js).

use crate::fail::Fail;
use crate::hash::sha256_hex;
use crate::jsval::{is_num, truthy};
use crate::mpak::{open_mpak, read_pack_summary};
use crate::source::{Entry, Source};
use crate::zip::{check_entry_name, read_directory, read_entry, FileSource};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;

pub(crate) fn fail_str(f: Fail) -> String {
    match f {
        Fail::Message(s) | Fail::Unavailable(s) => s,
    }
}

/// The library as an export reads it. It is listed first: a picked folder on Android can open only what its listing found, and a
/// file that is in the cloud only is known from the listing and fetched when it is opened.
pub(crate) struct Library<'a> {
    source: &'a dyn Source,
    entries: Vec<Entry>,
    sizes: HashMap<String, u64>,
}

impl<'a> Library<'a> {
    /// What `views` can name: the whole library, or for one song only its folder and the books it is a slice of.
    pub fn for_views(source: &'a dyn Source, views: &[Value]) -> Result<Self, String> {
        let entries = match views {
            [view] => source.list_under(&folders_of(view))?,
            _ => source.list()?,
        };
        let sizes = entries.iter().map(|e| (e.path.clone(), e.size)).collect();
        Ok(Library { source, entries, sizes })
    }

    pub fn size(&self, path: &str) -> Option<u64> {
        self.sizes.get(path).copied()
    }

    fn fetched(&self, path: &str, open: impl Fn() -> std::io::Result<File>) -> std::io::Result<File> {
        match open() {
            Err(e) if self.sizes.contains_key(path) => match self.source.fetch(path) {
                Ok(true) => open(),
                Ok(false) => Err(e),
                Err(why) => Err(std::io::Error::other(why)),
            },
            other => other,
        }
    }

    pub fn open(&self, path: &str) -> std::io::Result<File> {
        self.fetched(path, || self.source.open(path))
    }

    pub fn open_seekable(&self, path: &str) -> std::io::Result<File> {
        self.fetched(path, || self.source.open_seekable(path))
    }

    pub fn read(&self, path: &str) -> std::io::Result<Vec<u8>> {
        let mut out = Vec::new();
        self.open(path)?.read_to_end(&mut out)?;
        Ok(out)
    }

    pub fn zip_source(&self, path: &str) -> Result<FileSource, String> {
        self.open_seekable(path).and_then(FileSource::new).map_err(|e| format!("{path}: {e}"))
    }
}

fn folders_of(view: &Value) -> Vec<String> {
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let books = view.get("scores").and_then(Value::as_array).into_iter().flatten()
        .flat_map(|s| s.get("sources").and_then(Value::as_array).into_iter().flatten())
        .filter_map(|src| text(src, "book"));
    text(view, "path").into_iter().chain(books).collect()
}

// ---- provenance

const FIELDS: &[&str] = &["method", "tool", "service", "note"];

fn holds_address(s: &str) -> bool {
    s.match_indices("://").any(|(at, _)| s[..at].chars().rev().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')).any(|c| c.is_ascii_alphabetic()))
}

fn utf16_prefix(s: &str, max: usize) -> String {
    let mut used = 0;
    s.chars().take_while(|c| { used += c.len_utf16(); used <= max }).collect()
}

/// `cleanProvenance`: only the spec's fields (MusicPackSpec 6.5), with no address in any of them. None when nothing is left.
pub(crate) fn clean_provenance(raw: Option<&Value>) -> Option<Value> {
    let raw = raw?.as_object()?;
    let mut out = Map::new();
    for k in FIELDS {
        let Some(v) = raw.get(*k).and_then(Value::as_str) else { continue };
        if !v.trim().is_empty() && !holds_address(v) {
            out.insert((*k).into(), json!(utf16_prefix(v.trim(), 200)));
        }
    }
    if let Some(date) = raw.get("date").and_then(Value::as_str) {
        let b = date.as_bytes();
        if b.len() >= 10 && b[..10].iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() }) {
            out.insert("date".into(), json!(utf16_prefix(date, 25)));
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

// ---- sync points

/// The packs of one song whose sync points have been asked for.
#[derive(Default)]
pub(crate) struct PackSyncs(HashMap<String, Option<Value>>);

impl PackSyncs {
    /// The sync data of a view's sync entry. A stub (`{ stub: 1, anchorType, count, hash }`) is read back from the pack it came
    /// from; one whose pack cannot be read stays a stub, which fails the check of the sync file.
    pub fn resolve(&mut self, lib: &Library, view_path: &str, entry: &Value) -> Value {
        let data = entry.get("data").cloned().unwrap_or(Value::Null);
        if data.get("stub").and_then(Value::as_i64) != Some(1) {
            return data;
        }
        let score = entry.get("score").and_then(Value::as_str);
        for origin in entry.get("origins").and_then(Value::as_array).into_iter().flatten() {
            if origin.get("kind").and_then(Value::as_str) != Some("pack") {
                continue;
            }
            let Some(rel) = origin.get("pack").and_then(Value::as_str) else { continue };
            let summary = self.0.entry(rel.to_string()).or_insert_with(|| {
                lib.zip_source(&format!("{view_path}/{rel}")).ok().and_then(|s| read_pack_summary(s).ok())
            });
            let Some(summary) = summary else { continue };
            let list = |v: &Value, k: &str| v.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
            let scores = list(summary, "scores");
            let sha_of = |id: &str| {
                scores.iter().flat_map(|s| std::iter::once(s.clone()).chain(list(s, "alternates"))).find(|s| s.get("id").and_then(Value::as_str) == Some(id))
                    .and_then(|s| s.get("sha256").and_then(Value::as_str).map(str::to_string))
            };
            for rec in list(summary, "recordings").iter().filter(|r| r.get("id") == origin.get("recording")) {
                for (id, doc) in rec.get("sync").and_then(Value::as_object).into_iter().flatten() {
                    let count = doc.get("points").and_then(Value::as_array).map(|a| a.len() as u64);
                    if sha_of(id).as_deref() == score && doc.get("anchorType") == data.get("anchorType") && count == data.get("count").and_then(Value::as_u64) {
                        return doc.clone();
                    }
                }
            }
        }
        data
    }
}

// ---- lists of bar times (SPEC section 9.1)

/// One bar of a score as it is played, repeats expanded. Only alphaTab can list these, so the page sends them.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayedBar {
    pub bar_index: u64,
    #[serde(default)]
    pub occurrence: Option<u64>,
}

/// score sha256 -> its played bars
pub type PlayedBars = HashMap<String, Vec<PlayedBar>>;

pub(crate) fn is_bar_times(data: &Value) -> bool {
    data.get("anchorType").and_then(Value::as_str) == Some("bar") && is_num(data.get("points").and_then(|p| p.get(0)))
}

/// `placeBarTimeSync`: the list of bar times on the played bars, or None when it does not fit them.
pub(crate) fn place_bar_times(data: &Value, format: &str, played: &[PlayedBar]) -> Option<Value> {
    let gp = matches!(format, "gp3" | "gp4" | "gp5" | "gp" | "gpx");
    if !gp && played.iter().any(|b| b.occurrence.unwrap_or(0) > 0) {
        return None;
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
            let ms = t.as_f64().map(|t| (t * 1000.0 + 0.5).floor() + offset);
            if ms.is_some_and(|ms| ms < 0.0) {
                return None;
            }
            Some(json!({ "timeMs": ms.map(|ms| ms as i64), "bar": bar.bar_index, "occurrence": bar.occurrence.unwrap_or(0), "pos": 0 }))
        })
        .collect();
    let mut out = data.as_object()?.clone();
    out.shift_remove("offsetMs");
    out.insert("points".into(), Value::Array(points));
    Some(Value::Object(out))
}

// ---- the song's rig (MusicPackSpec section 15)

const SONG_RIG_FILE: &str = "rig.mrig";
const TONES: &str = "x-majestictab-tones";
const MAX_JSON: u64 = 1 << 20;
const MAX_CAPTURE: u64 = 32 << 20;

pub(crate) struct RigBundle {
    rigs: Vec<Value>,
    captures: Vec<(String, Vec<u8>)>,
    tones: Vec<Value>,
}

fn rigs_of(list: Option<&Value>) -> Vec<Value> {
    list.and_then(Value::as_array).into_iter().flatten().filter(|r| r.get("tones").and_then(Value::as_array).is_some_and(|t| !t.is_empty())).cloned().collect()
}

/// The captures the rigs name. One that is not there, or is not the file its tone was made with, is left out.
fn captures_of(rigs: &[Value], mut read: impl FnMut(&str) -> Result<Option<Vec<u8>>, String>) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut captures: Vec<(String, Vec<u8>)> = Vec::new();
    for amp in rigs.iter().flat_map(|r| r.get("tones").and_then(Value::as_array).into_iter().flatten()).filter_map(|t| t.get("amp")) {
        let Some(path) = amp.get("path").and_then(Value::as_str) else { continue };
        if !path.starts_with("rig/") || check_entry_name(path).is_err() || captures.iter().any(|(p, _)| p == path) {
            continue;
        }
        let Some(bytes) = read(path)? else { continue };
        let want = amp.get("sha256").filter(|v| truthy(v));
        if want.is_none_or(|w| w.as_str() == sha256_hex(&bytes[..]).ok().as_deref()) {
            captures.push((path.to_string(), bytes));
        }
    }
    Ok(captures)
}

fn read_rig_file(mut source: FileSource) -> Result<RigBundle, String> {
    let entries = read_directory(&mut source).map_err(fail_str)?;
    let json = entries.iter().find(|e| e.name == "rig.json").ok_or("not a rig file")?;
    let bytes = read_entry(&mut source, json, MAX_JSON).map_err(fail_str)?;
    let doc: Value = serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf][..]).unwrap_or(&bytes)).map_err(|e| e.to_string())?;
    if doc.get("format").and_then(Value::as_str) != Some("mrig") {
        return Err("not a rig file".into());
    }
    if doc.get("version").and_then(Value::as_f64) != Some(1.0) {
        return Err("this rig file needs a newer version of the app".into());
    }
    let rigs = rigs_of(doc.get("rigs"));
    let captures = captures_of(&rigs, |path| match entries.iter().find(|e| e.name == path) {
        Some(e) => read_entry(&mut source, e, MAX_CAPTURE).map(Some).map_err(fail_str),
        None => Ok(None),
    })?;
    let tones = doc.get(TONES).and_then(Value::as_array).cloned().unwrap_or_default();
    Ok(RigBundle { rigs, captures, tones })
}

/// `readSongRig`: the song's own `rig.mrig` when there is one, else what a pack in its folder carries.
pub(crate) fn read_song_rig(lib: &Library, view_path: &str) -> Result<Option<RigBundle>, String> {
    let own = format!("{view_path}/{SONG_RIG_FILE}");
    if lib.size(&own).is_some() {
        return read_rig_file(lib.zip_source(&own)?).map(Some);
    }
    let prefix = format!("{view_path}/");
    for e in lib.entries.iter().filter(|e| e.path.starts_with(&prefix) && e.path.to_lowercase().ends_with(".mpak")) {
        let mut opened = open_mpak(lib.zip_source(&e.path)?).map_err(fail_str)?;
        let rigs = rigs_of(opened.manifest.get("rigs"));
        let tones: Vec<Value> = opened.manifest.get("scores").and_then(Value::as_array).into_iter().flatten()
            .filter(|s| s.get("toneChanges").is_some_and(Value::is_array))
            .map(|s| json!({ "scoreSha256": s.get("sha256"), "changes": s["toneChanges"] }))
            .collect();
        if rigs.is_empty() && tones.is_empty() {
            continue;
        }
        let captures = captures_of(&rigs, |path| {
            if !opened.has(path) {
                return Ok(None);
            }
            opened.file(path, MAX_CAPTURE).map(Some).map_err(fail_str)
        })?;
        return Ok(Some(RigBundle { rigs, captures, tones }));
    }
    Ok(None)
}

/// `addToPack`: `manifest.rigs`, the captures (returned, to be archived), and tone changes on the scores they belong to.
pub(crate) fn add_to_pack(manifest: &mut Map<String, Value>, bundle: RigBundle) -> Vec<(String, Vec<u8>)> {
    let RigBundle { rigs, captures, tones } = bundle;
    for score in manifest.get_mut("scores").and_then(Value::as_array_mut).into_iter().flatten() {
        let Some(own) = tones.iter().find(|t| t.get("scoreSha256") == score.get("sha256")) else { continue };
        if let Some(changes) = own.get("changes").filter(|c| c.as_array().is_some_and(|a| !a.is_empty())) {
            score["toneChanges"] = changes.clone();
        }
    }
    if rigs.is_empty() {
        return Vec::new();
    }
    manifest.insert("rigs".into(), Value::Array(rigs));
    captures
}
