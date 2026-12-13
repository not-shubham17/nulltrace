import { concatBytes, decodeAscii, decodeUtf8 } from '../bytes';
import { extractXmpEntries } from '../exifParser';
import type { InspectResult, MetadataEntry, ScrubOptions } from '../types';

const PRESERVED_APP_IDS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);

interface GifBlock {
  kind: 'image' | 'gce' | 'comment' | 'app' | 'plaintext' | 'other';
  raw: Uint8Array;
  appId?: string;
  textData?: Uint8Array;
}

function readSubBlocks(buf: Uint8Array, start: number): { end: number; data: Uint8Array } {
  let pos = start;
  const parts: Uint8Array[] = [];
  while (pos < buf.byteLength) {
    const len = buf[pos++];
    if (len === 0) break;
    if (pos + len > buf.byteLength) {
      throw new Error('Truncated GIF sub-block.');
    }
    parts.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  return { end: pos, data: concatBytes(parts) };
}

function parseGif(buf: Uint8Array): {
  headerAndGct: Uint8Array;
  blocks: GifBlock[];
  trailingBytes: Uint8Array;
} {
  if (buf.byteLength < 14) {
    throw new Error('Invalid GIF: file too small.');
  }
  const sig = decodeAscii(buf, 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') {
    throw new Error('Invalid GIF signature.');
  }

  const packed = buf[10];
  const hasGct = (packed & 0x80) !== 0;
  const gctSize = hasGct ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  let pos = 13 + gctSize;
  if (pos > buf.byteLength) {
    throw new Error('Truncated GIF Global Color Table.');
  }

  const headerAndGct = buf.subarray(0, pos);
  const blocks: GifBlock[] = [];
  let trailingBytes: Uint8Array = new Uint8Array(0);

  while (pos < buf.byteLength) {
    const intro = buf[pos];
    if (intro === 0x3b) {
      pos++;
      if (pos < buf.byteLength) {
        trailingBytes = buf.subarray(pos);
      }
      break;
    }

    if (intro === 0x2c) {
      const blockStart = pos;
      if (pos + 10 > buf.byteLength) throw new Error('Truncated GIF Image Descriptor.');
      const imgPacked = buf[pos + 9];
      const hasLct = (imgPacked & 0x80) !== 0;
      const lctSize = hasLct ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0;
      pos += 10 + lctSize + 1; // +1 for LZW minimum code size
      if (pos > buf.byteLength) throw new Error('Truncated GIF LZW header.');
      const { end } = readSubBlocks(buf, pos);
      pos = end;
      blocks.push({ kind: 'image', raw: buf.subarray(blockStart, pos) });
      continue;
    }

    if (intro === 0x21) {
      const blockStart = pos;
      if (pos + 2 >= buf.byteLength) throw new Error('Truncated GIF extension.');
      const label = buf[pos + 1];

      if (label === 0xf9) {
        // Graphic Control Extension: fixed 8 bytes (21 F9 04 [4 bytes] 00)
        const blockSize = buf[pos + 2];
        pos += 3 + blockSize + 1;
        if (pos > buf.byteLength) throw new Error('Truncated GIF GCE.');
        blocks.push({ kind: 'gce', raw: buf.subarray(blockStart, pos) });
        continue;
      }

      if (label === 0xfe) {
        pos += 2;
        const { end, data } = readSubBlocks(buf, pos);
        pos = end;
        blocks.push({ kind: 'comment', raw: buf.subarray(blockStart, pos), textData: data });
        continue;
      }

      if (label === 0xff) {
        const appHeaderLen = buf[pos + 2];
        if (pos + 3 + appHeaderLen > buf.byteLength) throw new Error('Truncated GIF Application Extension.');
        const appId = decodeAscii(buf, pos + 3, pos + 3 + appHeaderLen);
        pos += 3 + appHeaderLen;
        const { end, data } = readSubBlocks(buf, pos);
        pos = end;
        blocks.push({
          kind: 'app',
          raw: buf.subarray(blockStart, pos),
          appId,
          textData: data,
        });
        continue;
      }

      if (label === 0x01) {
        const ptLen = buf[pos + 2];
        pos += 3 + ptLen;
        const { end, data } = readSubBlocks(buf, pos);
        pos = end;
        blocks.push({ kind: 'plaintext', raw: buf.subarray(blockStart, pos), textData: data });
        continue;
      }

      // Unknown extension
      pos += 2;
      const { end } = readSubBlocks(buf, pos);
      pos = end;
      blocks.push({ kind: 'other', raw: buf.subarray(blockStart, pos) });
      continue;
    }

    throw new Error(`Unexpected GIF block byte 0x${intro.toString(16)} at offset ${pos}.`);
  }

  return { headerAndGct, blocks, trailingBytes };
}

export function inspectGif(buf: Uint8Array): InspectResult {
  const { headerAndGct, blocks, trailingBytes } = parseGif(buf);
  const entries: MetadataEntry[] = [];
  const payloadChunks: Uint8Array[] = [headerAndGct];

  blocks.forEach((b, idx) => {
    if (b.kind === 'image' || b.kind === 'gce') {
      payloadChunks.push(b.raw);
      return;
    }

    if (b.kind === 'comment') {
      const text = decodeUtf8(b.textData ?? new Uint8Array(0)).trim();
      entries.push({
        id: `GIF-COM-${idx}`,
        group: 'OTHER',
        key: 'GIF Comment Extension',
        value: text.slice(0, 140) || `${b.raw.byteLength} bytes`,
        byteSize: b.raw.byteLength,
        sensitive: true,
      });
      return;
    }

    if (b.kind === 'app') {
      const appId = b.appId ?? '';
      if (PRESERVED_APP_IDS.has(appId)) {
        payloadChunks.push(b.raw);
        return;
      }
      if (appId.startsWith('XMP Data')) {
        const xml = decodeUtf8(b.textData ?? new Uint8Array(0));
        entries.push(...extractXmpEntries(xml, `GIF-XMP-${idx}`));
      } else {
        entries.push({
          id: `GIF-APP-${idx}`,
          group: 'CONTAINER',
          key: `GIF Application Extension (${appId || 'unknown'})`,
          value: `${b.raw.byteLength} bytes`,
          byteSize: b.raw.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    entries.push({
      id: `GIF-EXT-${idx}`,
      group: 'OTHER',
      key: `GIF Extension (${b.kind})`,
      value: `${b.raw.byteLength} bytes`,
      byteSize: b.raw.byteLength,
      sensitive: true,
    });
  });

  if (trailingBytes.byteLength > 0) {
    entries.push({
      id: 'GIF-TRAILING',
      group: 'CONTAINER',
      key: 'Trailing Data After GIF Trailer',
      value: `${trailingBytes.byteLength} bytes`,
      byteSize: trailingBytes.byteLength,
      sensitive: true,
    });
  }

  return {
    format: 'gif',
    kind: 'image',
    entries,
    payloadChunks,
    warnings: [],
  };
}

export function stripGif(buf: Uint8Array, _options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const { headerAndGct, blocks } = parseGif(buf);
  const outParts: Uint8Array[] = [headerAndGct];

  for (const b of blocks) {
    if (b.kind === 'image' || b.kind === 'gce') {
      outParts.push(b.raw);
    } else if (b.kind === 'app' && b.appId && PRESERVED_APP_IDS.has(b.appId)) {
      outParts.push(b.raw);
    }
  }

  outParts.push(new Uint8Array([0x3b]));
  return { output: concatBytes(outParts), warnings: [] };
}
