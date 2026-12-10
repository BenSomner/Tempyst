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

## Download

### Windows

Get the latest installer (`Tempyst_<version>_x64-setup.exe`) from the [Releases page](https://github.com/BenSomner/Tempyst/releases) and run it. It installs per user, so no admin rights are needed.

Requires Windows 10 (21H2 or later) or Windows 11. The installer fetches the WebView2 runtime if it's missing.

The installer isn't code-signed, so Windows SmartScreen may show "Windows protected your PC" the first time. Click *More info → Run anyway*.

### macOS

Get `Tempyst_<version>_universal.dmg` from the same Releases page, open it and drag Tempyst into Applications. It runs natively on Apple Silicon and Intel Macs, and needs macOS 10.15 (Catalina) or later.

The app isn't notarised by Apple, so the first time you open it macOS says it can't verify Tempyst. Click **Done**, then go to **System Settings → Privacy & Security**, scroll to the message about Tempyst and click **Open Anyway**. You only need to do this once. macOS may also ask once for permission when Tempyst first opens files in Downloads, Desktop or Documents.

## Build from source

### Windows, option A: GitHub Actions (no local toolchain needed)

1. Fork this repository.
2. In your fork, go to **Actions → Build Windows installer → Run workflow**.
3. When the run finishes, download the `Tempyst-windows-installer` artifact. It contains `Tempyst_<version>_x64-setup.exe`.

Pushing a tag such as `v1.0.1` also triggers a build.

### Windows, option B: build locally

Prerequisites (one-off):

1. **Microsoft C++ Build Tools,** 2019 or later, with the *Desktop development with C++* workload. For example:
   `winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"`
   A full Visual Studio install works too, as long as that workload is ticked.
2. **Rust:** `winget install Rustlang.Rustup`, then open a new terminal.
3. **Node.js LTS:** `winget install OpenJS.NodeJS.LTS`
4. **WebView2.** Already present on Windows 10 (21H2+) and 11.

Then, from this folder:

```powershell
npm ci
npm run build
```

The installer is written to `src-tauri\target\release\bundle\nsis\Tempyst_<version>_x64-setup.exe`. The first build compiles every dependency and takes several minutes; later builds are much quicker. For a dev run with hot reload of the frontend, use `npm run dev`.

### macOS build

**GitHub Actions:** go to **Actions → Build macOS app → Run workflow** and download the `Tempyst-macos-dmg` artifact. Pushing a `v*` tag builds it alongside the Windows installer.

**Locally on a Mac:** install Apple's command-line tools (`xcode-select --install`), Rust from [rustup.rs](https://rustup.rs) and Node.js 22 LTS. Then, from this folder:

```bash
npm ci
npm run build
```

This builds for the Mac's own processor and writes the app to `src-tauri/target/release/bundle/macos/Tempyst.app`, with a `.dmg` in `bundle/dmg`. For a universal build like the one GitHub Actions makes, first run `rustup target add aarch64-apple-darwin x86_64-apple-darwin`, then `npm run build -- --target universal-apple-darwin`. macOS settings live in `src-tauri/tauri.macos.conf.json`, which Tauri merges in only when building on a Mac.

### Troubleshooting Windows builds

- **`LNK1104: cannot open file 'msvcrt.lib'`** (or `kernel32.lib`). Rust uses the newest Visual Studio it finds, and that install is missing the C++ libraries. This often happens when a newer Visual Studio was installed for something other than C++. Either open the Visual Studio Installer, choose **Modify** on the newest install and tick *Desktop development with C++*, or run the build from the **x64 Native Tools Command Prompt** of a Visual Studio version that has it.
- **`linker 'link.exe' not found`.** The C++ Build Tools aren't installed. See prerequisite 1.
- **`'cargo' is not recognized`** right after installing Rust or Node.js. Open a new terminal so the updated PATH is picked up.
- **Building inside a synced folder** (OneDrive, Nextcloud, Dropbox). The build folder grows to a few GB and the sync client can lock files mid-build. Exclude `src-tauri\target` and `node_modules` from syncing, or point Cargo's output somewhere else before building, e.g. `$env:CARGO_TARGET_DIR = "C:\build\tempyst-target"` (the installer then lands under that folder in `release\bundle\nsis`).

## Notes

- **Code signing.** Releases are unsigned, hence the SmartScreen prompt. Removing it would need an Authenticode code-signing certificate (see the Tauri docs on Windows code signing). The Mac app is only ad-hoc signed; removing the Gatekeeper prompt would need an Apple Developer Program membership to sign and notarise it (see the Tauri docs on macOS code signing).
- **Locked files.** If a file is open in another program that locks it (e.g. a player), the write fails with an error on that row and the file is left unchanged.
- **Testing the tag writer.** Copy some audio files into a scratch folder (the test changes them), then from `src-tauri` run:

  ```powershell
  $env:TEMPYST_TEST_DIR = "C:\path\to\copies"
  cargo test -- --nocapture
  ```

  The test writes 128 and then 93 to every file and checks both read back. Without `TEMPYST_TEST_DIR` it's skipped, and only the other unit tests run.

## Project layout

```
src/                  Frontend (HTML/CSS/JS, bundled fonts under OFL)
src/tempo.js          Tempo detection (spectral flux + autocorrelation)
src/theme.js          Dark/light theme toggle (applied before first paint)
src-tauri/src/lib.rs  Tauri commands: pickers, folder scan, file read, BPM read/write, CSV export
src-tauri/src/flac_bpm.rs  Byte-exact FLAC Vorbis-comment BPM editor
src-tauri/tauri.macos.conf.json  macOS bundle settings (merged in on Mac builds)
src-tauri/icons/      App icons (generated from the potion logo, designed with Claude)
docs/screenshots/     README screenshots (demo tracks, not real files)
.github/workflows/    Windows and macOS CI builds
```

## Licence

Tempyst is released under the [MIT Licence](LICENSE).

The bundled fonts (Sora, IBM Plex Sans and JetBrains Mono) are licensed separately under the SIL Open Font License 1.1. See [src/fonts/OFL-LICENSE.txt](src/fonts/OFL-LICENSE.txt).
