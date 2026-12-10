mod flac_bpm;

use std::borrow::Cow;
use std::fs::File;
use std::path::{Path, PathBuf};

use lofty::config::{ParseOptions, WriteOptions};
use lofty::file::AudioFile;
use lofty::id3::v2::{Frame, FrameId, Id3v2Tag, Id3v2Version, TextInformationFrame};
use lofty::mp4::{Atom, AtomData, AtomIdent, DataType, Ilst, Mp4File};
use lofty::mpeg::MpegFile;
use lofty::tag::TagExt;
use lofty::TextEncoding;
use serde::Serialize;
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

const AUDIO_EXTS: [&str; 3] = ["flac", "mp3", "m4a"];

#[derive(Serialize)]
struct AudioFileInfo {
    path: String,
    name: String,
    size: u64,
}

#[derive(Clone, Copy)]
enum Format {
    Mp3,
    Flac,
    M4a,
}

fn format_of(path: &Path) -> Option<Format> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "mp3" => Some(Format::Mp3),
        "flac" => Some(Format::Flac),
        "m4a" => Some(Format::M4a),
        _ => None,
    }
}

fn is_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn info_for(path: &Path) -> Option<AudioFileInfo> {
    let meta = std::fs::metadata(path).ok()?;
    Some(AudioFileInfo {
        path: path.to_string_lossy().into_owned(),
        name: path.file_name()?.to_string_lossy().into_owned(),
        size: meta.len(),
    })
}

/// Expand a mix of files and folders into a sorted, de-duplicated list of supported audio files.
fn expand(paths: Vec<PathBuf>) -> Vec<AudioFileInfo> {
    let mut found: Vec<PathBuf> = Vec::new();
    for p in paths {
        if p.is_dir() {
            let mut in_dir: Vec<PathBuf> = WalkDir::new(&p)
                .follow_links(true)
                .into_iter()
                .filter_map(Result::ok)
                .filter(|e| e.file_type().is_file() && is_audio(e.path()))
                .map(|e| e.into_path())
                .collect();
            in_dir.sort();
            found.extend(in_dir);
        } else if p.is_file() && is_audio(&p) {
            found.push(p);
        }
    }
    let mut seen = std::collections::HashSet::new();
    found
        .into_iter()
        .filter(|p| seen.insert(p.clone()))
        .filter_map(|p| info_for(&p))
        .collect()
}

#[tauri::command]
async fn pick_files(app: tauri::AppHandle) -> Vec<AudioFileInfo> {
    let picked = app
        .dialog()
        .file()
        .set_title("Choose audio files")
        .add_filter("Audio", &AUDIO_EXTS)
        .blocking_pick_files();
    let paths = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .collect();
    expand(paths)
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Vec<AudioFileInfo> {
    let picked = app
        .dialog()
        .file()
        .set_title("Choose a folder to scan")
        .blocking_pick_folder();
    match picked.and_then(|f| f.into_path().ok()) {
        Some(dir) => expand(vec![dir]),
        None => Vec::new(),
    }
}

#[tauri::command]
async fn scan_paths(paths: Vec<String>) -> Vec<AudioFileInfo> {
    expand(paths.into_iter().map(PathBuf::from).collect())
}

#[tauri::command]
async fn read_audio(path: String) -> Result<tauri::ipc::Response, String> {
    std::fs::read(&path)
        .map(tauri::ipc::Response::new)
        .map_err(|e| format!("Couldn't read file: {e}"))
}

// ---------- BPM tag reading ----------

fn tbpm_id() -> FrameId<'static> {
    FrameId::Valid(Cow::Borrowed("TBPM"))
}

fn tmpo_ident() -> AtomIdent<'static> {
    AtomIdent::Fourcc(*b"tmpo")
}

fn parse_bpm_text(s: &str) -> Option<String> {
    let t = s.trim();
    let v: f64 = t.parse().ok()?;
    if v > 0.0 {
        Some(t.to_string())
    } else {
        None
    }
}

fn tmpo_from_ilst(ilst: &Ilst) -> Option<String> {
    let atom = ilst.get(&tmpo_ident())?;
    let data = atom.data().next()?;
    let v: i64 = match data {
        AtomData::SignedInteger(i) => *i as i64,
        AtomData::UnsignedInteger(u) => *u as i64,
        AtomData::Unknown { data, .. } if !data.is_empty() && data.len() <= 8 => {
            data.iter().fold(0i64, |acc, b| (acc << 8) | *b as i64)
        }
        AtomData::UTF8(s) | AtomData::UTF16(s) => return parse_bpm_text(s),
        _ => return None,
    };
    (v > 0).then(|| v.to_string())
}

fn read_bpm_inner(path: &Path) -> Result<Option<String>, String> {
    let fmt = format_of(path).ok_or("Unsupported file type")?;
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let opts = ParseOptions::new().read_properties(false);
    Ok(match fmt {
        Format::Mp3 => {
            let file = MpegFile::read_from(&mut f, opts).map_err(|e| e.to_string())?;
            file.id3v2()
                .and_then(|t| t.get_text(&tbpm_id()))
                .and_then(parse_bpm_text)
        }
        Format::Flac => flac_bpm::read_bpm(path)?
            .as_deref()
            .and_then(parse_bpm_text),
        Format::M4a => {
            let file = Mp4File::read_from(&mut f, opts).map_err(|e| e.to_string())?;
            file.ilst().and_then(tmpo_from_ilst)
        }
    })
}

#[tauri::command]
async fn read_bpm(path: String) -> Result<Option<String>, String> {
    read_bpm_inner(Path::new(&path))
}

// ---------- BPM tag writing ----------
// Each format's native tag is edited directly so every other field is preserved untouched:
//   MP3  -> ID3v2 TBPM (keeps the file's existing ID3v2.3 / 2.4 version)
//   FLAC -> Vorbis comment BPM (byte-level edit in flac_bpm.rs; pictures and other comments untouched)
//   M4A  -> iTunes tmpo atom (16-bit big-endian integer, data type 21, as iTunes/TagLib expect)

fn write_bpm_inner(path: &Path, bpm: u16) -> Result<(), String> {
    let fmt = format_of(path).ok_or("Unsupported file type")?;
    let value = bpm.to_string();
    let opts = ParseOptions::new().read_properties(false);
    match fmt {
        Format::Mp3 => {
            let existing = {
                let mut f = File::open(path).map_err(|e| e.to_string())?;
                MpegFile::read_from(&mut f, opts)
                    .map_err(|e| e.to_string())?
                    .id3v2()
                    .cloned()
            };
            let mut tag = existing.unwrap_or_else(Id3v2Tag::new);
            let keep_v23 = tag.original_version() == Id3v2Version::V3;
            tag.insert(Frame::Text(TextInformationFrame::new(
                tbpm_id(),
                if keep_v23 {
                    TextEncoding::Latin1
                } else {
                    TextEncoding::UTF8
                },
                value,
            )));
            tag.save_to_path(path, WriteOptions::default().use_id3v23(keep_v23))
                .map_err(|e| e.to_string())
        }
        Format::Flac => flac_bpm::write_bpm(path, &value),
        Format::M4a => {
            let existing = {
                let mut f = File::open(path).map_err(|e| e.to_string())?;
                Mp4File::read_from(&mut f, opts)
                    .map_err(|e| e.to_string())?
                    .ilst()
                    .cloned()
            };
            let mut ilst = existing.unwrap_or_else(Ilst::new);
            ilst.replace_atom(Atom::new(
                tmpo_ident(),
                AtomData::Unknown {
                    code: DataType::BeSignedInteger,
                    data: bpm.to_be_bytes().to_vec(),
                },
            ));
            ilst.save_to_path(path, WriteOptions::default())
                .map_err(|e| e.to_string())
        }
    }
}

#[tauri::command]
async fn write_bpm(path: String, bpm: f64) -> Result<String, String> {
    if !bpm.is_finite() || !(1.0..=999.0).contains(&bpm) {
        return Err(format!("BPM value {bpm} is out of range"));
    }
    let rounded = bpm.round() as u16;
    let p = PathBuf::from(&path);
    write_bpm_inner(&p, rounded)?;
    // Read back to confirm the value actually landed in the file.
    match read_bpm_inner(&p)? {
        Some(v) if v.parse::<f64>().map(|x| x.round() as u16) == Ok(rounded) => Ok(v),
        other => Err(format!(
            "Tag write didn't verify (read back {:?})",
            other.unwrap_or_default()
        )),
    }
}

// ---------- CSV export ----------

/// Write CSV text with a UTF-8 byte-order mark, so Excel reads accented
/// file names correctly. Replaces the file if it exists.
fn write_csv(path: &Path, contents: &str) -> Result<(), String> {
    let mut bytes = Vec::with_capacity(contents.len() + 3);
    bytes.extend_from_slice(b"\xEF\xBB\xBF");
    bytes.extend_from_slice(contents.as_bytes());
    std::fs::write(path, bytes).map_err(|e| format!("Couldn't save the CSV: {e}"))
}

/// Ask where to save, then write the CSV. Returns the saved path, or None if
/// the dialog was cancelled.
#[tauri::command]
async fn save_csv(
    app: tauri::AppHandle,
    contents: String,
    default_name: String,
) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Export BPMs to CSV")
        .set_file_name(&default_name)
        .add_filter("CSV", &["csv"])
        .blocking_save_file();
    let Some(mut path) = picked.and_then(|f| f.into_path().ok()) else {
        return Ok(None);
    };
    if path.extension().is_none() {
        path.set_extension("csv");
    }
    write_csv(&path, &contents)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            pick_files,
            pick_folder,
            scan_paths,
            read_audio,
            read_bpm,
            write_bpm,
            save_csv
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tempyst");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_has_bom_and_contents() {
        let path = std::env::temp_dir().join("tempyst-csv-test.csv");
        write_csv(&path, "File name,BPM\r\n\"Café, Live.mp3\",120.5\r\n").unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).ok();
        assert_eq!(&bytes[..3], b"\xEF\xBB\xBF");
        assert_eq!(
            std::str::from_utf8(&bytes[3..]).unwrap(),
            "File name,BPM\r\n\"Café, Live.mp3\",120.5\r\n"
        );
    }

    /// Run with: TEMPYST_TEST_DIR=/path/to/copies cargo test -- --nocapture
    /// Writes a BPM to every supported file in the folder and checks it reads back.
    #[test]
    fn write_and_read_back() {
        let Ok(dir) = std::env::var("TEMPYST_TEST_DIR") else {
            return;
        };
        for info in expand(vec![PathBuf::from(dir)]) {
            let p = PathBuf::from(&info.path);
            let before = read_bpm_inner(&p).unwrap();
            write_bpm_inner(&p, 128).unwrap();
            let after = read_bpm_inner(&p).unwrap();
            println!("{}: before={:?} after={:?}", info.name, before, after);
            assert_eq!(after.as_deref(), Some("128"));
            write_bpm_inner(&p, 93).unwrap();
            assert_eq!(read_bpm_inner(&p).unwrap().as_deref(), Some("93"));
        }
    }
}
