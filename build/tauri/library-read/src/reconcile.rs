//! Reconcile: a port of src/storage/songFolderReconcile.js. Reads a store's listing and says what is in it as the song-folder layout
//! sees it: songs, books, containers, flagged folders, per-song fingerprints from the listing, score hashes, and folders moved outside
//! the app. The JavaScript file is the specification; its header comment explains every rule. This keeps its structure and names so
//! the two stay easy to compare, and tests/libraryReadParity.test.mjs checks that they give the same result on the same folders.
//!
//! Differences, all deliberate:
//!  - It takes the listing (a `Vec<Entry>`) instead of a store, and has no change-feed path: a store with a feed (a cloud drive) is
//!    not read here, and neither is the cloud-only view, which turns the feed off. A listing is always the full truth.
//!  - A score whose bytes are not on the device (`remote_only`) is not read: the hasher answers `NeedsJs` and the caller reads that
//!    song with the JavaScript code, which knows how to bring the file down.
//!  - Listing order is the OS's, so this sorts the listing by UTF-16 path order. Arrays whose order JavaScript took from the listing
//!    (`files`, `unfiled`, name-problem `names`, unreadable issues) can therefore differ in order only; nothing reads them by position.

use crate::names::*;
use crate::source::Entry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

pub const SCORE_EXTENSIONS: [&str; 13] = ["gp", "gp3", "gp4", "gp5", "gpx", "musicxml", "mxl", "mscz", "mid", "pdf", "txt", "abc", "atex"];
pub const AUDIO_EXTENSIONS: [&str; 7] = ["flac", "mp3", "m4a", "aac", "ogg", "opus", "wav"];
pub const RESERVED_TOP_LEVEL: [&str; 9] = ["_library", "soundfonts", "classtab", "profile.json", "packs", "library.json", "blobs", "manifests", "tombstones.json"];

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableEntry {
    pub size: u64,
    pub version: String,
    pub modified_time: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SongState {
    pub fingerprint: String,
    pub kind: String,
    pub files: Vec<(String, u64)>,
}

/// What the device keeps between reads (the JavaScript `state`). Losing it only costs a full listing and re-reading.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub table: BTreeMap<String, TableEntry>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub songs: BTreeMap<String, SongState>,
    #[serde(default)]
    pub hashes: BTreeMap<String, String>,
}

pub struct Options {
    /// The store reads a pack's tail by range (`readPlan.packTail`)
    pub range_read: bool,
    pub cheap_list: bool,
    pub state: Option<State>,
}

pub enum HashOutcome {
    Hash(String),
    /// The bytes are not on this device, or Rust cannot read them: the song is read with the JavaScript code
    NeedsJs(String),
}

#[derive(Debug, Serialize, PartialEq)]
pub struct NeedsJs {
    pub path: String,
    pub reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOut {
    pub path: String,
    pub rel: String,
    pub size: u64,
    pub version: String,
    pub modified_time: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TabFolder {
    pub dir: String,
    pub score: Option<String>,
    pub sync: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StemGroup {
    pub dir: String,
    pub stems_json: Option<String>,
    pub audio: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Parts {
    pub song_json: bool,
    pub book_json: bool,
    pub mpak: Vec<String>,
    pub scores: Vec<String>,
    pub pdfs: Vec<String>,
    pub audio: Vec<String>,
    pub pack_dirs: Vec<String>,
    pub sync: Vec<String>,
    pub other: Vec<String>,
    pub tab_folders: Vec<TabFolder>,
    pub stem_groups: Vec<StemGroup>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootOut {
    pub path: String,
    pub kind: &'static str,
    pub marked: bool,
    pub hidden: bool,
    pub changed: bool,
    pub fingerprint: String,
    pub parent_book: Option<String>,
    pub files: Vec<FileOut>,
    pub parts: Parts,
    pub flags: Vec<Value>,
    pub score_hashes: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct Unfiled {
    pub path: String,
    pub size: u64,
    pub dir: String,
}

#[derive(Serialize)]
pub struct Rename {
    pub from: String,
    pub to: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub songs: usize,
    pub books: usize,
    pub flagged: usize,
    pub unchanged: usize,
    pub unfiled: usize,
    pub unreadable: usize,
    pub reserved_files: usize,
    pub root_files: usize,
    pub invisible: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPlan {
    pub pack_tail: &'static str,
    pub cheap_list: bool,
    pub used_feed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reconciled {
    pub roots: Vec<RootOut>,
    pub songs: Vec<String>,
    pub books: Vec<String>,
    pub unfiled: Vec<Unfiled>,
    pub issues: Vec<Value>,
    pub renames: Vec<Rename>,
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub changed: Vec<String>,
    pub counts: Counts,
    pub read_plan: ReadPlan,
    pub full_listing: bool,
    pub feed_changes: Option<Value>,
    pub state: State,
}

fn file_kind(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower == "song.json" {
        return "song.json";
    }
    if lower == "book.json" {
        return "book.json";
    }
    let ext = ext_of(name);
    if ext == "mpak" {
        "mpak"
    } else if SCORE_EXTENSIONS.contains(&ext.as_str()) {
        "score"
    } else if AUDIO_EXTENSIONS.contains(&ext.as_str()) {
        "audio"
    } else {
        "other"
    }
}

fn hash_key(e: &Entry) -> String {
    format!("{}\u{0}{}\u{0}{}", e.path, e.size, e.version)
}

struct Dir {
    path: String,
    depth: usize,
    names: Vec<String>,
    subdirs: BTreeSet<String>,
}

struct Layout {
    dirs: HashMap<String, Dir>,
}

impl Layout {
    fn has_file(&self, d: &Dir, name: &str) -> bool {
        d.names.iter().any(|n| n.to_lowercase() == name)
    }
    fn is_pack_dir(&self, d: &Dir) -> bool {
        self.has_file(d, "manifest.json") && !self.has_file(d, "song.json") && !self.has_file(d, "book.json")
    }
    fn is_sync_dir(&self, d: &Dir) -> bool {
        base_of(&d.path).to_lowercase() == "sync" && d.subdirs.is_empty() && !d.names.is_empty() && d.names.iter().all(|n| ext_of(n) == "json")
    }
    fn has_content(&self, d: &Dir) -> bool {
        d.names.iter().any(|n| matches!(file_kind(n), "mpak" | "score" | "audio")) || d.subdirs.iter().any(|s| self.is_pack_dir(&self.dirs[s]))
    }
    fn is_stems_dir(&self, d: &Dir) -> bool {
        self.has_file(d, "stems.json") && !self.has_file(d, "song.json") && !self.has_file(d, "book.json") && !self.is_pack_dir(d) && !self.is_sync_dir(d)
    }
    fn is_candidate(&self, d: &Dir) -> bool {
        !self.is_pack_dir(d) && !self.is_sync_dir(d) && !self.is_stems_dir(d) && (self.has_file(d, "song.json") || self.has_file(d, "book.json") || self.has_content(d))
    }
}

struct Rec {
    e: Entry,
    rel: String,
}

struct Root {
    path: String,
    kind: &'static str,
    marked: bool,
    files: Vec<usize>,
    parent_book: Option<String>,
}

fn under<'a>(roots: &'a HashMap<String, Root>, path: &str) -> Option<&'a Root> {
    let mut p = parent_of(path);
    while !p.is_empty() {
        if let Some(r) = roots.get(p) {
            return Some(r);
        }
        p = parent_of(p);
    }
    None
}

pub fn reconcile(listing: Vec<Entry>, opts: Options, hasher: &mut dyn FnMut(&str, &Entry) -> Result<HashOutcome, String>) -> Result<(Reconciled, Vec<NeedsJs>), String> {
    reconcile_with_progress(listing, opts, &mut |_| {}, hasher)
}

pub fn reconcile_with_progress(listing: Vec<Entry>, opts: Options, on_hash_total: &mut dyn FnMut(usize), hasher: &mut dyn FnMut(&str, &Entry) -> Result<HashOutcome, String>) -> Result<(Reconciled, Vec<NeedsJs>), String> {
    let mut prehashed: HashMap<String, HashOutcome> = HashMap::new();
    reconcile_with_batch(listing, opts, &mut |to_hash| {
        on_hash_total(to_hash.len());
        for (key, entry, _) in to_hash {
            prehashed.insert(key.clone(), hasher(&entry.path, entry)?);
        }
        Ok(Some(std::mem::take(&mut prehashed)))
    })?
    .ok_or_else(|| "cancelled".to_string())
}

pub fn reconcile_with_batch(
    listing: Vec<Entry>,
    opts: Options,
    batch_hasher: &mut dyn FnMut(&[(String, Entry, Option<String>)]) -> Result<Option<HashMap<String, HashOutcome>>, String>,
) -> Result<Option<(Reconciled, Vec<NeedsJs>)>, String> {
    let state = opts.state;
    let mut table: BTreeMap<String, TableEntry> = BTreeMap::new();
    let mut listing = listing;
    listing.sort_by(|a, b| cmp16(&a.path, &b.path));
    for e in &listing {
        table.insert(e.path.clone(), TableEntry { size: e.size, version: e.version.clone(), modified_time: e.modified_time.clone() });
    }
    let mut issues: Vec<Value> = Vec::new();
    let reserved_fold: HashSet<String> = RESERVED_TOP_LEVEL.iter().map(|n| fold_name(n)).collect();

    // ---- 1. which files take part
    let mut files: Vec<Entry> = Vec::new();
    let mut unreadable: Vec<(String, String)> = Vec::new();
    let (mut reserved_files, mut root_files, mut invisible) = (0usize, 0usize, 0usize);
    for e in listing {
        if is_invisible_file(&e.path) {
            invisible += 1;
            continue;
        }
        if let Some(reason) = check_store_path(&e.path) {
            unreadable.push((e.path.clone(), reason));
            continue;
        }
        let first = e.path.split('/').next().unwrap_or("");
        if reserved_fold.contains(&fold_name(first)) {
            reserved_files += 1;
            continue;
        }
        if !e.path.contains('/') {
            root_files += 1;
            continue;
        }
        files.push(e);
    }

    // ---- 2. folders
    let mut layout = Layout { dirs: HashMap::new() };
    fn dir_of<'a>(layout: &'a mut Layout, path: &str) -> &'a mut Dir {
        layout.dirs.entry(path.to_string()).or_insert_with(|| Dir { path: path.to_string(), depth: path.split('/').count(), names: Vec::new(), subdirs: BTreeSet::new() })
    }
    for e in &files {
        let segs: Vec<&str> = e.path.split('/').collect();
        for i in 1..segs.len() {
            let p = segs[..i].join("/");
            dir_of(&mut layout, &p);
            if i > 1 {
                dir_of(&mut layout, &segs[..i - 1].join("/")).subdirs.insert(p);
            }
        }
        dir_of(&mut layout, parent_of(&e.path)).names.push(base_of(&e.path).to_string());
    }
    let layout = layout;
    let dirs = &layout.dirs;

    let mut with_candidate_below: HashSet<String> = HashSet::new();
    for d in dirs.values() {
        if !layout.is_candidate(d) {
            continue;
        }
        let mut p = parent_of(&d.path);
        while !p.is_empty() {
            with_candidate_below.insert(p.to_string());
            p = parent_of(p);
        }
    }

    // ---- 3. roots
    let mut roots: HashMap<String, Root> = HashMap::new();
    let mut sorted_dirs: Vec<&Dir> = dirs.values().collect();
    sorted_dirs.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| cmp16(&a.path, &b.path)));
    for d in sorted_dirs {
        if !layout.is_candidate(d) {
            continue;
        }
        let song = layout.has_file(d, "song.json");
        let book = layout.has_file(d, "book.json");
        let marked = song || book;
        if !marked && with_candidate_below.contains(&d.path) {
            continue;
        }
        let holder = under(&roots, &d.path);
        if let Some(h) = holder {
            if h.kind != "book" {
                continue;
            }
            if !marked && !layout.has_content(d) {
                continue;
            }
        }
        let kind = if song && book { "both-markers" } else if book { "book" } else { "song" };
        let parent_book = holder.filter(|h| h.kind == "book").map(|h| h.path.clone());
        roots.insert(d.path.clone(), Root { path: d.path.clone(), kind, marked, files: Vec::new(), parent_book });
    }
    let mut unfiled: Vec<Unfiled> = Vec::new();
    let mut owner_of: Vec<Option<String>> = Vec::with_capacity(files.len());
    for e in &files {
        owner_of.push(under(&roots, &e.path).map(|r| r.path.clone()));
    }
    for (i, owner) in owner_of.iter().enumerate() {
        match owner {
            Some(p) => roots.get_mut(p).unwrap().files.push(i),
            None => unfiled.push(Unfiled { path: files[i].path.clone(), size: files[i].size, dir: parent_of(&files[i].path).to_string() }),
        }
    }

    // ---- 4. what is in each root, flags, fingerprint, scores to hash
    let empty = State::default();
    let prev = state.as_ref().unwrap_or(&empty);
    let mut hashes = prev.hashes.clone();
    let mut live_hash_keys: HashSet<String> = HashSet::new();
    let mut needs_js: Vec<NeedsJs> = Vec::new();
    let mut list: Vec<&Root> = roots.values().collect();
    list.sort_by(|a, b| cmp16(&a.path, &b.path));
    let mut by_fold: Vec<(String, Vec<usize>)> = Vec::new();
    let mut fold_index: HashMap<String, usize> = HashMap::new();
    for (i, r) in list.iter().enumerate() {
        let k = fold_name(&r.path);
        let at = *fold_index.entry(k.clone()).or_insert_with(|| {
            by_fold.push((k, Vec::new()));
            by_fold.len() - 1
        });
        by_fold[at].1.push(i);
    }

    struct Prepared<'a> {
        r: &'a Root,
        recs: Vec<Rec>,
        parts: Parts,
        flags: Vec<Value>,
        hidden: bool,
        fingerprint: String,
        changed: bool,
    }
    let mut prepared: Vec<Prepared> = Vec::new();
    for r in &list {
        let prefix = format!("{}/", r.path);
        let recs: Vec<Rec> = r.files.iter().map(|&i| Rec { e: files[i].clone(), rel: files[i].path[prefix.len()..].to_string() }).collect();
        let mut tabs: BTreeMap<String, TabFolder> = BTreeMap::new();
        let mut groups: BTreeMap<String, StemGroup> = BTreeMap::new();
        let mut score_and_stems: BTreeSet<String> = BTreeSet::new();
        let sub = |top: &str| dirs.get(&format!("{}/{}", r.path, top));
        let stem_group_of = |top: &str, score_and_stems: &mut BTreeSet<String>| -> bool {
            if r.kind != "song" || top.to_lowercase() == "sync" {
                return false;
            }
            let Some(d) = sub(top) else { return false };
            if layout.is_pack_dir(d) || layout.is_sync_dir(d) || layout.has_file(d, "song.json") || layout.has_file(d, "book.json") || !layout.has_file(d, "stems.json") {
                return false;
            }
            if d.names.iter().any(|n| file_kind(n) == "score") {
                score_and_stems.insert(top.to_string());
                return false;
            }
            true
        };
        let tab_folder_of = |top: &str| -> bool {
            if r.kind != "song" || top.to_lowercase() == "sync" {
                return false;
            }
            let Some(d) = sub(top) else { return false };
            if layout.is_pack_dir(d) || layout.is_sync_dir(d) || layout.has_file(d, "song.json") || layout.has_file(d, "book.json") || layout.has_file(d, "stems.json") {
                return false;
            }
            d.names.iter().filter(|n| file_kind(n) == "score").count() == 1
        };
        let mut parts = Parts::default();
        let mut nested: BTreeSet<String> = BTreeSet::new();
        let mut pack_dirs: BTreeSet<String> = BTreeSet::new();
        for f in &recs {
            let rel = f.rel.as_str();
            let Some(slash) = rel.find('/') else {
                match file_kind(rel) {
                    "song.json" => parts.song_json = true,
                    "book.json" => parts.book_json = true,
                    "mpak" => parts.mpak.push(rel.to_string()),
                    "score" => (if r.kind == "book" && ext_of(rel) == "pdf" { &mut parts.pdfs } else { &mut parts.scores }).push(rel.to_string()),
                    "audio" => parts.audio.push(rel.to_string()),
                    _ => parts.other.push(rel.to_string()),
                }
                continue;
            };
            let top = &rel[..slash];
            if stem_group_of(top, &mut score_and_stems) {
                let g = groups.entry(top.to_string()).or_insert_with(|| StemGroup { dir: top.to_string(), ..Default::default() });
                let rest = &rel[slash + 1..];
                if let Some(i) = rest.find('/') {
                    nested.insert(format!("{top}/{}", &rest[..i]));
                    parts.other.push(rel.to_string());
                } else if rest.to_lowercase() == "stems.json" {
                    g.stems_json = Some(rel.to_string());
                } else if file_kind(rest) == "audio" {
                    g.audio.push(rel.to_string());
                } else {
                    parts.other.push(rel.to_string());
                }
                continue;
            }
            if tab_folder_of(top) {
                let tab = tabs.entry(top.to_string()).or_insert_with(|| TabFolder { dir: top.to_string(), ..Default::default() });
                let rest = &rel[slash + 1..];
                match rest.find('/') {
                    None => {
                        if file_kind(rest) == "score" {
                            tab.score = Some(rel.to_string());
                        } else {
                            parts.other.push(rel.to_string());
                        }
                    }
                    Some(inner) => {
                        let inner_dir = dirs.get(&format!("{}/{top}/{}", r.path, &rest[..inner]));
                        if inner_dir.is_some_and(|s| layout.is_sync_dir(s)) && !rest[inner + 1..].contains('/') {
                            tab.sync.push(rel.to_string());
                        } else {
                            nested.insert(format!("{top}/{}", &rest[..inner]));
                            parts.other.push(rel.to_string());
                        }
                    }
                }
                continue;
            }
            let d = sub(top);
            if d.is_some_and(|d| layout.is_sync_dir(d)) && !rel[slash + 1..].contains('/') {
                parts.sync.push(rel.to_string());
            } else if d.is_some_and(|d| layout.is_pack_dir(d)) {
                pack_dirs.insert(top.to_string());
            } else {
                nested.insert(top.to_string());
                parts.other.push(rel.to_string());
            }
        }
        parts.pack_dirs = pack_dirs.into_iter().collect();
        sort16(&mut parts.pack_dirs);
        for list in [&mut parts.mpak, &mut parts.scores, &mut parts.pdfs, &mut parts.audio, &mut parts.sync, &mut parts.other] {
            sort16(list);
        }
        parts.stem_groups = groups.into_values().collect();
        parts.stem_groups.sort_by(|a, b| cmp16(&a.dir, &b.dir));
        for g in &mut parts.stem_groups {
            sort16(&mut g.audio);
        }
        parts.tab_folders = tabs.into_values().collect();
        parts.tab_folders.sort_by(|a, b| cmp16(&a.dir, &b.dir));
        for t in &mut parts.tab_folders {
            sort16(&mut t.sync);
        }

        let mut flags: Vec<Value> = Vec::new();
        if r.kind == "both-markers" {
            flags.push(json!({ "code": "both-markers" }));
        }
        let mut nested: Vec<String> = nested.into_iter().collect();
        sort16(&mut nested);
        for dir in nested {
            flags.push(json!({ "code": "nested-folder", "dir": dir }));
        }
        let mut both: Vec<String> = score_and_stems.into_iter().collect();
        sort16(&mut both);
        for dir in both {
            flags.push(json!({ "code": "stem-group-and-score", "dir": dir }));
        }
        let mut name_issues: Vec<Value> = Vec::new();
        let mut note = |name: &str, folder: bool| {
            let p = layout_name_problems(name, folder);
            if !p.is_empty() {
                name_issues.push(json!({ "name": name, "problems": p }));
            }
        };
        for seg in r.path.split('/') {
            note(seg, true);
        }
        for dir in parts.tab_folders.iter().map(|t| &t.dir).chain(parts.stem_groups.iter().map(|g| &g.dir)) {
            note(dir, true);
        }
        for f in &recs {
            let p = layout_name_problems(base_of(&f.e.path), false);
            if !p.is_empty() {
                name_issues.push(json!({ "name": f.rel, "problems": p }));
            }
        }
        if !name_issues.is_empty() {
            flags.push(json!({ "code": "name-problem", "names": name_issues }));
        }

        let twins = &by_fold[fold_index[&fold_name(&r.path)]].1;
        let mut hidden = false;
        if twins.len() > 1 {
            let mut order: Vec<String> = twins.iter().map(|&i| list[i].path.clone()).collect();
            sort16(&mut order);
            if r.path != order[0] {
                hidden = true;
            }
            flags.push(json!({ "code": "case-twin", "paths": order, "shown": order[0] }));
        }
        let fingerprint = listing_fingerprint(recs.iter().map(|f| (f.e.path.as_str(), f.e.size, f.e.version.as_str())));
        let changed = prev.songs.get(&r.path).map_or(true, |b| b.fingerprint != fingerprint);
        prepared.push(Prepared { r, recs, parts, flags, hidden, fingerprint, changed });
    }
    let mut to_hash: Vec<(String, Entry, Option<String>)> = Vec::new();
    let mut seen_hash_keys: HashSet<String> = HashSet::new();
    for p in &prepared {
        if p.r.kind == "song" || p.r.kind == "book" {
            let song_dir = if p.r.kind == "song" && p.parts.song_json { Some(p.r.path.clone()) } else { None };
            for rel in p.parts.scores.iter().chain(p.parts.tab_folders.iter().filter_map(|t| t.score.as_ref())) {
                let f = p.recs.iter().find(|x| &x.rel == rel).unwrap();
                let key = hash_key(&f.e);
                if hashes.get(&key).map_or(true, |h| h.is_empty()) && seen_hash_keys.insert(key.clone()) {
                    to_hash.push((key, f.e.clone(), song_dir.clone()));
                }
            }
        }
    }
    let Some(mut prehashed) = batch_hasher(&to_hash)? else {
        return Ok(None);
    };

    let mut out_roots: Vec<RootOut> = Vec::with_capacity(prepared.len());
    for Prepared { r, recs, parts, flags, hidden, fingerprint, changed } in prepared {
        let mut score_hashes: BTreeMap<String, String> = BTreeMap::new();
        if r.kind == "song" || r.kind == "book" {
            let rels: Vec<&String> = parts.scores.iter().chain(parts.tab_folders.iter().filter_map(|t| t.score.as_ref())).collect();
            for rel in rels {
                let f = recs.iter().find(|x| &x.rel == rel).unwrap();
                let key = hash_key(&f.e);
                live_hash_keys.insert(key.clone());
                if hashes.get(&key).map_or(true, |h| h.is_empty()) {
                    if let Some(outcome) = prehashed.remove(&key) {
                        match outcome {
                            HashOutcome::Hash(h) => {
                                hashes.insert(key.clone(), h);
                            }
                            HashOutcome::NeedsJs(reason) => needs_js.push(NeedsJs { path: f.e.path.clone(), reason }),
                        }
                    }
                }
                if let Some(h) = hashes.get(&key).filter(|h| !h.is_empty()) {
                    score_hashes.insert(rel.clone(), h.clone());
                }
            }
        }
        out_roots.push(RootOut {
            path: r.path.clone(),
            kind: r.kind,
            marked: r.marked,
            hidden,
            changed,
            fingerprint,
            parent_book: r.parent_book.clone(),
            files: recs.iter().map(|f| FileOut { path: f.e.path.clone(), rel: f.rel.clone(), size: f.e.size, version: f.e.version.clone(), modified_time: f.e.modified_time.clone() }).collect(),
            parts,
            flags,
            score_hashes,
        });
    }
    hashes.retain(|k, _| live_hash_keys.contains(k));

    // ---- 5. outside renames: a folder gone and one appeared with the same relative names and sizes
    let signature = |files: &[(String, u64)]| {
        let mut parts: Vec<String> = files.iter().map(|(rel, size)| format!("{rel}\u{0}{size}")).collect();
        sort16(&mut parts);
        parts.join("\u{1}")
    };
    let current_paths: HashSet<&str> = out_roots.iter().map(|r| r.path.as_str()).collect();
    let vanished: Vec<&String> = prev.songs.keys().filter(|p| !current_paths.contains(p.as_str())).collect();
    let appeared: Vec<&RootOut> = out_roots.iter().filter(|r| !prev.songs.contains_key(&r.path)).collect();
    let mut gone: Vec<(String, Vec<&String>)> = Vec::new();
    for p in &vanished {
        let f = &prev.songs[*p].files;
        if f.is_empty() || f.iter().map(|x| x.1).sum::<u64>() == 0 {
            continue;
        }
        let sig = signature(f);
        match gone.iter_mut().find(|g| g.0 == sig) {
            Some(g) => g.1.push(p),
            None => gone.push((sig, vec![p])),
        }
    }
    let mut came: HashMap<String, Vec<&RootOut>> = HashMap::new();
    for r in &appeared {
        if r.files.is_empty() || r.files.iter().map(|x| x.size).sum::<u64>() == 0 {
            continue;
        }
        let rels: Vec<(String, u64)> = r.files.iter().map(|f| (f.rel.clone(), f.size)).collect();
        came.entry(signature(&rels)).or_default().push(r);
    }
    let mut renames: Vec<Rename> = Vec::new();
    for (sig, from) in &gone {
        if let Some(to) = came.get(sig) {
            if from.len() == 1 && to.len() == 1 {
                renames.push(Rename { from: from[0].clone(), to: to[0].path.clone() });
            }
        }
    }
    renames.sort_by(|a, b| cmp16(&a.from, &b.from));
    let renamed_from: HashSet<&str> = renames.iter().map(|r| r.from.as_str()).collect();
    let renamed_to: HashSet<&str> = renames.iter().map(|r| r.to.as_str()).collect();
    let mut removed: Vec<String> = vanished.iter().filter(|p| !renamed_from.contains(p.as_str())).map(|p| (*p).clone()).collect();
    sort16(&mut removed);
    let added: Vec<String> = appeared.iter().map(|r| r.path.clone()).filter(|p| !renamed_to.contains(p.as_str())).collect();

    for (_, group) in &by_fold {
        if group.len() > 1 {
            let mut paths: Vec<String> = group.iter().map(|&i| list[i].path.clone()).collect();
            sort16(&mut paths);
            issues.push(json!({ "code": "case-twin", "paths": paths }));
        }
    }
    for (path, reason) in &unreadable {
        issues.push(json!({ "code": "unreadable-name", "path": path, "reason": reason }));
    }

    let next_songs: BTreeMap<String, SongState> =
        out_roots.iter().map(|r| (r.path.clone(), SongState { fingerprint: r.fingerprint.clone(), kind: r.kind.to_string(), files: r.files.iter().map(|f| (f.rel.clone(), f.size)).collect() })).collect();
    let of_kind = |k: &str| out_roots.iter().filter(|r| r.kind == k).map(|r| r.path.clone()).collect::<Vec<_>>();
    let (songs, books) = (of_kind("song"), of_kind("book"));
    let counts = Counts {
        songs: songs.len(),
        books: books.len(),
        flagged: out_roots.iter().filter(|r| !r.flags.is_empty()).count(),
        unchanged: out_roots.iter().filter(|r| !r.changed).count(),
        unfiled: unfiled.len(),
        unreadable: unreadable.len(),
        reserved_files,
        root_files,
        invisible,
    };
    let changed: Vec<String> = out_roots.iter().filter(|r| r.changed).map(|r| r.path.clone()).collect();
    let result = Reconciled {
        songs,
        books,
        unfiled,
        issues,
        renames,
        added,
        removed,
        changed,
        counts,
        read_plan: ReadPlan { pack_tail: if opts.range_read { "range" } else { "whole" }, cheap_list: opts.cheap_list, used_feed: false },
        full_listing: true,
        feed_changes: None,
        state: State { table, token: None, songs: next_songs, hashes },
        roots: out_roots,
    };
    Ok(Some((result, needs_js)))
}
