# Tempyst

Local tempo analysis for FLAC, MP3 and M4A files, with direct BPM tag writing. Built with Tauri 2: a Rust backend inside the system WebView2 runtime.

## What the desktop version adds over the web page

- **Native file and folder pickers.** Folders are scanned recursively.
- **Drag and drop anywhere in the window.** Real file paths, including whole folders.
- **Shows the file's existing BPM tag** next to each reading.
- **Write tag / Write all tags.** Saves the BPM (rounded to a whole number) into the file's native tag:

| Format | Field | Notes |
|---|---|---|
| MP3 | ID3v2 `TBPM` | Keeps the file's existing ID3v2.3 / 2.4 version |
| FLAC | Vorbis comment `BPM` | Byte-level edit. Pictures, other comments and audio frames untouched. Uses existing padding in place when available. |
| M4A | iTunes `tmpo` atom | 16-bit integer, data type 21 (the iTunes / TagLib convention) |

All other tags are preserved. Every write is read back to verify it landed. Files are never modified until you click a Write button. "Write all" asks for a second click to confirm.

The tempo detection is the same peak-detection algorithm as the web version.

## Build the Windows installer

### Option A: GitHub Actions (no local toolchain needed)

1. Push this folder to a GitHub repository (it can be private).
2. Go to **Actions → Build Windows installer → Run workflow**.
3. Download the `Tempyst-windows-installer` artifact, which contains `Tempyst_1.0.0_x64-setup.exe`.

Pushing a tag such as `v1.0.0` also triggers a build.

### Option B: Build locally on Windows

Prerequisites (one-off):

1. **Microsoft C++ Build Tools.** Install Visual Studio 2022 Build Tools with the *Desktop development with C++* workload:
   `winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"`
2. **Rust:** `winget install Rustlang.Rustup`, then open a new terminal.
3. **Node.js LTS:** `winget install OpenJS.NodeJS.LTS`
4. **WebView2.** Already present on Windows 10 (21H2+) and 11.

Then, from this folder:

```powershell
npm ci
npm run build
```

The installer is written to `src-tauri\target\release\bundle\nsis\Tempyst_1.0.0_x64-setup.exe`. It's a per-user install, so no admin rights are needed. For a quick dev run with hot reload of the frontend, use `npm run dev`.

## Notes

- **SmartScreen.** The installer is unsigned, so the first run shows "Windows protected your PC". Click *More info → Run anyway*. Distributing it more widely would need an Authenticode code-signing certificate (see the Tauri docs on Windows code signing).
- **Locked files.** If a file is open in another program that locks it (e.g. a player), the write fails with an error on that row and the file is left unchanged.
- **Testing the tag writer.** Copy some files into a scratch folder, then run
  `set TEMPYST_TEST_DIR=C:\path\to\copies` and `cargo test -- --nocapture` inside `src-tauri`. The test writes 128 and then 93 to every file and checks both read back.

## Project layout

```
src/                  Frontend (HTML/CSS/JS, bundled fonts under OFL)
src-tauri/src/lib.rs  Tauri commands: pickers, folder scan, file read, BPM read/write
src-tauri/src/flac_bpm.rs  Byte-exact FLAC Vorbis-comment BPM editor
src-tauri/icons/      App icons (generated from the potion logo)
.github/workflows/    Windows CI build
```

## Licence

Tempyst is released under the [MIT Licence](LICENSE).

The bundled fonts (Sora, IBM Plex Sans and JetBrains Mono) are licensed separately under the SIL Open Font License 1.1. See [src/fonts/OFL-LICENSE.txt](src/fonts/OFL-LICENSE.txt).
