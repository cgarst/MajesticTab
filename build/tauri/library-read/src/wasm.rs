//! The .mpak code as the page's WebAssembly module (src/mpak/pack.js is the other side; build/tauri/build-pack-wasm.mjs builds it). No
//! bindings generator: the page writes a request into a buffer of `mt_alloc` and `mt_call` answers it. A request and an answer are a JSON
//! object with bytes beside it: `[u32 JSON length][JSON][bytes]`, the answer with its own total length first. The request's `op` names what
//! to do, the answer is `{ "ok": ... }`, `{ "error": "..." }` or `{ "need": [[start, end], ...] }`.
//!
//! The page reads files asynchronously and this code does not wait, so reading is by turns: an operation runs over the ranges the page has
//! fed so far, and when it asks for one that is not there the answer is `need`; the page reads those ranges, feeds them and asks again.
//! The readers name their ranges ahead (`ByteSource::prefetch`), so a pack takes a few turns whatever it holds.
//!
//! The page makes an instance for each file it reads or writes, so what is held here (the fed ranges, one entry's decoder) is that file's,
//! and its memory goes with it.

use crate::check::{validate_manifest, ANCHOR_FORMATS};
use crate::fail::{Fail, R};
use crate::mpak::{derived_pack_id, open_mpak_with, parse_json, place_times, read_pack_summary_with, resolve_beats, resolve_sync};
use crate::zip::*;
use crate::zip_write::{central_record, deflated, end_records, local_header, Record, ZIP64_THRESHOLD};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::BTreeMap;

#[derive(Default)]
struct State {
    ranges: BTreeMap<u64, Vec<u8>>,
    /// start -> why the page could not read it
    failed: BTreeMap<u64, String>,
    decoder: Option<Decoder>,
    answer: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

/// The fed ranges as a file. What is asked for and not there is noted in `wanted`.
struct Fed<'a> {
    state: &'a State,
    size: u64,
    wanted: &'a RefCell<BTreeMap<u64, u64>>,
}

impl Fed<'_> {
    fn held(&self, start: u64, end: u64) -> Option<&[u8]> {
        let (at, bytes) = self.state.ranges.range(..=start).next_back()?;
        bytes.get((start - at) as usize..(end - at) as usize)
    }
    fn want(&self, start: u64, end: u64) {
        if self.held(start, end).is_none() && !self.state.failed.contains_key(&start) {
            let mut wanted = self.wanted.borrow_mut();
            let longest = wanted.entry(start).or_insert(end);
            *longest = end.max(*longest);
        }
    }
}

impl ByteSource for Fed<'_> {
    fn size(&self) -> u64 {
        self.size
    }
    fn read(&mut self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        let end = end.min(self.size).max(start);
        if let Some(bytes) = self.held(start, end) {
            return Ok(bytes.to_vec());
        }
        self.want(start, end);
        let why = self.state.failed.get(&start).cloned().unwrap_or_else(|| "not read yet".into());
        Err(std::io::Error::other(SourceError(why)))
    }
    fn prefetch(&mut self, ranges: &[(u64, u64)]) {
        for &(start, end) in ranges {
            let end = end.min(self.size);
            if start < end {
                self.want(start, end);
            }
        }
    }
}

fn number(q: &Value, key: &str, default: u64) -> u64 {
    q.get(key).and_then(Value::as_f64).map_or(default, |v| v as u64)
}

fn text<'a>(q: &'a Value, key: &str) -> &'a str {
    q.get(key).and_then(Value::as_str).unwrap_or("")
}

fn limits_of(q: &Value) -> Limits {
    let l = q.get("limits").unwrap_or(&Value::Null);
    Limits {
        max_entries: number(l, "maxEntries", LIMITS.max_entries),
        max_ratio: number(l, "maxRatio", LIMITS.max_ratio),
        max_manifest: number(l, "maxManifest", LIMITS.max_manifest),
        max_sync: number(l, "maxSync", LIMITS.max_sync),
        max_directory: number(l, "maxDirectory", LIMITS.max_directory),
    }
}

fn entry_json(e: &ZipEntry) -> Value {
    json!({ "name": e.name, "method": e.method, "crc": e.crc, "csize": e.csize, "usize": e.usize, "offset": e.offset, "dataStart": e.data_start })
}

fn entry_of(v: &Value) -> ZipEntry {
    ZipEntry {
        name: text(v, "name").to_string(),
        method: number(v, "method", 0) as u16,
        crc: number(v, "crc", 0) as u32,
        csize: number(v, "csize", 0),
        usize: number(v, "usize", 0),
        offset: number(v, "offset", 0),
        data_start: number(v, "dataStart", 0),
    }
}

/// Appends bytes to the answer's and says where they are
fn put(out: &mut Vec<u8>, bytes: &[u8]) -> Value {
    let at = out.len();
    out.extend_from_slice(bytes);
    json!([at, bytes.len()])
}

fn read_op(op: &str, q: &Value, source: Fed, out: &mut Vec<u8>) -> R<Value> {
    let limits = limits_of(q);
    let read_scores = q.get("scores") != Some(&Value::Bool(false));
    Ok(match op {
        "directory" => {
            let mut source = source;
            Value::Array(read_directory_with(&mut source, &limits)?.iter().map(entry_json).collect())
        }
        "summary" => read_pack_summary_with(source, read_scores)?,
        _ => {
            let opened = open_mpak_with(source, &limits, true, read_scores)?;
            let kept = opened.kept;
            let scores: Vec<Value> = kept
                .scores
                .iter()
                .map(|s| json!({ "id": s.id, "externalPath": s.external_path, "sha256": s.sha256, "warningsAt": s.warnings_at, "bytes": s.bytes.as_deref().map(|b| put(out, b)) }))
                .collect();
            let syncs: Vec<Value> = kept.syncs.iter().map(|(score, recording, b)| json!({ "score": score, "recording": recording, "bytes": put(out, b) })).collect();
            let beats: Vec<Value> = kept.beats.iter().map(|(recording, b)| json!({ "recording": recording, "bytes": put(out, b) })).collect();
            json!({
                "manifest": put(out, &kept.manifest_bytes),
                "entries": opened.entries.iter().map(entry_json).collect::<Vec<_>>(),
                "warnings": opened.warnings,
                "scores": scores,
                "syncs": syncs,
                "beats": beats,
            })
        }
    })
}

fn run(state: &mut State, q: &Value, blob: Vec<u8>, out: &mut Vec<u8>) -> R<Value> {
    let op = text(q, "op");
    let message = |m: String| Fail::Message(m);
    Ok(match op {
        "feed" => {
            let mut at = 0;
            for range in q.get("ranges").and_then(Value::as_array).into_iter().flatten() {
                let start = range.get(0).and_then(Value::as_u64).unwrap_or(0);
                let len = range.get(1).and_then(Value::as_u64).unwrap_or(0) as usize;
                let bytes = blob.get(at..at + len).ok_or_else(|| message("fed range is short".into()))?;
                at += len;
                if state.ranges.get(&start).is_none_or(|held| held.len() < len) {
                    state.ranges.insert(start, bytes.to_vec());
                }
            }
            Value::Null
        }
        "fail" => {
            state.failed.insert(number(q, "start", 0), text(q, "message").to_string());
            Value::Null
        }
        "directory" | "open" | "summary" => {
            let wanted = RefCell::new(BTreeMap::new());
            let answer = read_op(op, q, Fed { state, size: number(q, "size", 0), wanted: &wanted }, out);
            let wanted = wanted.into_inner();
            // whatever came of the turn, it is not the answer while something was missing
            if !wanted.is_empty() {
                out.clear();
                return Ok(json!({ "need": wanted.into_iter().collect::<Vec<_>>() }));
            }
            answer?
        }
        "decoder" => {
            let decoder = Decoder::new(&entry_of(&q["entry"]), number(q, "maxSize", u64::MAX), &limits_of(q))?;
            let stored = decoder.stored();
            state.decoder = Some(decoder);
            json!({ "stored": stored })
        }
        "push" => {
            state.decoder.as_mut().ok_or_else(|| message("no entry is being read".into()))?.push(&blob, out)?;
            Value::Null
        }
        "finish" => {
            state.decoder.take().ok_or_else(|| message("no entry is being read".into()))?.finish()?;
            Value::Null
        }
        "crc32" => {
            let mut hasher = crc32fast::Hasher::new_with_initial(number(q, "crc", 0) as u32);
            hasher.update(&blob);
            json!(hasher.finalize())
        }
        "checkName" => {
            check_entry_name(text(q, "name"))?;
            Value::Null
        }
        "validateManifest" => {
            let manifest = parse_json(&String::from_utf8_lossy(&blob)).unwrap_or(Value::Null);
            json!(validate_manifest(&manifest))
        }
        // One entry of an archive being written. The bytes beside the request are its name and, unless `crc` is given, its data.
        "zipEntry" => {
            let name_len = number(q, "nameLength", 0) as usize;
            let (name, data) = blob.split_at(name_len.min(blob.len()));
            if q.get("unchecked").and_then(Value::as_bool) != Some(true) {
                check_entry_name(&String::from_utf8_lossy(name))?;
            }
            if name.len() > u16::MAX as usize {
                return Err(message("entry name is too long".into()));
            }
            let threshold = number(q, "threshold", ZIP64_THRESHOLD);
            let mut body = None;
            let (crc, usize_) = match q.get("crc").and_then(Value::as_f64) {
                Some(crc) => (crc as u32, number(q, "size", 0)),
                None => {
                    let mut hasher = crc32fast::Hasher::new();
                    hasher.update(data);
                    if q.get("store").and_then(Value::as_bool) != Some(true) && !data.is_empty() {
                        body = deflated(data);
                    }
                    (hasher.finalize(), data.len() as u64)
                }
            };
            let csize = body.as_ref().map_or(usize_, |b| b.len() as u64);
            let record = Record { name, method: if body.is_some() { 8 } else { 0 }, crc, csize, usize: usize_, offset: number(q, "offset", 0) };
            json!({
                "local": put(out, &local_header(&record, threshold)),
                "central": put(out, &central_record(&record, threshold)),
                "body": body.map(|b| put(out, &b)),
            })
        }
        "zipEnd" => {
            out.extend_from_slice(&end_records(number(q, "count", 0), number(q, "cdSize", 0), number(q, "cdOffset", 0), number(q, "threshold", ZIP64_THRESHOLD)));
            Value::Null
        }
        "resolveSync" | "resolveBeats" => {
            let recordings = q.get("recordings").and_then(Value::as_array).map_or(&[][..], |a| a.as_slice());
            let empty = Map::new();
            let own = q.get("own").and_then(Value::as_object).unwrap_or(&empty);
            let found = if op == "resolveSync" { resolve_sync(recordings, own, text(q, "id")) } else { resolve_beats(recordings, own, text(q, "id")) };
            found.unwrap_or(Value::Null)
        }
        "placeTimes" => {
            let played: Vec<(u64, u64)> = q.get("played").and_then(Value::as_array).into_iter().flatten().map(|b| (number(b, "barIndex", 0), number(b, "occurrence", 0))).collect();
            place_times(&q["sync"], &played).unwrap_or(Value::Null)
        }
        "derivedPackId" => json!(derived_pack_id(text(q, "sha256"))),
        "constants" => {
            let anchor: Map<String, Value> = ANCHOR_FORMATS.iter().map(|(f, a)| ((*f).into(), (*a).into())).collect();
            json!({
                "anchor": anchor,
                "limits": { "maxEntries": LIMITS.max_entries, "maxRatio": LIMITS.max_ratio, "maxManifest": LIMITS.max_manifest, "maxSync": LIMITS.max_sync, "maxDirectory": LIMITS.max_directory },
            })
        }
        _ => return Err(message(format!("unknown pack operation {op}"))),
    })
}

/// A buffer for a request. `mt_call` takes it back.
#[no_mangle]
pub extern "C" fn mt_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// Answers the request in a buffer of `mt_alloc(len)`. The answer stays valid until the next call.
///
/// # Safety
/// `ptr` and `len` must be those of an `mt_alloc` that has not been passed here yet.
#[no_mangle]
pub unsafe extern "C" fn mt_call(ptr: *mut u8, len: usize) -> *const u8 {
    let mut request = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)).into_vec();
    let json_len = u32::from_le_bytes(request[..4].try_into().unwrap()) as usize;
    let q: Value = serde_json::from_slice(&request[4..4 + json_len]).unwrap_or(Value::Null);
    let blob = request.split_off(4 + json_len);
    drop(request);
    STATE.with(|state| {
        let state = &mut *state.borrow_mut();
        state.answer = Vec::new();
        let mut out = Vec::new();
        let answer = match run(state, &q, blob, &mut out) {
            Ok(v) if v.get("need").is_some() => v,
            Ok(v) => json!({ "ok": v }),
            Err(Fail::Message(m) | Fail::Unavailable(m)) => {
                out.clear();
                json!({ "error": m })
            }
        };
        let answer = serde_json::to_vec(&answer).unwrap();
        let mut whole = Vec::with_capacity(8 + answer.len() + out.len());
        whole.extend_from_slice(&((4 + answer.len() + out.len()) as u32).to_le_bytes());
        whole.extend_from_slice(&(answer.len() as u32).to_le_bytes());
        whole.extend_from_slice(&answer);
        whole.extend_from_slice(&out);
        state.answer = whole;
        state.answer.as_ptr()
    })
}
