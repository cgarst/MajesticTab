//! A library folder that has no path: Android's folder picker (Storage Access Framework) gives only content URIs, and a provider can be
//! anything (a sync app's own storage, a cloud app). The plugin's native API gives a directory read (name, size, modified time of each
//! child) and a read-only file descriptor; `DocProvider` is those two calls, and `ProviderSource` turns them into a `Source` that lists the
//! way src/storage/safFolderStore.js does: names starting with "." skipped, `.part` files left out, every folder read afresh,
//! a file's version `<mtime ms>:<size>` (the provider has no inode), the last of two children of one name winning, a folder that has gone
//! meanwhile skipped. src-tauri implements `DocProvider` over tauri-plugin-android-fs (Android only); the tests use a directory.

use crate::names::cmp16;
use crate::path_source::iso_of;
use crate::source::{Entry, Source};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{Condvar, Mutex};

pub struct DocEntry {
    pub name: String,
    pub is_dir: bool,
    /// 0 for a folder
    pub size: u64,
    /// Milliseconds since 1970; 0 when the provider does not report one
    pub mtime_ms: u64,
    /// What the provider calls this child (a content URI); opaque here
    pub id: String,
}

pub trait DocProvider: Send + Sync {
    /// The children of a folder. `ErrorKind::NotFound` when the folder is gone.
    fn read_dir(&self, id: &str) -> std::io::Result<Vec<DocEntry>>;
    /// A read-only handle on a file
    fn open(&self, id: &str) -> std::io::Result<File>;
}

pub struct ProviderSource<P: DocProvider> {
    provider: P,
    root_id: String,
    /// Where files copied out of a provider that gives no seek wait while they are read (the app's cache folder)
    spool_dir: PathBuf,
    ids: Mutex<HashMap<String, String>>,
}

const LIST_WORKERS: usize = 6;

impl<P: DocProvider> ProviderSource<P> {
    pub fn new(provider: P, root_id: impl Into<String>, spool_dir: impl Into<PathBuf>) -> Self {
        ProviderSource { provider, root_id: root_id.into(), spool_dir: spool_dir.into(), ids: Mutex::new(HashMap::new()) }
    }

    fn read_one_dir(&self, dir_id: &str, rel: &str) -> Result<(Vec<Entry>, Vec<(String, String)>, Vec<(String, String)>), String> {
        let rows = match self.provider.read_dir(dir_id) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), Vec::new(), Vec::new())),
            Err(e) => return Err(format!("{rel}: {e}")),
        };
        // a Map keyed by name in the JavaScript: of two children with one name, the later wins
        let mut by_name: Vec<DocEntry> = Vec::new();
        let mut at: HashMap<String, usize> = HashMap::new();
        for r in rows {
            match at.get(&r.name) {
                Some(&i) => by_name[i] = r,
                None => {
                    at.insert(r.name.clone(), by_name.len());
                    by_name.push(r);
                }
            }
        }
        let mut entries = Vec::new();
        let mut ids = Vec::new();
        let mut subdirs = Vec::new();
        for e in by_name {
            if e.name.starts_with('.') {
                continue;
            }
            let child = if rel.is_empty() { e.name.clone() } else { format!("{rel}/{}", e.name) };
            if e.is_dir {
                subdirs.push((e.id, child));
            } else if !e.name.ends_with(".part") {
                entries.push(Entry { path: child.clone(), size: e.size, version: format!("{}:{}", e.mtime_ms, e.size), modified_time: iso_of(e.mtime_ms), remote_only: false, sha256: None });
                ids.push((child, e.id));
            }
        }
        Ok((entries, ids, subdirs))
    }

    /// Copies a file that cannot seek into an unnamed temporary file in the spool folder.
    fn spool(&self, mut from: File) -> std::io::Result<File> {
        std::fs::create_dir_all(&self.spool_dir)?;
        let path = self.spool_dir.join(format!("library-read-{}-{}", std::process::id(), SPOOLED.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
        let mut to = std::fs::OpenOptions::new().read(true).write(true).create_new(true).open(&path)?;
        // gone from the folder as soon as it is open: the bytes go away with the handle
        let _ = std::fs::remove_file(&path);
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = from.read(&mut buf)?;
            if n == 0 {
                break;
            }
            to.write_all(&buf[..n])?;
        }
        to.seek(SeekFrom::Start(0))?;
        Ok(to)
    }
}

static SPOOLED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

impl<P: DocProvider> Source for ProviderSource<P> {
    fn list(&self) -> Result<Vec<Entry>, String> {
        self.list_with_progress(&mut |_| {})
    }

    fn list_with_progress(&self, on_found: &mut (dyn FnMut(usize) + Send)) -> Result<Vec<Entry>, String> {
        self.walk(&|_| true, on_found)
    }

    fn list_under(&self, dirs: &[String]) -> Result<Vec<Entry>, String> {
        let inside = |a: &str, b: &str| a.strip_prefix(b).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        let mut out = self.walk(&|folder| dirs.iter().any(|d| inside(d, folder) || inside(folder, d)), &mut |_| {})?;
        out.retain(|e| dirs.iter().any(|d| inside(&e.path, d)));
        Ok(out)
    }

    fn open(&self, path: &str) -> std::io::Result<File> {
        let id = self.ids.lock().unwrap().get(path).cloned().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, format!("No such file: {path}")))?;
        self.provider.open(&id)
    }

    fn open_seekable(&self, path: &str) -> std::io::Result<File> {
        let mut file = self.open(path)?;
        // a file descriptor from a provider may be a pipe (a cloud file streamed to the app): it cannot seek, so it is copied out first
        match file.seek(SeekFrom::Start(0)) {
            Ok(_) => Ok(file),
            Err(_) => self.spool(file),
        }
    }
}

impl<P: DocProvider> ProviderSource<P> {
    /// Lists the tree, going into the folders `into` keeps.
    fn walk(&self, into: &(dyn Fn(&str) -> bool + Sync), on_found: &mut (dyn FnMut(usize) + Send)) -> Result<Vec<Entry>, String> {
        struct State {
            queue: VecDeque<(String, String)>,
            active: usize,
            out: Vec<Entry>,
            ids: HashMap<String, String>,
            err: Option<String>,
        }
        let mut queue = VecDeque::new();
        queue.push_back((self.root_id.clone(), String::new()));
        let state = Mutex::new(State { queue, active: 0, out: Vec::new(), ids: HashMap::new(), err: None });
        let cvar = Condvar::new();
        let notify = Mutex::new(on_found);

        std::thread::scope(|s| {
            for _ in 0..LIST_WORKERS {
                s.spawn(|| loop {
                    let job = {
                        let mut g = state.lock().unwrap();
                        loop {
                            if g.err.is_some() {
                                return;
                            }
                            if let Some(item) = g.queue.pop_front() {
                                g.active += 1;
                                break item;
                            }
                            if g.active == 0 {
                                return;
                            }
                            g = cvar.wait(g).unwrap();
                        }
                    };
                    let res = self.read_one_dir(&job.0, &job.1);
                    let found = {
                        let mut g = state.lock().unwrap();
                        g.active -= 1;
                        let mut count = None;
                        match res {
                            Ok((entries, ids, subdirs)) => {
                                if g.err.is_none() {
                                    let added = !entries.is_empty();
                                    g.out.extend(entries);
                                    g.ids.extend(ids);
                                    g.queue.extend(subdirs.into_iter().filter(|(_, path)| into(path)));
                                    if added {
                                        count = Some(g.out.len());
                                    }
                                }
                            }
                            Err(e) => {
                                if g.err.is_none() {
                                    g.err = Some(e);
                                }
                            }
                        }
                        cvar.notify_all();
                        count
                    };
                    if let Some(n) = found {
                        (notify.lock().unwrap())(n);
                    }
                });
            }
        });

        let mut g = state.into_inner().unwrap();
        if let Some(e) = g.err {
            return Err(e);
        }
        g.out.sort_by(|a, b| cmp16(&a.path, &b.path));
        *self.ids.lock().unwrap() = g.ids;
        Ok(g.out)
    }
}
