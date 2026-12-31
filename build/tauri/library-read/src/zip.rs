//! ZIP reader for .mpak files (SPEC.md sections 3 and 12), used natively and, built as WebAssembly, by the page (wasm.rs). Reads the end
//! of the archive, the central directory and the 30 bytes at each entry's local header, and an entry only when asked. Stored and Deflate,
//! ZIP64, no encryption. The error texts are shown to people.

use crate::fail::{msg, R};
use crc32fast::Hasher;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

pub const MAX_ENTRIES: u64 = 1000;
pub const MAX_RATIO: u64 = 100;
pub const MAX_MANIFEST: u64 = 1 << 20;
pub const MAX_SYNC: u64 = 8 << 20;
pub const MAX_DIRECTORY: u64 = 16 << 20;

const SIG_LOCAL: u32 = 0x04034b50;
const SIG_CEN: u32 = 0x02014b50;
const SIG_EOCD: u32 = 0x06054b50;
const SIG_Z64_LOC: u32 = 0x07064b50;
const SIG_Z64_EOCD: u32 = 0x06064b50;
const U32: u64 = 0xffff_ffff;
const MAX_SAFE: u64 = (1 << 53) - 1;

/// What a reader accepts of an archive. A library backup (storage/mtbackup.js) has many more entries than a pack.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_entries: u64,
    pub max_ratio: u64,
    pub max_manifest: u64,
    pub max_sync: u64,
    pub max_directory: u64,
}

pub const LIMITS: Limits = Limits { max_entries: MAX_ENTRIES, max_ratio: MAX_RATIO, max_manifest: MAX_MANIFEST, max_sync: MAX_SYNC, max_directory: MAX_DIRECTORY };

/// Something a range of bytes can be read from: a file on disk, a file behind a content provider, or (wasm.rs) ranges the page reads.
pub trait ByteSource {
    fn size(&self) -> u64;
    fn read(&mut self, start: u64, end: u64) -> std::io::Result<Vec<u8>>;
    /// Says which ranges are read next, so a source that is far away can ask for them together.
    fn prefetch(&mut self, _ranges: &[(u64, u64)]) {}
}

/// A source's own failure, whose text is shown as it is.
#[derive(Debug)]
pub struct SourceError(pub String);
impl std::fmt::Display for SourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for SourceError {}

pub struct FileSource {
    file: File,
    size: u64,
}

impl FileSource {
    pub fn new(file: File) -> std::io::Result<Self> {
        let size = file.metadata()?.len();
        Ok(FileSource { file, size })
    }
}

impl ByteSource for FileSource {
    fn size(&self) -> u64 {
        self.size
    }
    fn read(&mut self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        let end = end.min(self.size);
        let mut out = vec![0u8; end.saturating_sub(start) as usize];
        self.file.seek(SeekFrom::Start(start))?;
        self.file.read_exact(&mut out)?;
        Ok(out)
    }
}

fn read_exact<S: ByteSource>(source: &mut S, start: u64, end: u64) -> R<Vec<u8>> {
    match source.read(start, end) {
        Ok(v) if v.len() as u64 == end - start => Ok(v),
        Ok(v) => msg(format!("short read at {start}: wanted {} bytes, got {}", end - start, v.len())),
        Err(e) if e.get_ref().is_some_and(|i| i.is::<SourceError>()) => msg(e.to_string()),
        Err(e) => msg(format!("read at {start}: {e}")),
    }
}

#[derive(Clone, Debug)]
pub struct ZipEntry {
    pub name: String,
    pub method: u16,
    pub crc: u32,
    pub csize: u64,
    pub usize: u64,
    pub offset: u64,
    pub data_start: u64,
}

fn u16_at(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
/// A 64-bit field as a safe JavaScript integer. A field past the end of its buffer is a RangeError in the page (its text is the engine's).
fn big(b: &[u8], at: usize) -> R<u64> {
    if at + 8 > b.len() {
        return msg("zip64 field past the end of its record");
    }
    let n = u64::from_le_bytes(b[at..at + 8].try_into().unwrap());
    if n > MAX_SAFE {
        return msg("zip64 value out of range");
    }
    Ok(n)
}

/// `JSON.stringify` of a string, for the texts that quote a name.
pub fn json_quote(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}

pub fn check_entry_name(name: &str) -> R<()> {
    let bad = name.is_empty() || name.starts_with('/') || name.contains('\\') || name.chars().any(|c| c <= '\u{1f}');
    if bad {
        return msg(format!("bad entry name: {}", json_quote(name)));
    }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    if trimmed.split('/').any(|p| p.is_empty() || p == ".." || p == ".") {
        return msg(format!("bad entry name: {}", json_quote(name)));
    }
    Ok(())
}

/// Parses the central directory of the archive in `source`. Reads the end of the archive, the directory, and 30 bytes at each entry's
/// local header, and nothing else.
pub fn read_directory<S: ByteSource>(source: &mut S) -> R<Vec<ZipEntry>> {
    read_directory_with(source, &LIMITS)
}

pub fn read_directory_with<S: ByteSource>(source: &mut S, limits: &Limits) -> R<Vec<ZipEntry>> {
    let size = source.size();
    if size < 22 {
        return msg("not a zip archive (too small)");
    }
    let tail_len = size.min(22 + 65535 + 20);
    let tail = read_exact(source, size - tail_len, size)?;
    let mut eocd: Option<usize> = None;
    let mut i = tail.len() as i64 - 22;
    while i >= 0 {
        if u32_at(&tail, i as usize) == SIG_EOCD {
            eocd = Some(i as usize);
            break;
        }
        i -= 1;
    }
    let Some(eocd) = eocd else { return msg("not a zip archive (no end of central directory)") };
    let mut count = u16_at(&tail, eocd + 10) as u64;
    let mut cd_size = u32_at(&tail, eocd + 12) as u64;
    let mut cd_off = u32_at(&tail, eocd + 16) as u64;
    if count == 0xffff || cd_size == U32 || cd_off == U32 {
        if eocd < 20 || u32_at(&tail, eocd - 20) != SIG_Z64_LOC {
            return msg("missing zip64 locator");
        }
        let z = big(&tail, eocd - 20 + 8)?;
        if z + 56 > size {
            return msg("bad zip64 end record");
        }
        let zb = read_exact(source, z, z + 56)?;
        if u32_at(&zb, 0) != SIG_Z64_EOCD {
            return msg("bad zip64 end record");
        }
        count = big(&zb, 32)?;
        cd_size = big(&zb, 40)?;
        cd_off = big(&zb, 48)?;
    }
    if count > limits.max_entries {
        return msg(format!("too many entries ({count})"));
    }
    if cd_size > limits.max_directory {
        return msg("central directory too large");
    }
    if cd_off + cd_size > size {
        return msg("central directory out of range");
    }
    let cd = read_exact(source, cd_off, cd_off + cd_size)?;
    let mut listed: Vec<ZipEntry> = Vec::new();
    let mut p = 0usize;
    for _ in 0..count {
        if p + 46 > cd.len() || u32_at(&cd, p) != SIG_CEN {
            return msg("bad central directory entry");
        }
        let flags = u16_at(&cd, p + 8);
        let method = u16_at(&cd, p + 10);
        let crc = u32_at(&cd, p + 16);
        let mut csize = u32_at(&cd, p + 20) as u64;
        let mut usize_ = u32_at(&cd, p + 24) as u64;
        let nlen = u16_at(&cd, p + 28) as usize;
        let xlen = u16_at(&cd, p + 30) as usize;
        let clen = u16_at(&cd, p + 32) as usize;
        let mut offset = u32_at(&cd, p + 42) as u64;
        if p + 46 + nlen + xlen + clen > cd.len() {
            return msg("bad central directory entry");
        }
        let Ok(name) = std::str::from_utf8(&cd[p + 46..p + 46 + nlen]) else { return msg("entry name is not UTF-8") };
        // a byte order mark at the start of a name is not part of it (the page's decoder drops one)
        let name = name.strip_prefix('\u{feff}').unwrap_or(name).to_string();
        if flags & 1 != 0 {
            return msg(format!("encrypted entry: {name}"));
        }
        if method != 0 && method != 8 {
            return msg(format!("unsupported compression method {method}: {name}"));
        }
        if usize_ == U32 || csize == U32 || offset == U32 {
            let mut x = p + 46 + nlen;
            let xend = x + xlen;
            while x + 4 <= xend {
                let id = u16_at(&cd, x);
                let sz = u16_at(&cd, x + 2) as usize;
                if id == 1 {
                    let mut q = x + 4;
                    if usize_ == U32 {
                        usize_ = big(&cd, q)?;
                        q += 8;
                    }
                    if csize == U32 {
                        csize = big(&cd, q)?;
                        q += 8;
                    }
                    if offset == U32 {
                        offset = big(&cd, q)?;
                    }
                }
                x += 4 + sz;
            }
        }
        check_entry_name(&name)?;
        if offset + 30 > size {
            return msg(format!("bad local header: {name}"));
        }
        listed.push(ZipEntry { name, method, crc, csize, usize: usize_, offset, data_start: 0 });
        p += 46 + nlen + xlen + clen;
    }
    // the local headers are asked for together
    source.prefetch(&listed.iter().map(|e| (e.offset, e.offset + 30)).collect::<Vec<_>>());
    let mut entries = listed;
    for e in &mut entries {
        let lh = read_exact(source, e.offset, e.offset + 30)?;
        if u32_at(&lh, 0) != SIG_LOCAL {
            return msg(format!("bad local header: {}", e.name));
        }
        e.data_start = e.offset + 30 + u16_at(&lh, 26) as u64 + u16_at(&lh, 28) as u64;
        if e.data_start + e.csize > size {
            return msg(format!("entry data out of range: {}", e.name));
        }
    }
    let mut seen = std::collections::HashSet::new();
    for e in &entries {
        if !seen.insert(e.name.to_lowercase()) {
            return msg(format!("duplicate entry name: {}", e.name));
        }
    }
    let mut spans: Vec<(u64, u64, &str)> = entries.iter().map(|e| (e.offset, e.data_start + e.csize, e.name.as_str())).collect();
    spans.sort_by_key(|s| s.0);
    for i in 1..spans.len() {
        if spans[i].0 < spans[i - 1].1 {
            return msg(format!("overlapping entries: {}, {}", spans[i - 1].2, spans[i].2));
        }
    }
    Ok(entries)
}

/// One entry's bytes as they come out of the archive, in pieces: inflates them, and checks the ratio cap as it goes and the size and
/// CRC-32 at the end. The page streams a large entry through this, and `read_entry` uses it for a whole one.
pub struct Decoder {
    name: String,
    usize: u64,
    crc: u32,
    cap: u64,
    total: u64,
    hasher: Hasher,
    inflate: Option<flate2::Decompress>,
    ended: bool,
}

impl Decoder {
    /// `max_size` is what the caller takes of the entry; deflate output is also capped by the ratio.
    pub fn new(e: &ZipEntry, max_size: u64, limits: &Limits) -> R<Decoder> {
        if e.usize > max_size {
            return msg(format!("entry too large: {}", e.name));
        }
        Ok(Decoder {
            name: e.name.clone(),
            usize: e.usize,
            crc: e.crc,
            cap: max_size.min(1024.max(e.csize.saturating_mul(limits.max_ratio))),
            total: 0,
            hasher: Hasher::new(),
            inflate: (e.method != 0).then(|| flate2::Decompress::new(false)),
            ended: false,
        })
    }

    /// True for a Stored entry, whose output is its input.
    pub fn stored(&self) -> bool {
        self.inflate.is_none()
    }

    fn count(&mut self, chunk: &[u8]) {
        self.total += chunk.len() as u64;
        self.hasher.update(chunk);
    }

    /// Takes the next piece of the entry's data. What it inflates to is added to `out`; a Stored entry's piece is only counted.
    pub fn push(&mut self, mut input: &[u8], out: &mut Vec<u8>) -> R<()> {
        if self.inflate.is_none() {
            self.count(input);
            return Ok(());
        }
        let cannot = |name: &str, why: &str| msg(format!("cannot inflate {name}: {why}"));
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            if self.ended {
                return if input.is_empty() { Ok(()) } else { cannot(&self.name, "data after the end of the compressed stream") };
            }
            let inflate = self.inflate.as_mut().unwrap();
            let (before_in, before_out) = (inflate.total_in(), inflate.total_out());
            let status = match inflate.decompress(input, &mut buf, flate2::FlushDecompress::None) {
                Ok(status) => status,
                Err(e) => return cannot(&self.name, &e.to_string()),
            };
            let used = (inflate.total_in() - before_in) as usize;
            let made = (inflate.total_out() - before_out) as usize;
            input = &input[used..];
            self.count(&buf[..made]);
            if self.total > self.cap {
                return msg(format!("entry exceeds size or ratio limit: {}", self.name));
            }
            out.extend_from_slice(&buf[..made]);
            self.ended = matches!(status, flate2::Status::StreamEnd);
            if !self.ended && input.is_empty() && made < buf.len() {
                return Ok(());
            }
            if !self.ended && used == 0 && made == 0 {
                return cannot(&self.name, "corrupt compressed data");
            }
        }
    }

    pub fn finish(self) -> R<()> {
        if self.inflate.is_some() && !self.ended {
            return msg(format!("cannot inflate {}: the compressed data ends early", self.name));
        }
        if self.total != self.usize {
            return msg(format!("size mismatch: {}", self.name));
        }
        if self.hasher.finalize() != self.crc {
            return msg(format!("crc mismatch: {}", self.name));
        }
        Ok(())
    }
}

/// Reads one entry whole and checks its size and CRC-32. `max_size` caps the output; deflate output is also capped by the ratio.
pub fn read_entry<S: ByteSource>(source: &mut S, e: &ZipEntry, max_size: u64) -> R<Vec<u8>> {
    read_entry_with(source, e, max_size, &LIMITS)
}

pub fn read_entry_with<S: ByteSource>(source: &mut S, e: &ZipEntry, max_size: u64, limits: &Limits) -> R<Vec<u8>> {
    let mut decoder = Decoder::new(e, max_size, limits)?;
    let raw = read_exact(source, e.data_start, e.data_start + e.csize)?;
    let mut out = Vec::new();
    decoder.push(&raw, &mut out)?;
    if decoder.stored() {
        out = raw;
    }
    decoder.finish()?;
    Ok(out)
}
