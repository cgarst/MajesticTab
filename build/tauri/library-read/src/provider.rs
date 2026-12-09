//! A library folder that has no path: Android's folder picker (Storage Access Framework) gives only content URIs, and a provider can be
//! anything (a sync app's own storage, a cloud app). The plugin's native API gives a directory read (name, size, modified time of each
//! child) and a read-only file descriptor; `DocProvider` is those two calls, and `ProviderSource` turns them into a `Source` that lists the
//! way src/storage/safFolderStore.js does: names starting with "." skipped, `.part` files left out, every folder read afresh,
//! a file's version `<mtime ms>:<size>` (the provider has no inode), the last of two children of one name winning, a folder that has gone
//! meanwhile skipped. src-tauri implements `DocProvider` over tauri-plugin-android-fs (Android only); the tests use a directory.

use crate::names::cmp16;
use crate::path_source::iso_of;
use crate::source::{Entry, Source};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::Mutex;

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

impl<P: DocProvider> ProviderSource<P> {
    pub fn new(provider: P, root_id: impl Into<String>, spool_dir: impl Into<PathBuf>) -> Self {
        ProviderSource { provider, root_id: root_id.into(), spool_dir: spool_dir.into(), ids: Mutex::new(HashMap::new()) }
    }

    fn walk(&self, dir_id: &str, rel: &str, out: &mut Vec<Entry>, ids: &mut HashMap<String, String>) -> Result<(), String> {
        let rows = match self.provider.read_dir(dir_id) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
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
        let mut subdirs: Vec<(String, String)> = Vec::new();
        for e in by_name {
            if e.name.starts_with('.') {
                continue;
            }
            let child = if rel.is_empty() { e.name.clone() } else { format!("{rel}/{}", e.name) };
            if e.is_dir {
                subdirs.push((child, e.id));
            } else if !e.name.ends_with(".part") {
                out.push(Entry { path: child.clone(), size: e.size, version: format!("{}:{}", e.mtime_ms, e.size), modified_time: iso_of(e.mtime_ms), remote_only: false });
                ids.insert(child, e.id);
            }
        }
        for (child, id) in subdirs {
            self.walk(&id, &child, out, ids)?;
        }
        Ok(())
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
        let mut out = Vec::new();
        let mut ids = HashMap::new();
        self.walk(&self.root_id, "", &mut out, &mut ids)?;
        out.sort_by(|a, b| cmp16(&a.path, &b.path));
        *self.ids.lock().unwrap() = ids;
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
