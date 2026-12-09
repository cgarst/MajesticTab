//! A `DocProvider` over a tree described in JSON, for tests and for tests/libraryReadParity.test.mjs: the parity test loads a folder into the
//! JavaScript fake of the Android plugin (tests/storage/fakeAfs.mjs), dumps that fake's tree here, and the Rust read of it is compared with the
//! JavaScript read of the fake. With `pipes`, a file is handed out as a socket, which cannot seek, like a file a cloud provider streams.
//!
//! Tree: `{ "name", "dir": true, "mtime": ms, "children": [...] }` and files `{ "name", "dir": false, "mtime": ms, "hex": "<bytes>" }`.

use crate::provider::{DocEntry, DocProvider};
use serde::Deserialize;
use std::fs::File;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
pub struct Node {
    pub name: String,
    #[serde(default)]
    pub dir: bool,
    #[serde(default)]
    pub mtime: u64,
    #[serde(default)]
    pub hex: String,
    #[serde(default)]
    pub children: Vec<Node>,
}

pub struct TreeProvider {
    /// node id -> (is_dir, children ids, entry rows)
    nodes: Vec<Flat>,
    dir: PathBuf,
    pipes: bool,
}

struct Flat {
    name: String,
    dir: bool,
    mtime: u64,
    size: u64,
    children: Vec<usize>,
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2).map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap()).collect()
}

impl TreeProvider {
    /// Writes the files of `root` into `dir` (one file per node, named by its id) and keeps the shape of the tree.
    pub fn new(root: Node, dir: &Path, pipes: bool) -> std::io::Result<(TreeProvider, String)> {
        std::fs::create_dir_all(dir)?;
        let mut nodes = Vec::new();
        fn add(n: &Node, dir: &Path, nodes: &mut Vec<Flat>) -> std::io::Result<usize> {
            let id = nodes.len();
            let bytes = unhex(&n.hex);
            if !n.dir {
                std::fs::write(dir.join(id.to_string()), &bytes)?;
            }
            nodes.push(Flat { name: n.name.clone(), dir: n.dir, mtime: n.mtime, size: bytes.len() as u64, children: Vec::new() });
            let kids = n.children.iter().map(|c| add(c, dir, nodes)).collect::<std::io::Result<Vec<_>>>()?;
            nodes[id].children = kids;
            Ok(id)
        }
        let root_id = add(&root, dir, &mut nodes)?;
        Ok((TreeProvider { nodes, dir: dir.to_path_buf(), pipes }, root_id.to_string()))
    }
}

impl DocProvider for TreeProvider {
    fn read_dir(&self, id: &str) -> std::io::Result<Vec<DocEntry>> {
        let n = id.parse::<usize>().ok().and_then(|i| self.nodes.get(i)).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no such folder"))?;
        Ok(n
            .children
            .iter()
            .map(|&c| {
                let k = &self.nodes[c];
                DocEntry { name: k.name.clone(), is_dir: k.dir, size: if k.dir { 0 } else { k.size }, mtime_ms: k.mtime, id: c.to_string() }
            })
            .collect())
    }

    fn open(&self, id: &str) -> std::io::Result<File> {
        let path = self.dir.join(id);
        if !self.pipes {
            return File::open(path);
        }
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::fd::OwnedFd;
            use std::os::unix::net::UnixStream;
            let bytes = std::fs::read(path)?;
            let (reader, mut writer) = UnixStream::pair()?;
            std::thread::spawn(move || {
                let _ = writer.write_all(&bytes);
            });
            Ok(File::from(OwnedFd::from(reader)))
        }
        #[cfg(not(unix))]
        {
            File::open(path)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::ProviderSource;
    use crate::source::Source;
    use std::io::{Read, Seek, SeekFrom};

    fn file(name: &str, mtime: u64, data: &str) -> Node {
        Node { name: name.into(), dir: false, mtime, hex: data.bytes().map(|b| format!("{b:02x}")).collect(), children: vec![] }
    }
    fn dir(name: &str, children: Vec<Node>) -> Node {
        Node { name: name.into(), dir: true, mtime: 0, hex: String::new(), children }
    }
    fn tmp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("library-read-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn lists_like_the_picked_folder_store() {
        let root = dir("Library", vec![
            dir("A", vec![file("one.gp5", 1_700_000_001_234, "abc"), file("x.part", 5, "p"), file(".hidden", 5, "h"), dir(".stfolder", vec![file("deep.gp5", 1, "d")]), file("one.gp5", 1_700_000_009_000, "abcd")]),
            file("top.txt", 0, ""),
        ]);
        let (provider, root_id) = TreeProvider::new(root, &tmp("list"), false).unwrap();
        let source = ProviderSource::new(provider, root_id, tmp("list-spool"));
        let listing = source.list().unwrap();
        let shown: Vec<_> = listing.iter().map(|e| (e.path.as_str(), e.size, e.version.as_str(), e.modified_time.as_str())).collect();
        // the later of two children named one.gp5 wins; hidden names, `.part` files and what is inside a hidden folder are not listed; no time is 0
        assert_eq!(shown, vec![("A/one.gp5", 4, "1700000009000:4", "2023-11-14T22:13:29.000Z"), ("top.txt", 0, "0:0", "1970-01-01T00:00:00.000Z")]);
        let mut text = String::new();
        source.open("A/one.gp5").unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "abcd");
        assert!(source.open("A/gone.gp5").is_err());
    }

    #[test]
    fn a_file_that_cannot_seek_is_copied_out_to_be_read_by_range() {
        let root = dir("Library", vec![file("f.bin", 1, "0123456789")]);
        let spool = tmp("pipe-spool");
        let (provider, root_id) = TreeProvider::new(root, &tmp("pipe"), true).unwrap();
        let source = ProviderSource::new(provider, root_id, &spool);
        source.list().unwrap();
        assert!(source.open("f.bin").unwrap().seek(SeekFrom::Start(0)).is_err(), "the fake provider's file really cannot seek");
        let mut f = source.open_seekable("f.bin").unwrap();
        f.seek(SeekFrom::Start(4)).unwrap();
        let mut rest = String::new();
        f.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "456789");
        // nothing is left in the spool folder
        assert_eq!(std::fs::read_dir(&spool).unwrap().count(), 0);
    }

    #[test]
    fn a_folder_that_is_gone_is_skipped() {
        let (provider, _) = TreeProvider::new(dir("Library", vec![]), &tmp("gone"), false).unwrap();
        let source = ProviderSource::new(provider, "99", tmp("gone-spool"));
        assert!(source.list().unwrap().is_empty());
    }
}
