//! Validation of manifest.json, sync files and beat files: a port of src/mpak/core/check.js. The same checks in the same order, with
//! the same error strings (they end up in a pack's warnings and errors, which the page shows).
//!
//! One thing is left to the JavaScript code: a score format, anchor type or similar that is a name every JavaScript object has
//! (`toString`, `constructor`): the JavaScript answers differently there by accident. `tainted` is set when that happens.

use crate::jsval::*;
use serde_json::Value;

fn id_ok(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn sha_ok(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn uuid_ok(s: &str) -> bool {
    let groups: Vec<&str> = s.split('-').collect();
    groups.len() == 5 && [8, 4, 4, 4, 12].iter().zip(&groups).all(|(n, g)| g.len() == *n && g.bytes().all(|b| b.is_ascii_hexdigit()))
}
fn yt_ok(s: &str) -> bool {
    s.len() == 11 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn tuning_ok(s: &str) -> bool {
    // ^[A-G][#b]?(-?[0-9])?$
    let b = s.as_bytes();
    let mut i = 0;
    if b.is_empty() || !(b'A'..=b'G').contains(&b[0]) {
        return false;
    }
    i += 1;
    if i < b.len() && (b[i] == b'#' || b[i] == b'b') {
        i += 1;
    }
    if i < b.len() && b[i] == b'-' {
        i += 1;
        if i >= b.len() {
            return false;
        }
    }
    if i < b.len() {
        if !b[i].is_ascii_digit() {
            return false;
        }
        i += 1;
    }
    i == b.len()
}
fn date_ok(s: &str) -> bool {
    // ^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$
    let b = s.as_bytes();
    let d = |i: usize| b.get(i).is_some_and(u8::is_ascii_digit);
    let is = |i: usize, c: u8| b.get(i) == Some(&c);
    if !(d(0) && d(1) && d(2) && d(3) && is(4, b'-') && d(5) && d(6) && is(7, b'-') && d(8) && d(9)) {
        return false;
    }
    if !(matches!(b.get(10), Some(b'T' | b't' | b' ')) && d(11) && d(12) && is(13, b':') && d(14) && d(15) && is(16, b':') && d(17) && d(18)) {
        return false;
    }
    let mut i = 19;
    if is(i, b'.') {
        i += 1;
        let start = i;
        while d(i) {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    match b.get(i) {
        Some(b'Z' | b'z') => i + 1 == b.len(),
        Some(b'+' | b'-') => d(i + 1) && d(i + 2) && is(i + 3, b':') && d(i + 4) && d(i + 5) && i + 6 == b.len(),
        _ => false,
    }
}

/// The archive path rule of the schema: `^(?!\/)(?!.*(^|\/)\.\.(\/|$))(?!.*\/\/)(?!.*\\)[^\u0000-\u001f]+$` with the `u` flag. The `.` in
/// the lookaheads does not match a line terminator, so each of them looks only as far as the first one.
pub fn path_ok(s: &str) -> bool {
    if s.is_empty() || s.starts_with('/') || s.chars().any(|c| c <= '\u{1f}') {
        return false;
    }
    let line_end = s.find(['\n', '\r', '\u{2028}', '\u{2029}']).unwrap_or(s.len());
    let line = &s[..line_end];
    if line.contains('\\') || line.contains("//") {
        return false;
    }
    let tail_ok = |after: usize| after == s.len() || s.as_bytes().get(after) == Some(&b'/');
    if s.starts_with("..") && tail_ok(2) {
        return false;
    }
    for (i, _) in line.match_indices('/') {
        if s[i + 1..].starts_with("..") && tail_ok(i + 3) {
            return false;
        }
    }
    true
}

const ANCHOR_FORMATS: [(&str, &str); 13] = [
    ("gp3", "bar"), ("gp4", "bar"), ("gp5", "bar"), ("gp", "bar"), ("gpx", "bar"), ("musicxml", "bar"), ("mxl", "bar"), ("mscz", "bar"),
    ("midi", "tick"), ("abc", "text"), ("alphatex", "bar"), ("pdf", "pdf"), ("txt", "text"),
];
pub fn anchor_of(format: &str) -> Option<&'static str> {
    ANCHOR_FORMATS.iter().find(|(f, _)| *f == format).map(|(_, a)| *a)
}
const ANCHOR_LIST: &str = "gp3, gp4, gp5, gp, gpx, musicxml, mxl, mscz, midi, abc, alphatex, pdf, txt";

pub struct Checker {
    pub errs: Vec<String>,
    pub tainted: bool,
}

impl Checker {
    fn new() -> Self {
        Checker { errs: Vec::new(), tainted: false }
    }
    fn ck(&mut self, path: &str, ok: bool, m: &str) -> bool {
        if !ok {
            self.errs.push(format!("{path}: {m}"));
        }
        ok
    }
    /// `name in OBJECT_WITH_THESE_KEYS`, noting the names every object has
    fn key_in(&mut self, v: Option<&Value>, keys: &[&str]) -> bool {
        match v {
            Some(Value::String(s)) => {
                if is_object_prototype_name(s) {
                    self.tainted = true;
                }
                keys.contains(&s.as_str())
            }
            Some(Value::Array(_) | Value::Object(_)) => {
                self.tainted = true;
                false
            }
            _ => false,
        }
    }
}

fn s_ok(v: Option<&Value>, f: fn(&str) -> bool) -> bool {
    matches!(v, Some(Value::String(s)) if f(s))
}
fn nonneg_int(v: Option<&Value>) -> bool {
    is_int(v) && as_f64(v).unwrap() >= 0.0
}
fn ge_int(v: Option<&Value>, min: f64) -> bool {
    is_int(v) && as_f64(v).unwrap() >= min
}
fn obj(v: &Value) -> Option<&Obj> {
    v.as_object()
}
fn has(o: &Obj, k: &str) -> bool {
    o.contains_key(k)
}
fn is_bool(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(_)))
}
fn all_distinct_strings(v: &[Value], f: fn(&str) -> bool) -> bool {
    let mut seen = std::collections::HashSet::new();
    v.iter().all(|x| matches!(x, Value::String(s) if f(s))) && v.iter().all(|x| seen.insert(x.as_str().unwrap().to_string()))
}
fn all_distinct_nonneg_ints(v: &[Value]) -> bool {
    let mut seen = std::collections::HashSet::new();
    v.iter().all(|n| nonneg_int(Some(n))) && v.iter().all(|n| seen.insert(number_to_string(as_f64(Some(n)).unwrap())))
}

fn check_source(c: &mut Checker, s: &Value, at: &str) {
    let Some(o) = obj(s) else {
        c.ck(at, false, "must be an object");
        return;
    };
    c.ck(&format!("{at}/type"), matches!(o.get("type"), Some(Value::String(t)) if !t.is_empty()), "must be a non-empty string");
    if has(o, "id") {
        c.ck(&format!("{at}/id"), s_ok(o.get("id"), id_ok), "must be an id");
    }
    if has(o, "offsetMs") {
        c.ck(&format!("{at}/offsetMs"), is_num(o.get("offsetMs")), "must be a number");
    }
    if has(o, "durationMs") {
        c.ck(&format!("{at}/durationMs"), is_num(o.get("durationMs")) && as_f64(o.get("durationMs")).unwrap() >= 0.0, "must be a number >= 0");
    }
    if has(o, "sha256") {
        c.ck(&format!("{at}/sha256"), s_ok(o.get("sha256"), sha_ok), "must be lowercase hex sha256");
    }
    if has(o, "size") {
        c.ck(&format!("{at}/size"), nonneg_int(o.get("size")), "must be an integer >= 0");
    }
    if has(o, "derivedFrom") {
        c.ck(&format!("{at}/derivedFrom"), s_ok(o.get("derivedFrom"), id_ok), "must be an id");
    }
    match o.get("type").and_then(Value::as_str) {
        Some("embedded") => {
            if has(o, "score") {
                c.ck(&format!("{at}/score"), s_ok(o.get("score"), id_ok), "must be a score id");
            }
        }
        Some("file") => {
            c.ck(&format!("{at}/path"), s_ok(o.get("path"), path_ok), "is required and must be an archive path");
            if has(o, "mime") {
                c.ck(&format!("{at}/mime"), is_str(o.get("mime")), "must be a string");
            }
        }
        Some("youtube") => {
            c.ck(&format!("{at}/videoId"), s_ok(o.get("videoId"), yt_ok), "is required and must be 11 characters of A-Z a-z 0-9 _ -");
        }
        Some("url") => {
            c.ck(&format!("{at}/url"), matches!(o.get("url"), Some(Value::String(u)) if u.starts_with("http://") || u.starts_with("https://")), "is required and must start with http:// or https://");
            if has(o, "mime") {
                c.ck(&format!("{at}/mime"), is_str(o.get("mime")), "must be a string");
            }
        }
        _ => {}
    }
}

fn check_stem_info(c: &mut Checker, st: &Value, at: &str) {
    let Some(o) = obj(st) else {
        c.ck(at, false, "must be an object");
        return;
    };
    if has(o, "instrument") {
        c.ck(&format!("{at}/instrument"), is_str(o.get("instrument")), "must be a string");
    }
    if has(o, "track") {
        c.ck(&format!("{at}/track"), nonneg_int(o.get("track")), "must be an integer >= 0");
    }
    if has(o, "trackName") {
        c.ck(&format!("{at}/trackName"), is_str(o.get("trackName")), "must be a string");
    }
}

fn check_recording(c: &mut Checker, r: &Value, at: &str) {
    let Some(o) = obj(r) else {
        c.ck(at, false, "must be an object");
        return;
    };
    c.ck(&format!("{at}/id"), s_ok(o.get("id"), id_ok), "is required and must be an id");
    c.ck(&format!("{at}/role"), matches!(o.get("role"), Some(Value::String(s)) if !s.is_empty()), "is required and must be a non-empty string");
    if has(o, "label") {
        c.ck(&format!("{at}/label"), is_str(o.get("label")), "must be a string");
    }
    let sources = o.get("sources").and_then(Value::as_array);
    if c.ck(&format!("{at}/sources"), sources.is_some(), "is required and must be an array") {
        for (i, s) in sources.unwrap().iter().enumerate() {
            check_source(c, s, &format!("{at}/sources/{i}"));
        }
    }
    if has(o, "sync") && c.ck(&format!("{at}/sync"), is_obj(o.get("sync")), "must be an object mapping score ids to archive paths") {
        for (k, v) in js_entries(o["sync"].as_object().unwrap()) {
            c.ck(&format!("{at}/sync/{k}"), id_ok(k), "the key must be a score id");
            c.ck(&format!("{at}/sync/{k}"), s_ok(Some(v), path_ok), "must be an archive path");
        }
    }
    if has(o, "syncFrom") {
        c.ck(&format!("{at}/syncFrom"), s_ok(o.get("syncFrom"), id_ok), "must be an id");
    }
    if has(o, "syncOffsetMs") {
        c.ck(&format!("{at}/syncOffsetMs"), is_int(o.get("syncOffsetMs")), "must be an integer");
    }
    if has(o, "beats") {
        c.ck(&format!("{at}/beats"), s_ok(o.get("beats"), path_ok), "must be an archive path");
    }
    if has(o, "without") {
        let ok = matches!(o.get("without"), Some(Value::Array(a)) if all_distinct_strings(a, id_ok));
        c.ck(&format!("{at}/without"), ok, "must be an array of distinct ids");
    }
    if has(o, "stemOf") {
        c.ck(&format!("{at}/stemOf"), s_ok(o.get("stemOf"), id_ok), "must be an id");
    }
    if has(o, "stemsComplete") {
        c.ck(&format!("{at}/stemsComplete"), is_bool(o.get("stemsComplete")), "must be a boolean");
    }
    if has(o, "stem") {
        check_stem_info(c, &o["stem"], &format!("{at}/stem"));
    }
    if has(o, "stems") {
        let stems = o.get("stems").and_then(Value::as_array).filter(|a| !a.is_empty());
        if c.ck(&format!("{at}/stems"), stems.is_some(), "must be a non-empty array") {
            for (i, st) in stems.unwrap().iter().enumerate() {
                let sat = format!("{at}/stems/{i}");
                let Some(so) = obj(st) else {
                    c.ck(&sat, false, "must be an object");
                    continue;
                };
                c.ck(&format!("{sat}/id"), s_ok(so.get("id"), id_ok), "is required and must be an id");
                if has(so, "label") {
                    c.ck(&format!("{sat}/label"), is_str(so.get("label")), "must be a string");
                }
                let srcs = so.get("sources").and_then(Value::as_array);
                if c.ck(&format!("{sat}/sources"), srcs.is_some(), "is required and must be an array") {
                    for (j, s) in srcs.unwrap().iter().enumerate() {
                        check_source(c, s, &format!("{sat}/sources/{j}"));
                    }
                }
                if has(so, "stem") {
                    check_stem_info(c, &so["stem"], &format!("{sat}/stem"));
                }
            }
            c.ck(&format!("{at}/role"), o.get("role").and_then(Value::as_str) != Some("stem"), "must not be \"stem\" when stems is present");
        }
    }
    if has(o, "scoreTracks") && c.ck(&format!("{at}/scoreTracks"), is_obj(o.get("scoreTracks")), "must be an object mapping score ids to track lists") {
        for (k, v) in js_entries(o["scoreTracks"].as_object().unwrap()) {
            let p = format!("{at}/scoreTracks/{k}");
            c.ck(&p, id_ok(k), "the key must be a score id");
            let Some(vo) = obj(v) else {
                c.ck(&p, false, "must be an object");
                continue;
            };
            c.ck(&p, has(vo, "omits") != has(vo, "only"), "must have exactly one of omits and only");
            for f in ["omits", "only"] {
                if has(vo, f) {
                    let ok = matches!(vo.get(f), Some(Value::Array(a)) if all_distinct_nonneg_ints(a));
                    c.ck(&format!("{p}/{f}"), ok, "must be an array of distinct integers >= 0");
                }
            }
            if has(vo, "names") {
                let ok = matches!(vo.get("names"), Some(Value::Array(a)) if a.iter().all(Value::is_string));
                c.ck(&format!("{p}/names"), ok, "must be an array of strings");
            }
        }
    }
    if has(o, "syncOffsetMs") {
        c.ck(at, has(o, "syncFrom"), "syncOffsetMs requires syncFrom");
    }
}

fn check_score(c: &mut Checker, t: &Value, at: &str) {
    let Some(o) = obj(t) else {
        c.ck(at, false, "must be an object");
        return;
    };
    c.ck(&format!("{at}/id"), s_ok(o.get("id"), id_ok), "is required and must be an id");
    if has(o, "label") {
        c.ck(&format!("{at}/label"), is_str(o.get("label")), "must be a string");
    }
    let (has_path, has_ext) = (has(o, "path"), has(o, "externalPath"));
    c.ck(at, has_path != has_ext, "must have either path or externalPath, not both");
    if has_path {
        c.ck(&format!("{at}/path"), s_ok(o.get("path"), path_ok), "must be an archive path");
    }
    if has_ext {
        c.ck(&format!("{at}/externalPath"), s_ok(o.get("externalPath"), path_ok), "must be a relative path");
    }
    let keys: Vec<&str> = ANCHOR_FORMATS.iter().map(|(f, _)| *f).collect();
    let in_anchor = is_str(o.get("format")) && c.key_in(o.get("format"), &keys);
    c.ck(&format!("{at}/format"), in_anchor, &format!("is required and must be one of {ANCHOR_LIST}"));
    if (has_ext || has(o, "startPage") || has(o, "endPage")) && has(o, "format") {
        c.ck(&format!("{at}/format"), o.get("format").and_then(Value::as_str) == Some("pdf"), "must be \"pdf\" when externalPath, startPage or endPage is present");
    }
    c.ck(&format!("{at}/sha256"), s_ok(o.get("sha256"), sha_ok), "is required and must be lowercase hex sha256");
    if has(o, "size") {
        c.ck(&format!("{at}/size"), nonneg_int(o.get("size")), "must be an integer >= 0");
    }
    if has(o, "name") {
        c.ck(&format!("{at}/name"), is_str(o.get("name")), "must be a string");
    }
    if has(o, "origin") {
        c.ck(&format!("{at}/origin"), matches!(o.get("origin"), Some(Value::String(s)) if !s.is_empty()), "must be a non-empty string");
    }
    for k in ["pages", "startPage", "endPage"] {
        if has(o, k) {
            c.ck(&format!("{at}/{k}"), ge_int(o.get(k), 1.0), "must be an integer >= 1");
        }
    }
    if has(o, "instruments") {
        let arr = o.get("instruments").and_then(Value::as_array);
        if c.ck(&format!("{at}/instruments"), arr.is_some(), "must be an array") {
            for (i, ins) in arr.unwrap().iter().enumerate() {
                let p = format!("{at}/instruments/{i}");
                let Some(io) = obj(ins) else {
                    c.ck(&p, false, "must be an object");
                    continue;
                };
                if has(io, "name") {
                    c.ck(&format!("{p}/name"), matches!(io.get("name"), Some(Value::String(s)) if !s.is_empty()), "must be a non-empty string");
                }
                if has(io, "tuning") {
                    let ok = matches!(io.get("tuning"), Some(Value::Array(a)) if !a.is_empty() && a.iter().all(|n| matches!(n, Value::String(s) if tuning_ok(s))));
                    c.ck(&format!("{p}/tuning"), ok, "must be a non-empty array of pitch names");
                }
                if has(io, "capo") {
                    c.ck(&format!("{p}/capo"), ge_int(io.get("capo"), 1.0), "must be an integer >= 1");
                }
            }
        }
    }
}

fn manifest_schema_errors(c: &mut Checker, m: &Value) {
    let Some(o) = obj(m) else {
        c.ck("<root>", false, "must be an object");
        return;
    };
    c.ck("/format", o.get("format").and_then(Value::as_str) == Some("mpak"), "must be \"mpak\"");
    c.ck("/version", num_eq(o.get("version"), 1.0), "must be 1");
    c.ck("/scores", has(o, "scores"), "is required");
    if has(o, "id") {
        c.ck("/id", s_ok(o.get("id"), id_ok), "must be 1 to 64 of A-Z a-z 0-9 _ -");
    }
    if has(o, "createdAt") {
        c.ck("/createdAt", s_ok(o.get("createdAt"), date_ok), "must be a date-time");
    }
    if has(o, "generator") && c.ck("/generator", is_obj(o.get("generator")), "must be an object") {
        let g = o["generator"].as_object().unwrap();
        c.ck("/generator/name", matches!(g.get("name"), Some(Value::String(s)) if !s.is_empty()), "is required and must be a non-empty string");
        if has(g, "version") {
            c.ck("/generator/version", is_str(g.get("version")), "must be a string");
        }
    }
    if has(o, "entries") && c.ck("/entries", is_obj(o.get("entries")), "must be an object mapping archive paths to { size, sha256 }") {
        for (k, v) in js_entries(o["entries"].as_object().unwrap()) {
            let p = format!("/entries/{k}");
            c.ck(&p, path_ok(k), "the key must be an archive path");
            let Some(vo) = obj(v) else {
                c.ck(&p, false, "must be an object");
                continue;
            };
            c.ck(&format!("{p}/size"), nonneg_int(vo.get("size")), "is required and must be an integer >= 0");
            c.ck(&format!("{p}/sha256"), s_ok(vo.get("sha256"), sha_ok), "is required and must be lowercase hex sha256");
        }
    }
    if has(o, "song") && c.ck("/song", is_obj(o.get("song")), "must be an object") {
        let s = o["song"].as_object().unwrap();
        for k in ["title", "artist", "composer", "album"] {
            if has(s, k) {
                c.ck(&format!("/song/{k}"), is_str(s.get(k)), "must be a string");
            }
        }
        if has(s, "year") {
            c.ck("/song/year", is_int(s.get("year")), "must be an integer");
        }
        for k in ["genre", "publisher"] {
            if has(s, k) {
                c.ck(&format!("/song/{k}"), is_str(s.get(k)), "must be a string");
            }
        }
        for k in ["trackNumber", "mediumNumber", "length"] {
            if has(s, k) {
                c.ck(&format!("/song/{k}"), nonneg_int(s.get(k)), "must be an integer >= 0");
            }
        }
        if has(s, "ids") && c.ck("/song/ids", is_obj(s.get("ids")), "must be an object") {
            let ids = s["ids"].as_object().unwrap();
            if has(ids, "isrc") {
                c.ck("/song/ids/isrc", is_str(ids.get("isrc")), "must be a string");
            }
            if has(ids, "musicbrainz") && c.ck("/song/ids/musicbrainz", is_obj(ids.get("musicbrainz")), "must be an object") {
                let mb = ids["musicbrainz"].as_object().unwrap();
                for k in ["recording", "artist", "release", "releaseGroup"] {
                    if has(mb, k) {
                        c.ck(&format!("/song/ids/musicbrainz/{k}"), s_ok(mb.get(k), uuid_ok), "must be a UUID");
                    }
                }
            }
        }
    }
    if has(o, "scores") {
        let scores = o.get("scores").and_then(Value::as_array).filter(|a| !a.is_empty());
        if c.ck("/scores", scores.is_some(), "must be an array with at least one score") {
            for (i, t) in scores.unwrap().iter().enumerate() {
                check_score(c, t, &format!("/scores/{i}"));
                if let Some(to) = obj(t) {
                    if has(to, "alternates") {
                        let alts = to.get("alternates").and_then(Value::as_array);
                        if c.ck(&format!("/scores/{i}/alternates"), alts.is_some(), "must be an array") {
                            for (j, a) in alts.unwrap().iter().enumerate() {
                                check_score(c, a, &format!("/scores/{i}/alternates/{j}"));
                            }
                        }
                    }
                }
            }
        }
    }
    if has(o, "recordings") {
        let recs = o.get("recordings").and_then(Value::as_array);
        if c.ck("/recordings", recs.is_some(), "must be an array") {
            for (i, r) in recs.unwrap().iter().enumerate() {
                check_recording(c, r, &format!("/recordings/{i}"));
            }
        }
    }
}

fn str_of<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}
fn arr_of<'a>(o: &'a Obj, k: &str) -> &'a [Value] {
    o.get(k).and_then(Value::as_array).map_or(&[], |a| a.as_slice())
}

/// Rules a JSON Schema cannot express: unique ids, references, sync chains, cross-field page bounds. Runs after the schema errors are empty.
fn manifest_rule_errors(m: &Obj) -> Vec<String> {
    let mut errs: Vec<String> = Vec::new();
    let recs: Vec<&Obj> = arr_of(m, "recordings").iter().filter_map(Value::as_object).collect();
    let scores: Vec<&Obj> = arr_of(m, "scores").iter().filter_map(Value::as_object).collect();
    let sids: Vec<&str> = scores.iter().filter_map(|t| str_of(t, "id")).collect();
    let mut all_ids: Vec<&str> = Vec::new();
    for t in &scores {
        let mut parts: Vec<(&Obj, String)> = vec![(*t, format!("score {}", str_of(t, "id").unwrap_or("undefined")))];
        for a in arr_of(t, "alternates").iter().filter_map(Value::as_object) {
            parts.push((a, format!("alternate {}", str_of(a, "id").unwrap_or("undefined"))));
        }
        for (i, (x, name)) in parts.iter().enumerate() {
            all_ids.push(str_of(x, "id").unwrap_or(""));
            let n = |k: &str| as_f64(x.get(k));
            if has(x, "startPage") && has(x, "endPage") && n("endPage") < n("startPage") {
                errs.push(format!("{name}: endPage must be >= startPage"));
            }
            if has(x, "pages") && has(x, "startPage") && n("startPage") > n("pages") {
                errs.push(format!("{name}: startPage exceeds pages"));
            }
            if has(x, "pages") && has(x, "endPage") && n("endPage") > n("pages") {
                errs.push(format!("{name}: endPage exceeds pages"));
            }
            if i > 0 && str_of(x, "format").and_then(anchor_of) != str_of(t, "format").and_then(anchor_of) {
                errs.push(format!("{name}: anchor type of {} differs from its parent score {}", str_of(x, "format").unwrap_or("undefined"), str_of(t, "id").unwrap_or("undefined")));
            }
        }
    }
    if all_ids.iter().collect::<std::collections::HashSet<_>>().len() != all_ids.len() {
        errs.push("duplicate score or alternate ids".into());
    }
    let stem_ids: Vec<&str> = recs.iter().flat_map(|r| arr_of(r, "stems").iter().filter_map(|s| s.as_object().and_then(|s| str_of(s, "id")))).collect();
    let ids: Vec<&str> = recs.iter().filter_map(|r| str_of(r, "id")).collect();
    let mut every: Vec<&str> = ids.clone();
    every.extend(&stem_ids);
    if every.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() + stem_ids.len() {
        errs.push("duplicate recording or stem ids".into());
    }
    for r in &recs {
        let rid = str_of(r, "id").unwrap_or("undefined");
        for k in ["syncFrom", "stemOf"] {
            if has(r, k) {
                let target = str_of(r, k).unwrap_or("undefined");
                if !ids.contains(&target) {
                    errs.push(format!("{rid}.{k} names unknown recording {target}"));
                }
            }
        }
        if let Some(Value::Object(sync)) = r.get("sync") {
            for k in js_keys(sync) {
                if !sids.contains(&k.as_str()) {
                    errs.push(format!("{rid}.sync names unknown score {k}"));
                }
            }
        }
        if let Some(Value::Object(tracks)) = r.get("scoreTracks") {
            for (k, v) in js_entries(tracks) {
                if !sids.contains(&k.as_str()) {
                    errs.push(format!("{rid}.scoreTracks names unknown score {k}"));
                }
                if let Some(vo) = obj(v) {
                    let list = vo.get("omits").or_else(|| vo.get("only")).and_then(Value::as_array);
                    if let (Some(names), Some(list)) = (vo.get("names").and_then(Value::as_array), list) {
                        if names.len() != list.len() {
                            errs.push(format!("{rid}.scoreTracks.{k}: names must have one name for each index"));
                        }
                    }
                }
            }
        }
        for w in arr_of(r, "without").iter().filter_map(Value::as_str) {
            let t = recs.iter().find(|x| str_of(x, "id") == Some(w));
            if t.is_none() && !stem_ids.contains(&w) {
                errs.push(format!("{rid}.without names unknown recording {w}"));
            } else if t.is_none() && arr_of(r, "stems").iter().any(|s| s.as_object().and_then(|s| str_of(s, "id")) == Some(w)) {
                errs.push(format!("{rid}.without names {w}, a stem of itself"));
            } else if t.is_some_and(|t| str_of(t, "role") != Some("stem")) {
                errs.push(format!("{rid}.without names {w}, which is not a stem"));
            } else if t.is_some() && w == rid {
                errs.push(format!("{rid}.without names itself"));
            }
        }
        let mut owners: Vec<(&str, &[Value])> = vec![(rid, arr_of(r, "sources"))];
        for st in arr_of(r, "stems").iter().filter_map(Value::as_object) {
            owners.push((str_of(st, "id").unwrap_or("undefined"), arr_of(st, "sources")));
        }
        for (owner, sources) in owners {
            let sources: Vec<&Obj> = sources.iter().filter_map(Value::as_object).collect();
            let src_ids: Vec<&str> = sources.iter().filter(|s| has(s, "id")).map(|s| str_of(s, "id").unwrap_or("undefined")).collect();
            if src_ids.iter().collect::<std::collections::HashSet<_>>().len() != src_ids.len() {
                errs.push(format!("{owner}: duplicate source ids"));
            }
            for s in &sources {
                if has(s, "derivedFrom") {
                    let d = str_of(s, "derivedFrom").unwrap_or("undefined");
                    if !src_ids.contains(&d) {
                        errs.push(format!("{owner}: derivedFrom names unknown source {d}"));
                    }
                }
                if str_of(s, "type") == Some("embedded") && has(s, "score") {
                    let sc = str_of(s, "score").unwrap_or("undefined");
                    if !sids.contains(&sc) {
                        errs.push(format!("{owner}: source names unknown score {sc}"));
                    }
                }
            }
            if sources.iter().filter(|s| str_of(s, "type") == Some("embedded")).count() > 1 {
                errs.push(format!("{owner}: more than one embedded source"));
            }
        }
    }
    let next_of = |cur: &Obj| -> Option<&Obj> {
        let key = str_of(cur, "syncFrom").filter(|s| !s.is_empty()).or_else(|| str_of(cur, "stemOf"))?;
        recs.iter().find(|x| str_of(x, "id") == Some(key)).copied()
    };
    for sid in &sids {
        for r in &recs {
            let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
            seen.insert(str_of(r, "id").unwrap_or(""));
            let mut cur: &Obj = r;
            loop {
                let own = matches!(cur.get("sync"), Some(Value::Object(s)) if s.contains_key(*sid));
                let links = str_of(cur, "syncFrom").is_some_and(|s| !s.is_empty()) || str_of(cur, "stemOf").is_some_and(|s| !s.is_empty());
                if own || !links {
                    break;
                }
                let Some(next) = next_of(cur) else { break };
                let nid = str_of(next, "id").unwrap_or("");
                if !seen.insert(nid) {
                    errs.push(format!("sync reference cycle at {nid}"));
                    break;
                }
                cur = next;
            }
        }
    }
    for r in &recs {
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        seen.insert(str_of(r, "id").unwrap_or(""));
        let mut cur: &Obj = r;
        loop {
            let links = str_of(cur, "syncFrom").is_some_and(|s| !s.is_empty()) || str_of(cur, "stemOf").is_some_and(|s| !s.is_empty());
            if has(cur, "beats") || !links {
                break;
            }
            let Some(next) = next_of(cur) else { break };
            let nid = str_of(next, "id").unwrap_or("");
            if !seen.insert(nid) {
                errs.push(format!("beats reference cycle at {nid}"));
                break;
            }
            cur = next;
        }
    }
    let mut seen = std::collections::HashSet::new();
    errs.retain(|e| seen.insert(e.clone()));
    errs
}

/// `validateManifest`: Err(()) when a value made the answer depend on JavaScript's own object names (left to the JavaScript code).
pub fn validate_manifest(m: &Value) -> Result<Vec<String>, ()> {
    let mut c = Checker::new();
    manifest_schema_errors(&mut c, m);
    if c.tainted {
        return Err(());
    }
    if !c.errs.is_empty() {
        return Ok(c.errs);
    }
    Ok(manifest_rule_errors(m.as_object().unwrap()))
}

fn bar_point(c: &mut Checker, p: &Obj, at: &str) {
    c.ck(&format!("{at}/bar"), nonneg_int(p.get("bar")), "is required and must be an integer >= 0");
    if has(p, "occurrence") {
        c.ck(&format!("{at}/occurrence"), nonneg_int(p.get("occurrence")), "must be an integer >= 0");
    }
    if has(p, "pos") {
        c.ck(&format!("{at}/pos"), is_num(p.get("pos")) && (0.0..=1.0).contains(&as_f64(p.get("pos")).unwrap()), "must be a number from 0 to 1");
    }
}
fn tick_point(c: &mut Checker, p: &Obj, at: &str) {
    c.ck(&format!("{at}/tick"), nonneg_int(p.get("tick")), "is required and must be an integer >= 0");
}
fn unit(v: Option<&Value>) -> bool {
    is_num(v) && (0.0..=1.0).contains(&as_f64(v).unwrap())
}
fn pdf_point(c: &mut Checker, p: &Obj, at: &str) {
    c.ck(&format!("{at}/page"), ge_int(p.get("page"), 1.0), "is required and must be an integer >= 1");
    if has(p, "x") {
        c.ck(&format!("{at}/x"), unit(p.get("x")), "must be a number from 0 to 1");
    }
    if has(p, "y") {
        c.ck(&format!("{at}/y"), unit(p.get("y")), "must be a number from 0 to 1");
    }
    if has(p, "x") {
        c.ck(at, has(p, "y"), "x requires y");
    }
    if has(p, "y") {
        c.ck(at, has(p, "x"), "y requires x");
    }
}
fn text_point(c: &mut Checker, p: &Obj, at: &str) {
    c.ck(&format!("{at}/line"), nonneg_int(p.get("line")), "is required and must be an integer >= 0");
    if has(p, "col") {
        c.ck(&format!("{at}/col"), nonneg_int(p.get("col")), "must be an integer >= 0");
    }
}

const POINT_KINDS: [&str; 4] = ["bar", "tick", "pdf", "text"];

fn sync_schema_errors(c: &mut Checker, s: &Value) {
    let Some(o) = obj(s) else {
        c.ck("<root>", false, "must be an object");
        return;
    };
    c.ck("/version", num_eq(o.get("version"), 1.0), "must be 1");
    c.ck("/recording", s_ok(o.get("recording"), id_ok), "is required and must be an id");
    c.ck("/score", s_ok(o.get("score"), id_ok), "is required and must be an id");
    let anchor_ok = c.key_in(o.get("anchorType"), &POINT_KINDS);
    c.ck("/anchorType", anchor_ok, "is required and must be bar, tick, pdf or text");
    if has(o, "updatedAt") {
        c.ck("/updatedAt", s_ok(o.get("updatedAt"), date_ok), "must be a date-time");
    }
    if has(o, "revisionId") {
        c.ck("/revisionId", is_int(o.get("revisionId")) || is_str(o.get("revisionId")), "must be an integer or a string");
    }
    if has(o, "videoId") {
        c.ck("/videoId", s_ok(o.get("videoId"), yt_ok), "must be 11 characters of A-Z a-z 0-9 _ -");
    }
    let points = o.get("points").and_then(Value::as_array);
    if str_of(o, "anchorType") == Some("bar") && points.is_some_and(|a| a.iter().any(|p| is_num(Some(p)))) {
        for (i, p) in points.unwrap().iter().enumerate() {
            c.ck(&format!("/points/{i}"), is_num(Some(p)) && as_f64(Some(p)).unwrap() >= 0.0, "must be a number >= 0 (seconds), as in every point of a list of bar times");
        }
    } else if c.ck("/points", points.is_some(), "is required and must be an array") {
        for (i, p) in points.unwrap().iter().enumerate() {
            let at = format!("/points/{i}");
            let Some(po) = obj(p) else {
                c.ck(&at, false, "must be an object");
                continue;
            };
            c.ck(&format!("{at}/timeMs"), is_num(po.get("timeMs")) && as_f64(po.get("timeMs")).unwrap() >= 0.0, "is required and must be a number >= 0");
            if has(po, "source") {
                c.ck(&format!("{at}/source"), matches!(po.get("source").and_then(Value::as_str), Some("tap" | "manual" | "auto")), "must be tap, manual or auto");
            }
            if has(po, "id") {
                c.ck(&format!("{at}/id"), is_str(po.get("id")), "must be a string");
            }
            match str_of(o, "anchorType") {
                Some("bar") => bar_point(c, po, &at),
                Some("tick") => tick_point(c, po, &at),
                Some("pdf") => pdf_point(c, po, &at),
                Some("text") => text_point(c, po, &at),
                _ => {}
            }
        }
    }
}

fn sync_rule_errors(c: &mut Checker, s: &Obj, score_format: Option<&str>) {
    let times: Vec<f64> = arr_of(s, "points").iter().map(|p| if is_num(Some(p)) { as_f64(Some(p)).unwrap() } else { as_f64(p.get("timeMs")).unwrap_or(f64::NAN) }).collect();
    if times.iter().enumerate().any(|(i, v)| i > 0 && *v <= times[i - 1]) {
        c.errs.push("times not strictly increasing".into());
    }
    if let Some(f) = score_format.filter(|f| !f.is_empty()) {
        if is_object_prototype_name(f) {
            c.tainted = true;
        }
        let anchor = str_of(s, "anchorType");
        if anchor_of(f) != anchor {
            c.errs.push(format!("anchorType {} does not match score format {f}", anchor.unwrap_or("undefined")));
        }
    }
}

/// `validateSync`
pub fn validate_sync(s: &Value, score_format: Option<&str>) -> Result<Vec<String>, ()> {
    let mut c = Checker::new();
    sync_schema_errors(&mut c, s);
    if c.tainted {
        return Err(());
    }
    if !c.errs.is_empty() {
        return Ok(c.errs);
    }
    sync_rule_errors(&mut c, s.as_object().unwrap(), score_format);
    if c.tainted {
        return Err(());
    }
    Ok(c.errs)
}

/// `validateBeats`
pub fn validate_beats(b: &Value) -> Vec<String> {
    let mut c = Checker::new();
    let Some(o) = obj(b) else {
        return vec!["<root>: must be an object".into()];
    };
    c.ck("/version", num_eq(o.get("version"), 1.0), "must be 1");
    c.ck("/recording", s_ok(o.get("recording"), id_ok), "is required and must be an id");
    let beats = o.get("beats").and_then(Value::as_array);
    if c.ck("/beats", beats.is_some(), "is required and must be an array") {
        for (i, x) in beats.unwrap().iter().enumerate() {
            let at = format!("/beats/{i}");
            let Some(xo) = obj(x) else {
                c.ck(&at, false, "must be an object");
                continue;
            };
            c.ck(&format!("{at}/timeMs"), is_num(xo.get("timeMs")) && as_f64(xo.get("timeMs")).unwrap() >= 0.0, "is required and must be a number >= 0");
            if has(xo, "downbeat") {
                c.ck(&format!("{at}/downbeat"), is_bool(xo.get("downbeat")), "must be a boolean");
            }
        }
    }
    if has(o, "sections") {
        let sections = o.get("sections").and_then(Value::as_array);
        if c.ck("/sections", sections.is_some(), "must be an array") {
            for (i, x) in sections.unwrap().iter().enumerate() {
                let at = format!("/sections/{i}");
                let Some(xo) = obj(x) else {
                    c.ck(&at, false, "must be an object");
                    continue;
                };
                c.ck(&format!("{at}/name"), matches!(xo.get("name"), Some(Value::String(s)) if !s.is_empty()), "is required and must be a non-empty string");
                if has(xo, "type") {
                    c.ck(&format!("{at}/type"), matches!(xo.get("type"), Some(Value::String(s)) if !s.is_empty()), "must be a non-empty string");
                }
                c.ck(&format!("{at}/timeMs"), is_num(xo.get("timeMs")) && as_f64(xo.get("timeMs")).unwrap() >= 0.0, "is required and must be a number >= 0");
            }
        }
    }
    if !c.errs.is_empty() {
        return c.errs;
    }
    for k in ["beats", "sections"] {
        let t: Vec<f64> = arr_of(o, k).iter().map(|x| as_f64(x.get("timeMs")).unwrap_or(f64::NAN)).collect();
        if t.iter().enumerate().any(|(i, v)| i > 0 && *v <= t[i - 1]) {
            c.errs.push(format!("{k}: timeMs not strictly increasing"));
        }
    }
    c.errs
}
