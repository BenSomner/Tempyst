//! Minimal, byte-exact FLAC BPM editor.
//!
//! Only the `BPM=` entries inside the VORBIS_COMMENT metadata block are touched. Every other
//! comment (in its original order and spelling), every PICTURE block, and the audio frames are
//! copied through unchanged. If an adjacent PADDING block has room, the file is patched in place
//! at the same size; otherwise it is rewritten via a temp file + rename.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

const BLOCK_PADDING: u8 = 1;
const BLOCK_VORBIS_COMMENT: u8 = 4;

struct Block {
    kind: u8,
    data: Vec<u8>,
}

struct Layout {
    blocks: Vec<Block>,
    /// Byte offset where audio frames begin (end of the metadata section).
    audio_offset: u64,
}

fn read_layout(path: &Path) -> Result<Layout, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).map_err(|e| e.to_string())?;
    if &magic == b"ID3\x03" || &magic[..3] == b"ID3" {
        return Err("FLAC file starts with an ID3 tag, which isn't supported for writing".into());
    }
    if &magic != b"fLaC" {
        return Err("Not a FLAC file".into());
    }
    let mut blocks = Vec::new();
    let mut offset: u64 = 4;
    loop {
        let mut hdr = [0u8; 4];
        f.read_exact(&mut hdr).map_err(|e| e.to_string())?;
        let last = hdr[0] & 0x80 != 0;
        let kind = hdr[0] & 0x7f;
        let len = u32::from_be_bytes([0, hdr[1], hdr[2], hdr[3]]) as usize;
        let mut data = vec![0u8; len];
        f.read_exact(&mut data).map_err(|e| e.to_string())?;
        offset += 4 + len as u64;
        blocks.push(Block { kind, data });
        if last {
            break;
        }
        if blocks.len() > 4096 {
            return Err("Malformed FLAC metadata".into());
        }
    }
    if blocks.first().map(|b| b.kind) != Some(0) {
        return Err("Malformed FLAC: STREAMINFO block missing".into());
    }
    Ok(Layout {
        blocks,
        audio_offset: offset,
    })
}

struct Comments {
    vendor: Vec<u8>,
    entries: Vec<Vec<u8>>,
    /// Some encoders append a framing bit / trailing bytes; keep them verbatim.
    trailer: Vec<u8>,
}

fn take_u32(data: &[u8], pos: &mut usize) -> Result<u32, String> {
    let b = data
        .get(*pos..*pos + 4)
        .ok_or("Truncated Vorbis comment block")?;
    *pos += 4;
    Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn take_bytes(data: &[u8], pos: &mut usize, n: usize) -> Result<Vec<u8>, String> {
    let b = data
        .get(*pos..*pos + n)
        .ok_or("Truncated Vorbis comment block")?;
    *pos += n;
    Ok(b.to_vec())
}

fn parse_comments(data: &[u8]) -> Result<Comments, String> {
    let mut pos = 0;
    let vlen = take_u32(data, &mut pos)? as usize;
    let vendor = take_bytes(data, &mut pos, vlen)?;
    let count = take_u32(data, &mut pos)? as usize;
    let mut entries = Vec::with_capacity(count.min(1024));
    for _ in 0..count {
        let len = take_u32(data, &mut pos)? as usize;
        entries.push(take_bytes(data, &mut pos, len)?);
    }
    Ok(Comments {
        vendor,
        entries,
        trailer: data[pos..].to_vec(),
    })
}

fn serialize_comments(c: &Comments) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(c.vendor.len() as u32).to_le_bytes());
    out.extend_from_slice(&c.vendor);
    out.extend_from_slice(&(c.entries.len() as u32).to_le_bytes());
    for e in &c.entries {
        out.extend_from_slice(&(e.len() as u32).to_le_bytes());
        out.extend_from_slice(e);
    }
    out.extend_from_slice(&c.trailer);
    out
}

fn is_bpm_entry(entry: &[u8]) -> bool {
    entry.len() >= 4 && entry[..4].eq_ignore_ascii_case(b"BPM=")
}

/// Returns the first BPM comment value, if any.
pub fn read_bpm(path: &Path) -> Result<Option<String>, String> {
    let layout = read_layout(path)?;
    let Some(block) = layout
        .blocks
        .iter()
        .find(|b| b.kind == BLOCK_VORBIS_COMMENT)
    else {
        return Ok(None);
    };
    let c = parse_comments(&block.data)?;
    Ok(c.entries
        .iter()
        .find(|e| is_bpm_entry(e))
        .map(|e| String::from_utf8_lossy(&e[4..]).trim().to_string())
        .filter(|s| !s.is_empty()))
}

fn serialize_metadata(blocks: &[Block]) -> Result<Vec<u8>, String> {
    let mut out = b"fLaC".to_vec();
    for (i, b) in blocks.iter().enumerate() {
        if b.data.len() > 0x00ff_ffff {
            return Err("Metadata block too large".into());
        }
        let last = i == blocks.len() - 1;
        out.push((if last { 0x80 } else { 0 }) | b.kind);
        let len = (b.data.len() as u32).to_be_bytes();
        out.extend_from_slice(&len[1..]);
        out.extend_from_slice(&b.data);
    }
    Ok(out)
}

/// Sets BPM=<value>, replacing any existing BPM entries in place (first one keeps its position).
pub fn write_bpm(path: &Path, value: &str) -> Result<(), String> {
    let mut layout = read_layout(path)?;
    let new_entry = format!("BPM={value}").into_bytes();

    match layout
        .blocks
        .iter()
        .position(|b| b.kind == BLOCK_VORBIS_COMMENT)
    {
        Some(idx) => {
            let mut c = parse_comments(&layout.blocks[idx].data)?;
            let mut replaced = false;
            let mut kept = Vec::with_capacity(c.entries.len() + 1);
            for e in c.entries.drain(..) {
                if is_bpm_entry(&e) {
                    if !replaced {
                        kept.push(new_entry.clone());
                        replaced = true;
                    }
                } else {
                    kept.push(e);
                }
            }
            if !replaced {
                kept.push(new_entry);
            }
            c.entries = kept;
            layout.blocks[idx].data = serialize_comments(&c);
        }
        None => {
            let c = Comments {
                vendor: b"Tempyst".to_vec(),
                entries: vec![new_entry],
                trailer: Vec::new(),
            };
            layout.blocks.insert(
                1,
                Block {
                    kind: BLOCK_VORBIS_COMMENT,
                    data: serialize_comments(&c),
                },
            );
        }
    }

    let old_meta_len = layout.audio_offset as i64;
    let mut meta = serialize_metadata(&layout.blocks)?;
    let diff = meta.len() as i64 - old_meta_len;

    // Try to absorb the size change with a PADDING block so the audio doesn't move.
    if diff != 0 {
        if let Some(pi) = layout.blocks.iter().rposition(|b| b.kind == BLOCK_PADDING) {
            let pad_len = layout.blocks[pi].data.len() as i64;
            if diff < 0 || pad_len >= diff {
                layout.blocks[pi].data = vec![0u8; (pad_len - diff) as usize];
                meta = serialize_metadata(&layout.blocks)?;
            }
        }
    }

    if meta.len() as i64 == old_meta_len {
        // Same size: patch the metadata region in place.
        let mut f = OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        f.write_all(&meta).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
        return Ok(());
    }

    // Different size: add generous padding for future edits and rewrite via a temp file.
    if !layout.blocks.iter().any(|b| b.kind == BLOCK_PADDING) {
        layout.blocks.push(Block {
            kind: BLOCK_PADDING,
            data: vec![0u8; 4096],
        });
        meta = serialize_metadata(&layout.blocks)?;
    }
    let tmp = path.with_extension("flac.tempyst-tmp");
    {
        let mut src = File::open(path).map_err(|e| e.to_string())?;
        src.seek(SeekFrom::Start(layout.audio_offset))
            .map_err(|e| e.to_string())?;
        let mut dst = File::create(&tmp).map_err(|e| e.to_string())?;
        dst.write_all(&meta).map_err(|e| e.to_string())?;
        std::io::copy(&mut src, &mut dst).map_err(|e| e.to_string())?;
        dst.sync_all().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}
