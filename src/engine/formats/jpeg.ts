import { concatBytes, decodeAscii, decodeUtf8, readU16BE, writeU16BE } from '../bytes';
import { buildOrientationOnlyExifPayload, extractXmpEntries, parseTiffMetadata } from '../exifParser';
import type { InspectResult, MetadataEntry, ScrubOptions } from '../types';

const MARKER_SOI = 0xd8;
const MARKER_EOI = 0xd9;
const MARKER_SOS = 0xda;
const MARKER_COM = 0xfe;
const MARKER_APP0 = 0xe0;
const MARKER_APP1 = 0xe1;
const MARKER_APP2 = 0xe2;
const MARKER_APP13 = 0xed;
const MARKER_APP14 = 0xee;

function isSofMarker(m: number): boolean {
  return (
    (m >= 0xc0 && m <= 0xc3) ||
    (m >= 0xc5 && m <= 0xc7) ||
    (m >= 0xc9 && m <= 0xcb) ||
    (m >= 0xcd && m <= 0xcf)
  );
}

function isStandaloneMarker(m: number): boolean {
  return m === 0x01 || (m >= 0xd0 && m <= 0xd9);
}

interface JpegSegment {
  marker: number;
  rawHeaderAndPayload: Uint8Array; // FF MM [LEN] [DATA]
  payload: Uint8Array;
  scanData?: Uint8Array;
}

function parseJpegSegments(buf: Uint8Array): { segments: JpegSegment[]; trailingBytes: Uint8Array; numComponents: number } {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== MARKER_SOI) {
    throw new Error('Invalid JPEG header: missing SOI marker.');
  }

  const segments: JpegSegment[] = [];
  let pos = 2;
  let numComponents = 3;
  let trailingBytes: Uint8Array = new Uint8Array(0);

  while (pos < buf.byteLength) {
    // Skip fill 0xFF bytes
    while (pos < buf.byteLength && buf[pos] !== 0xff) {
      pos++;
    }
    if (pos >= buf.byteLength) break;
    while (pos < buf.byteLength && buf[pos] === 0xff) {
      pos++;
    }
    if (pos >= buf.byteLength) break;

    const marker = buf[pos++];
    if (marker === 0x00) continue;

    if (marker === MARKER_EOI) {
      if (pos < buf.byteLength) {
        trailingBytes = buf.subarray(pos);
      }
      break;
    }

    if (isStandaloneMarker(marker)) {
      segments.push({
        marker,
        rawHeaderAndPayload: new Uint8Array([0xff, marker]),
        payload: new Uint8Array(0),
      });
      continue;
    }

    if (pos + 2 > buf.byteLength) {
      throw new Error(`Truncated JPEG marker 0xFF${marker.toString(16).toUpperCase()}.`);
    }

    const segLen = readU16BE(buf, pos);
    if (segLen < 2 || pos + segLen > buf.byteLength) {
      throw new Error(`Invalid JPEG segment length for marker 0xFF${marker.toString(16).toUpperCase()}.`);
    }

    const payload = buf.subarray(pos + 2, pos + segLen);
    const rawHeaderAndPayload = concatBytes([new Uint8Array([0xff, marker]), buf.subarray(pos, pos + segLen)]);
    pos += segLen;

    if (isSofMarker(marker) && payload.byteLength >= 6) {
      numComponents = payload[5];
    }

    if (marker === MARKER_SOS) {
      const scanStart = pos;
      while (pos < buf.byteLength) {
        if (buf[pos] === 0xff) {
          if (pos + 1 >= buf.byteLength) {
            pos = buf.byteLength;
            break;
          }
          const next = buf[pos + 1];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            pos += 2;
            continue;
          }
          if (next === 0xff) {
            pos++;
            continue;
          }
          // Real marker reached
          break;
        }
        pos++;
      }
      segments.push({
        marker,
        rawHeaderAndPayload,
        payload,
        scanData: buf.subarray(scanStart, pos),
      });
    } else {
      segments.push({ marker, rawHeaderAndPayload, payload });
    }
  }

  return { segments, trailingBytes, numComponents };
}

function classifyApp1(payload: Uint8Array, idx: number): { kind: 'exif' | 'xmp' | 'other'; entries: MetadataEntry[]; orientation?: number } {
  const prefix6 = decodeAscii(payload, 0, Math.min(6, payload.byteLength));
  if (prefix6 === 'Exif\0\0') {
    const tiff = payload.subarray(6);
    const parsed = parseTiffMetadata(tiff, `JPEG-EXIF-${idx}`);
    if (parsed.entries.length === 0) {
      return {
        kind: 'exif',
        orientation: parsed.orientation,
        entries: [{
          id: `JPEG-EXIF-${idx}-hdr`,
          group: 'EXIF',
          key: 'EXIF Segment (APP1)',
          value: `${payload.byteLength} bytes`,
          byteSize: payload.byteLength + 4,
          sensitive: true,
        }],
      };
    }
    return { kind: 'exif', entries: parsed.entries, orientation: parsed.orientation };
  }

  const xmpHeader = 'http://ns.adobe.com/xap/1.0/\0';
  if (payload.byteLength > xmpHeader.length && decodeAscii(payload, 0, xmpHeader.length) === xmpHeader) {
    const xml = decodeUtf8(payload, xmpHeader.length);
    return { kind: 'xmp', entries: extractXmpEntries(xml, `JPEG-XMP-${idx}`) };
  }

  return {
    kind: 'other',
    entries: [{
      id: `JPEG-APP1-${idx}`,
      group: 'OTHER',
      key: 'APP1 Metadata',
      value: `${payload.byteLength} bytes`,
      byteSize: payload.byteLength + 4,
      sensitive: true,
    }],
  };
}

export function inspectJpeg(buf: Uint8Array): InspectResult {
  const { segments, trailingBytes, numComponents } = parseJpegSegments(buf);
  const entries: MetadataEntry[] = [];
  const payloadChunks: Uint8Array[] = [];
  const warnings: string[] = [];

  segments.forEach((seg, idx) => {
    const m = seg.marker;
    if (m === MARKER_APP0) {
      const id = decodeAscii(seg.payload, 0, Math.min(5, seg.payload.byteLength));
      if (id === 'JFXX\0') {
        entries.push({
          id: `JPEG-JFXX-${idx}`,
          group: 'CONTAINER',
          key: 'JFIF Extension (JFXX)',
          value: `${seg.payload.byteLength} bytes`,
          byteSize: seg.rawHeaderAndPayload.byteLength,
          sensitive: true,
        });
      } else if (id === 'JFIF\0' && seg.payload.byteLength > 14) {
        entries.push({
          id: `JPEG-JFIF-THUMB-${idx}`,
          group: 'CONTAINER',
          key: 'JFIF Embedded Thumbnail',
          value: `${seg.payload.byteLength - 14} bytes`,
          byteSize: seg.payload.byteLength - 14,
          sensitive: true,
        });
      }
      return;
    }

    if (m === MARKER_APP1) {
      const classified = classifyApp1(seg.payload, idx);
      entries.push(...classified.entries);
      return;
    }

    if (m === MARKER_APP2) {
      const head = decodeAscii(seg.payload, 0, Math.min(12, seg.payload.byteLength));
      if (head === 'ICC_PROFILE\0') {
        entries.push({
          id: `JPEG-ICC-${idx}`,
          group: 'ICC',
          key: 'ICC Color Profile (APP2)',
          value: `${seg.payload.byteLength} bytes`,
          byteSize: seg.rawHeaderAndPayload.byteLength,
          sensitive: false,
        });
      } else {
        entries.push({
          id: `JPEG-APP2-${idx}`,
          group: 'OTHER',
          key: 'APP2 Segment',
          value: `${seg.payload.byteLength} bytes`,
          byteSize: seg.rawHeaderAndPayload.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    if (m === MARKER_APP13) {
      entries.push({
        id: `JPEG-APP13-${idx}`,
        group: 'IPTC',
        key: 'IPTC / Photoshop IRB (APP13)',
        value: `${seg.payload.byteLength} bytes`,
        byteSize: seg.rawHeaderAndPayload.byteLength,
        sensitive: true,
      });
      return;
    }

    if (m === MARKER_APP14) {
      const isAdobe = decodeAscii(seg.payload, 0, Math.min(5, seg.payload.byteLength)) === 'Adobe';
      if (!(isAdobe && numComponents === 4)) {
        entries.push({
          id: `JPEG-APP14-${idx}`,
          group: 'DEVICE',
          key: isAdobe ? 'Adobe APP14 Tag' : 'APP14 Segment',
          value: `${seg.payload.byteLength} bytes`,
          byteSize: seg.rawHeaderAndPayload.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    if (m >= 0xe3 && m <= 0xef) {
      entries.push({
        id: `JPEG-APP${m - 0xe0}-${idx}`,
        group: 'OTHER',
        key: `APP${m - 0xe0} Metadata Segment`,
        value: `${seg.payload.byteLength} bytes`,
        byteSize: seg.rawHeaderAndPayload.byteLength,
        sensitive: true,
      });
      return;
    }

    if (m === MARKER_COM) {
      const text = decodeUtf8(seg.payload).replace(/\0+$/g, '').trim();
      entries.push({
        id: `JPEG-COM-${idx}`,
        group: 'OTHER',
        key: 'JPEG Comment (COM)',
        value: text.slice(0, 140) || `${seg.payload.byteLength} bytes`,
        byteSize: seg.rawHeaderAndPayload.byteLength,
        sensitive: true,
      });
      return;
    }

    // Core image tables & scan data
    payloadChunks.push(seg.rawHeaderAndPayload);
    if (seg.scanData) {
      payloadChunks.push(seg.scanData);
    }
  });

  if (trailingBytes.byteLength > 0) {
    entries.push({
      id: 'JPEG-TRAILING',
      group: 'CONTAINER',
      key: 'Trailing Data After EOI',
      value: `${trailingBytes.byteLength} bytes`,
      byteSize: trailingBytes.byteLength,
      sensitive: true,
    });
  }

  return {
    format: 'jpeg',
    kind: 'image',
    entries,
    payloadChunks,
    warnings,
  };
}

export function stripJpeg(buf: Uint8Array, options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const { segments, numComponents } = parseJpegSegments(buf);
  const outParts: Uint8Array[] = [new Uint8Array([0xff, MARKER_SOI])];
  const warnings: string[] = [];

  let detectedOrientation: number | undefined;
  let injectedOrientation = false;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.marker === MARKER_APP1) {
      const classified = classifyApp1(seg.payload, i);
      if (classified.orientation !== undefined && classified.orientation > 1) {
        detectedOrientation = classified.orientation;
      }
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const m = seg.marker;

    if (m === MARKER_APP0) {
      const id = decodeAscii(seg.payload, 0, Math.min(5, seg.payload.byteLength));
      if (id === 'JFIF\0') {
        if (seg.payload.byteLength > 14) {
          // Strip embedded JFIF thumbnail while keeping the clean 14-byte JFIF header
          const cleanPayload = new Uint8Array(14);
          cleanPayload.set(seg.payload.subarray(0, 14));
          cleanPayload[12] = 0;
          cleanPayload[13] = 0;
          const header = new Uint8Array(4);
          header[0] = 0xff;
          header[1] = MARKER_APP0;
          writeU16BE(header, 2, 16);
          outParts.push(header, cleanPayload);
        } else {
          outParts.push(seg.rawHeaderAndPayload);
        }
      }
      // Drop JFXX and non-JFIF APP0
      continue;
    }

    if (m === MARKER_APP1) {
      continue;
    }

    if (m === MARKER_APP2) {
      const head = decodeAscii(seg.payload, 0, Math.min(12, seg.payload.byteLength));
      if (head === 'ICC_PROFILE\0' && options.preserveColorProfile) {
        outParts.push(seg.rawHeaderAndPayload);
      }
      continue;
    }

    if (m === MARKER_APP14) {
      const isAdobe = decodeAscii(seg.payload, 0, Math.min(5, seg.payload.byteLength)) === 'Adobe';
      if (isAdobe && numComponents === 4) {
        outParts.push(seg.rawHeaderAndPayload);
      }
      continue;
    }

    if ((m >= 0xe3 && m <= 0xef) || m === MARKER_COM) {
      continue;
    }

    // Inject minimal Orientation-only APP1 right before the first SOF/DQT if requested
    if (
      options.preserveOrientation &&
      detectedOrientation &&
      detectedOrientation > 1 &&
      !injectedOrientation &&
      (isSofMarker(m) || m === 0xdb)
    ) {
      const exifPayload = buildOrientationOnlyExifPayload(detectedOrientation);
      const header = new Uint8Array(4);
      header[0] = 0xff;
      header[1] = MARKER_APP1;
      writeU16BE(header, 2, exifPayload.byteLength + 2);
      outParts.push(header, exifPayload);
      injectedOrientation = true;
    }

    outParts.push(seg.rawHeaderAndPayload);
    if (seg.scanData) {
      outParts.push(seg.scanData);
    }
  }

  if (options.preserveOrientation && detectedOrientation && detectedOrientation > 1 && !injectedOrientation) {
    warnings.push('Could not inject orientation tag before frame header.');
  }

  outParts.push(new Uint8Array([0xff, MARKER_EOI]));
  return { output: concatBytes(outParts), warnings };
}
