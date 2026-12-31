//! The song as a runtime merge: one song view built from the .mpak parts of a folder, its loose scores, the loose audio song.json names, and
//! song.json with its sync/ files. Nobody writes the merge: nothing here writes to the library, and nothing is written into an exported .mpak.
//! The page receives the views finished (src/libraryReadNative.js) and caches them per folder: **raise NATIVE_VIEW_FORMAT there in the same
//! change that alters what a view holds**, or saved views of the old rules are shown until their folder changes.
//!
//! Merge rules (MusicPackSpec 6.2 and the song-folder plan):
//!  - the same score sha256 is one score (a pack's and a loose copy are two sources of it);
//!  - the same recording source (a YouTube videoId, an audio sha256) is one recording, stored once, with every sync file it had;
//!  - two sync files for the same recording and score that disagree keep BOTH: the second becomes an extra recording on the same
//!    sources (`alternateSyncOf`). No "newest wins". Identical points are one sync with both origins listed;
//!  - packs with different ids in one folder are one song;
//!  - a tab folder (a subfolder with one score, see reconcile.rs) holds one tab of the song: its score is a score like any other (the same
//!    sha256 as a loose file or a pack score is one score, with one more source), and its `sync/*.json` files are that score's mappings, read
//!    without song.json naming them. A mapping file that records a score sha256 (`scoreSha256`, or a 64-hex `score`) which is no longer the
//!    score's: the score gets `mappingStale: true`, the mapping is still used, never dropped and never rewritten. `tabs` in song.json may be
//!    keyed by sha256 or by the tab folder's name; both are applied (the folder name last);
//!  - a stem group (a folder with stems.json) is one recording with role `stem`: id `sg-<folder name>` (see `stem_group_id`), `sources` the
//!    group's stem files (paths relative to the song folder), `stems` the same files in the spec's stem shape, `stemGroup` { dir, mix, stems },
//!    `origins` [{ kind: 'stems-folder', dir, file }]. It is never merged with another recording (it has no source in common with one by
//!    construction). stems.json is app-side: nothing puts it in an exported pack. song.json records only the pick (`selected`). A stems.json
//!    that cannot be read gives no recording (a problem, and its files are not listed as stray); a listed file that is gone is `missing`; an
//!    audio file in the folder that stems.json does not list is unmapped audio (rel path `<folder>/<file>`);
//!  - song.json's removed list hides what a pack provides (packs are read-only); ignored hides files from the unmapped list.
//!
//! Choices where the plan left a decision open (the option that changes less behaviour was taken):
//!  - A book folder is merged like a song from its non-PDF files (kind 'book'); its PDFs are `pdfs` of the view, never tabs of the book.
//!    book.json holds no song fields, so a book's recordings and sync files need song.json, which a book folder may not have (flagged).
//!  - A text tab (.txt, .abc, .atex) is a score by extension (decided 2026-11-24).
//!  - Sync files song.json does not name are listed (`unnamedSync`) and not used: upkeep decides, nothing is adopted silently.
//!  - A re-saved score (new hash) leaves its sync file and tab entry pointing at a hash no score has: they are listed under `orphaned`,
//!    never carried over by guess.
//!  - A bar-anchored sync of the default tab's score is read through to the song's other scores by the page (`syncFor`, src/storage/songView.js).
//!  - The label of a second, disagreeing sync is not worded here: the view says `alternateSyncOf`; the interface chooses the words.
//!  - A recording id with a colon (the plan's "yt:abc123") is kept exactly as given, and reported by the song.json parse as not spec-safe.

use crate::jsval::*;
use crate::mpak::flatten_stem_layer;
use crate::names::{cmp16, cyrb53, is_js_space};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const SYNC_ANCHORS: [&str; 4] = ["bar", "tick", "pdf", "text"];

// ---- JavaScript's value rules ----------------------------------------------------------------------------------------------

/// A property of an object; None for a missing one (`undefined`) and for anything that is not an object.
fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|o| o.get(key))
}
/// The property when it is not `null` or `undefined` (the left side of `??`).
fn set<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    get(v, key).filter(|x| !x.is_null())
}
/// The property when it is truthy.
fn yes<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    get(v, key).filter(|x| truthy(x))
}
fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    get(v, key).and_then(Value::as_str)
}
fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    get(v, key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}
fn entries<'a>(v: Option<&'a Value>) -> Vec<(&'a String, &'a Value)> {
    v.and_then(Value::as_object).map_or(Vec::new(), js_entries)
}
fn or_null(v: Option<&Value>) -> Value {
    v.cloned().unwrap_or(Value::Null)
}
/// `a === b`, where None is `undefined`. Two objects or arrays read from different places are never the same.
fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(x @ (Value::Null | Value::Bool(_) | Value::String(_))), Some(y)) => x == y,
        _ => false,
    }
}
/// Builds an object, leaving out what is `undefined`.
fn object<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    Value::Object(fields.into_iter().filter_map(|(k, v)| Some((k.to_string(), v?))).collect())
}
fn problem<const N: usize>(code: &str, fields: [(&str, Option<Value>); N]) -> Value {
    let mut o = Obj::new();
    o.insert("code".into(), json!(code));
    o.extend(fields.into_iter().filter_map(|(k, v)| Some((k.to_string(), v?))));
    Value::Object(o)
}

/// The base name of a path.
fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}
fn file_ext(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => name[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}
fn score_format(ext: &str) -> String {
    match ext {
        "atex" => "alphatex".into(),
        "mid" => "midi".into(),
        _ => ext.into(),
    }
}
/// A loose text tab: a .txt score at the song folder's top level (src/storage/songView.js `isTextTabRel`). It is edited in place, so it is
/// known by its name (`file:<name>`), not its sha256.
fn is_text_tab_rel(rel: &str) -> bool {
    !rel.contains('/') && rel.to_ascii_lowercase().ends_with(".txt")
}
fn without_ext(name: &str, ext: &str) -> String {
    let n = name.len().checked_sub(ext.len()).filter(|&n| name.is_char_boundary(n) && name[n..].eq_ignore_ascii_case(ext));
    name[..n.unwrap_or(name.len())].to_string()
}

/// The recording id of a stem group folder: `sg-<folder name>`, with characters a spec recording id does not allow turned into `-` and a
/// short hash of the name added then. src/storage/songView.js `stemGroupId` is the same rule, for the page's writes.
pub fn stem_group_id(dir: &str) -> String {
    let mut slug = String::new();
    for c in dir.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            slug.push(c);
        } else {
            for _ in 0..c.len_utf16() {
                slug.push('-');
            }
        }
    }
    slug.truncate(40);
    if slug == dir {
        return format!("sg-{slug}");
    }
    let mut h: u32 = 2_166_136_261;
    for c in dir.chars() {
        let mut units = [0u16; 2];
        h = (h ^ u32::from(c.encode_utf16(&mut units)[0])).wrapping_mul(16_777_619);
    }
    format!("sg-{slug}-{h:08x}")
}

// ---- sync maps: the same hash as src/storage/packSyncs.js, whose stubs in song.json the player and the export match later ---------

/// JSON with sorted keys, as `stableStringify` (src/storage/songJson.js) writes it.
fn stable(v: &Value, out: &mut String) {
    match v {
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                stable(x, out);
            }
            out.push(']');
        }
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by(|a, b| cmp16(a, b));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::from(k.as_str()).to_string());
                out.push(':');
                stable(&o[k], out);
            }
            out.push('}');
        }
        Value::Number(n) => out.push_str(&number_to_string(n.as_f64().unwrap_or(0.0))),
        other => out.push_str(&other.to_string()),
    }
}

/// A pack's map as song.json's index holds it: the points are still in the pack.
fn is_sync_stub(data: &Value) -> bool {
    num_eq(get(data, "stub"), 1.0)
}

/// `syncKey`: what makes two sync maps the same one, for full data and for a stub alike.
fn sync_key(data: &Value) -> Option<Value> {
    if is_sync_stub(data) {
        return get(data, "hash").cloned();
    }
    let mut s = String::from("{\"anchorType\":");
    stable(&or_null(get(data, "anchorType")), &mut s);
    s.push_str(",\"points\":");
    stable(&or_null(get(data, "points")), &mut s);
    s.push('}');
    Some(Value::String(cyrb53(&s)))
}

/// A pack's sync map: its shape, or a stub's, as a short reason, or None when it is fine.
fn check_pack_sync(data: &Value) -> Option<&'static str> {
    if data.is_object() && is_sync_stub(data) {
        return if text(data, "anchorType").is_some_and(|a| SYNC_ANCHORS.contains(&a)) { None } else { Some("unknown anchorType") };
    }
    crate::docs::check_sync_data(data)
}

// ---- the parts of a view ----------------------------------------------------------------------------------------------------

struct Score {
    key: String,
    sources: Vec<Value>,
    alternates: Vec<Value>,
    /// Every other field of the score
    fields: Obj,
}

impl Score {
    fn sha256(&self) -> Option<&Value> {
        self.fields.get("sha256").filter(|v| truthy(v))
    }
    fn format(&self) -> Option<&str> {
        self.fields.get("format").and_then(Value::as_str)
    }
    fn loose(&self) -> bool {
        self.sources.iter().any(|x| text(x, "kind") == Some("loose"))
    }
    fn only_loose(&self) -> bool {
        self.sources.iter().all(|x| text(x, "kind") == Some("loose"))
    }
    fn first_path(&self) -> &str {
        self.sources.first().and_then(|s| text(s, "path")).unwrap_or("")
    }
    fn into_value(self) -> Value {
        let mut o = self.fields;
        o.insert("sources".into(), Value::Array(self.sources));
        o.insert("alternates".into(), Value::Array(self.alternates));
        Value::Object(o)
    }
}

/// The scores by their key, in the order they were added.
#[derive(Default)]
struct Scores(Vec<Score>);

impl Scores {
    fn index(&self, key: &str) -> Option<usize> {
        self.0.iter().position(|s| s.key == key)
    }
    fn has(&self, key: &str) -> bool {
        self.index(key).is_some()
    }
    fn add(&mut self, key: String, sha256: Option<&Value>, format: Option<&Value>, label: Option<&Value>, source: Value) -> &mut Score {
        let i = match self.index(&key) {
            Some(i) => i,
            None => {
                let mut fields = Obj::new();
                fields.insert("sha256".into(), or_null(sha256.filter(|v| !v.is_null())));
                if let Some(f) = format {
                    fields.insert("format".into(), f.clone());
                }
                if let Some(l) = label {
                    fields.insert("label".into(), l.clone());
                }
                self.0.push(Score { key, sources: Vec::new(), alternates: Vec::new(), fields });
                self.0.len() - 1
            }
        };
        let s = &mut self.0[i];
        if !s.fields.get("format").is_some_and(truthy) {
            if let Some(f) = format.filter(|f| truthy(f)) {
                s.fields.insert("format".into(), f.clone());
            }
        }
        s.sources.push(source);
        s
    }
}

/// The identity of one recording source: what makes two recordings "the same source". None for a source type we do not know.
fn source_key(src: &Value, pack: Option<&str>, embedded_of: &dyn Fn(Option<&Value>) -> String) -> Option<String> {
    if !src.is_object() {
        return None;
    }
    match text(src, "type")? {
        "youtube" => yes(src, "videoId").map(|v| format!("yt:{}", to_js_string(Some(v)))),
        "file" => Some(match yes(src, "sha256") {
            Some(h) => format!("a:{}", to_js_string(Some(h))),
            None => match pack {
                // no hash: identified by place, so two of them never merge by accident
                Some(p) => format!("pf:{p}#{}", to_js_string(get(src, "path"))),
                None => format!("f:{}", to_js_string(get(src, "path"))),
            },
        }),
        "url" => yes(src, "url").map(|v| format!("url:{}", to_js_string(Some(v)))),
        "embedded" => Some(format!("emb:{}", embedded_of(get(src, "score")))),
        _ => None,
    }
}

struct Keyed {
    /// The source as the view lists it, its `key` added
    value: Value,
    key: String,
}

fn keyed(src: &Value, key: String) -> Keyed {
    let mut o = src.as_object().cloned().unwrap_or_default();
    o.insert("key".into(), Value::String(key.clone()));
    Keyed { value: Value::Object(o), key }
}

#[derive(Clone)]
struct Sync {
    score: Option<Value>,
    data: Value,
    origin: Value,
}

/// A recording one place describes, before those that share a source are joined.
struct Candidate {
    song_json: bool,
    id: Option<Value>,
    rec: Value,
    sources: Vec<Keyed>,
    syncs: Vec<Sync>,
    origin: Value,
}

struct Recording {
    fields: Obj,
    syncs: Vec<Value>,
}

impl Recording {
    fn id(&self) -> Option<&Value> {
        self.fields.get("id")
    }
    fn view_value(&self) -> Value {
        let mut o = self.fields.clone();
        o.insert("syncs".into(), Value::Array(self.syncs.clone()));
        Value::Object(o)
    }
    fn has_sync_for(&self, score: &Value) -> bool {
        self.syncs.iter().any(|s| strict_eq(get(s, "score"), Some(score)))
    }
    /// A recording a pack provides under this id, not its alternate
    fn of_pack(&self, pack: &Value, id: Option<&Value>) -> bool {
        !self.fields.get("alternateSyncOf").is_some_and(truthy)
            && self.fields.get("origins").and_then(Value::as_array).is_some_and(|a| {
                a.iter().any(|o| text(o, "kind") == Some("pack") && strict_eq(get(o, "pack"), Some(pack)) && strict_eq(get(o, "id"), id))
            })
    }
}

/// What the library lists of a book: { title, pdfs: [{ rel, label, pages, sha256 }] }. A book's PDFs are not hashed when the tree is read (they can
/// be large), so book.json's per-PDF label and page count (keyed by sha256) are used only when the book holds one PDF and book.json describes
/// one; otherwise the label is the file name.
fn book_info(pdfs: &[String], book_doc: &Value, folder: &str) -> Value {
    let described = entries(get(book_doc, "pdfs"));
    let only = (pdfs.len() == 1 && described.len() == 1 && described[0].1.is_object()).then(|| described[0]);
    let title = get(book_doc, "book").and_then(|b| text(b, "title")).filter(|t| !t.is_empty()).unwrap_or(folder);
    let rows: Vec<Value> = pdfs
        .iter()
        .map(|rel| {
            let label = only.and_then(|(_, o)| text(o, "label")).filter(|l| !l.is_empty()).map(str::to_string);
            json!({
                "rel": rel,
                "label": label.unwrap_or_else(|| without_ext(base_name(rel), ".pdf")),
                "pages": or_null(only.and_then(|(_, o)| get(o, "pages")).filter(|p| is_int(Some(p)))),
                "sha256": only.map(|(k, _)| k),
            })
        })
        .collect();
    json!({ "title": title, "pdfs": rows })
}

/// Builds the song view of one folder. Pure: everything it needs is in `input`:
///   path, kind ('song' or 'book'), files [{ rel, size }], parts (the reconcile's), scoreHashes { rel: sha256 },
///   songJson (the parsed song.json as { doc, problems, readOnly }, or null), packs [{ rel, summary, error }],
///   syncData { rel: sync file | { error } } for the files song.json names, tabSyncData the same for the `<Tab>/sync/*.json` files,
///   stemsData { dir: { doc, problems, readOnly } | { error } }, bookDoc (a book's parsed book.json), book (null, or { path, doc, pdfs: [{ rel, sha256 }] }
///   when the folder is a slice of a book) and albumBooks (the same shape).
pub fn build_song_view(input: &Value) -> Value {
    let null = Value::Null;
    let at = |key: &str| get(input, key).unwrap_or(&null);
    let path = text(input, "path").unwrap_or("");
    let is_book = text(input, "kind") == Some("book");
    let parts = at("parts");
    let strings = |v: &Value, key: &str| -> Vec<String> { list(v, key).iter().filter_map(|x| x.as_str().map(str::to_string)).collect() };
    let song_json = at("songJson");
    let doc = yes(song_json, "doc");
    let doc_at = |key: &str| doc.and_then(|d| get(d, key));
    let book = Some(at("book")).filter(|b| truthy(b));
    let book_doc = at("bookDoc");
    let stem_groups = list(parts, "stemGroups");
    let tab_folders = list(parts, "tabFolders");
    let score_hashes = at("scoreHashes");
    let hash_of = |rel: &str| yes(score_hashes, rel).and_then(Value::as_str);
    let mut problems: Vec<Value> = Vec::new();

    if truthy(song_json) && doc.is_none() {
        problems.push(problem("song-json-unreadable", [("detail", get(song_json, "problems").cloned())]));
    } else if yes(song_json, "readOnly").is_some() {
        problems.push(problem("song-json-newer-version", []));
    }
    // song.json records only the pick of a stem group: its id is no entry of `recordings`, so the parse's "selected-unknown-recording" does not
    // apply to it (the view checks `selected` itself below)
    for p in list(song_json, "problems") {
        let stem_pick = !stem_groups.is_empty() && p.as_str().is_some_and(|s| s.starts_with("selected-unknown-recording:sg-"));
        if doc.is_some() && !stem_pick {
            problems.push(problem("song-json", [("detail", Some(p.clone()))]));
        }
    }

    // ---- identity: the folder names, with song.json overrides (a slice has no artist or album in its path)
    // A book folder sits at Artist/Album/Books/<name>, so its album and artist are the two names above "Books".
    let segs: Vec<&str> = path.split('/').collect();
    let n = segs.len();
    let over = doc_at("song").unwrap_or(&null);
    let book_home = is_book && n >= 4 && segs[n - 2] == "Books";
    let of_book = |key: &str| if is_book { get(book_doc, "book").and_then(|b| set(b, key)) } else { None };
    let int = |key: &str, positive: bool| or_null(get(over, key).filter(|v| is_int(Some(v)) && (!positive || as_f64(Some(v)).is_some_and(|f| f > 0.0))));
    let from_path = |up: usize| -> Value {
        if book.is_some() {
            Value::Null
        } else if book_home {
            json!(segs[n - up - 2])
        } else if !is_book && n > up {
            json!(segs[n - up - 1])
        } else {
            Value::Null
        }
    };
    let title = set(over, "title").cloned().unwrap_or_else(|| json!(segs[n - 1]));
    let tuning = match text(over, "tuning").filter(|t| !t.is_empty()) {
        Some(t) => json!(t),
        None => json!(of_book("tuning").and_then(Value::as_str).filter(|t| !t.is_empty())),
    };
    let string_count = match get(over, "stringCount").filter(|v| is_int(Some(v)) && as_f64(Some(v)).is_some_and(|f| f > 0.0)) {
        Some(v) => v.clone(),
        None => or_null(of_book("stringCount").filter(|v| is_int(Some(v)))),
    };
    let album = set(over, "album").or_else(|| of_book("album")).cloned().unwrap_or_else(|| from_path(1));
    let artist = set(over, "artist").or_else(|| of_book("artist")).cloned().unwrap_or_else(|| from_path(2));
    if book.is_some() && (yes(over, "artist").is_none() || yes(over, "album").is_none()) {
        problems.push(problem("slice-needs-artist-and-album", []));
    }

    // ---- scores
    let mut scores = Scores::default();
    let mut score_id_to_sha: HashMap<String, Value> = HashMap::new(); // `${packRel}\n${packScoreId}` -> sha256
    let mut read_packs: Vec<&Value> = list(input, "packs").iter().collect();
    read_packs.sort_by(|a, b| cmp16(text(a, "rel").unwrap_or(""), text(b, "rel").unwrap_or("")));
    let pack_key = |rel: &str, id: Option<&Value>| format!("{rel}\n{}", to_js_string(id));
    for p in &read_packs {
        let rel = text(p, "rel").unwrap_or("");
        let Some(summary) = yes(p, "summary") else {
            problems.push(problem("pack-unreadable", [("pack", Some(json!(rel))), ("detail", get(p, "error").cloned())]));
            continue;
        };
        for w in list(summary, "warnings") {
            problems.push(problem("pack-warning", [("pack", Some(json!(rel))), ("detail", Some(w.clone()))]));
        }
        for sc in list(summary, "scores") {
            let sha = get(sc, "sha256");
            if let Some(h) = sha {
                score_id_to_sha.insert(pack_key(rel, get(sc, "id")), h.clone());
            }
            let source = object([
                ("kind", Some(json!("pack"))),
                ("pack", Some(json!(rel))),
                ("packScoreId", get(sc, "id").cloned()),
                ("path", Some(or_null(get(sc, "path")))),
                ("externalPath", Some(or_null(get(sc, "externalPath")))),
            ]);
            let s = scores.add(to_js_string(sha), sha, get(sc, "format"), get(sc, "label"), source);
            for alt in list(sc, "alternates") {
                let sha = get(alt, "sha256");
                if let Some(h) = sha {
                    score_id_to_sha.insert(pack_key(rel, get(alt, "id")), h.clone());
                }
                if !s.alternates.iter().any(|x| strict_eq(get(x, "sha256"), sha)) {
                    s.alternates.push(object([("sha256", sha.cloned()), ("format", get(alt, "format").cloned())]));
                }
            }
        }
    }
    let mut hash_to_key: HashMap<String, String> = HashMap::new(); // the real sha256 of a text tab -> its name id (older references by hash still find it)
    let mut loose = strings(parts, "scores");
    loose.sort_by(|a, b| cmp16(a, b));
    for rel in &loose {
        let sha = hash_of(rel);
        let format = json!(score_format(&file_ext(rel)));
        let source = json!({ "kind": "loose", "path": rel });
        if is_text_tab_rel(rel) {
            // A loose text tab is edited in place, so its bytes and sha256 change: its id is its name in the song folder (decided 2026-11-28)
            let id = format!("file:{rel}");
            let s = scores.add(id.clone(), Some(&json!(id)), Some(&format), None, source);
            s.fields.insert("hash".into(), json!(sha));
            if let Some(h) = sha {
                hash_to_key.insert(h.to_string(), id);
            }
            continue;
        }
        let key = sha.map_or_else(|| format!("pending:{rel}"), str::to_string);
        let s = scores.add(key, sha.map(|h| json!(h)).as_ref(), Some(&format), None, source);
        if sha.is_none() {
            s.fields.insert("hashPending".into(), json!(true));
        }
    }
    // a MIDI file beside a loose text or PDF score is that score's synth (as in a pack, SPEC: the MIDI of a text or PDF tab), not a tab of its own
    let mut synth_midi: Option<String> = None;
    {
        let has_text_or_pdf = scores.0.iter().any(|s| s.loose() && matches!(s.format(), Some("txt" | "pdf")));
        let midis: Vec<(String, String)> = scores.0.iter().filter(|s| s.loose() && s.format() == Some("midi") && s.only_loose()).map(|s| (s.key.clone(), s.first_path().to_string())).collect();
        if has_text_or_pdf && !midis.is_empty() {
            let mut paths: Vec<&String> = midis.iter().map(|m| &m.1).collect();
            paths.sort_by(|a, b| cmp16(a, b));
            synth_midi = Some(paths[0].clone());
            scores.0.retain(|s| !midis.iter().any(|m| m.0 == s.key));
        }
        // the MIDI the person linked (song.json `synthMidi`, a file name in the folder) wins, also beside a score a pack or a book holds
        if let Some((key, rel)) = doc_at("synthMidi").and_then(Value::as_str).and_then(|want| midis.iter().find(|m| m.1 == want)) {
            synth_midi = Some(rel.clone());
            scores.0.retain(|s| s.key != *key);
        }
    }
    let mut folder_to_key: HashMap<String, String> = HashMap::new(); // tab folder name -> its score's key
    for t in tab_folders {
        let Some(score) = text(t, "score").filter(|s| !s.is_empty()) else { continue };
        let dir = text(t, "dir").unwrap_or("");
        let sha = hash_of(score);
        let format = json!(score_format(&file_ext(score)));
        let key = sha.map_or_else(|| format!("pending:{score}"), str::to_string);
        let s = scores.add(key.clone(), sha.map(|h| json!(h)).as_ref(), Some(&format), None, json!({ "kind": "tab-folder", "dir": dir, "path": score }));
        if sha.is_none() {
            s.fields.insert("hashPending".into(), json!(true));
        }
        if !s.fields.contains_key("folder") {
            s.fields.insert("folder".into(), json!(dir));
        }
        folder_to_key.insert(dir.to_string(), key);
    }
    // a page range of a book: the score is the book's PDF, found by its sha256
    let add_range = |scores: &mut Scores, problems: &mut Vec<Value>, book: &Value, book_key: &str, entry: &Value| {
        let pdf = list(book, "pdfs").iter().find(|x| text(x, "sha256") == Some(book_key));
        let source = object([("kind", Some(json!("book"))), ("book", get(book, "path").cloned()), ("pdf", Some(or_null(pdf.and_then(|p| get(p, "rel")))))]);
        let s = scores.add(book_key.to_string(), Some(&json!(book_key)), Some(&json!("pdf")), None, source);
        s.fields.insert("bookRange".into(), json!({ "startPage": or_null(get(entry, "startPage")), "endPage": or_null(get(entry, "endPage")), "pdfFound": pdf.is_some() }));
        if pdf.is_none() {
            problems.push(problem("book-pdf-missing", [("book", get(book, "path").cloned()), ("sha256", Some(json!(book_key)))]));
        }
    };
    let holds = |book: &Value, key: &str| get(book, "doc").and_then(|d| get(d, "pdfs")).and_then(|p| yes(p, key)).is_some();
    let tabs = entries(doc_at("tabs"));
    if let (Some(book), true) = (book, doc.is_some()) {
        for &(key, entry) in &tabs {
            let book_key = text(entry, "book").unwrap_or(key);
            // The PDF is found in the parent folder only, by sha256, and only when the parent has book.json. The "file name second" step of the plan
            // has nothing to go on yet (song.json records no file name for it), so it is not done.
            if holds(book, book_key) {
                add_range(&mut scores, &mut problems, book, book_key, entry);
            }
        }
    }
    // an album song's page range of the album's tab book (decided 2026-11-28: it lives in the song's own song.json): a tab entry keyed by (or naming
    // in `book`) a PDF that one of the album's books (`<Album>/Books/*`) holds; the PDF stays once, in the book, found by its sha256
    let album_books = list(input, "albumBooks");
    if book.is_none() && doc.is_some() && !album_books.is_empty() {
        for &(key, entry) in &tabs {
            if !entry.is_object() || scores.has(key) {
                continue;
            }
            let book_key = text(entry, "book").unwrap_or(key);
            if let Some(b) = album_books.iter().find(|b| holds(b, book_key)) {
                add_range(&mut scores, &mut problems, b, book_key, entry);
            }
        }
    }
    // tabs: by sha256 first, then by tab folder name (the more specific one is applied last)
    let by_folder = |k: &str| folder_to_key.contains_key(k) && !scores.has(k);
    let ordered: Vec<(&String, &Value)> = tabs.iter().filter(|(k, _)| !by_folder(k)).chain(tabs.iter().filter(|(k, _)| by_folder(k))).copied().collect();
    for (key, entry) in ordered {
        if !entry.is_object() {
            continue;
        }
        let found = scores.index(key).or_else(|| folder_to_key.get(key).and_then(|k| scores.index(k))).or_else(|| hash_to_key.get(key).and_then(|k| scores.index(k)));
        let Some(i) = found else { continue };
        // details under the name id win over ones under the old hash
        if scores.has(key) || !hash_to_key.contains_key(key) || !scores.0[i].fields.get("meta").is_some_and(truthy) {
            if let Some(label) = set(entry, "label") {
                scores.0[i].fields.insert("label".into(), label.clone());
            }
            scores.0[i].fields.insert("meta".into(), entry.clone());
        }
    }
    let known: HashSet<String> = scores.0.iter().filter_map(|s| s.sha256().and_then(Value::as_str).map(str::to_string)).collect();
    let is_known = |score: Option<&Value>| score.and_then(Value::as_str).is_some_and(|s| known.contains(s));
    // the score a `tabs` key or `defaultTab` names, when the song has it
    let resolve_tab = |scores: &Scores, key: &str| -> Option<usize> {
        match scores.index(key) {
            Some(i) => Some(i),
            None => folder_to_key.get(key).or_else(|| hash_to_key.get(key)).and_then(|k| scores.index(k)),
        }
    };
    let orphaned_tabs: Vec<Value> = tabs.iter().filter(|(k, _)| resolve_tab(&scores, k).is_none()).map(|(k, _)| json!(k)).collect();
    let mut orphaned_sync: Vec<Value> = Vec::new();
    let wanted_default = doc.and_then(|d| yes(d, "defaultTab"));
    let found_default = wanted_default.and_then(Value::as_str).and_then(|k| resolve_tab(&scores, k));
    let default_tab = or_null(match found_default {
        Some(i) => scores.0[i].fields.get("sha256"),
        None => scores.0.first().and_then(|s| s.fields.get("sha256")),
    });
    if let (Some(d), None) = (wanted_default, found_default) {
        problems.push(problem("default-tab-unknown", [("sha256", Some(d.clone()))]));
    }

    // ---- recordings: song.json first (the user's picks), then each pack; grouped by shared source
    let mut cands: Vec<Candidate> = Vec::new();
    for rec in doc.map_or(&[][..], |d| list(d, "recordings")) {
        let Some(id) = text(rec, "id") else { continue };
        let sources = list(rec, "sources").iter().filter_map(|s| source_key(s, None, &|_| "song".into()).map(|k| keyed(s, k))).collect();
        cands.push(Candidate { song_json: true, id: Some(json!(id)), rec: rec.clone(), sources, syncs: Vec::new(), origin: json!({ "kind": "song.json", "id": id }) });
    }
    let from_song_json: HashMap<String, usize> = cands.iter().enumerate().filter_map(|(i, c)| Some((c.id.as_ref()?.as_str()?.to_string(), i))).collect();
    let score_ref = |score: Option<&Value>| score.and_then(Value::as_str).and_then(|s| hash_to_key.get(s)).map(|k| json!(k)).or_else(|| score.cloned());
    // song.json sync entries for a recording id that only a pack has (a mapping edited for a pack's recording)
    let mut pack_side: Vec<(&Value, &Value, Value)> = Vec::new();
    // and those for no song.json or pack recording: a stem group's (`sg-<folder>`), else orphaned
    let mut stem_side: Vec<(&Value, &Value, Value)> = Vec::new();
    let sync_data = at("syncData");
    let unreadable = |data: Option<&Value>| -> Option<Value> {
        match data.filter(|d| truthy(d)) {
            Some(d) => yes(d, "error").cloned(),
            None => Some(json!("missing")),
        }
    };
    for e in doc.map_or(&[][..], |d| list(d, "sync")) {
        if !e.is_object() {
            continue;
        }
        let file = get(e, "file");
        let data = get(sync_data, &to_js_string(file));
        let origin = object([("kind", Some(json!("song.json"))), ("file", file.cloned())]);
        if let Some(why) = unreadable(data) {
            problems.push(problem("sync-file-unreadable", [("file", file.cloned()), ("detail", Some(why))]));
            continue;
        }
        let data = data.unwrap();
        if let Some(recorded) = get(data, "recording") {
            if !strict_eq(Some(recorded), get(e, "recording")) {
                problems.push(problem("sync-recording-mismatch", [("file", file.cloned())]));
            }
        }
        match text(e, "recording").and_then(|id| from_song_json.get(id)) {
            Some(&i) => cands[i].syncs.push(Sync { score: score_ref(get(e, "score")), data: data.clone(), origin }),
            None => pack_side.push((e, data, origin)), // a recording only a pack holds is looked for once the packs are read
        }
    }
    // mappings of the tab folders: attached to the folder's score; read whether or not song.json names them
    struct TabSync<'a> {
        recording: String,
        file: &'a str,
        dir: &'a str,
        score_sha: Option<&'a str>,
        recorded: Option<String>,
        data: &'a Value,
    }
    let mut tab_syncs: Vec<TabSync> = Vec::new();
    let tab_sync_data = at("tabSyncData");
    for t in tab_folders {
        let score_sha = text(t, "score").and_then(hash_of);
        for file in list(t, "sync").iter().filter_map(Value::as_str) {
            let data = get(tab_sync_data, file);
            if let Some(why) = unreadable(data) {
                problems.push(problem("sync-file-unreadable", [("file", Some(json!(file))), ("detail", Some(why))]));
                continue;
            }
            let data = data.unwrap();
            let recorded = [get(data, "scoreSha256"), get(data, "score")]
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .find(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(str::to_ascii_lowercase);
            let recording = text(data, "recording").map_or_else(|| without_ext(base_name(file), ".json"), str::to_string);
            tab_syncs.push(TabSync { recording, file, dir: text(t, "dir").unwrap_or(""), score_sha, recorded, data });
        }
    }
    for p in &read_packs {
        let Some(summary) = yes(p, "summary") else { continue };
        let rel = text(p, "rel").unwrap_or("");
        let sha = |id: Option<&Value>| score_id_to_sha.get(&pack_key(rel, id));
        let first_score = list(summary, "scores").first().and_then(|s| get(s, "id"));
        let embedded = |score: Option<&Value>| to_js_string(sha(score.filter(|v| !v.is_null()).or(first_score)));
        for rec in flatten_stem_layer(list(summary, "recordings")) {
            if !rec.is_object() {
                continue;
            }
            let sources = list(&rec, "sources").iter().filter_map(|s| source_key(s, Some(rel), &embedded).map(|k| keyed(s, k))).collect();
            let id = get(&rec, "id").cloned();
            let mut syncs = Vec::new();
            for (score_id, data) in entries(get(&rec, "sync")) {
                let error = check_pack_sync(data);
                match (error, sha(Some(&json!(score_id))).filter(|h| truthy(h))) {
                    (None, Some(s)) => syncs.push(Sync { score: Some(s.clone()), data: data.clone(), origin: object([("kind", Some(json!("pack"))), ("pack", Some(json!(rel))), ("recording", id.clone())]) }),
                    _ => {
                        let detail = error.map_or_else(|| format!("unknown score {score_id}"), str::to_string);
                        problems.push(problem("sync-file-unreadable", [("pack", Some(json!(rel))), ("detail", Some(json!(detail)))]));
                    }
                }
            }
            let origin = object([("kind", Some(json!("pack"))), ("pack", Some(json!(rel))), ("id", id.clone())]);
            cands.push(Candidate { song_json: false, id, sources, syncs, origin, rec });
        }
    }
    // a song-level mapping of a pack's recording is the person's own edit: it comes before the pack's own, as a tab folder's does
    for (e, data, origin) in pack_side {
        let Some(c) = cands.iter_mut().find(|c| !c.song_json && strict_eq(c.id.as_ref(), get(e, "recording"))) else {
            stem_side.push((e, data, origin)); // a stem group's own mapping, or an orphan: decided once the stem groups are read
            continue;
        };
        let score = score_ref(get(e, "score"));
        c.syncs.retain(|x| !strict_eq(x.score.as_ref(), score.as_ref())); // an edit of the pack's own mapping replaces it for that score; the pack is never written
        c.syncs.insert(0, Sync { score, data: data.clone(), origin });
    }
    // a tab folder's mapping comes first: it is the user's own, and the first of several that disagree stays on the recording
    for t in tab_syncs {
        let mut origin = Obj::new();
        origin.insert("kind".into(), json!("tab-folder"));
        origin.insert("dir".into(), json!(t.dir));
        origin.insert("file".into(), json!(t.file));
        let orphan = |mut o: Obj, score: Option<&str>, reason: &str| {
            o.insert("recording".into(), json!(t.recording));
            o.insert("score".into(), json!(score));
            o.insert("reason".into(), json!(reason));
            Value::Object(o)
        };
        let Some(c) = cands.iter_mut().find(|c| c.id.as_ref().and_then(Value::as_str) == Some(t.recording.as_str())) else {
            orphaned_sync.push(orphan(origin, t.score_sha, "unknown-recording"));
            continue;
        };
        let Some(score_sha) = t.score_sha else {
            orphaned_sync.push(orphan(origin, None, "score-hash-pending"));
            continue;
        };
        if let Some(recorded) = t.recorded.as_deref().filter(|r| *r != score_sha) {
            if let Some(i) = scores.index(score_sha) {
                scores.0[i].fields.insert("mappingStale".into(), json!(true));
            }
            origin.insert("stale".into(), json!(true));
            origin.insert("recordedScore".into(), json!(recorded));
        }
        c.syncs.insert(0, Sync { score: Some(json!(score_sha)), data: t.data.clone(), origin: Value::Object(origin) });
    }
    // group by shared source key (union-find over candidate indexes)
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }
    let mut parent: Vec<usize> = (0..cands.len()).collect();
    let mut owner: HashMap<&str, usize> = HashMap::new();
    for (i, c) in cands.iter().enumerate() {
        for s in &c.sources {
            match owner.get(s.key.as_str()) {
                Some(&o) => {
                    let (a, b) = (find(&mut parent, i), find(&mut parent, o));
                    parent[a] = b;
                }
                None => {
                    owner.insert(&s.key, i);
                }
            }
        }
    }
    let mut groups: Vec<Vec<&Candidate>> = Vec::new();
    let mut group_of: HashMap<usize, usize> = HashMap::new();
    for (i, c) in cands.iter().enumerate() {
        let root = find(&mut parent, i);
        let g = *group_of.entry(root).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[g].push(c);
    }

    let mut used_ids: HashSet<String> = HashSet::new();
    let mut unique_id = |id: Option<&Value>| -> Option<Value> {
        let base = to_js_string(id);
        let (mut out, mut n) = (base.clone(), 2);
        while used_ids.contains(&out) {
            out = format!("{base}-{n}");
            n += 1;
        }
        used_ids.insert(out.clone());
        if out == base { id.cloned() } else { Some(Value::String(out)) }
    };
    let file_sizes: HashMap<&str, Option<&Value>> = list(input, "files").iter().filter_map(|f| Some((text(f, "rel")?, get(f, "size")))).collect();
    let size_differs = |src: &Value, size: Option<&Value>| get(src, "size").is_some_and(|s| !strict_eq(Some(s), size));
    let mut recordings: Vec<Recording> = Vec::new();
    let mut audio_in_use: HashSet<String> = HashSet::new();
    let mut missing: Vec<Value> = Vec::new();
    // an audio file a pack holds (known by its hash) lives inside the pack: it is not a file the folder has to hold
    let in_pack: HashSet<&str> = cands.iter().filter(|c| !c.song_json).flat_map(|c| c.sources.iter().map(|s| s.key.as_str())).collect();
    for group in &groups {
        let lead = *group.iter().find(|c| c.song_json).unwrap_or(&group[0]);
        let mut seen: HashSet<&str> = HashSet::new();
        let sources: Vec<&Keyed> = group.iter().flat_map(|c| c.sources.iter()).filter(|s| seen.insert(s.key.as_str())).collect();
        for s in &sources {
            if text(&s.value, "type") != Some("file") || s.key.starts_with("pf:") {
                continue;
            }
            let Some(path) = yes(&s.value, "path") else { continue };
            let rel = to_js_string(Some(path));
            audio_in_use.insert(rel.clone());
            if in_pack.contains(s.key.as_str()) {
                continue;
            }
            match file_sizes.get(rel.as_str()).filter(|_| path.is_string()) {
                None => missing.push(object([("recording", lead.id.clone()), ("path", Some(path.clone()))])),
                Some(size) => {
                    if size_differs(&s.value, *size) {
                        problems.push(problem("audio-size-differs", [("path", Some(path.clone()))]));
                    }
                }
            }
        }
        let pick = |field: &str| group.iter().filter_map(|c| get(&c.rec, field)).find(|v| !v.is_null() && v.as_str() != Some("")).cloned();
        let id = unique_id(lead.id.as_ref());
        let key = group.iter().flat_map(|c| c.sources.iter()).next().map_or_else(|| format!("rec:{}", to_js_string(lead.id.as_ref())), |s| s.key.clone());
        let origins: Vec<Value> = group.iter().map(|c| c.origin.clone()).collect();
        let mut fields = match object([
            ("id", id.clone()),
            ("key", Some(json!(key))),
            ("role", Some(pick("role").unwrap_or(Value::Null))),
            ("label", Some(pick("label").unwrap_or(Value::Null))),
            ("sources", Some(Value::Array(sources.iter().map(|s| s.value.clone()).collect()))),
            ("provenance", pick("provenance").filter(truthy)), // provenance.js
            ("origins", Some(Value::Array(origins))),
            ("syncFrom", get(&lead.rec, "syncFrom").cloned()),
            ("syncOffsetMs", get(&lead.rec, "syncOffsetMs").cloned()),
            ("stems", group.iter().find_map(|c| yes(&c.rec, "stems")).cloned()),
            ("stemOf", yes(&lead.rec, "stemOf").cloned()),
            ("alternateSyncOf", Some(Value::Null)),
        ]) {
            Value::Object(o) => o,
            _ => unreachable!(),
        };
        // extra fields of the song.json entry (anything the app does not read) travel on the view unchanged
        if lead.song_json {
            let read = ["id", "role", "label", "sources", "stems", "syncFrom", "syncOffsetMs"];
            let extra: Obj = entries(Some(&lead.rec)).into_iter().filter(|(k, _)| !read.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect();
            fields.insert("extra".into(), Value::Object(extra));
        }
        // sync: per score, the distinct contents in priority order; the first stays here, each further one becomes its own recording
        struct Variant<'a> {
            key: Option<Value>,
            data: &'a Value,
            origins: Vec<Value>,
        }
        let mut per_score: Vec<(&str, Vec<Variant>)> = Vec::new();
        for c in group {
            for sy in &c.syncs {
                if !is_known(sy.score.as_ref()) {
                    let mut o = sy.origin.as_object().cloned().unwrap_or_default();
                    if let Some(id) = &id {
                        o.insert("recording".into(), id.clone());
                    }
                    if let Some(score) = &sy.score {
                        o.insert("score".into(), score.clone());
                    }
                    o.insert("reason".into(), json!("unknown-score"));
                    orphaned_sync.push(Value::Object(o));
                    continue;
                }
                let score = sy.score.as_ref().and_then(Value::as_str).unwrap();
                let i = per_score.iter().position(|(s, _)| *s == score).unwrap_or_else(|| {
                    per_score.push((score, Vec::new()));
                    per_score.len() - 1
                });
                let key = sync_key(&sy.data);
                match per_score[i].1.iter_mut().find(|v| v.key == key) {
                    Some(hit) => hit.origins.push(sy.origin.clone()),
                    None => per_score[i].1.push(Variant { key, data: &sy.data, origins: vec![sy.origin.clone()] }),
                }
            }
        }
        let mut syncs: Vec<Value> = Vec::new();
        let mut alternates: Vec<Vec<Value>> = Vec::new();
        for (score, variants) in per_score {
            for (i, v) in variants.into_iter().enumerate() {
                let points = if is_sync_stub(v.data) { get(v.data, "count").cloned() } else { Some(json!(list(v.data, "points").len())) };
                let stale = v.origins.iter().any(|o| yes(o, "stale").is_some());
                let entry = object([
                    ("score", Some(json!(score))),
                    ("anchorType", get(v.data, "anchorType").cloned()),
                    ("points", points),
                    ("data", Some(v.data.clone())),
                    ("origins", Some(Value::Array(v.origins))),
                    ("stale", stale.then(|| json!(true))),
                ]);
                if i == 0 {
                    syncs.push(entry);
                } else {
                    if alternates.len() < i {
                        alternates.resize_with(i, Vec::new);
                    }
                    alternates[i - 1].push(entry);
                }
            }
        }
        let extra: Vec<Recording> = alternates
            .into_iter()
            .enumerate()
            .map(|(i, syncs)| {
                let mut f = fields.clone();
                if let Some(v) = unique_id(Some(&json!(format!("{}-{}", to_js_string(id.as_ref()), i + 2)))) {
                    f.insert("id".into(), v);
                }
                if let Some(v) = &id {
                    f.insert("alternateSyncOf".into(), v.clone());
                }
                Recording { fields: f, syncs }
            })
            .collect();
        recordings.push(Recording { fields, syncs });
        recordings.extend(extra);
    }

    // ---- stem groups: one recording each, from stems.json (not grouped with other recordings: they share no source by construction)
    let mut stem_unmapped: Vec<String> = Vec::new();
    let mut stem_ids: HashSet<String> = HashSet::new();
    let stems_data = at("stemsData");
    for g in stem_groups {
        let dir = text(g, "dir").unwrap_or("");
        let sd = get(stems_data, dir).filter(|v| truthy(v));
        let Some((sd, sdoc)) = sd.filter(|s| yes(s, "error").is_none()).and_then(|s| Some((s, yes(s, "doc")?))) else {
            let detail = sd.and_then(|s| yes(s, "error").or_else(|| yes(s, "problems"))).cloned().unwrap_or_else(|| json!("missing"));
            problems.push(problem("stems-json-unreadable", [("dir", Some(json!(dir))), ("detail", Some(detail))]));
            continue;
        };
        if yes(sd, "readOnly").is_some() {
            problems.push(problem("stems-json-newer-version", [("dir", Some(json!(dir)))]));
        }
        for p in list(sd, "problems") {
            if p.as_str() != Some("newer-version") {
                problems.push(problem("stems-json", [("dir", Some(json!(dir))), ("detail", Some(p.clone()))]));
            }
        }
        let mut listed: HashSet<String> = HashSet::new();
        let (mut stems, mut sources, mut group_stems) = (Vec::new(), Vec::new(), Vec::new());
        for e in list(sdoc, "stems") {
            // a bad entry is reported by the parse; it is kept in the file and not played
            let Some(file) = text(e, "file").filter(|f| !f.is_empty() && !f.contains('/')) else { continue };
            let rel = format!("{dir}/{file}");
            listed.insert(rel.clone());
            let sha = yes(e, "sha256");
            let key = sha.map_or_else(|| format!("f:{rel}"), |h| format!("a:{}", to_js_string(Some(h))));
            let src = object([("type", Some(json!("file"))), ("path", Some(json!(rel))), ("size", get(e, "size").cloned()), ("sha256", sha.cloned()), ("key", Some(json!(key)))]);
            let name = set(e, "name").cloned().unwrap_or_else(|| {
                let cut = file.rfind('.').filter(|&i| i + 1 < file.len()).unwrap_or(file.len());
                json!(&file[..cut])
            });
            let instrument = yes(e, "instrument").cloned();
            let provenance = yes(e, "provenance").cloned();
            sources.push(src.clone());
            stems.push(object([
                ("id", Some(json!(rel))),
                ("label", Some(name.clone())),
                ("sources", Some(json!([src]))),
                ("stem", Some(object([("instrument", instrument.clone())]))),
                ("file", Some(json!(file))),
                ("provenance", provenance.clone()),
            ]));
            group_stems.push(object([
                ("file", Some(json!(file))),
                ("path", Some(json!(rel))),
                ("name", Some(name)),
                ("instrument", Some(instrument.unwrap_or(Value::Null))),
                ("provenance", provenance),
            ]));
            audio_in_use.insert(rel.clone());
            match file_sizes.get(rel.as_str()) {
                None => missing.push(json!({ "recording": null, "path": rel, "stemGroup": dir })),
                Some(size) => {
                    if size_differs(e, *size) {
                        problems.push(problem("audio-size-differs", [("path", Some(json!(rel)))]));
                    }
                }
            }
        }
        if stems.is_empty() {
            problems.push(problem("stem-group-empty", [("dir", Some(json!(dir)))]));
            continue;
        }
        let (mut id, mut n) = (stem_group_id(dir), 2);
        while used_ids.contains(&id) {
            id = format!("{id}-{n}");
            n += 1;
        }
        used_ids.insert(id.clone());
        stem_ids.insert(id.clone());
        for m in &mut missing {
            if text(m, "stemGroup") == Some(dir) && get(m, "recording") == Some(&Value::Null) {
                m["recording"] = json!(id);
            }
        }
        let mix = text(sdoc, "mix");
        if let Some(mix) = mix.filter(|m| !m.is_empty() && !recordings.iter().any(|r| r.id().and_then(Value::as_str) == Some(m))) {
            problems.push(problem("stems-mix-unknown", [("dir", Some(json!(dir))), ("mix", Some(json!(mix)))]));
        }
        let origin = object([("kind", Some(json!("stems-folder"))), ("dir", Some(json!(dir))), ("file", get(g, "stemsJson").cloned())]);
        let value = object([
            ("id", Some(json!(id))),
            ("key", Some(json!(format!("sg:{dir}")))),
            ("role", Some(json!("stem"))),
            ("label", Some(json!(dir))),
            ("sources", Some(Value::Array(sources))),
            ("origins", Some(json!([origin]))),
            ("stems", Some(Value::Array(stems))),
            ("stemGroup", Some(json!({ "dir": dir, "mix": mix, "stems": group_stems }))),
            ("alternateSyncOf", Some(Value::Null)),
        ]);
        let Value::Object(fields) = value else { unreachable!() };
        recordings.push(Recording { fields, syncs: Vec::new() });
        for rel in list(g, "audio").iter().filter_map(Value::as_str) {
            if !listed.contains(rel) {
                stem_unmapped.push(rel.to_string());
            }
        }
    }
    // a stem group's mappings are song-level sync files named in song.json under the group's id (the folder holds only audio and stems.json)
    for (e, data, origin) in stem_side {
        let mut orphan = |recording: Option<Value>, score: Option<Value>, reason: &str| {
            let mut o = origin.as_object().cloned().unwrap_or_default();
            if let Some(r) = recording {
                o.insert("recording".into(), r);
            }
            if let Some(s) = score {
                o.insert("score".into(), s);
            }
            o.insert("reason".into(), json!(reason));
            orphaned_sync.push(Value::Object(o));
        };
        let rec = text(e, "recording").filter(|id| stem_ids.contains(*id)).and_then(|id| recordings.iter_mut().find(|r| r.id().and_then(Value::as_str) == Some(id)));
        let Some(rec) = rec else {
            orphan(get(e, "recording").cloned(), get(e, "score").cloned(), "unknown-recording");
            continue;
        };
        let score = score_ref(get(e, "score"));
        if !is_known(score.as_ref()) {
            orphan(rec.id().cloned(), score, "unknown-score");
            continue;
        }
        let score = score.unwrap();
        if rec.has_sync_for(&score) {
            orphan(rec.id().cloned(), Some(score), "duplicate");
            continue;
        }
        rec.syncs.push(object([
            ("score", Some(score)),
            ("anchorType", get(data, "anchorType").cloned()),
            ("points", get(data, "points").and_then(Value::as_array).map(|p| json!(p.len()))),
            ("data", Some(data.clone())),
            ("origins", Some(json!([origin]))),
        ]));
    }

    // ---- removed hides what packs provide; matches a score hash, a recording id or a source key
    let removed = doc.map_or(&[][..], |d| list(d, "removed"));
    let is_removed = |v: Option<&Value>| v.is_some() && removed.iter().any(|r| strict_eq(Some(r), v));
    let mut hidden_scores: Vec<Value> = Vec::new();
    let mut shown_scores: Vec<Value> = Vec::new();
    for s in scores.0 {
        let gone = s.sha256().is_some_and(|sha| is_removed(Some(sha)) || s.fields.get("hash").filter(|h| truthy(h)).is_some_and(|h| is_removed(Some(h))));
        if gone {
            hidden_scores.push(s.fields["sha256"].clone());
        } else {
            shown_scores.push(s.into_value());
        }
    }
    let mut hidden_recordings: Vec<Value> = Vec::new();
    let shown: Vec<Recording> = recordings
        .into_iter()
        .filter(|r| {
            let gone = is_removed(r.id())
                || r.fields.get("sources").and_then(Value::as_array).is_some_and(|a| a.iter().any(|s| is_removed(get(s, "key"))))
                || r.fields.get("alternateSyncOf").filter(|v| truthy(v)).is_some_and(|v| is_removed(Some(v)));
            if gone {
                hidden_recordings.push(or_null(r.id()));
            }
            !gone
        })
        .collect();

    // ---- a pack that opens with its stems, or with a complete-stem mix (SPEC section 8): while song.json picks nothing, they are the default
    let mut stem_default: Option<Value> = None;
    for p in &read_packs {
        let Some(rel) = get(p, "rel") else { continue };
        let recs = flatten_stem_layer(yes(p, "summary").map_or(&[][..], |s| list(s, "recordings")));
        let has_file = |r: &Value| list(r, "sources").iter().any(|s| text(s, "type") == Some("file") && yes(s, "path").is_some());
        let all_stems: Vec<usize> = (0..recs.len()).filter(|&i| text(&recs[i], "role") == Some("stem") && has_file(&recs[i])).collect();
        let Some(first) = recs.first() else { continue };
        let opens_with_stems = all_stems.len() >= 2 && all_stems.contains(&0);
        let complete_mix = !opens_with_stems && text(first, "role") == Some("original") && get(first, "stemsComplete") == Some(&Value::Bool(true)) && has_file(first);
        let members: Vec<&Value> = if opens_with_stems {
            all_stems.iter().map(|&i| &recs[i]).collect()
        } else if complete_mix {
            all_stems.iter().map(|&i| &recs[i]).filter(|m| strict_eq(get(m, "stemOf"), get(first, "id"))).collect()
        } else {
            Vec::new()
        };
        if members.len() < 2 {
            continue;
        }
        let view_of = |id: Option<&Value>| shown.iter().find(|r| r.of_pack(rel, id));
        let parts_of_set: Vec<(Value, bool)> = members
            .iter()
            .filter_map(|m| {
                let view = view_of(get(m, "id"))?;
                let mapped = !view.syncs.is_empty() || yes(m, "stemOf").is_some_and(|of| view_of(Some(of)).is_some_and(|r| !r.syncs.is_empty()));
                let label = yes(m, "label").or_else(|| view.fields.get("label").filter(|v| truthy(v))).or_else(|| get(m, "id")).cloned();
                let instrument = or_null(get(m, "stem").and_then(|s| get(s, "instrument")));
                Some((object([("id", view.id().cloned()), ("label", label), ("instrument", Some(instrument))]), mapped))
            })
            .collect();
        if parts_of_set.len() < 2 {
            continue;
        }
        let lead = parts_of_set.iter().position(|x| x.1).unwrap_or(0);
        let backing = recs.iter().find(|r| text(r, "role") == Some("backing")); // the pack's own: what plays in Backing when the set has no part to leave out
        let ordered: Vec<&Value> = std::iter::once(&parts_of_set[lead].0).chain(parts_of_set.iter().enumerate().filter(|(i, _)| *i != lead).map(|(_, x)| &x.0)).collect();
        stem_default = Some(json!({
            "lead": or_null(get(ordered[0], "id")),
            "backing": or_null(backing.and_then(|b| view_of(get(b, "id"))).and_then(Recording::id)),
            "parts": ordered,
        }));
        break;
    }

    // ---- selected maps to view ids as given; an unknown one is reported, never rewritten
    let mut selected = Obj::new();
    for (role, id) in entries(doc_at("selected")) {
        if shown.iter().any(|r| strict_eq(r.id(), Some(id))) {
            selected.insert(role.clone(), id.clone());
        } else {
            problems.push(problem("selected-unknown-recording", [("role", Some(json!(role))), ("id", Some(id.clone()))]));
        }
    }

    // ---- files that are not mapped
    let mut ignored: Vec<Value> = Vec::new();
    for v in doc.map_or(&[][..], |d| list(d, "ignored")) {
        if !ignored.iter().any(|x| strict_eq(Some(x), Some(v))) {
            ignored.push(v.clone());
        }
    }
    let is_ignored = |rel: &str| ignored.iter().any(|x| x.as_str() == Some(rel));
    let named_sync: HashSet<&str> = doc.map_or(&[][..], |d| list(d, "sync")).iter().filter_map(|e| text(e, "file")).collect();
    let audio: Vec<String> = strings(parts, "audio")
        .into_iter()
        .filter(|r| !audio_in_use.contains(r) && !is_ignored(r))
        .chain(stem_unmapped.into_iter().filter(|r| !is_ignored(r)))
        .collect();
    // rig.mrig is the app's (rig/songRig.js); a listed file is never "other", whatever its name
    let other: Vec<String> = strings(parts, "other").into_iter().filter(|r| !audio_in_use.contains(r) && !is_ignored(r) && r != "rig.mrig").collect();
    let unnamed_sync: Vec<String> = strings(parts, "sync").into_iter().filter(|r| !named_sync.contains(r.as_str())).collect();
    // A song.json that carries song facts (a title, artist or album) describes a song that exists without a file yet (a metadata-only song): usable, not flagged.
    let has_facts = ["title", "artist", "album"].iter().any(|k| text(over, k).is_some_and(|t| !t.trim_matches(is_js_space).is_empty()));
    let mut pdfs = strings(parts, "pdfs");
    pdfs.sort_by(|a, b| cmp16(a, b));
    if shown_scores.is_empty() && shown.is_empty() && !(is_book && !pdfs.is_empty()) && !has_facts {
        problems.push(problem("nothing-usable", []));
    }

    let mut pack_ids: Vec<Value> = Vec::new();
    for id in read_packs.iter().filter_map(|p| get(p, "summary").and_then(|s| yes(s, "id"))) {
        if !pack_ids.iter().any(|x| strict_eq(Some(x), Some(id))) {
            pack_ids.push(id.clone());
        }
    }
    let mut view = Obj::new();
    view.insert("path".into(), json!(path));
    view.insert("kind".into(), json!(if is_book { "book" } else { "song" }));
    if is_book {
        view.insert("pdfs".into(), json!(pdfs));
        view.insert("hasBookJson".into(), json!(truthy(book_doc)));
        view.insert("bookInfo".into(), book_info(&pdfs, book_doc, segs[n - 1]));
    }
    let rest = json!({
        "title": title, "year": int("year", false), "trackNumber": int("trackNumber", false), "length": int("length", true), "disc": int("disc", true),
        "tuning": tuning, "stringCount": string_count, "album": album, "artist": artist, "ids": or_null(set(over, "ids")),
        "hasSongJson": doc.is_some(), "pinned": doc_at("pinned") == Some(&Value::Bool(true)),
        "scores": shown_scores, "defaultTab": default_tab, "recordings": shown.iter().map(Recording::view_value).collect::<Vec<_>>(), "selected": selected,
    });
    let Value::Object(rest) = rest else { unreachable!() };
    view.extend(rest);
    if let Some(d) = stem_default {
        view.insert("stemDefault".into(), d);
    }
    if let Some(m) = synth_midi.filter(|m| !m.is_empty()) {
        view.insert("synthMidi".into(), json!(m));
    }
    let tail = json!({
        "packIds": pack_ids, "unmapped": { "audio": audio, "other": other }, "unnamedSync": unnamed_sync, "missing": missing,
        "orphaned": { "tabs": orphaned_tabs, "sync": orphaned_sync }, "hidden": { "scores": hidden_scores, "recordings": hidden_recordings },
        "ignored": ignored, "problems": problems,
    });
    let Value::Object(tail) = tail else { unreachable!() };
    view.extend(tail);
    Value::Object(view)
}

#[cfg(test)]
mod tests {
    use super::*;

    // the expected values are what the page's `stemGroupId` and `syncKey` give (tests/songFolderMerge.test.mjs compares them on more data)
    #[test]
    fn sync_hash_matches_the_page() {
        assert_eq!(stem_group_id("Stems1"), "sg-Stems1");
        assert_eq!(stem_group_id("My stems"), "sg-My-stems-c2b66805");
        let data = json!({ "anchorType": "bar", "points": [{ "timeMs": 0, "bar": 0 }, { "timeMs": 1000.5, "bar": 1, "label": "é\u{1d11e}\n" }] });
        assert_eq!(sync_key(&data), Some(json!("1x1fotiyyfq")));
    }
}
