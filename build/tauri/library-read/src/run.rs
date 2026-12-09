//! One whole read of a library, the way the app runs it (src-tauri/src/library_read.rs) and the parity tests run it (the CLI's `gather`): list the
//! folder, reconcile it with the state the last read left, then gather what the merge needs of every song folder. The merge itself
//! (src/storage/songFolderMerge.js, buildViewFromInputs) stays in JavaScript, which receives these inputs as they are read.

use crate::fail::Fail;
use crate::gather::gather_song_inputs;
use crate::hash::sha256_hex;
use crate::reconcile::{reconcile, HashOutcome, Options, Reconciled, State};
use crate::source::{Entry, Source};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::BTreeMap;

pub enum Event<'a> {
    /// The folder is listed: how many files were found.
    Listed(usize),
    /// Another score was hashed (the long part of a first read, before any song is read): `count` so far.
    Hashed(usize),
    /// The reconcile: roots, issues, unfiled files, renames, and the state to keep (its hash table is completed by `Finish::Done`).
    Reconciled(&'a Reconciled),
    /// What the merge needs of one song folder, or why the JavaScript has to read it.
    Song { path: &'a str, inputs: Result<Value, String> },
    /// `done` of `total` song folders are read.
    Progress { done: usize, total: usize },
}

pub enum Finish {
    /// The score hashes after the read (the reconcile's table plus those the merge hashed).
    Done { hashes: BTreeMap<String, String> },
    /// Rust cannot read this library whole; the JavaScript read does it all.
    NeedsJs(String),
    Cancelled,
}

/// `known`: song folders the caller already holds a view of, by path, with the fingerprint it was built from; a folder whose fingerprint is still that is not read
/// again (no `Song` event for it: the caller uses its own view).
pub fn run(source: &dyn Source, state: Option<State>, known: &BTreeMap<String, String>, emit: &mut dyn FnMut(Event), cancelled: &mut dyn FnMut() -> bool) -> Result<Finish, String> {
    let emit = RefCell::new(emit);
    let listing = source.list().map_err(|e| e.to_string())?;
    (emit.borrow_mut())(Event::Listed(listing.len()));
    let remote_paths: std::collections::HashSet<String> = listing.iter().filter(|e| e.remote_only).map(|e| e.path.clone()).collect();
    let mut hashed = 0usize;
    // Hashing is reported only while the list is reconciled: the songs' own hashes come later, when the bar already shows song progress, and
    // an indeterminate "scores read" update then would throw it back to the start until the next song.
    let reconciling = std::cell::Cell::new(true);
    let mut hasher = |path: &str, entry: &Entry| -> Result<HashOutcome, String> {
        if entry.remote_only && !source.fetch(path)? {
            return Ok(HashOutcome::NeedsJs("not on this device".into()));
        }
        let file = source.open(path).map_err(|e| format!("{path}: {e}"))?;
        let hash = sha256_hex(file).map(HashOutcome::Hash).map_err(|e| format!("{path}: {e}"))?;
        hashed += 1;
        if reconciling.get() {
            (emit.borrow_mut())(Event::Hashed(hashed));
        }
        Ok(hash)
    };
    let (result, needs_js) = reconcile(listing, Options { range_read: true, cheap_list: true, state }, &mut hasher)?;
    if let Some(first) = needs_js.first() {
        return Ok(Finish::NeedsJs(format!("{}: {}", first.path, first.reason)));
    }
    reconciling.set(false);
    (emit.borrow_mut())(Event::Reconciled(&result));
    let mut hashes = result.state.hashes.clone();
    let todo: Vec<usize> = result.roots.iter().enumerate().filter(|(_, r)| !r.hidden && r.kind != "both-markers").map(|(i, _)| i).collect();
    for (n, &i) in todo.iter().enumerate() {
        if cancelled() {
            return Ok(Finish::Cancelled);
        }
        let path = result.roots[i].path.as_str();
        if known.get(path).is_some_and(|f| *f == result.roots[i].fingerprint) {
            (emit.borrow_mut())(Event::Progress { done: n + 1, total: todo.len() });
            continue;
        }
        let is_remote = |p: &str| remote_paths.contains(p);
        let inputs = match gather_song_inputs(i, &result.roots, source, &mut hashes, &mut hasher, &is_remote) {
            Ok(v) => Ok(v),
            Err(Fail::NeedsJs(why)) | Err(Fail::Message(why)) => Err(why),
        };
        (emit.borrow_mut())(Event::Song { path, inputs });
        (emit.borrow_mut())(Event::Progress { done: n + 1, total: todo.len() });
    }
    Ok(Finish::Done { hashes })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_source::PathSource;

    #[test]
    fn remote_only_file_is_fetched_and_hashed_when_fetcher_is_present() {
        let dir = std::env::temp_dir().join(format!("library-read-fetch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let song_dir = dir.join("Band/Album/Song");
        std::fs::create_dir_all(&song_dir).unwrap();
        std::fs::write(song_dir.join(".Tune.gp5.icloud"), b"stub").unwrap();
        let src = PathSource::with_fetcher(&dir, true, |p| {
            std::fs::write(p, b"real score bytes").map_err(|e| e.to_string())
        });
        let finish = run(&src, None, &BTreeMap::new(), &mut |_| {}, &mut || false).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(matches!(finish, Finish::Done { hashes } if hashes.len() == 1));
    }
}
