# Tempyst

Local tempo analysis for FLAC, MP3 and M4A files, with direct BPM tag writing. Built with Tauri 2: a Rust backend inside the system WebView2 runtime.

![Tempyst analysing a folder of tracks, with BPM readings, confidence, existing tags and waveforms](docs/screenshots/main-dark.png)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/playback-dark.png" alt="Checking a reading by ear: the highlighted section plays with a beat click, a playhead on the waveform and the Track/Click balance slider"></td>
    <td width="50%"><img src="docs/screenshots/main-light.png" alt="Tempyst in the light theme"></td>
  </tr>
  <tr>
    <td align="center"><sub>Listen to check a reading, with a click on every beat</sub></td>
    <td align="center"><sub>Light theme</sub></td>
  </tr>
</table>

## Features

- **Add files or whole folders.** Use the file and folder pickers, or drag and drop anywhere in the window. Folders are scanned recursively for FLAC, MP3 and M4A files.
- **Tempo readings to a tenth of a BPM,** each with a confidence score and a waveform showing which part of the track was analysed. See [How tempo detection works](#how-tempo-detection-works).
- **Quick corrections.** The ½× and 2× buttons fix a track that reads in the wrong octave, and clicking any reading lets you type the BPM yourself.
- **Shows the file's existing BPM tag** next to each reading, highlighted when it matches.
- **Listen to check a reading.** The play button on each row plays the highlighted section, with a playhead on the waveform. With **Beat click** on (the default), a click sounds on every detected beat; if the clicks drift away from the music, the BPM is off. The clicks follow ½×, 2× and typed values straight away, so you can hear whether a correction fits. The **Track ↔ Click** slider next to Beat click sets the balance: centre plays both at full volume, sliding towards Click turns the track down (and towards Track turns the click down), muting it at the far end. It applies live and is remembered; double-click it to reset. Playback never changes the file.
- **Export CSV.** Saves the BPM currently set for every analysed track to a CSV file: file name, path, format, BPM (one decimal and the whole number a tag would get), the detected BPM and confidence, whether the value was detected or set by hand, and any existing BPM tag. Opens in Excel with accented names intact. It never changes the audio files.
- **Dark purple theme by default,** with a sun/moon button in the header to switch to the light theme. The choice is remembered.
- **Everything runs on your computer.** Nothing is uploaded anywhere.
- **Write tag / Write all tags.** Saves the BPM (rounded to a whole number) into the file's native tag:

| Format | Field | Notes |
|---|---|---|
| MP3 | ID3v2 `TBPM` | Keeps the file's existing ID3v2.3 / 2.4 version |
| FLAC | Vorbis comment `BPM` | Byte-level edit. Pictures, other comments and audio frames untouched. Uses existing padding in place when available. |
| M4A | iTunes `tmpo` atom | 16-bit integer, data type 21 (the iTunes / TagLib convention) |

All other tags are preserved. Every write is read back to verify it landed.

Nothing is written until you confirm it:

- Files are never modified until you click a Write button. Analysing, using ½× / 2× and editing the number change nothing on disk.
- Replacing a BPM tag the file already has takes a second click ("Replace 178 with 90?").
- "Write all" takes a second click, and says how many existing tags it will replace.
- A double-click doesn't count as the second click, and the confirmation lapses after 4 seconds.
- When no clear beat is found, writing stays disabled until you set the BPM yourself.

## How tempo detection works

Tempyst analyses three 60-second windows (around 30%, 50% and 70% of the track) and keeps the one with the clearest beat, so a quiet intro or breakdown doesn't decide the result. The waveform highlights the window it used. In each window:

1. **Onsets.** A short-time spectrum (about 200 frames a second) is turned into an onset curve from the rise in energy across all frequencies, so kicks, snares, hi-hats, strums and piano notes all count.
2. **Periodicity.** The onset curve is autocorrelated to find how strongly it repeats at each possible beat length.
3. **Tempo.** Every candidate from 40 to 240 BPM is scored on the autocorrelation at 1 to 4 beat lengths and at the half-beat (which stops busy double-kick parts reading at ⅔ of the real tempo), with a gentle preference for tempos near 120 BPM to settle half- and double-time. The peak is refined to a tenth of a BPM.
4. **Confidence.** Combines how regular the pulse is with how clearly it beats the strongest unrelated tempo. Half- and double-time readings don't lower it, so use the ½× and 2× buttons when a track reads in the wrong octave (common with drum & bass and slow ballads).

## Build the Windows installer

### Option A: GitHub Actions (no local toolchain needed)

1. Push this folder to a GitHub repository (it can be private).
2. Go to **Actions → Build Windows installer → Run workflow**.
3. Download the `Tempyst-windows-installer` artifact, which contains `Tempyst_1.0.1_x64-setup.exe`.

Pushing a tag such as `v1.0.1` also triggers a build.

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

The installer is written to `src-tauri\target\release\bundle\nsis\Tempyst_1.0.1_x64-setup.exe`. It's a per-user install, so no admin rights are needed. For a quick dev run with hot reload of the frontend, use `npm run dev`.

## Notes

- **SmartScreen.** The installer is unsigned, so the first run shows "Windows protected your PC". Click *More info → Run anyway*. Distributing it more widely would need an Authenticode code-signing certificate (see the Tauri docs on Windows code signing).
- **Locked files.** If a file is open in another program that locks it (e.g. a player), the write fails with an error on that row and the file is left unchanged.
- **Testing the tag writer.** Copy some files into a scratch folder, then run
  `set TEMPYST_TEST_DIR=C:\path\to\copies` and `cargo test -- --nocapture` inside `src-tauri`. The test writes 128 and then 93 to every file and checks both read back.

## Project layout

```
src/                  Frontend (HTML/CSS/JS, bundled fonts under OFL)
src/tempo.js          Tempo detection (spectral flux + autocorrelation)
src/theme.js          Dark/light theme toggle (applied before first paint)
src-tauri/src/lib.rs  Tauri commands: pickers, folder scan, file read, BPM read/write
src-tauri/src/flac_bpm.rs  Byte-exact FLAC Vorbis-comment BPM editor
src-tauri/icons/      App icons (generated from the potion logo)
docs/screenshots/     README screenshots (demo tracks, not real files)
.github/workflows/    Windows CI build
```

## Licence

Tempyst is released under the [MIT Licence](LICENSE).

The bundled fonts (Sora, IBM Plex Sans and JetBrains Mono) are licensed separately under the SIL Open Font License 1.1. See [src/fonts/OFL-LICENSE.txt](src/fonts/OFL-LICENSE.txt).
