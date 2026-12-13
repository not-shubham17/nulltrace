import { decodeAscii, decodeUtf8, readU16BE, readU16LE, readU32BE, readU32LE, writeU16BE, writeU32BE } from './bytes';
import type { MetadataEntry, MetadataGroup } from './types';

const IFD_TAGS: Record<number, { name: string; group: MetadataGroup; sensitive: boolean }> = {
  0x010e: { name: 'ImageDescription', group: 'EXIF', sensitive: true },
  0x010f: { name: 'Make', group: 'DEVICE', sensitive: true },
  0x0110: { name: 'Model', group: 'DEVICE', sensitive: true },
  0x0112: { name: 'Orientation', group: 'EXIF', sensitive: false },
  0x0131: { name: 'Software', group: 'DEVICE', sensitive: true },
  0x0132: { name: 'DateTime', group: 'TIME', sensitive: true },
  0x013b: { name: 'Artist', group: 'EXIF', sensitive: true },
  0x013c: { name: 'HostComputer', group: 'DEVICE', sensitive: true },
  0x02bc: { name: 'XMP', group: 'XMP', sensitive: true },
  0x8298: { name: 'Copyright', group: 'EXIF', sensitive: true },
  0x83bb: { name: 'IPTC-NAA', group: 'IPTC', sensitive: true },
  0x8649: { name: 'PhotoshopIRB', group: 'IPTC', sensitive: true },
  0x8769: { name: 'ExifIFD', group: 'EXIF', sensitive: true },
  0x8773: { name: 'ICCProfile', group: 'ICC', sensitive: false },
  0x8825: { name: 'GPSIFD', group: 'GPS', sensitive: true },
  0x9003: { name: 'DateTimeOriginal', group: 'TIME', sensitive: true },
  0x9004: { name: 'DateTimeDigitized', group: 'TIME', sensitive: true },
  0x927c: { name: 'MakerNote', group: 'DEVICE', sensitive: true },
  0x9286: { name: 'UserComment', group: 'EXIF', sensitive: true },
  0x9290: { name: 'SubSecTime', group: 'TIME', sensitive: true },
  0x9291: { name: 'SubSecTimeOriginal', group: 'TIME', sensitive: true },
  0xa420: { name: 'ImageUniqueID', group: 'DEVICE', sensitive: true },
  0xa430: { name: 'CameraOwnerName', group: 'DEVICE', sensitive: true },
  0xa431: { name: 'BodySerialNumber', group: 'DEVICE', sensitive: true },
  0xa432: { name: 'LensSpecification', group: 'DEVICE', sensitive: true },
  0xa433: { name: 'LensMake', group: 'DEVICE', sensitive: true },
  0xa434: { name: 'LensModel', group: 'DEVICE', sensitive: true },
  0xa435: { name: 'LensSerialNumber', group: 'DEVICE', sensitive: true },
};

const GPS_TAGS: Record<number, string> = {
  0x0000: 'GPSVersionID',
  0x0001: 'GPSLatitudeRef',
  0x0002: 'GPSLatitude',
  0x0003: 'GPSLongitudeRef',
  0x0004: 'GPSLongitude',
  0x0005: 'GPSAltitudeRef',
  0x0006: 'GPSAltitude',
  0x0007: 'GPSTimeStamp',
  0x001d: 'GPSDateStamp',
};

const TYPE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};

export interface ParsedTiffMetadata {
  entries: MetadataEntry[];
  orientation?: number;
}

export function parseTiffMetadata(
  tiff: Uint8Array,
  prefix = 'IFD'
): ParsedTiffMetadata {
  const entries: MetadataEntry[] = [];
  let orientation: number | undefined;
  if (tiff.byteLength < 8) return { entries };

  const byteOrder = decodeAscii(tiff, 0, 2);
  if (byteOrder !== 'II' && byteOrder !== 'MM') return { entries };
  const le = byteOrder === 'II';
  const u16 = (off: number) => (le ? readU16LE(tiff, off) : readU16BE(tiff, off));
  const u32 = (off: number) => (le ? readU32LE(tiff, off) : readU32BE(tiff, off));

  const magic = u16(2);
  if (magic !== 42) return { entries };

  const visited = new Set<number>();

  const readIfd = (ifdOffset: number, mode: 'root' | 'exif' | 'gps', label: string) => {
    if (ifdOffset < 8 || ifdOffset + 2 > tiff.byteLength || visited.has(ifdOffset)) return;
    visited.add(ifdOffset);

    const count = u16(ifdOffset);
    let pos = ifdOffset + 2;
    for (let i = 0; i < count; i++, pos += 12) {
      if (pos + 12 > tiff.byteLength) break;
      const tag = u16(pos);
      const type = u16(pos + 2);
      const valueCount = u32(pos + 4);
      const typeSize = TYPE_SIZES[type] ?? 1;
      const totalBytes = Math.min(valueCount * typeSize, 65536);
      const valOffset = totalBytes <= 4 ? pos + 8 : u32(pos + 8);

      if (mode === 'root' && tag === 0x8769) {
        readIfd(u32(pos + 8), 'exif', 'ExifIFD');
        continue;
      }
      if (mode === 'root' && tag === 0x8825) {
        readIfd(u32(pos + 8), 'gps', 'GPS');
        continue;
      }

      const readValStr = (): string => {
        if (valOffset + totalBytes > tiff.byteLength) return `<${totalBytes} bytes>`;
        if (type === 2) {
          return decodeUtf8(tiff, valOffset, valOffset + totalBytes).replace(/\0+$/g, '').trim();
        }
        if (type === 3 && valueCount === 1) {
          return String(u16(valOffset));
        }
        if (type === 4 && valueCount === 1) {
          return String(u32(valOffset));
        }
        if (type === 5 && valueCount >= 1 && valueCount <= 3 && valOffset + valueCount * 8 <= tiff.byteLength) {
          const parts: string[] = [];
          for (let r = 0; r < valueCount; r++) {
            const num = u32(valOffset + r * 8);
            const den = u32(valOffset + r * 8 + 4);
            parts.push(den === 0 ? '0' : (num / den).toFixed(4).replace(/\.?0+$/, ''));
          }
          return parts.join(', ');
        }
        return `<${totalBytes} bytes>`;
      };

      if (mode === 'gps') {
        const gpsName = GPS_TAGS[tag] ?? `GPS_0x${tag.toString(16).padStart(4, '0')}`;
        entries.push({
          id: `${prefix}-${label}-${tag}-${i}`,
          group: 'GPS',
          key: gpsName,
          value: readValStr() || '<present>',
          byteSize: 12 + (totalBytes > 4 ? totalBytes : 0),
          sensitive: true,
        });
        continue;
      }

      const known = IFD_TAGS[tag];
      if (tag === 0x0112 && type === 3 && valueCount >= 1 && valOffset + 2 <= tiff.byteLength) {
        orientation = u16(valOffset);
      }
      if (known) {
        entries.push({
          id: `${prefix}-${label}-${tag}-${i}`,
          group: known.group,
          key: known.name,
          value: readValStr() || '<present>',
          byteSize: 12 + (totalBytes > 4 ? totalBytes : 0),
          sensitive: known.sensitive,
        });
      }
    }

    if (pos + 4 <= tiff.byteLength) {
      const nextIfd = u32(pos);
      if (nextIfd > 0 && mode === 'root') {
        readIfd(nextIfd, 'root', 'IFD1');
      }
    }
  };

  readIfd(u32(4), 'root', 'IFD0');
  return { entries, orientation };
}

/**
 * Synthesizes a minimal, privacy-clean EXIF APP1 payload containing ONLY the Orientation tag.
 * Contains zero camera, date, GPS, software, or thumbnail data.
 */
export function buildOrientationOnlyExifPayload(orientation: number): Uint8Array {
  // "Exif\0\0" (6) + TIFF header "MM\0*\0\0\0\x08" (8) + IFD0 count=1 (2) + 1 entry (12) + nextIFD=0 (4) = 32 bytes
  const out = new Uint8Array(32);
  out.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0); // Exif\0\0
  out.set([0x4d, 0x4d, 0x00, 0x2a], 6); // MM 0x002A
  writeU32BE(out, 10, 8); // Offset to IFD0
  writeU16BE(out, 14, 1); // 1 tag
  writeU16BE(out, 16, 0x0112); // Orientation tag
  writeU16BE(out, 18, 3); // SHORT
  writeU32BE(out, 20, 1); // Count = 1
  writeU16BE(out, 24, orientation); // Value
  writeU16BE(out, 26, 0);
  writeU32BE(out, 28, 0); // Next IFD = 0
  return out;
}

export function extractXmpEntries(xmlText: string, sourcePrefix = 'XMP'): MetadataEntry[] {
  const entries: MetadataEntry[] = [];
  const seen = new Set<string>();

  // Match element tags like <dc:creator>...</dc:creator> or <photoshop:City>London</photoshop:City>
  const elemRegex = /<([a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+)(?:\s[^>]*)?>([^<]{1,160})<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = elemRegex.exec(xmlText)) !== null) {
    const key = match[1];
    const value = match[2].trim();
    if (!value || key.startsWith('rdf:') || key.startsWith('x:')) continue;
    const dedup = `${key}=${value}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    entries.push({
      id: `${sourcePrefix}-${entries.length}`,
      group: 'XMP',
      key,
      value,
      byteSize: match[0].length,
      sensitive: true,
    });
    if (entries.length >= 40) break;
  }

  // Match attribute metadata like xmp:CreatorTool="Adobe Photoshop"
  const attrRegex = /\b([a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+)="([^"]{1,160})"/g;
  while ((match = attrRegex.exec(xmlText)) !== null && entries.length < 40) {
    const key = match[1];
    const value = match[2].trim();
    if (key.startsWith('xmlns:') || key.startsWith('rdf:')) continue;
    const dedup = `${key}=${value}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    entries.push({
      id: `${sourcePrefix}-attr-${entries.length}`,
      group: 'XMP',
      key,
      value,
      byteSize: match[0].length,
      sensitive: true,
    });
  }

  if (entries.length === 0 && xmlText.trim().length > 0) {
    entries.push({
      id: `${sourcePrefix}-raw`,
      group: 'XMP',
      key: 'XMP Packet',
      value: `${xmlText.length} bytes XML`,
      byteSize: xmlText.length,
      sensitive: true,
    });
  }

  return entries;
}
