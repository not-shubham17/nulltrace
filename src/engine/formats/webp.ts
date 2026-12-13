import { concatBytes, decodeAscii, decodeUtf8, readU32LE, writeU32LE } from '../bytes';
import { extractXmpEntries, parseTiffMetadata } from '../exifParser';
import type { InspectResult, MetadataEntry, ScrubOptions } from '../types';

interface RiffChunk {
  id: string;
  data: Uint8Array;
  rawWithPad: Uint8Array;
}

function parseWebpChunks(buf: Uint8Array): { chunks: RiffChunk[]; trailingBytes: Uint8Array } {
  if (
    buf.byteLength < 12 ||
    decodeAscii(buf, 0, 4) !== 'RIFF' ||
    decodeAscii(buf, 8, 12) !== 'WEBP'
  ) {
    throw new Error('Invalid WebP header.');
  }

  const declaredEnd = Math.min(buf.byteLength, 8 + readU32LE(buf, 4));
  const chunks: RiffChunk[] = [];
  let pos = 12;

  while (pos + 8 <= declaredEnd) {
    const id = decodeAscii(buf, pos, pos + 4);
    const size = readU32LE(buf, pos + 4);
    const paddedSize = size + (size & 1);
    if (pos + 8 + size > buf.byteLength) {
      throw new Error(`Truncated WebP chunk "${id}".`);
    }
    const endPos = Math.min(buf.byteLength, pos + 8 + paddedSize);
    const data = buf.subarray(pos + 8, pos + 8 + size);
    const rawWithPad = buf.subarray(pos, endPos);
    chunks.push({ id, data, rawWithPad });
    pos = endPos;
  }

  const trailingBytes = pos < buf.byteLength ? buf.subarray(pos) : new Uint8Array(0);
  return { chunks, trailingBytes };
}

export function inspectWebp(buf: Uint8Array): InspectResult {
  const { chunks, trailingBytes } = parseWebpChunks(buf);
  const entries: MetadataEntry[] = [];
  const payloadChunks: Uint8Array[] = [];

  chunks.forEach((chunk, idx) => {
    if (chunk.id === 'EXIF') {
      const tiffData =
        decodeAscii(chunk.data, 0, Math.min(6, chunk.data.byteLength)) === 'Exif\0\0'
          ? chunk.data.subarray(6)
          : chunk.data;
      const parsed = parseTiffMetadata(tiffData, `WEBP-EXIF-${idx}`);
      if (parsed.entries.length > 0) {
        entries.push(...parsed.entries);
      } else {
        entries.push({
          id: `WEBP-EXIF-${idx}`,
          group: 'EXIF',
          key: 'WebP EXIF Chunk',
          value: `${chunk.data.byteLength} bytes`,
          byteSize: chunk.rawWithPad.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    if (chunk.id === 'XMP ') {
      const xml = decodeUtf8(chunk.data);
      entries.push(...extractXmpEntries(xml, `WEBP-XMP-${idx}`));
      return;
    }

    if (chunk.id === 'ICCP') {
      entries.push({
        id: `WEBP-ICCP-${idx}`,
        group: 'ICC',
        key: 'WebP ICC Profile (ICCP)',
        value: `${chunk.data.byteLength} bytes`,
        byteSize: chunk.rawWithPad.byteLength,
        sensitive: false,
      });
      return;
    }

    if (
      chunk.id === 'VP8 ' ||
      chunk.id === 'VP8L' ||
      chunk.id === 'ALPH' ||
      chunk.id === 'ANIM' ||
      chunk.id === 'ANMF'
    ) {
      payloadChunks.push(chunk.data);
    }
  });

  if (trailingBytes.byteLength > 0) {
    entries.push({
      id: 'WEBP-TRAILING',
      group: 'CONTAINER',
      key: 'Trailing Data After RIFF',
      value: `${trailingBytes.byteLength} bytes`,
      byteSize: trailingBytes.byteLength,
      sensitive: true,
    });
  }

  return {
    format: 'webp',
    kind: 'image',
    entries,
    payloadChunks,
    warnings: [],
  };
}

export function stripWebp(buf: Uint8Array, options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const { chunks } = parseWebpChunks(buf);
  const vp8xChunk = chunks.find((c) => c.id === 'VP8X');
  const hasIccp = chunks.some((c) => c.id === 'ICCP');
  const hasAlpha = chunks.some((c) => c.id === 'ALPH') || Boolean(vp8xChunk && (vp8xChunk.data[0] & 0x10));
  const hasAnim = chunks.some((c) => c.id === 'ANIM' || c.id === 'ANMF');
  const keepIcc = options.preserveColorProfile && hasIccp;

  const keptChunks: Uint8Array[] = [];

  for (const chunk of chunks) {
    if (chunk.id === 'EXIF' || chunk.id === 'XMP ') {
      continue;
    }
    if (chunk.id === 'ICCP') {
      if (keepIcc) keptChunks.push(chunk.rawWithPad);
      continue;
    }
    if (chunk.id === 'VP8X') {
      // Only keep VP8X if ICC, Alpha, or Animation features actually remain
      if (keepIcc || hasAlpha || hasAnim) {
        const copy = new Uint8Array(chunk.rawWithPad);
        let flags = copy[8] & 0x12; // preserve Alpha (0x10) and Animation (0x02) bits only
        if (keepIcc) flags |= 0x20;
        copy[8] = flags;
        keptChunks.push(copy);
      }
      continue;
    }
    keptChunks.push(chunk.rawWithPad);
  }

  const body = concatBytes(keptChunks);
  const riffHeader = new Uint8Array(12);
  riffHeader.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  writeU32LE(riffHeader, 4, 4 + body.byteLength);
  riffHeader.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP

  return { output: concatBytes([riffHeader, body]), warnings: [] };
}
