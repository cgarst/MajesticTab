//! The library folder as an ordinary path (desktop, iOS, the Android default folder): the walk of src-tauri's library_folder.rs
//! (names starting with "." skipped, symbolic links neither followed nor listed, `.part` files left out, iCloud placeholders listed
//! as the file they stand for when `stubs`), with each file's version built the way src/storage/folderStore.js builds it:
//! `<mtime ms>:<size>[:<inode>]`, and `evicted` for a placeholder.

use crate::names::cmp16;
use crate::source::{Entry, Source};
use std::collections::HashSet;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub type Fetcher = Box<dyn Fn(&Path) -> Result<(), String> + Send + Sync>;

pub struct PathSource {
    pub root: PathBuf,
    pub stubs: bool,
    fetcher: Option<Fetcher>,
}

impl PathSource {
    pub fn new(root: impl Into<PathBuf>, stubs: bool) -> Self {
        PathSource { root: root.into(), stubs, fetcher: None }
    }

    pub fn with_fetcher(root: impl Into<PathBuf>, stubs: bool, fetcher: impl Fn(&Path) -> Result<(), String> + Send + Sync + 'static) -> Self {
        PathSource { root: root.into(), stubs, fetcher: Some(Box::new(fetcher)) }
    }
}

/// A library on a server: the listing is the server's, and `root` holds a copy of the files the read opens
/// (src/storage/cloudMirror.js).
pub struct MirrorSource {
    files: PathSource,
    listing: Vec<Entry>,
}

impl MirrorSource {
    pub fn new(root: impl Into<PathBuf>, listing: Vec<Entry>) -> Self {
        MirrorSource { files: PathSource::new(root, false), listing }
    }
}

impl Source for MirrorSource {
    fn list(&self) -> Result<Vec<Entry>, String> {
        let mut out = self.listing.clone();
        out.sort_by(|a, b| cmp16(&a.path, &b.path));
        Ok(out)
    }
    fn open(&self, path: &str) -> std::io::Result<File> {
        self.files.open(path)
    }
}

fn to_msec(t: std::io::Result<SystemTime>) -> Option<u64> {
    t.ok().map(|t| t.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_else(|e| e.duration().as_millis() as u64))
}

/// A number the way JavaScript prints it: a value above 2^53 has already been rounded by the page's number type.
fn js_number(n: u64) -> String {
    if n > (1u64 << 53) { format!("{}", n as f64) } else { n.to_string() }
}

/// `new Date(ms).toISOString()` for a time from 1970 to year 9999.
pub fn iso_of(ms: u64) -> String {
    let (secs, milli) = (ms / 1000, ms % 1000);
    let (days, rem) = ((secs / 86400) as i64, secs % 86400);
    // civil date from days since 1970-01-01 (Howard Hinnant's algorithm)
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{milli:03}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn walk(dir: &Path, rel: &str, stubs: bool, out: &mut Vec<Entry>, on_found: &mut dyn FnMut(usize)) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    let entries: Vec<_> = entries.collect::<Result<_, _>>().map_err(|e: std::io::Error| e.to_string())?;
    let names: HashSet<String> = entries.iter().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    let mut subdirs: Vec<(PathBuf, String)> = Vec::new();
    let before = out.len();
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        let child = |n: &str| if rel.is_empty() { n.to_string() } else { format!("{rel}/{n}") };
        if stubs && kind.is_file() && name.starts_with('.') && name.ends_with(".icloud") && name.len() > ".icloud".len() + 1 {
            let real = &name[1..name.len() - ".icloud".len()];
            if !names.contains(real) {
                out.push(Entry { path: child(real), size: 0, version: "evicted".into(), modified_time: String::new(), remote_only: true, sha256: None });
            }
            continue;
        }
        if name.starts_with('.') {
            continue;
        }
        if kind.is_dir() {
            subdirs.push((entry.path(), child(&name)));
        } else if kind.is_file() && !name.ends_with(".part") {
            let Ok(meta) = std::fs::metadata(entry.path()) else { continue }; // removed meanwhile
            if !meta.is_file() {
                continue;
            }
            #[cfg(unix)]
            let ino = {
                use std::os::unix::fs::MetadataExt;
                meta.ino()
            };
            #[cfg(not(unix))]
            let ino = 0u64;
            let mtime = to_msec(meta.modified()).unwrap_or(0);
            let ino_part = if ino != 0 { format!(":{}", js_number(ino)) } else { String::new() };
            out.push(Entry { path: child(&name), size: meta.len(), version: format!("{mtime}:{}{ino_part}", meta.len()), modified_time: iso_of(mtime), remote_only: false, sha256: None });
        }
    }
    if out.len() != before {
        on_found(out.len());
    }
    for (path, child_rel) in subdirs {
        walk(&path, &child_rel, stubs, out, on_found)?;
    }
    Ok(())
}

impl Source for PathSource {
    fn list(&self) -> Result<Vec<Entry>, String> {
        self.list_with_progress(&mut |_| {})
    }

    fn list_with_progress(&self, on_found: &mut (dyn FnMut(usize) + Send)) -> Result<Vec<Entry>, String> {
        let mut out = Vec::new();
        walk(&self.root, "", self.stubs, &mut out, on_found)?;
        out.sort_by(|a, b| cmp16(&a.path, &b.path));
        Ok(out)
    }

    fn list_under(&self, dirs: &[String]) -> Result<Vec<Entry>, String> {
        let mut out = Vec::new();
        for dir in dirs {
            if dir.split('/').any(|p| p == ".." || p == "." || p.is_empty()) {
                return Err("invalid path".into());
            }
            walk(&dir.split('/').fold(self.root.clone(), |p, s| p.join(s)), dir, self.stubs, &mut out, &mut |_| {})?;
        }
        out.sort_by(|a, b| cmp16(&a.path, &b.path));
        out.dedup_by(|a, b| a.path == b.path);
        Ok(out)
    }

    fn open(&self, path: &str) -> std::io::Result<File> {
        if path.split('/').any(|p| p == ".." || p == ".") {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid path"));
        }
        File::open(path.split('/').fold(self.root.clone(), |p, s| p.join(s)))
    }

    fn fetch(&self, path: &str) -> Result<bool, String> {
        let Some(f) = &self.fetcher else { return Ok(false) };
        if path.split('/').any(|p| p == ".." || p == ".") {
            return Err("invalid path".into());
        }
        f(&path.split('/').fold(self.root.clone(), |p, s| p.join(s)))?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::iso_of;

    #[test]
    fn iso_matches_to_iso_string() {
        assert_eq!(iso_of(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_of(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_of(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }
}
