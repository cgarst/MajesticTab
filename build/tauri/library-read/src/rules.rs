//! The library's file rules that the page's writes use, so each is written once: reading and checking song.json, book.json and stems.json
//! (docs.rs), merging two writers' changes to them, the text they are saved as, the recording id of a stem group (merge.rs) and the stubs
//! song.json's index keeps of a pack's sync maps.
//!
//! Nothing here touches a file. The page reads and writes through its own store (src/storage/contract.js), with the store's `ifVersion`
//! check, atomic replace and name-collision refusal, and calls `run` for what goes into the file: through the `library_rules` command in
//! the app, `/__web/rules` in a browser that uses another computer's library, and `library-read-cli rules` in the node tests
//! (src/storage/libraryRules.js).
//!
//! The merge rules (`merge`): on a conflict the stored file is read again and the intended change is merged onto it entry by entry, three
//! ways, against the document the change was made from. Tabs, recordings, sync entries, removed and ignored are unioned (an entry the
//! writer deleted from its own copy stays deleted), and single values (defaultTab, selected.*, pinned, song fields) take the writer's value
//! only where the writer changed it, which is the later write. Unknown fields are kept.

use crate::docs;
use crate::jsval::{as_f64, js_keys, number_to_string, num_eq, Obj};
use crate::merge::{stem_group_id, sync_key};
use serde_json::{json, Value};

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Song,
    Book,
    Stems,
}

impl Kind {
    fn of(name: &str) -> Result<Kind, String> {
        match name {
            "song" => Ok(Kind::Song),
            "book" => Ok(Kind::Book),
            "stems" => Ok(Kind::Stems),
            other => Err(format!("Unknown library file kind: {other}")),
        }
    }
    fn file(self) -> &'static str {
        match self {
            Kind::Song => "song.json",
            Kind::Book => "book.json",
            Kind::Stems => "stems.json",
        }
    }
    /// The fields written first, in this order; the rest follow.
    fn order(self) -> &'static [&'static str] {
        match self {
            Kind::Song => &["format", "version", "song", "pinned", "tabs", "defaultTab", "recordings", "selected", "sync", "removed", "ignored", "index"],
            Kind::Book => &["format", "version", "book", "pdfs", "ignored", "index"],
            Kind::Stems => &["format", "version", "mix", "stems"],
        }
    }
    /// No indentation for song.json: every device syncs these.
    fn indent(self) -> usize {
        if self == Kind::Song { 0 } else { 2 }
    }
}

/// One operation of `{ op, args }`.
///
/// - `parse` `{ kind, text }` → `{ doc, problems, readOnly }`; `doc` is null when the file cannot be used at all
/// - `serialize` `{ kind, doc }` → the text to write
/// - `merge` `{ kind, base, ours, theirs }` → the document; `base` is null when the writer meant to create the file
/// - `stemGroupId` `{ dir }` → the recording id of a stem group folder
/// - `slimSummary` `{ summary }` → a pack summary with each usable sync map replaced by its stub
/// - `syncKeys` `{ data: [] }` → for each sync map or stub, what makes two the same one
pub fn run(op: &str, args: &Value) -> Result<Value, String> {
    let arg = |name: &str| args.get(name).unwrap_or(&Value::Null);
    let string = |name: &str| arg(name).as_str().ok_or_else(|| format!("{op} needs `{name}`"));
    match op {
        "parse" => {
            let text = string("text")?;
            let parsed = match Kind::of(string("kind")?)? {
                Kind::Song => docs::parse_song_json(text),
                Kind::Book => docs::parse_book_json(text),
                Kind::Stems => docs::parse_stems_json(text),
            };
            Ok(parsed.map_err(|_| "The file could not be checked".to_string())?.to_value(None))
        }
        "serialize" => Ok(Value::String(serialize(Kind::of(string("kind")?)?, arg("doc"))?)),
        "merge" => merge(Kind::of(string("kind")?)?, arg("base"), arg("ours"), arg("theirs")),
        "stemGroupId" => Ok(Value::String(stem_group_id(string("dir")?))),
        "slimSummary" => Ok(slim_summary(arg("summary"))),
        "syncKeys" => Ok(arg("data").as_array().ok_or("syncKeys needs `data`")?.iter().map(|d| sync_key(d).unwrap_or(Value::Null)).collect()),
        _ => Err(format!("Unknown library rule: {op}")),
    }
}

// ---- the text on disk ------------------------------------------------------------------------------------------------------

/// `JSON.stringify(v, null, indent)`: the page wrote these files with it, and a file must not change shape because of who wrote it.
fn stringify(v: &Value, indent: usize, depth: usize, out: &mut String) {
    let line = |out: &mut String, depth: usize| {
        if indent > 0 {
            out.push('\n');
            out.extend(std::iter::repeat(' ').take(indent * depth));
        }
    };
    match v {
        Value::Array(a) if a.is_empty() => out.push_str("[]"),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                stringify(x, indent, depth + 1, out);
            }
            line(out, depth);
            out.push(']');
        }
        Value::Object(o) if o.is_empty() => out.push_str("{}"),
        Value::Object(o) => {
            out.push('{');
            for (i, k) in js_keys(o).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                out.push_str(&Value::from(k.as_str()).to_string());
                out.push(':');
                if indent > 0 {
                    out.push(' ');
                }
                stringify(&o[k], indent, depth + 1, out);
            }
            line(out, depth);
            out.push('}');
        }
        Value::Number(n) => out.push_str(&number_to_string(n.as_f64().unwrap_or(0.0))),
        other => out.push_str(&other.to_string()),
    }
}

fn serialize(kind: Kind, doc: &Value) -> Result<String, String> {
    let doc = doc.as_object().ok_or_else(|| format!("{} is not an object", kind.file()))?;
    if kind != Kind::Book && as_f64(doc.get("version")).is_some_and(|v| v > 1.0) {
        return Err(format!("Refusing to write a newer {} version", kind.file()));
    }
    let mut ordered = Obj::new();
    for key in kind.order() {
        if let Some(v) = doc.get(*key) {
            ordered.insert((*key).into(), v.clone());
        }
    }
    for key in js_keys(doc) {
        if !ordered.contains_key(key) {
            ordered.insert(key.clone(), doc[key].clone());
        }
    }
    let mut out = String::new();
    stringify(&Value::Object(ordered), kind.indent(), 0, &mut out);
    out.push('\n');
    Ok(out)
}

// ---- the merge -------------------------------------------------------------------------------------------------------------

/// Whether two values are the same whatever their key order; a missing value and null are.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    fn eq(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
            (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| eq(x, y)),
            (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| eq(v, w))),
            _ => a == b,
        }
    }
    eq(a.unwrap_or(&Value::Null), b.unwrap_or(&Value::Null))
}

fn put(out: &mut Obj, key: &str, value: Option<&Value>) {
    match value {
        Some(v) => {
            out.insert(key.into(), v.clone());
        }
        None => {
            out.shift_remove(key);
        }
    }
}

/// Single value: ours where we changed it from base, else theirs.
fn pick<'a>(base: Option<&Value>, ours: Option<&'a Value>, theirs: Option<&'a Value>) -> Option<&'a Value> {
    if same(ours, base) { theirs } else { ours }
}

fn object(v: Option<&Value>) -> Obj {
    v.and_then(Value::as_object).cloned().unwrap_or_default()
}

/// The names either object has, base's first.
fn names<'a>(base: &'a Obj, ours: &'a Obj) -> impl Iterator<Item = &'a String> {
    js_keys(base).into_iter().chain(js_keys(ours).into_iter().filter(|k| !base.contains_key(*k)))
}

/// Field by field: our value where we changed it, else theirs; a field only they have is kept.
fn merge_fields(base: Option<&Value>, ours: Option<&Value>, theirs: Option<&Value>) -> Obj {
    let (base, ours, theirs) = (object(base), object(ours), object(theirs));
    let mut out = theirs.clone();
    for k in names(&base, &ours) {
        put(&mut out, k, pick(base.get(k), ours.get(k), theirs.get(k)));
    }
    out
}

/// An entry both sides have: field by field when both are objects, else ours.
fn merge_entry(base: Option<&Value>, ours: &Value, theirs: &Value) -> Value {
    if ours.is_object() && theirs.is_object() {
        Value::Object(merge_fields(base, Some(ours), Some(theirs)))
    } else {
        ours.clone()
    }
}

/// Set of strings (removed, ignored): theirs plus what we added, minus what we removed.
fn merge_sets(base: Option<&Value>, ours: Option<&Value>, theirs: Option<&Value>) -> Value {
    let list = |v: Option<&Value>| v.and_then(Value::as_array).cloned().unwrap_or_default();
    let (base, ours, theirs) = (list(base), list(ours), list(theirs));
    let has = |l: &[Value], x: &Value| l.iter().any(|y| same(Some(x), Some(y)));
    let mut out: Vec<Value> = Vec::new();
    let kept = theirs.iter().filter(|x| !(has(&base, x) && !has(&ours, x)));
    let added = ours.iter().filter(|x| !has(&base, x) && !has(&theirs, x));
    for x in kept.chain(added) {
        if !has(&out, x) {
            out.push(x.clone());
        }
    }
    Value::Array(out)
}

/// A list's entries by their identity, in the order each identity first appears; a repeated identity keeps its last entry.
struct Keyed(Vec<(String, Value)>, std::collections::HashMap<String, usize>);

impl Keyed {
    fn of(entries: impl IntoIterator<Item = (String, Value)>) -> Keyed {
        let mut out = Keyed(Vec::new(), Default::default());
        for (key, entry) in entries {
            match out.1.get(&key) {
                Some(&i) => out.0[i].1 = entry,
                None => {
                    out.1.insert(key.clone(), out.0.len());
                    out.0.push((key, entry));
                }
            }
        }
        out
    }
    fn get(&self, key: &str) -> Option<&Value> {
        self.1.get(key).map(|&i| &self.0[i].1)
    }
}

fn entries(list: Option<&Value>, key: impl Fn(&Value) -> String) -> Keyed {
    Keyed::of(list.and_then(Value::as_array).into_iter().flatten().map(|e| (key(e), e.clone())))
}

/// Keyed list or map entries; `entry` merges one present on both sides that we changed.
fn merge_keyed(base: &Keyed, ours: &Keyed, theirs: &Keyed, entry: impl Fn(Option<&Value>, &Value, &Value) -> Value) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    for (k, their) in &theirs.0 {
        match ours.get(k) {
            None if base.get(k).is_some() => continue, // we deleted it from our copy
            None => out.push((k.clone(), their.clone())),
            Some(our) => {
                let unchanged = base.get(k).is_some_and(|b| same(Some(our), Some(b)));
                out.push((k.clone(), if unchanged { their.clone() } else { entry(base.get(k), our, their) }));
            }
        }
    }
    let ours_only = || ours.0.iter().filter(|(k, _)| theirs.get(k).is_none());
    // we added it; if it was removed meanwhile by them, our edit wins
    out.extend(ours_only().filter(|(k, _)| base.get(k).is_none()).cloned());
    // they deleted it but we edited it: keep our edit
    out.extend(ours_only().filter(|(k, v)| base.get(k).is_some_and(|b| !same(Some(v), Some(b)))).cloned());
    out
}

fn values(merged: Vec<(String, Value)>) -> Value {
    Value::Array(merged.into_iter().map(|(_, v)| v).collect())
}

/// The identity of an entry by one of its fields.
fn by(field: &str) -> impl Fn(&Value) -> String + '_ {
    move |e| e.get(field).map_or_else(|| "\0none".to_string(), Value::to_string)
}

fn source_key(s: &Value) -> String {
    let Some(o) = s.as_object() else { return format!("\0{s}") };
    let text = |v: Option<&Value>| crate::jsval::to_js_string(v);
    let what = ["path", "videoId", "url", "sha256"].iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()));
    format!("{}|{}", text(o.get("type")), what.map_or_else(String::new, |v| text(Some(v))))
}

fn merge_recording(base: Option<&Value>, ours: &Value, theirs: &Value) -> Value {
    if !ours.is_object() || !theirs.is_object() {
        return ours.clone();
    }
    let mut merged = merge_fields(base, Some(ours), Some(theirs));
    let lists = [base.and_then(|b| b.get("sources")), ours.get("sources"), theirs.get("sources")];
    if lists[1].is_some_and(Value::is_array) || lists[2].is_some_and(Value::is_array) {
        let [b, o, t] = lists.map(|l| entries(l, source_key));
        merged.insert("sources".into(), values(merge_keyed(&b, &o, &t, merge_entry)));
    }
    Value::Object(merged)
}

fn merge(kind: Kind, base: &Value, ours: &Value, theirs: &Value) -> Result<Value, String> {
    let (Some(ours), Some(theirs)) = (ours.as_object(), theirs.as_object()) else {
        return Err(format!("Two versions of {} could not be merged", kind.file()));
    };
    let base = base.as_object().cloned().unwrap_or_default();
    let mut out = theirs.clone();
    match kind {
        Kind::Song => merge_song(&base, ours, theirs, &mut out),
        Kind::Book => merge_book(&base, ours, theirs, &mut out),
        Kind::Stems => merge_stems(&base, ours, theirs, &mut out),
    }
    Ok(Value::Object(out))
}

/// The top-level fields no rule of their own covers: ours where we changed them.
fn merge_others(base: &Obj, ours: &Obj, theirs: &Obj, out: &mut Obj, known: &[&str]) {
    for k in names(base, ours) {
        if !known.contains(&k.as_str()) {
            let v = pick(base.get(k), ours.get(k), theirs.get(k));
            put(out, k, v);
        }
    }
}

fn put_filled(out: &mut Obj, key: &str, value: Obj) {
    let value = (!value.is_empty()).then(|| Value::Object(value));
    put(out, key, value.as_ref());
}

fn merge_song(base: &Obj, ours: &Obj, theirs: &Obj, out: &mut Obj) {
    let three = |key: &str| (base.get(key), ours.get(key), theirs.get(key));
    for key in ["song", "pinned", "defaultTab"] {
        let (b, o, t) = three(key);
        put(out, key, pick(b, o, t));
    }
    let (b, o, t) = three("song");
    if [b, o, t].iter().any(|v| v.is_some_and(Value::is_object)) {
        put_filled(out, "song", merge_fields(b, o, t));
    }
    let (b, o, t) = three("selected");
    put_filled(out, "selected", merge_fields(b, o, t));
    let tabs = |v: Option<&Value>| {
        let o = object(v);
        Keyed::of(js_keys(&o).into_iter().map(|k| (k.clone(), o[k].clone())))
    };
    let (b, o, t) = three("tabs");
    let merged: Obj = merge_keyed(&tabs(b), &tabs(o), &tabs(t), merge_entry).into_iter().collect();
    out.insert("tabs".into(), Value::Object(merged));
    for (key, field) in [("recordings", "id"), ("sync", "file")] {
        let (b, o, t) = three(key);
        let [b, o, t] = [b, o, t].map(|l| entries(l, by(field)));
        let merged = if key == "recordings" { merge_keyed(&b, &o, &t, merge_recording) } else { merge_keyed(&b, &o, &t, |_, ours, _| ours.clone()) };
        out.insert(key.into(), values(merged));
    }
    for key in ["removed", "ignored"] {
        let (b, o, t) = three(key);
        out.insert(key.into(), merge_sets(b, o, t));
    }
    let (b, o, t) = three("index");
    if [b, o, t].iter().any(|v| v.is_some_and(Value::is_object)) {
        let mut index = Obj::new();
        for sub in ["scores", "packSummaries"] {
            // the earlier `packs` is not carried over
            let part = |v: Option<&Value>| v.and_then(|i| i.get(sub)).filter(|p| p.is_object()).cloned();
            put_filled(&mut index, sub, merge_fields(part(b).as_ref(), part(o).as_ref(), part(t).as_ref()));
        }
        put_filled(out, "index", index);
    }
    merge_others(base, ours, theirs, out, Kind::Song.order());
}

fn merge_book(base: &Obj, ours: &Obj, theirs: &Obj, out: &mut Obj) {
    put_filled(out, "book", merge_fields(base.get("book"), ours.get("book"), theirs.get("book")));
    let [b, o, t] = [base, ours, theirs].map(|d| object(d.get("pdfs")));
    let mut pdfs = Obj::new();
    let keys = names(&b, &o).chain(js_keys(&t).into_iter().filter(|k| !b.contains_key(*k) && !o.contains_key(*k)));
    for k in keys {
        let v = match (b.get(k), o.get(k), t.get(k)) {
            (Some(_), None, _) => continue,
            (base, Some(our), Some(their)) => {
                if same(Some(our), base) { their.clone() } else { merge_entry(base, our, their) }
            }
            (_, Some(only), None) | (_, None, Some(only)) => only.clone(),
            (None, None, None) => continue,
        };
        pdfs.insert(k.clone(), v);
    }
    out.insert("pdfs".into(), Value::Object(pdfs));
    out.insert("ignored".into(), merge_sets(base.get("ignored"), ours.get("ignored"), theirs.get("ignored")));
    let scores = |d: &Obj| d.get("index").and_then(|i| i.get("scores")).cloned();
    let (b, o, t) = (scores(base), scores(ours), scores(theirs));
    if [&o, &t].iter().any(|v| v.as_ref().is_some_and(Value::is_object)) {
        let mut index = object(theirs.get("index"));
        index.insert("scores".into(), Value::Object(merge_fields(b.as_ref(), o.as_ref(), t.as_ref())));
        out.insert("index".into(), Value::Object(index));
    }
}

fn merge_stems(base: &Obj, ours: &Obj, theirs: &Obj, out: &mut Obj) {
    if !same(ours.get("mix"), base.get("mix")) {
        put(out, "mix", ours.get("mix"));
    }
    let [b, o, t] = [base, ours, theirs].map(|d| entries(d.get("stems"), |e| e.get("file").and_then(Value::as_str).map_or_else(|| sorted(e), |f| format!("file:{f}"))));
    let mut stems = Vec::new();
    for (k, their) in &t.0 {
        match o.get(k) {
            None if b.get(k).is_some() => continue,
            None => stems.push(their.clone()),
            Some(our) if b.get(k).is_some_and(|x| same(Some(our), Some(x))) => stems.push(their.clone()),
            Some(our) => stems.push(merge_entry(b.get(k), our, their)),
        }
    }
    stems.extend(o.0.iter().filter(|(k, _)| t.get(k).is_none() && b.get(k).is_none()).map(|(_, v)| v.clone()));
    out.insert("stems".into(), Value::Array(stems));
    merge_others(base, ours, theirs, out, Kind::Stems.order());
}

/// A value's text whatever its key order, as the identity of an entry that names no file.
fn sorted(v: &Value) -> String {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            keys.iter().map(|k| format!("{}:{},", Value::from(k.as_str()), sorted(&o[*k]))).collect::<String>() + "}"
        }
        Value::Array(a) => a.iter().map(sorted).collect::<Vec<_>>().join(",") + "]",
        other => other.to_string(),
    }
}

// ---- the index's pack summaries --------------------------------------------------------------------------------------------

/// A pack summary as song.json's index holds it: each usable sync map replaced by `{ stub: 1, anchorType, count, hash }`, the points being
/// read back from the pack when the song is opened. A map that fails its check is left as it is, to be reported.
pub fn slim_summary(summary: &Value) -> Value {
    fn slim(rec: &Value) -> Value {
        let Value::Object(rec) = rec else { return rec.clone() };
        let mut out = rec.clone();
        if let Some(Value::Array(stems)) = rec.get("stems") {
            out.insert("stems".into(), stems.iter().map(slim).collect());
        }
        if let Some(Value::Object(sync)) = rec.get("sync") {
            let stubbed: Obj = sync.iter().map(|(id, d)| (id.clone(), stub(d))).collect();
            out.insert("sync".into(), Value::Object(stubbed));
        }
        Value::Object(out)
    }
    fn stub(d: &Value) -> Value {
        match (d.as_object(), d.get("points").and_then(Value::as_array)) {
            (Some(o), Some(points)) if num_eq(o.get("version"), 1.0) => {
                let mut out = Obj::new();
                out.insert("stub".into(), json!(1));
                if let Some(a) = o.get("anchorType") {
                    out.insert("anchorType".into(), a.clone());
                }
                out.insert("count".into(), json!(points.len()));
                out.insert("hash".into(), sync_key(d).unwrap_or(Value::Null));
                Value::Object(out)
            }
            _ => d.clone(),
        }
    }
    let Some(recordings) = summary.get("recordings").and_then(Value::as_array) else { return summary.clone() };
    let mut out = object(Some(summary));
    out.insert("recordings".into(), recordings.iter().map(slim).collect());
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(kind: &str, doc: Value) -> String {
        run("serialize", &json!({ "kind": kind, "doc": doc })).unwrap().as_str().unwrap().to_string()
    }

    #[test]
    fn files_are_written_as_javascript_wrote_them() {
        let doc = json!({ "x": 1.0, "ignored": [], "tabs": {}, "version": 1, "format": "majestictab_song", "n": [1e21, 1e-7, -0.0, 1.5], "s": "é\u{2028}\u{1}" });
        assert_eq!(text("song", doc), "{\"format\":\"majestictab_song\",\"version\":1,\"tabs\":{},\"ignored\":[],\"x\":1,\"n\":[1e+21,1e-7,0,1.5],\"s\":\"é\u{2028}\\u0001\"}\n");
        // book.json and stems.json are indented; names that are array indices come first, as a JavaScript object lists them
        assert_eq!(text("book", json!({ "b": { "y": [1], "2": {} }, "version": 1 })), "{\n  \"version\": 1,\n  \"b\": {\n    \"2\": {},\n    \"y\": [\n      1\n    ]\n  }\n}\n");
    }

    #[test]
    fn a_newer_song_or_stems_file_is_not_written() {
        for kind in ["song", "stems"] {
            assert!(run("serialize", &json!({ "kind": kind, "doc": { "version": 2 } })).is_err());
        }
    }

    #[test]
    fn a_merge_keeps_unknown_fields_and_both_writers_changes() {
        let base = json!({ "format": "majestictab_song", "version": 1, "tabs": { "a": { "label": "x" } }, "recordings": [], "sync": [], "removed": [], "ignored": ["n"] });
        let mut ours = base.clone();
        ours["tabs"]["a"]["label"] = json!("mine");
        ours["ignored"] = json!([]);
        let mut theirs = base.clone();
        theirs["tabs"]["a"]["tuning"] = json!("Drop D");
        theirs["newer"] = json!({ "kept": true });
        theirs["ignored"] = json!(["n", "o"]);
        let out = run("merge", &json!({ "kind": "song", "base": base, "ours": ours, "theirs": theirs })).unwrap();
        assert_eq!(out["tabs"]["a"], json!({ "label": "mine", "tuning": "Drop D" }));
        assert_eq!(out["newer"], json!({ "kept": true }));
        assert_eq!(out["ignored"], json!(["o"]));
    }
}
