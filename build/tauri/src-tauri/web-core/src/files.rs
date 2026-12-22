//! Listing a library folder: what the app's own listing (src-tauri/src/library_folder.rs) and web access answer with.

/// One file of the library folder, as the fs plugin's `stat` reports it (src/storage/folderStore.js builds the same version from these:
/// `<mtime ms>:<size>[:<inode>]`), so a listing from here and one from readDir + stat give each file the same version.
#[derive(serde::Serialize)]
pub struct ListedFile {
    path: String,
    size: u64,
    mtime: Option<u64>,
    ino: Option<u64>,
    /// An iCloud placeholder (`.name.icloud`) listed under the real name: the file is in iCloud and not on this device yet
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    evicted: bool,
}

fn to_msec(t: std::io::Result<std::time::SystemTime>) -> Option<u64> {
    t.ok().map(|t| {
        t.duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or_else(|e| e.duration().as_millis() as u64)
    })
}

/// Walks `dir` the way folderStore.js's walk does: names starting with "." are skipped (files and folders), symbolic links are neither
/// followed nor listed, and `.part` files (a write in progress) are left out. A folder that disappears meanwhile is skipped.
/// With `stubs`, an iCloud placeholder (`.name.icloud`, unless the real file is there too) is listed as the file it stands for, `evicted`,
/// instead of being skipped as a hidden name (the folder of a library kept in iCloud Drive on iOS).
pub fn walk(dir: &std::path::Path, rel: &str, stubs: bool, out: &mut Vec<ListedFile>) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    let entries: Vec<_> = entries.collect::<Result<_, _>>().map_err(|e: std::io::Error| e.to_string())?;
    let names: std::collections::HashSet<String> = entries.iter().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if stubs && kind.is_file() && name.starts_with('.') && name.ends_with(".icloud") && name.len() > ".icloud".len() + 1 {
            let real = &name[1..name.len() - ".icloud".len()];
            if !names.contains(real) {
                let child = if rel.is_empty() { real.to_string() } else { format!("{rel}/{real}") };
                out.push(ListedFile { path: child, size: 0, mtime: None, ino: None, evicted: true });
            }
            continue;
        }
        if name.starts_with('.') {
            continue;
        }
        let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if kind.is_dir() {
            walk(&entry.path(), &child, stubs, out)?;
        } else if kind.is_file() && !name.ends_with(".part") {
            let Ok(meta) = std::fs::metadata(entry.path()) else { continue };   // removed meanwhile
            if !meta.is_file() {
                continue;
            }
            #[cfg(unix)]
            let ino = {
                use std::os::unix::fs::MetadataExt;
                Some(meta.ino())
            };
            #[cfg(not(unix))]
            let ino = None;
            out.push(ListedFile { path: child, size: meta.len(), mtime: to_msec(meta.modified()), ino, evicted: false });
        }
    }
    Ok(())
}

/// The same listing for web access (host.rs), which has resolved `dir` inside the library itself.
pub fn list_files(dir: &std::path::Path, prefix: &str) -> Result<Vec<ListedFile>, String> {
    let mut out = Vec::new();
    walk(dir, prefix, false, &mut out).map(|_| out)
}
