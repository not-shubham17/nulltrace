import { concatBytes, crc32, decodeAscii, decodeUtf8, readU32BE } from '../bytes';
import { extractXmpEntries, parseTiffMetadata } from '../exifParser';
import type { InspectResult, MetadataEntry, ScrubOptions } from '../types';

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ESSENTIAL_CHUNKS = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'acTL',
  'fcTL',
  'fdAT',
]);

const COLOR_CHUNKS = new Set(['iCCP', 'sRGB', 'cHRM', 'gAMA']);

interface PngChunk {
  type: string;
  data: Uint8Array;
  raw: Uint8Array;
}

function parsePngChunks(buf: Uint8Array): { chunks: PngChunk[]; trailingBytes: Uint8Array } {
  if (buf.byteLength < 33) {
    throw new Error('Invalid PNG: file too small.');
  }
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i]) {
      throw new Error('Invalid PNG signature.');
    }
  }

  const chunks: PngChunk[] = [];
  let pos = 8;
  let trailingBytes: Uint8Array = new Uint8Array(0);

  while (pos + 12 <= buf.byteLength) {
    const length = readU32BE(buf, pos);
    if (pos + 12 + length > buf.byteLength) {
      throw new Error('Truncated PNG chunk.');
    }
    const type = decodeAscii(buf, pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    const storedCrc = readU32BE(buf, pos + 8 + length);
    const expectedCrc = crc32([buf.subarray(pos + 4, pos + 8 + length)]);
    if (storedCrc !== expectedCrc) {
      throw new Error(`PNG CRC mismatch in chunk "${type}".`);
    }
    const raw = buf.subarray(pos, pos + 12 + length);
    chunks.push({ type, data, raw });
    pos += 12 + length;

    if (type === 'IEND') {
      if (pos < buf.byteLength) {
        trailingBytes = buf.subarray(pos);
      }
      break;
    }
  }

  if (chunks.length === 0 || chunks[chunks.length - 1].type !== 'IEND') {
    throw new Error('Invalid PNG: missing IEND chunk.');
  }

  return { chunks, trailingBytes };
}

function parsePngTextChunk(type: string, data: Uint8Array): { keyword: string; text: string } {
  let sep = data.indexOf(0);
  if (sep < 0) sep = Math.min(data.byteLength, 40);
  const keyword = decodeAscii(data, 0, sep);

  if (type === 'tEXt') {
    return { keyword, text: decodeAscii(data, sep + 1) };
  }
  if (type === 'zTXt') {
    return { keyword, text: `<compressed ${Math.max(0, data.byteLength - sep - 2)} bytes>` };
  }
  // iTXt
  const afterNull = sep + 1;
  const compFlag = afterNull < data.byteLength ? data[afterNull] : 0;
  if (compFlag === 1) {
    return { keyword, text: `<compressed iTXt ${data.byteLength} bytes>` };
  }
  // Skip compFlag (1), compMethod (1), langTag\0, translatedKeyword\0
  let p = afterNull + 2;
  const n1 = data.indexOf(0, p);
  p = n1 >= 0 ? n1 + 1 : p;
  const n2 = data.indexOf(0, p);
  p = n2 >= 0 ? n2 + 1 : p;
  return { keyword, text: decodeUtf8(data, p) };
}

export function inspectPng(buf: Uint8Array): InspectResult {
  const { chunks, trailingBytes } = parsePngChunks(buf);
  const entries: MetadataEntry[] = [];
  const payloadChunks: Uint8Array[] = [];

  chunks.forEach((chunk, idx) => {
    const t = chunk.type;
    if (ESSENTIAL_CHUNKS.has(t)) {
      if (t === 'IHDR' || t === 'PLTE' || t === 'IDAT' || t === 'tRNS' || t === 'fdAT') {
        payloadChunks.push(chunk.data);
      }
      return;
    }

    if (t === 'eXIf') {
      const parsed = parseTiffMetadata(chunk.data, `PNG-eXIf-${idx}`);
      if (parsed.entries.length > 0) {
        entries.push(...parsed.entries);
      } else {
        entries.push({
          id: `PNG-eXIf-${idx}`,
          group: 'EXIF',
          key: 'eXIf Chunk',
          value: `${chunk.data.byteLength} bytes`,
          byteSize: chunk.raw.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    if (t === 'tEXt' || t === 'zTXt' || t === 'iTXt') {
      const { keyword, text } = parsePngTextChunk(t, chunk.data);
      if (keyword === 'XML:com.adobe.xmp') {
        entries.push(...extractXmpEntries(text, `PNG-XMP-${idx}`));
      } else {
        entries.push({
          id: `PNG-${t}-${idx}`,
          group: 'CHUNK',
          key: `${t}: ${keyword || 'Text'}`,
          value: text.slice(0, 160) || `${chunk.data.byteLength} bytes`,
          byteSize: chunk.raw.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    if (t === 'tIME' && chunk.data.byteLength >= 7) {
      const y = (chunk.data[0] << 8) | chunk.data[1];
      const m = String(chunk.data[2]).padStart(2, '0');
      const d = String(chunk.data[3]).padStart(2, '0');
      const hh = String(chunk.data[4]).padStart(2, '0');
      const mm = String(chunk.data[5]).padStart(2, '0');
      const ss = String(chunk.data[6]).padStart(2, '0');
      entries.push({
        id: `PNG-tIME-${idx}`,
        group: 'TIME',
        key: 'tIME Modification Timestamp',
        value: `${y}-${m}-${d} ${hh}:${mm}:${ss}`,
        byteSize: chunk.raw.byteLength,
        sensitive: true,
      });
      return;
    }

    if (COLOR_CHUNKS.has(t)) {
      entries.push({
        id: `PNG-${t}-${idx}`,
        group: 'ICC',
        key: t === 'iCCP' ? 'ICC Color Profile (iCCP)' : `Color Chunk (${t})`,
        value: `${chunk.data.byteLength} bytes`,
        byteSize: chunk.raw.byteLength,
        sensitive: false,
      });
      return;
    }

    entries.push({
      id: `PNG-${t}-${idx}`,
      group: 'CHUNK',
      key: `Ancillary Chunk (${t})`,
      value: `${chunk.data.byteLength} bytes`,
      byteSize: chunk.raw.byteLength,
      sensitive: t !== 'pHYs',
    });
  });

  if (trailingBytes.byteLength > 0) {
    entries.push({
      id: 'PNG-TRAILING',
      group: 'CONTAINER',
      key: 'Trailing Data After IEND',
      value: `${trailingBytes.byteLength} bytes`,
      byteSize: trailingBytes.byteLength,
      sensitive: true,
    });
  }

  return {
    format: 'png',
    kind: 'image',
    entries,
    payloadChunks,
    warnings: [],
  };
}

export function stripPng(buf: Uint8Array, options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const { chunks } = parsePngChunks(buf);
  const outParts: Uint8Array[] = [PNG_SIG];

  for (const chunk of chunks) {
    if (ESSENTIAL_CHUNKS.has(chunk.type)) {
      outParts.push(chunk.raw);
      continue;
    }
    if (options.preserveColorProfile && COLOR_CHUNKS.has(chunk.type)) {
      outParts.push(chunk.raw);
      continue;
    }
  }

  return { output: concatBytes(outParts), warnings: [] };
}
