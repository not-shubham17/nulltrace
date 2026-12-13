import { decodeAscii } from './bytes';
import type { MediaFormat, MediaKind } from './types';

export function getMediaKind(format: MediaFormat): MediaKind {
  switch (format) {
    case 'jpeg':
    case 'png':
    case 'webp':
    case 'gif':
    case 'tiff':
    case 'heic':
    case 'avif':
      return 'image';
    case 'mp4':
    case 'mov':
    case 'm4v':
    case 'mkv':
    case 'webm':
      return 'video';
    default:
      return 'unknown';
  }
}

export function detectFormat(buf: Uint8Array): MediaFormat {
  const len = buf.byteLength;
  if (len < 8) return 'unknown';

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }

  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'gif';
  }

  // WebP: RIFF....WEBP
  if (
    len >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }

  // TIFF: II*\0 or MM\0*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return 'tiff';
  }

  // EBML (MKV / WebM): 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const head = decodeAscii(buf, 0, Math.min(len, 128)).toLowerCase();
    if (head.includes('webm')) return 'webm';
    return 'mkv';
  }

  // ISOBMFF: check 'ftyp' at offset 4 (or 'moov'/'mdat' for headless QuickTime)
  if (len >= 12) {
    const box4 = decodeAscii(buf, 4, 8);
    if (box4 === 'ftyp') {
      const major = decodeAscii(buf, 8, 12);
      const brandSlice = decodeAscii(buf, 8, Math.min(len, 64));
      if (major === 'avif' || major === 'avis') return 'avif';
      if (
        major === 'heic' ||
        major === 'heix' ||
        major === 'hevc' ||
        major === 'hevx' ||
        major === 'mif1' ||
        major === 'msf1'
      ) {
        if (brandSlice.includes('avif') || brandSlice.includes('avis')) return 'avif';
        return 'heic';
      }
      if (major === 'qt  ') return 'mov';
      if (major === 'M4V ') return 'm4v';
      return 'mp4';
    }
    if (box4 === 'moov' || box4 === 'free' || box4 === 'wide' || box4 === 'mdat') {
      return 'mov';
    }
  }

  return 'unknown';
}
