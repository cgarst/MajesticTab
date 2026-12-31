//! ZIP writer for .mpak files and the app's other archives (rigs, backups), with ZIP64 where the format needs it. The records are built
//! here once: `ZipWriter` streams Stored entries to a seekable sink (an export never sits in memory), and the page plans an archive as
//! parts with the same records (wasm.rs), deflating the small files and copying the large ones from where they are.

use crc32fast::Hasher;
use std::io::{self, Read, Seek, SeekFrom, Write};

const SIG_LOCAL: u32 = 0x04034b50;
const SIG_CEN: u32 = 0x02014b50;
const SIG_EOCD: u32 = 0x06054b50;
const SIG_Z64_LOC: u32 = 0x07064b50;
const SIG_Z64_EOCD: u32 = 0x06064b50;
const U16_MAX: u64 = 0xffff;
const CHUNK: usize = 1 << 20;
/// 1980-01-01, so the same files give the same archive
const DATE: u16 = (1 << 5) | 1;
/// A size or offset from this on is written as ZIP64. The page's tests lower it.
pub const ZIP64_THRESHOLD: u64 = 0xffff_fff0;

/// What the records say about one entry.
#[derive(Clone, Copy, Debug)]
pub struct Record<'a> {
    pub name: &'a [u8],
    /// 0 Stored, 8 Deflate
    pub method: u16,
    pub crc: u32,
    pub csize: u64,
    pub usize: u64,
    /// Where the local header starts
    pub offset: u64,
}

fn put16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn big32(v: u64, big: bool) -> u32 {
    if big {
        u32::MAX
    } else {
        v as u32
    }
}

/// The local header, name and ZIP64 field that come before an entry's data.
pub fn local_header(r: &Record, threshold: u64) -> Vec<u8> {
    let big = r.usize >= threshold || r.csize >= threshold;
    let mut out = Vec::with_capacity(50 + r.name.len());
    put32(&mut out, SIG_LOCAL);
    put16(&mut out, if big { 45 } else { 20 });
    put16(&mut out, 0x0800); // the name is UTF-8
    put16(&mut out, r.method);
    put16(&mut out, 0);
    put16(&mut out, DATE);
    put32(&mut out, r.crc);
    put32(&mut out, big32(r.csize, big));
    put32(&mut out, big32(r.usize, big));
    put16(&mut out, r.name.len() as u16);
    put16(&mut out, if big { 20 } else { 0 });
    out.extend_from_slice(r.name);
    if big {
        put16(&mut out, 1);
        put16(&mut out, 16);
        put64(&mut out, r.usize);
        put64(&mut out, r.csize);
    }
    out
}

/// The entry's record in the central directory.
pub fn central_record(r: &Record, threshold: u64) -> Vec<u8> {
    let big_size = r.usize >= threshold || r.csize >= threshold;
    let big_offset = r.offset >= threshold;
    let extra = if big_size { 16 } else { 0 } + if big_offset { 8 } else { 0 };
    let mut out = Vec::with_capacity(46 + r.name.len() + 28);
    put32(&mut out, SIG_CEN);
    put16(&mut out, 45);
    put16(&mut out, if extra > 0 { 45 } else { 20 });
    put16(&mut out, 0x0800);
    put16(&mut out, r.method);
    put16(&mut out, 0);
    put16(&mut out, DATE);
    put32(&mut out, r.crc);
    put32(&mut out, big32(r.csize, big_size));
    put32(&mut out, big32(r.usize, big_size));
    put16(&mut out, r.name.len() as u16);
    put16(&mut out, if extra > 0 { 4 + extra } else { 0 });
    out.extend_from_slice(&[0u8; 10]); // no comment, disk 0, no attributes
    put32(&mut out, big32(r.offset, big_offset));
    out.extend_from_slice(r.name);
    if extra > 0 {
        put16(&mut out, 1);
        put16(&mut out, extra);
        if big_size {
            put64(&mut out, r.usize);
            put64(&mut out, r.csize);
        }
        if big_offset {
            put64(&mut out, r.offset);
        }
    }
    out
}

/// What follows the central directory of `count` entries.
pub fn end_records(count: u64, cd_size: u64, cd_offset: u64, threshold: u64) -> Vec<u8> {
    let zip64 = count >= U16_MAX || cd_offset >= threshold || cd_size >= threshold;
    let mut out = Vec::with_capacity(98);
    if zip64 {
        put32(&mut out, SIG_Z64_EOCD);
        put64(&mut out, 44);
        put16(&mut out, 45);
        put16(&mut out, 45);
        put32(&mut out, 0);
        put32(&mut out, 0);
        put64(&mut out, count);
        put64(&mut out, count);
        put64(&mut out, cd_size);
        put64(&mut out, cd_offset);
        put32(&mut out, SIG_Z64_LOC);
        put32(&mut out, 0);
        put64(&mut out, cd_offset + cd_size);
        put32(&mut out, 1);
    }
    let count16 = if zip64 { u16::MAX } else { count as u16 };
    put32(&mut out, SIG_EOCD);
    put32(&mut out, 0);
    put16(&mut out, count16);
    put16(&mut out, count16);
    put32(&mut out, big32(cd_size, zip64));
    put32(&mut out, big32(cd_offset, zip64));
    put16(&mut out, 0);
    out
}

/// `data` deflated, when that is shorter.
pub fn deflated(data: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(data).ok()?;
    encoder.finish().ok().filter(|d| d.len() < data.len())
}

struct RecordedEntry {
    name: Vec<u8>,
    crc: u32,
    size: u64,
    offset: u64,
}

impl RecordedEntry {
    fn record(&self) -> Record<'_> {
        Record { name: &self.name, method: 0, crc: self.crc, csize: self.size, usize: self.size, offset: self.offset }
    }
}

pub struct ZipWriter<W: Write + Seek> {
    out: W,
    pos: u64,
    entries: Vec<RecordedEntry>,
    buf: Vec<u8>,
}

impl<W: Write + Seek> ZipWriter<W> {
    pub fn new(mut out: W) -> io::Result<Self> {
        let pos = out.stream_position()?;
        Ok(ZipWriter { out, pos, entries: Vec::new(), buf: vec![0u8; CHUNK] })
    }

    /// Writes a Stored entry from a `Read` source, computing CRC-32 and size as it streams and patching the local header.
    pub fn add_reader<R: Read>(&mut self, name: &str, reader: &mut R) -> io::Result<()> {
        let mut entry = RecordedEntry { name: name.as_bytes().to_vec(), crc: 0, size: 0, offset: self.pos };
        let header = local_header(&entry.record(), ZIP64_THRESHOLD);
        self.out.write_all(&header)?;
        self.pos += header.len() as u64;

        let mut hasher = Hasher::new();
        loop {
            let n = reader.read(&mut self.buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&self.buf[..n]);
            self.out.write_all(&self.buf[..n])?;
            entry.size += n as u64;
        }
        entry.crc = hasher.finalize();
        let end_pos = self.pos + entry.size;

        // Patch CRC, compressed size, uncompressed size at offset + 14. The header was written before the size was known, so it has no
        // ZIP64 field: readers take the sizes from the central directory.
        let size32 = big32(entry.size, entry.size >= ZIP64_THRESHOLD);
        self.out.seek(SeekFrom::Start(entry.offset + 14))?;
        self.out.write_all(&entry.crc.to_le_bytes())?;
        self.out.write_all(&size32.to_le_bytes())?;
        self.out.write_all(&size32.to_le_bytes())?;
        self.out.seek(SeekFrom::Start(end_pos))?;
        self.pos = end_pos;
        self.entries.push(entry);
        Ok(())
    }

    pub fn add_bytes(&mut self, name: &str, bytes: &[u8]) -> io::Result<()> {
        let mut hasher = Hasher::new();
        hasher.update(bytes);
        let entry = RecordedEntry { name: name.as_bytes().to_vec(), crc: hasher.finalize(), size: bytes.len() as u64, offset: self.pos };
        let header = local_header(&entry.record(), ZIP64_THRESHOLD);
        self.out.write_all(&header)?;
        self.out.write_all(bytes)?;
        self.pos += header.len() as u64 + entry.size;
        self.entries.push(entry);
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<W> {
        let cd_offset = self.pos;
        let mut cd_size: u64 = 0;
        for e in &self.entries {
            let record = central_record(&e.record(), ZIP64_THRESHOLD);
            self.out.write_all(&record)?;
            cd_size += record.len() as u64;
        }
        self.out.write_all(&end_records(self.entries.len() as u64, cd_size, cd_offset, ZIP64_THRESHOLD))?;
        self.out.flush()?;
        Ok(self.out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::zip::{read_directory, read_entry, ByteSource};
    use std::io::Cursor;

    struct MemSource(Vec<u8>);
    impl ByteSource for MemSource {
        fn size(&self) -> u64 {
            self.0.len() as u64
        }
        fn read(&mut self, start: u64, end: u64) -> io::Result<Vec<u8>> {
            let s = start as usize;
            let e = (end as usize).min(self.0.len());
            Ok(self.0[s..e].to_vec())
        }
    }

    #[test]
    fn round_trip_with_zip_reader() {
        let mut w = ZipWriter::new(Cursor::new(Vec::new())).unwrap();
        w.add_bytes("hello.txt", b"hello world").unwrap();
        let mut r = Cursor::new(vec![1u8, 2, 3, 4, 5]);
        w.add_reader("bin/data.bin", &mut r).unwrap();
        let buf = w.finish().unwrap().into_inner();

        let mut src = MemSource(buf);
        let entries = read_directory(&mut src).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "hello.txt");
        assert_eq!(read_entry(&mut src, &entries[0], u64::MAX).unwrap(), b"hello world");
        assert_eq!(entries[1].name, "bin/data.bin");
        assert_eq!(read_entry(&mut src, &entries[1], u64::MAX).unwrap(), vec![1, 2, 3, 4, 5]);
    }
}
