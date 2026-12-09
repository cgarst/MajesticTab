//! ZIP reader for .mpak files: a port of src/mpak/core/zip.js (reader half). Reads the end of the archive, the central directory and
//! the 30 bytes at each entry's local header, and an entry only when asked. Stored and Deflate, ZIP64, no encryption. Error texts are the
//! JavaScript ones (`MpakError` messages) because the page shows them in a song's problems.

use crate::fail::{msg, needs_js, R};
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

/// Something a range of bytes can be read from: a file on disk, or (Android, stage 3) a file behind a content provider.
pub trait ByteSource {
    fn size(&self) -> u64;
    fn read(&mut self, start: u64, end: u64) -> std::io::Result<Vec<u8>>;
}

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
        Err(e) => needs_js(format!("read at {start}: {e}")),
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
        return needs_js("zip64 field past the end of its record");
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

/// Parses the central directory of the archive in `source`.
pub fn read_directory<S: ByteSource>(source: &mut S) -> R<Vec<ZipEntry>> {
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
    if count > MAX_ENTRIES {
        return msg(format!("too many entries ({count})"));
    }
    if cd_size > MAX_DIRECTORY {
        return msg("central directory too large");
    }
    if cd_off + cd_size > size {
        return msg("central directory out of range");
    }
    let cd = read_exact(source, cd_off, cd_off + cd_size)?;
    let mut entries: Vec<ZipEntry> = Vec::new();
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
        let name = name.to_string();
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
        let lh = read_exact(source, offset, offset + 30)?;
        if u32_at(&lh, 0) != SIG_LOCAL {
            return msg(format!("bad local header: {name}"));
        }
        let local_extra = u16_at(&lh, 28) as u64;
        let data_start = offset + 30 + u16_at(&lh, 26) as u64 + local_extra;
        if data_start + csize > size {
            return msg(format!("entry data out of range: {name}"));
        }
        entries.push(ZipEntry { name, method, crc, csize, usize: usize_, offset, data_start });
        p += 46 + nlen + xlen + clen;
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

/// Reads one entry whole and checks its size and CRC-32. `max_size` caps the output; deflate output is also capped by the ratio.
pub fn read_entry<S: ByteSource>(source: &mut S, e: &ZipEntry, max_size: u64) -> R<Vec<u8>> {
    if e.usize > max_size {
        return msg(format!("entry too large: {}", e.name));
    }
    let raw = read_exact(source, e.data_start, e.data_start + e.csize)?;
    let out = if e.method == 0 {
        raw
    } else {
        let cap = max_size.min(1024.max(e.csize.saturating_mul(MAX_RATIO)));
        let mut out = Vec::new();
        let mut decoder = flate2::read::DeflateDecoder::new(&raw[..]).take(cap + 1);
        if let Err(err) = decoder.read_to_end(&mut out) {
            return needs_js(format!("cannot inflate {}: {err}", e.name));
        }
        if out.len() as u64 > cap {
            return msg(format!("entry exceeds size or ratio limit: {}", e.name));
        }
        out
    };
    if out.len() as u64 != e.usize {
        return msg(format!("size mismatch: {}", e.name));
    }
    let mut h = Hasher::new();
    h.update(&out);
    if h.finalize() != e.crc {
        return msg(format!("crc mismatch: {}", e.name));
    }
    Ok(out)
}
