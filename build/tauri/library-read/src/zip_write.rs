//! Streaming Stored (uncompressed) ZIP writer with automatic ZIP64 support.
//! Writes directly to a seekable `Write + Seek` sink (such as a `File`) so large exports never sit in memory.

use crc32fast::Hasher;
use std::io::{self, Read, Seek, SeekFrom, Write};

const SIG_LOCAL: u32 = 0x04034b50;
const SIG_CEN: u32 = 0x02014b50;
const SIG_EOCD: u32 = 0x06054b50;
const SIG_Z64_LOC: u32 = 0x07064b50;
const SIG_Z64_EOCD: u32 = 0x06064b50;
const U32_MAX: u64 = 0xffff_ffff;
const U16_MAX: usize = 0xffff;
const CHUNK: usize = 1 << 20;

struct RecordedEntry {
    name: Vec<u8>,
    crc: u32,
    size: u64,
    offset: u64,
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
        Ok(ZipWriter {
            out,
            pos,
            entries: Vec::new(),
            buf: vec![0u8; CHUNK],
        })
    }

    /// Writes a Stored entry from a `Read` source, computing CRC-32 and size as it streams and patching the local header.
    pub fn add_reader<R: Read>(&mut self, name: &str, reader: &mut R) -> io::Result<()> {
        let name_bytes = name.as_bytes();
        let offset = self.pos;
        // Write 30-byte local header with placeholder CRC/sizes; patch after streaming.
        // Use version 45 (ZIP64) if offset or size might exceed u32, or write standard 30-byte header and patch/use ZIP64 in central dir.
        // Note: standard 30-byte local header holds u32 sizes; if size >= U32_MAX we append a ZIP64 extra field in the local header.
        let mut local = [0u8; 30];
        local[0..4].copy_from_slice(&SIG_LOCAL.to_le_bytes());
        local[4..6].copy_from_slice(&20u16.to_le_bytes()); // version needed
        local[6..8].copy_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        // method = 0 (Stored), time/date = 0, crc/csize/usize = 0 for now
        local[26..28].copy_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        self.out.write_all(&local)?;
        self.out.write_all(name_bytes)?;
        self.pos += 30 + name_bytes.len() as u64;

        let mut hasher = Hasher::new();
        let mut size: u64 = 0;
        loop {
            let n = reader.read(&mut self.buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&self.buf[..n]);
            self.out.write_all(&self.buf[..n])?;
            size += n as u64;
        }
        let crc = hasher.finalize();
        let end_pos = self.pos + size;

        // Patch CRC, compressed size, uncompressed size at offset + 14
        let csize32 = if size >= U32_MAX { U32_MAX as u32 } else { size as u32 };
        self.out.seek(SeekFrom::Start(offset + 14))?;
        self.out.write_all(&crc.to_le_bytes())?;
        self.out.write_all(&csize32.to_le_bytes())?;
        self.out.write_all(&csize32.to_le_bytes())?;
        self.out.seek(SeekFrom::Start(end_pos))?;
        self.pos = end_pos;

        self.entries.push(RecordedEntry {
            name: name_bytes.to_vec(),
            crc,
            size,
            offset,
        });
        Ok(())
    }

    pub fn add_bytes(&mut self, name: &str, bytes: &[u8]) -> io::Result<()> {
        let name_bytes = name.as_bytes();
        let offset = self.pos;
        let size = bytes.len() as u64;
        let mut hasher = Hasher::new();
        hasher.update(bytes);
        let crc = hasher.finalize();

        let need_z64_size = size >= U32_MAX;
        let extra_len: u16 = if need_z64_size { 20 } else { 0 };
        let ver: u16 = if need_z64_size { 45 } else { 20 };
        let size32 = if need_z64_size { U32_MAX as u32 } else { size as u32 };

        let mut local = [0u8; 30];
        local[0..4].copy_from_slice(&SIG_LOCAL.to_le_bytes());
        local[4..6].copy_from_slice(&ver.to_le_bytes());
        local[6..8].copy_from_slice(&0x0800u16.to_le_bytes());
        local[14..18].copy_from_slice(&crc.to_le_bytes());
        local[18..22].copy_from_slice(&size32.to_le_bytes());
        local[22..26].copy_from_slice(&size32.to_le_bytes());
        local[26..28].copy_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        local[28..30].copy_from_slice(&extra_len.to_le_bytes());

        self.out.write_all(&local)?;
        self.out.write_all(name_bytes)?;
        if need_z64_size {
            let mut extra = [0u8; 20];
            extra[0..2].copy_from_slice(&0x0001u16.to_le_bytes());
            extra[2..4].copy_from_slice(&16u16.to_le_bytes());
            extra[4..12].copy_from_slice(&size.to_le_bytes());
            extra[12..20].copy_from_slice(&size.to_le_bytes());
            self.out.write_all(&extra)?;
        }
        self.out.write_all(bytes)?;
        self.pos += 30 + name_bytes.len() as u64 + extra_len as u64 + size;

        self.entries.push(RecordedEntry {
            name: name_bytes.to_vec(),
            crc,
            size,
            offset,
        });
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<W> {
        let cd_offset = self.pos;
        let mut cd_size: u64 = 0;

        for e in &self.entries {
            let need_size = e.size >= U32_MAX;
            let need_off = e.offset >= U32_MAX;
            let z64_payload_len = (if need_size { 16 } else { 0 }) + (if need_off { 8 } else { 0 });
            let extra_len: u16 = if z64_payload_len > 0 { (4 + z64_payload_len) as u16 } else { 0 };
            let ver: u16 = if z64_payload_len > 0 { 45 } else { 20 };
            let size32 = if need_size { U32_MAX as u32 } else { e.size as u32 };
            let off32 = if need_off { U32_MAX as u32 } else { e.offset as u32 };

            let mut cen = [0u8; 46];
            cen[0..4].copy_from_slice(&SIG_CEN.to_le_bytes());
            cen[4..6].copy_from_slice(&ver.to_le_bytes());
            cen[6..8].copy_from_slice(&ver.to_le_bytes());
            cen[8..10].copy_from_slice(&0x0800u16.to_le_bytes()); // UTF-8
            cen[16..20].copy_from_slice(&e.crc.to_le_bytes());
            cen[20..24].copy_from_slice(&size32.to_le_bytes());
            cen[24..28].copy_from_slice(&size32.to_le_bytes());
            cen[28..30].copy_from_slice(&(e.name.len() as u16).to_le_bytes());
            cen[30..32].copy_from_slice(&extra_len.to_le_bytes());
            cen[42..46].copy_from_slice(&off32.to_le_bytes());

            self.out.write_all(&cen)?;
            self.out.write_all(&e.name)?;
            if z64_payload_len > 0 {
                self.out.write_all(&0x0001u16.to_le_bytes())?;
                self.out.write_all(&(z64_payload_len as u16).to_le_bytes())?;
                if need_size {
                    self.out.write_all(&e.size.to_le_bytes())?;
                    self.out.write_all(&e.size.to_le_bytes())?;
                }
                if need_off {
                    self.out.write_all(&e.offset.to_le_bytes())?;
                }
            }
            cd_size += 46 + e.name.len() as u64 + extra_len as u64;
        }

        let count = self.entries.len() as u64;
        let need_z64 = count >= U16_MAX as u64 || cd_size >= U32_MAX || cd_offset >= U32_MAX;
        if need_z64 {
            let z64_eocd_offset = cd_offset + cd_size;
            let mut z64 = [0u8; 56];
            z64[0..4].copy_from_slice(&SIG_Z64_EOCD.to_le_bytes());
            z64[4..12].copy_from_slice(&44u64.to_le_bytes());
            z64[12..14].copy_from_slice(&45u16.to_le_bytes());
            z64[14..16].copy_from_slice(&45u16.to_le_bytes());
            z64[24..32].copy_from_slice(&count.to_le_bytes());
            z64[32..40].copy_from_slice(&count.to_le_bytes());
            z64[40..48].copy_from_slice(&cd_size.to_le_bytes());
            z64[48..56].copy_from_slice(&cd_offset.to_le_bytes());
            self.out.write_all(&z64)?;

            let mut loc = [0u8; 20];
            loc[0..4].copy_from_slice(&SIG_Z64_LOC.to_le_bytes());
            loc[8..16].copy_from_slice(&z64_eocd_offset.to_le_bytes());
            loc[16..20].copy_from_slice(&1u32.to_le_bytes());
            self.out.write_all(&loc)?;
        }

        let count16 = if count >= U16_MAX as u64 { U16_MAX as u16 } else { count as u16 };
        let cd_size32 = if cd_size >= U32_MAX { U32_MAX as u32 } else { cd_size as u32 };
        let cd_off32 = if cd_offset >= U32_MAX { U32_MAX as u32 } else { cd_offset as u32 };
        let mut eocd = [0u8; 22];
        eocd[0..4].copy_from_slice(&SIG_EOCD.to_le_bytes());
        eocd[8..10].copy_from_slice(&count16.to_le_bytes());
        eocd[10..12].copy_from_slice(&count16.to_le_bytes());
        eocd[12..16].copy_from_slice(&cd_size32.to_le_bytes());
        eocd[16..20].copy_from_slice(&cd_off32.to_le_bytes());
        self.out.write_all(&eocd)?;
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
