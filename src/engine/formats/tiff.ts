import {
  concatBytes,
  decodeAscii,
  readU16BE,
  readU16LE,
  readU32BE,
  readU32LE,
  writeU16BE,
  writeU16LE,
  writeU32BE,
  writeU32LE,
} from '../bytes';
import { parseTiffMetadata } from '../exifParser';
import type { InspectResult, MetadataEntry, ScrubOptions } from '../types';

const TYPE_SIZES: Record<number, number> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1,
  7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8,
};

// Core structural tags required to decode pixels losslessly without metadata leaks
const ESSENTIAL_TIFF_TAGS = new Set<number>([
  0x00fe, // NewSubfileType
  0x00ff, // SubfileType
  0x0100, // ImageWidth
  0x0101, // ImageLength
  0x0102, // BitsPerSample
  0x0103, // Compression
  0x0106, // PhotometricInterpretation
  0x0107, // Thresholding
  0x010a, // FillOrder
  0x0111, // StripOffsets
  0x0115, // SamplesPerPixel
  0x0116, // RowsPerStrip
  0x0117, // StripByteCounts
  0x0118, // MinSampleValue
  0x0119, // MaxSampleValue
  0x011a, // XResolution
  0x011b, // YResolution
  0x011c, // PlanarConfiguration
  0x0122, // GrayResponseUnit
  0x0123, // GrayResponseCurve
  0x0124, // T4Options
  0x0125, // T6Options
  0x0128, // ResolutionUnit
  0x0129, // PageNumber
  0x012d, // TransferFunction
  0x013d, // Predictor
  0x013e, // WhitePoint
  0x013f, // PrimaryChromaticities
  0x0140, // ColorMap
  0x0141, // HalftoneHints
  0x0142, // TileWidth
  0x0143, // TileLength
  0x0144, // TileOffsets
  0x0145, // TileByteCounts
  0x014c, // InkSet
  0x014d, // InkNames
  0x014e, // NumberOfInks
  0x0150, // DotRange
  0x0152, // ExtraSamples
  0x0153, // SampleFormat
  0x0154, // SMinSampleValue
  0x0155, // SMaxSampleValue
  0x015b, // JPEGTables
  0x0211, // YCbCrCoefficients
  0x0212, // YCbCrSubSampling
  0x0213, // YCbCrPositioning
  0x0214, // ReferenceBlackWhite
]);

interface TiffEntryRaw {
  tag: number;
  type: number;
  count: number;
  rawValueOrOffset: Uint8Array;
  externalBytes?: Uint8Array;
  numericValues: number[];
}

interface TiffIfdRaw {
  entries: TiffEntryRaw[];
}

function parseTiffStructure(buf: Uint8Array): { le: boolean; ifds: TiffIfdRaw[] } {
  if (buf.byteLength < 8) throw new Error('Invalid TIFF: file too small.');
  const order = decodeAscii(buf, 0, 2);
  if (order !== 'II' && order !== 'MM') throw new Error('Invalid TIFF byte order.');
  const le = order === 'II';
  const u16 = (o: number) => (le ? readU16LE(buf, o) : readU16BE(buf, o));
  const u32 = (o: number) => (le ? readU32LE(buf, o) : readU32BE(buf, o));

  if (u16(2) !== 42) throw new Error('Unsupported BigTIFF or invalid TIFF magic.');

  const ifds: TiffIfdRaw[] = [];
  const visited = new Set<number>();
  let nextOffset = u32(4);

  while (nextOffset > 0 && nextOffset + 2 <= buf.byteLength && !visited.has(nextOffset)) {
    visited.add(nextOffset);
    const count = u16(nextOffset);
    let pos = nextOffset + 2;
    const entries: TiffEntryRaw[] = [];

    for (let i = 0; i < count; i++, pos += 12) {
      if (pos + 12 > buf.byteLength) throw new Error('Truncated TIFF IFD entry.');
      const tag = u16(pos);
      const type = u16(pos + 2);
      const valCount = u32(pos + 4);
      const typeSize = TYPE_SIZES[type] ?? 1;
      const totalBytes = valCount * typeSize;
      const rawValueOrOffset = buf.slice(pos + 8, pos + 12);

      let externalBytes: Uint8Array | undefined;
      const dataOffset = totalBytes <= 4 ? pos + 8 : u32(pos + 8);
      if (totalBytes > 4) {
        if (dataOffset + totalBytes > buf.byteLength) {
          throw new Error(`Truncated TIFF tag 0x${tag.toString(16)} payload.`);
        }
        externalBytes = buf.slice(dataOffset, dataOffset + totalBytes);
      }

      const numericValues: number[] = [];
      if (type === 3 || type === 4 || type === 1) {
        const src = totalBytes <= 4 ? rawValueOrOffset : externalBytes!;
        for (let k = 0; k < valCount && k * typeSize + typeSize <= src.byteLength; k++) {
          if (type === 1) numericValues.push(src[k]);
          else if (type === 3) numericValues.push(le ? readU16LE(src, k * 2) : readU16BE(src, k * 2));
          else numericValues.push(le ? readU32LE(src, k * 4) : readU32BE(src, k * 4));
        }
      }

      entries.push({ tag, type, count: valCount, rawValueOrOffset, externalBytes, numericValues });
    }

    ifds.push({ entries });
    nextOffset = pos + 4 <= buf.byteLength ? u32(pos) : 0;
  }

  return { le, ifds };
}

function collectPixelChunks(buf: Uint8Array, ifds: TiffIfdRaw[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (const ifd of ifds) {
    const stripOffsets = ifd.entries.find((e) => e.tag === 0x0111)?.numericValues;
    const stripCounts = ifd.entries.find((e) => e.tag === 0x0117)?.numericValues;
    if (stripOffsets && stripCounts) {
      for (let i = 0; i < stripOffsets.length && i < stripCounts.length; i++) {
        const off = stripOffsets[i];
        const len = stripCounts[i];
        if (off + len <= buf.byteLength) chunks.push(buf.subarray(off, off + len));
      }
    }
    const tileOffsets = ifd.entries.find((e) => e.tag === 0x0144)?.numericValues;
    const tileCounts = ifd.entries.find((e) => e.tag === 0x0145)?.numericValues;
    if (tileOffsets && tileCounts) {
      for (let i = 0; i < tileOffsets.length && i < tileCounts.length; i++) {
        const off = tileOffsets[i];
        const len = tileCounts[i];
        if (off + len <= buf.byteLength) chunks.push(buf.subarray(off, off + len));
      }
    }
  }
  return chunks;
}

export function inspectTiff(buf: Uint8Array): InspectResult {
  const { ifds } = parseTiffStructure(buf);
  const parsed = parseTiffMetadata(buf, 'TIFF');
  const entries: MetadataEntry[] = [...parsed.entries];

  // Also flag unknown/private tags that are not essential pixel tags
  ifds.forEach((ifd, ifdIdx) => {
    for (const e of ifd.entries) {
      if (
        !ESSENTIAL_TIFF_TAGS.has(e.tag) &&
        e.tag !== 0x0112 &&
        e.tag !== 0x8773 &&
        e.tag !== 0x8769 &&
        e.tag !== 0x8825 &&
        !entries.some((m) => m.id.includes(`-${e.tag}-`))
      ) {
        const hexTag = `0x${e.tag.toString(16).padStart(4, '0').toUpperCase()}`;
        const alreadyKnown =
          e.tag === 0x010e || e.tag === 0x010f || e.tag === 0x0110 || e.tag === 0x0131 ||
          e.tag === 0x0132 || e.tag === 0x013b || e.tag === 0x013c || e.tag === 0x02bc ||
          e.tag === 0x8298 || e.tag === 0x83bb || e.tag === 0x8649;
        if (!alreadyKnown) {
          entries.push({
            id: `TIFF-IFD${ifdIdx}-TAG-${hexTag}`,
            group: 'OTHER',
            key: `TIFF Private/Ancillary Tag ${hexTag}`,
            value: `${e.count} item(s)`,
            byteSize: 12 + (e.externalBytes?.byteLength ?? 0),
            sensitive: true,
          });
        }
      }
    }
  });

  const payloadChunks = collectPixelChunks(buf, ifds);
  return {
    format: 'tiff',
    kind: 'image',
    entries,
    payloadChunks,
    warnings: [],
  };
}

export function stripTiff(buf: Uint8Array, options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const { le, ifds } = parseTiffStructure(buf);
  const w16 = (b: Uint8Array, o: number, v: number) => (le ? writeU16LE(b, o, v) : writeU16BE(b, o, v));
  const w32 = (b: Uint8Array, o: number, v: number) => (le ? writeU32LE(b, o, v) : writeU32BE(b, o, v));

  const keptTagSet = new Set(ESSENTIAL_TIFF_TAGS);
  if (options.preserveOrientation) keptTagSet.add(0x0112);
  if (options.preserveColorProfile) keptTagSet.add(0x8773);

  // Build new TIFF layout:
  // [8-byte header] -> [all pixel strips/tiles verbatim] -> [IFD0 + external values] -> [IFD1...]
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(8);
  header[0] = le ? 0x49 : 0x4d;
  header[1] = le ? 0x49 : 0x4d;
  w16(header, 2, 42);
  parts.push(header);
  let cursor = 8;

  // Copy pixel strips/tiles first and store new offsets
  interface RewrittenIfd {
    entries: TiffEntryRaw[];
    newStripOffsets?: number[];
    newTileOffsets?: number[];
  }
  const rewrittenIfds: RewrittenIfd[] = [];

  for (const ifd of ifds) {
    const filtered = ifd.entries
      .filter((e) => keptTagSet.has(e.tag))
      .sort((a, b) => a.tag - b.tag);

    const stripOffsetsEntry = filtered.find((e) => e.tag === 0x0111);
    const stripCountsEntry = filtered.find((e) => e.tag === 0x0117);
    let newStripOffsets: number[] | undefined;

    if (stripOffsetsEntry && stripCountsEntry) {
      newStripOffsets = [];
      for (let i = 0; i < stripOffsetsEntry.numericValues.length; i++) {
        const off = stripOffsetsEntry.numericValues[i];
        const len = stripCountsEntry.numericValues[i] ?? 0;
        const slice = buf.subarray(off, off + len);
        newStripOffsets.push(cursor);
        parts.push(slice);
        cursor += slice.byteLength;
        if (cursor & 1) {
          parts.push(new Uint8Array([0]));
          cursor += 1;
        }
      }
    }

    const tileOffsetsEntry = filtered.find((e) => e.tag === 0x0144);
    const tileCountsEntry = filtered.find((e) => e.tag === 0x0145);
    let newTileOffsets: number[] | undefined;

    if (tileOffsetsEntry && tileCountsEntry) {
      newTileOffsets = [];
      for (let i = 0; i < tileOffsetsEntry.numericValues.length; i++) {
        const off = tileOffsetsEntry.numericValues[i];
        const len = tileCountsEntry.numericValues[i] ?? 0;
        const slice = buf.subarray(off, off + len);
        newTileOffsets.push(cursor);
        parts.push(slice);
        cursor += slice.byteLength;
        if (cursor & 1) {
          parts.push(new Uint8Array([0]));
          cursor += 1;
        }
      }
    }

    rewrittenIfds.push({ entries: filtered, newStripOffsets, newTileOffsets });
  }

  // Point header to IFD0
  w32(header, 4, cursor);

  for (let idx = 0; idx < rewrittenIfds.length; idx++) {
    const rifd = rewrittenIfds[idx];
    const ifdSize = 2 + rifd.entries.length * 12 + 4;
    const ifdBuf = new Uint8Array(ifdSize);
    w16(ifdBuf, 0, rifd.entries.length);

    let extOffset = cursor + ifdSize;
    const extParts: Uint8Array[] = [];

    for (let i = 0; i < rifd.entries.length; i++) {
      const e = rifd.entries[i];
      const entryOff = 2 + i * 12;

      let type = e.type;
      let count = e.count;
      let valBuf = new Uint8Array(e.rawValueOrOffset);
      let extBuf = e.externalBytes ? new Uint8Array(e.externalBytes) : undefined;

      if (e.tag === 0x0111 && rifd.newStripOffsets) {
        type = 4; // LONG
        count = rifd.newStripOffsets.length;
        if (count === 1) {
          w32(valBuf, 0, rifd.newStripOffsets[0]);
          extBuf = undefined;
        } else {
          extBuf = new Uint8Array(count * 4);
          rifd.newStripOffsets.forEach((v, k) => w32(extBuf!, k * 4, v));
        }
      } else if (e.tag === 0x0144 && rifd.newTileOffsets) {
        type = 4;
        count = rifd.newTileOffsets.length;
        if (count === 1) {
          w32(valBuf, 0, rifd.newTileOffsets[0]);
          extBuf = undefined;
        } else {
          extBuf = new Uint8Array(count * 4);
          rifd.newTileOffsets.forEach((v, k) => w32(extBuf!, k * 4, v));
        }
      }

      w16(ifdBuf, entryOff, e.tag);
      w16(ifdBuf, entryOff + 2, type);
      w32(ifdBuf, entryOff + 4, count);

      if (extBuf) {
        w32(ifdBuf, entryOff + 8, extOffset);
        extParts.push(extBuf);
        extOffset += extBuf.byteLength;
        if (extOffset & 1) {
          extParts.push(new Uint8Array([0]));
          extOffset += 1;
        }
      } else {
        ifdBuf.set(valBuf.subarray(0, 4), entryOff + 8);
      }
    }

    const nextIfdOffset = idx + 1 < rewrittenIfds.length ? extOffset : 0;
    w32(ifdBuf, 2 + rifd.entries.length * 12, nextIfdOffset);

    parts.push(ifdBuf, ...extParts);
    cursor = extOffset;
  }

  return { output: concatBytes(parts), warnings: [] };
}
