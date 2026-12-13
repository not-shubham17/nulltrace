<div align="center">

<img src="public/icon.svg" width="72" height="72" alt="NULLTRACE Icon" />

# NULLTRACE

**Zero-Compression, 100% Offline Image & Video Metadata Scrubber**

*Strip EXIF, GPS, XMP, IPTC, timestamps, device fingerprints, and hidden container tracks — without touching a single pixel or video frame.*

[![Platform](https://img.shields.io/badge/platforms-Win%20%7C%20Mac%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-000000?style=flat-square)](#download--install)
[![Zero Compression](https://img.shields.io/badge/compression-0%25%20bit--exact-000000?style=flat-square)](#how-zero-compression-works)
[![Offline](https://img.shields.io/badge/network-100%25%20offline-000000?style=flat-square)](#privacy-architecture)
[![License: MIT](https://img.shields.io/badge/license-MIT-000000?style=flat-square)](LICENSE)

[**Live Offline Web App**](https://not-shubham17.github.io/image-metadata-remover/) · [**Download Windows Release**](https://github.com/not-shubham17/image-metadata-remover/releases) · [**How to Use on Android**](#android--ios)

</div>

---

## Why NULLTRACE?

Most "metadata removers" decode and re-encode your photo or video — degrading quality, bloating or crushing file sizes, and sometimes still leaking container timestamps or encoder tags.

**NULLTRACE operates purely at the binary container level:**
- **0% Recompression** — Pixels, DCT coefficients, and video/audio bitstreams are copied **byte-for-byte**.
- **Cryptographic Proof** — Every file displays a live **Before vs. After SHA-256** of the raw media payload (`BIT-EXACT`).
- **Forensic Audit** — Inspect every single tag removed (`EXIF`, `GPS`, `XMP`, `IPTC`, `udta`/`meta`/`ilst`, `compressorname`, Matroska `Tags`) and verify **0 unwanted tags remain**.
- **100% Offline** — Zero telemetry, zero external API calls, zero uploads. Everything runs locally on your device.
- **Stark Monochrome UI** — Pure `#000000` / `#FFFFFF` Swiss grid design with instant Dark/Light inversion toggle.

---

## Supported Formats (Byte-Exact)

| Type | Formats | What Gets Stripped | What Stays Bit-Exact |
| --- | --- | --- | --- |
| **Images** | `JPEG` | `APP1` (EXIF/XMP), `APP2` (ICC\*), `APP3`–`APP13` (IPTC/IRB), `APP14`/`15`, `COM`, JFIF thumbnails, post-`EOI` trailing bytes | `SOF*`, `DQT`, `DHT`, `DRI`, `SOS` & entropy scan data |
| **Images** | `PNG` | `eXIf`, `tEXt`, `zTXt`, `iTXt` (AI prompts / XMP), `tIME`, `pHYs`, `iCCP`/`sRGB`/`cHRM`/`gAMA`\*, post-`IEND` bytes | `IHDR`, `PLTE`, `IDAT`, `tRNS`, APNG frames, CRC-32 verified |
| **Images** | `WebP` | `EXIF`, `XMP `, `ICCP`\*, updated `VP8X` flags, trailing bytes | `VP8 `, `VP8L`, `ALPH`, `ANIM`, `ANMF` chunks |
| **Images** | `GIF` | Comment extensions (`0x21 0xFE`), XMP & metadata app blocks, trailing bytes | `NETSCAPE2.0` animation loop, GCEs, LZW frames |
| **Images** | `TIFF` | Camera, GPS, Software, DateTime, XMP, IPTC, MakerNotes, private IFD tags | Pixel strips & tiles (rebuilt IFD offsets) |
| **Images** | `HEIC` / `AVIF` | `Exif` & `mime` (XMP) items in `iinf`/`iref`/`iloc` **and physically inside `mdat`**, `colr` ICC\* | Primary/grid/alpha `hvc1`/`av01` image extents |
| **Videos** | `MP4` / `MOV` / `M4V` | `udta`, `meta`, `ilst`, `keys`, `XMP_`, `mvhd`/`tkhd`/`mdhd` timestamps, `hdlr` names, `stsd` encoder string, hidden `meta`/`tmcd` tracks | `mdat` H.264/HEVC/AV1/AAC frames (`stco`/`co64` updated) |
| **Videos** | `MKV` / `WebM` | `Tags`, `Chapters`, `Attachments`, `MuxingApp`, `WritingApp`, `Title`, `DateUTC`, `SegmentUID` | All `Cluster` audio/video frames (`Cues` updated) |

> \* **Strict by default**: ICC Color Profiles and EXIF Orientation are stripped by default, with optional toggles to preserve ICC or inject a minimal 32-byte Orientation-only EXIF tag (zero camera/GPS data).

---

## Download & Install

### Windows
1. Go to [**Releases**](https://github.com/not-shubham17/image-metadata-remover/releases).
2. Download either:
   - **`NULLTRACE-1.0.0-portable.exe`** — single standalone portable app (no installation needed, double-click and run offline).
   - **`NULLTRACE-Setup-1.0.0.exe`** — standard Windows installer.
3. Drop your images or videos into the window and click **Save** or **Export All**.

### Android & iOS
**Fastest way (Offline PWA — No Store or Sideloading Needed):**
1. Open **[https://not-shubham17.github.io/image-metadata-remover/](https://not-shubham17.github.io/image-metadata-remover/)** in **Chrome** (Android) or **Safari** (iOS).
2. Tap **Menu → Install app** (Android) or **Share → Add to Home Screen** (iOS).
3. Launch **NULLTRACE** from your home screen — the Service Worker caches the entire engine locally so it works **100% offline**, even in Airplane Mode.

*(Native Capacitor wrapper config in `capacitor.config.ts` is also included for Android Studio `.apk` / Xcode `.ipa` builds.)*

### macOS & Linux
- **Offline PWA**: Open [the live app](https://not-shubham17.github.io/image-metadata-remover/) in Chrome/Edge/Brave and click **Install**.
- **Desktop Electron Build**:
  ```bash
  git clone https://github.com/not-shubham17/image-metadata-remover.git
  cd image-metadata-remover
  npm install
  npm run build && npm run electron:build-main
  npx electron-builder --mac   # or --linux
  ```

---

## Privacy Architecture

- **Zero Server Communication**: Verified with strict offline tests (`0` external network requests).
- **Web Worker Isolation**: All binary parsing and SHA-256 hashing executes inside a local Web Worker (`src/engine/scrub.worker.ts`) so the UI stays responsive even on large batches.
- **Store-Only Batch ZIP**: Batch exports use `fflate` at `level: 0` (STORE) so cleaned media bytes are never recompressed.

---

## Development & Testing

```bash
npm install
npm run dev          # Local Vite dev server
npm test             # Vitest binary + real FFmpeg/FFprobe verification
npm run build        # Production PWA bundle (dist/)
```

---

## License

[MIT](LICENSE)
