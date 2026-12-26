//! The library read as WebAssembly inside a host that has the files (the Scripting app). The host passes in the listing
//! and answers for file bytes; the events go back as JSON, the same ones library_read.rs sends.

use crate::reconcile::State;
use crate::run::{run, Event, Finish};
use crate::source::{Entry, Source};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{Error, ErrorKind, Read, Seek, SeekFrom};

#[link(wasm_import_module = "host")]
extern "C" {
    /// A handle of 0 or more, or -1 when there is no such file, or -2.
    fn open(path: *const u8, len: usize) -> i32;
    fn size(handle: i32) -> f64;
    /// Reads at `offset`; the number of bytes written to `into`, or -1.
    fn read(handle: i32, offset: f64, into: *mut u8, len: usize) -> i32;
    fn close(handle: i32);
    fn emit(json: *const u8, len: usize);
}

/// Stands in for `std::fs::File`, for reading.
pub struct File {
    handle: i32,
    at: u64,
}

pub struct Metadata(u64);
impl Metadata {
    pub fn len(&self) -> u64 {
        self.0
    }
}

impl File {
    pub fn metadata(&self) -> std::io::Result<Metadata> {
        Ok(Metadata(unsafe { size(self.handle) } as u64))
    }
}
impl Read for File {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        let got = unsafe { read(self.handle, self.at as f64, into.as_mut_ptr(), into.len()) };
        if got < 0 {
            return Err(Error::other("the file could not be read"));
        }
        self.at += got as u64;
        Ok(got as usize)
    }
}
impl Seek for File {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let at = match to {
            SeekFrom::Start(n) => n as i64,
            SeekFrom::Current(n) => self.at as i64 + n,
            SeekFrom::End(n) => self.metadata()?.len() as i64 + n,
        };
        self.at = u64::try_from(at).map_err(|_| Error::from(ErrorKind::InvalidInput))?;
        Ok(self.at)
    }
}
impl Drop for File {
    fn drop(&mut self) {
        unsafe { close(self.handle) }
    }
}

struct HostSource(Vec<Entry>);
impl Source for HostSource {
    fn list(&self) -> Result<Vec<Entry>, String> {
        let mut out = self.0.clone();
        out.sort_by(|a, b| crate::names::cmp16(&a.path, &b.path));
        Ok(out)
    }
    fn open(&self, path: &str) -> std::io::Result<File> {
        if path.split('/').any(|p| p == ".." || p == ".") {
            return Err(Error::new(ErrorKind::InvalidInput, "invalid path"));
        }
        match unsafe { open(path.as_ptr(), path.len()) } {
            -1 => Err(Error::from(ErrorKind::NotFound)),
            h if h < 0 => Err(Error::other("the file could not be opened")),
            handle => Ok(File { handle, at: 0 }),
        }
    }
}

#[derive(Deserialize)]
struct Listed {
    path: String,
    size: u64,
    version: String,
    #[serde(rename = "modifiedTime")]
    modified_time: String,
    #[serde(default, rename = "remoteOnly")]
    remote_only: bool,
}

#[derive(Deserialize)]
struct Request {
    listing: Vec<Listed>,
    #[serde(default)]
    state: Option<State>,
    #[serde(default)]
    known: BTreeMap<String, String>,
}

fn send(value: Value) {
    let text = value.to_string();
    unsafe { emit(text.as_ptr(), text.len()) }
}

/// Room for the request.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// Reads the library described by the request at `ptr` (from `alloc`). The last message is `{ type: 'finish', ... }`.
///
/// # Safety
/// `ptr` and `len` are one `alloc` call's.
#[no_mangle]
pub unsafe extern "C" fn library_read(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let request: Request = match serde_json::from_slice(&bytes) {
        Ok(r) => r,
        Err(e) => return send(json!({ "type": "finish", "status": "error", "why": e.to_string() })),
    };
    let listing = request.listing.into_iter().map(|e| Entry { path: e.path, size: e.size, version: e.version, modified_time: e.modified_time, remote_only: e.remote_only }).collect();
    let finish = run(&HostSource(listing), request.state, &request.known, &mut |event| match event {
        Event::Listed(found) => send(json!({ "type": "listed", "found": found })),
        Event::Hashed { .. } => {}
        Event::Reconciled(result) => send(json!({ "type": "reconciled", "result": result })),
        Event::Song { path, inputs: Ok(inputs) } => send(json!({ "type": "song", "path": path, "inputs": inputs })),
        Event::Song { path, inputs: Err(why) } => send(json!({ "type": "song", "path": path, "needsJs": why })),
        Event::Progress { done, total } => send(json!({ "type": "progress", "done": done, "total": total })),
    }, &mut || false);
    send(match finish {
        Ok(Finish::Done { hashes }) => json!({ "type": "finish", "status": "done", "hashes": hashes }),
        Ok(Finish::NeedsJs(why)) => json!({ "type": "finish", "status": "needsJs", "why": why }),
        Ok(Finish::Cancelled) => json!({ "type": "finish", "status": "cancelled" }),
        Err(e) => json!({ "type": "finish", "status": "error", "why": e }),
    });
}
