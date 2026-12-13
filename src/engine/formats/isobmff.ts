import {
  concatBytes,
  decodeAscii,
  decodeUtf8,
  readU16BE,
  readU32BE,
  readU64BE,
  writeU16BE,
  writeU32BE,
  writeU64BE,
} from '../bytes';
import { extractXmpEntries, parseTiffMetadata } from '../exifParser';
import type { InspectResult, MediaFormat, MetadataEntry, ScrubOptions } from '../types';

interface IsoBox {
  type: string;
  start: number;
  headerSize: number;
  end: number;
  size: number;
  raw: Uint8Array;
  payload: Uint8Array;
}

const CONTAINER_BOXES = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'edts',
  'dinf',
  'mvex',
  'iprp',
  'ipco',
]);

const VISUAL_SAMPLE_ENTRIES = new Set([
  'avc1',
  'avc3',
  'hvc1',
  'hev1',
  'mp4v',
  'vp08',
  'vp09',
  'av01',
  'encv',
]);

function readVisualCompressorName(stsdBox: IsoBox): Array<{ codec: string; name: string }> {
  const found: Array<{ codec: string; name: string }> = [];
  if (stsdBox.payload.byteLength < 8) return found;
  const entries = parseBoxes(stsdBox.payload, 8, stsdBox.payload.byteLength);
  for (const entry of entries) {
    if (VISUAL_SAMPLE_ENTRIES.has(entry.type) && entry.payload.byteLength >= 74) {
      // compressorname is 32-byte Pascal string at payload offset 42..74
      const strLen = Math.min(31, entry.payload[42]);
      if (strLen > 0) {
        const name = decodeUtf8(entry.payload, 43, 43 + strLen).replace(/\0+$/g, '').trim();
        if (name) found.push({ codec: entry.type, name });
      }
    }
  }
  return found;
}

function scrubStsdBox(stsdBox: IsoBox): Uint8Array {
  if (stsdBox.payload.byteLength < 8) return stsdBox.raw;
  const header8 = stsdBox.payload.subarray(0, 8);
  const entries = parseBoxes(stsdBox.payload, 8, stsdBox.payload.byteLength);
  const scrubbedEntries = entries.map((entry) => {
    if (VISUAL_SAMPLE_ENTRIES.has(entry.type) && entry.payload.byteLength >= 74) {
      const copy = new Uint8Array(entry.payload);
      copy.fill(0, 42, 74); // zero 32-byte compressorname without altering box size
      return makeBox(entry.type, copy);
    }
    return entry.raw;
  });
  return makeBox('stsd', concatBytes([header8, ...scrubbedEntries]));
}

function parseBoxes(buf: Uint8Array, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const rawSize = readU32BE(buf, pos);
    const type = decodeAscii(buf, pos + 4, pos + 8);
    let headerSize = 8;
    let size = rawSize;

    if (rawSize === 1) {
      if (pos + 16 > end) break;
      size = readU64BE(buf, pos + 8);
      headerSize = 16;
    } else if (rawSize === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) {
      break;
    }

    const boxEnd = pos + size;
    boxes.push({
      type,
      start: pos,
      headerSize,
      end: boxEnd,
      size,
      raw: buf.subarray(pos, boxEnd),
      payload: buf.subarray(pos + headerSize, boxEnd),
    });
    pos = boxEnd;
  }
  return boxes;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const total = 8 + payload.byteLength;
  if (total <= 0xffffffff) {
    const out = new Uint8Array(total);
    writeU32BE(out, 0, total);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
    out.set(payload, 8);
    return out;
  }
  const out = new Uint8Array(16 + payload.byteLength);
  writeU32BE(out, 0, 1);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  writeU64BE(out, 8, 16 + payload.byteLength);
  out.set(payload, 16);
  return out;
}

function makeFullBox(type: string, version: number, flags: number, body: Uint8Array): Uint8Array {
  const payload = new Uint8Array(4 + body.byteLength);
  payload[0] = version & 0xff;
  payload[1] = (flags >>> 16) & 0xff;
  payload[2] = (flags >>> 8) & 0xff;
  payload[3] = flags & 0xff;
  payload.set(body, 4);
  return makeBox(type, payload);
}

// ---------- HEIC / AVIF Image Meta Handling ----------

interface IinfItem {
  itemId: number;
  itemType: string;
  itemName: string;
  contentType: string;
  rawBox: Uint8Array;
}

interface IlocExtent {
  extentIndex?: number;
  offset: number;
  length: number;
}

interface IlocItem {
  itemId: number;
  constructionMethod: number;
  dataReferenceIndex: number;
  baseOffset: number;
  extents: IlocExtent[];
}

interface ParsedMeta {
  versionFlags: Uint8Array;
  children: IsoBox[];
  iinfItems: IinfItem[];
  ilocVersion: number;
  ilocFlags: number;
  offsetSize: number;
  lengthSize: number;
  baseOffsetSize: number;
  indexSize: number;
  ilocItems: IlocItem[];
}

function readUIntBE(buf: Uint8Array, pos: number, byteLen: number): number {
  let v = 0;
  for (let i = 0; i < byteLen; i++) {
    v = v * 256 + buf[pos + i];
  }
  return v;
}

function writeUIntBE(buf: Uint8Array, pos: number, byteLen: number, val: number): void {
  let v = val;
  for (let i = byteLen - 1; i >= 0; i--) {
    buf[pos + i] = v & 0xff;
    v = Math.floor(v / 256);
  }
}

function readNullTermUtf8(buf: Uint8Array, start: number): { str: string; next: number } {
  const nul = buf.indexOf(0, start);
  if (nul < 0) return { str: decodeUtf8(buf, start), next: buf.byteLength };
  return { str: decodeUtf8(buf, start, nul), next: nul + 1 };
}

function parseMetaBox(metaPayload: Uint8Array): ParsedMeta {
  const versionFlags = metaPayload.subarray(0, 4);
  const children = parseBoxes(metaPayload, 4, metaPayload.byteLength);
  const iinfItems: IinfItem[] = [];
  const ilocItems: IlocItem[] = [];
  let ilocVersion = 0;
  let ilocFlags = 0;
  let offsetSize = 4;
  let lengthSize = 4;
  let baseOffsetSize = 0;
  let indexSize = 0;

  const iinfBox = children.find((c) => c.type === 'iinf');
  if (iinfBox && iinfBox.payload.byteLength >= 6) {
    const ver = iinfBox.payload[0];
    const countSize = ver === 0 ? 2 : 4;
    const entryCount = ver === 0 ? readU16BE(iinfBox.payload, 4) : readU32BE(iinfBox.payload, 4);
    const infeBoxes = parseBoxes(iinfBox.payload, 4 + countSize, iinfBox.payload.byteLength);
    for (let i = 0; i < Math.min(entryCount, infeBoxes.length); i++) {
      const infe = infeBoxes[i];
      if (infe.type !== 'infe' || infe.payload.byteLength < 8) continue;
      const infeVer = infe.payload[0];
      if (infeVer === 2 || infeVer === 3) {
        const itemId = infeVer === 2 ? readU16BE(infe.payload, 4) : readU32BE(infe.payload, 4);
        const typeOff = infeVer === 2 ? 8 : 10;
        const itemType = decodeAscii(infe.payload, typeOff, typeOff + 4);
        const nameRes = readNullTermUtf8(infe.payload, typeOff + 4);
        const ctRes = nameRes.next < infe.payload.byteLength
          ? readNullTermUtf8(infe.payload, nameRes.next)
          : { str: '', next: nameRes.next };
        iinfItems.push({
          itemId,
          itemType,
          itemName: nameRes.str,
          contentType: ctRes.str,
          rawBox: infe.raw,
        });
      }
    }
  }

  const ilocBox = children.find((c) => c.type === 'iloc');
  if (ilocBox && ilocBox.payload.byteLength >= 8) {
    const p = ilocBox.payload;
    ilocVersion = p[0];
    ilocFlags = (p[1] << 16) | (p[2] << 8) | p[3];
    offsetSize = (p[4] >> 4) & 0x0f;
    lengthSize = p[4] & 0x0f;
    baseOffsetSize = (p[5] >> 4) & 0x0f;
    indexSize = ilocVersion === 1 || ilocVersion === 2 ? (p[5] & 0x0f) : 0;

    let cursor = 6;
    const itemCount = ilocVersion < 2 ? readU16BE(p, cursor) : readU32BE(p, cursor);
    cursor += ilocVersion < 2 ? 2 : 4;

    for (let i = 0; i < itemCount && cursor < p.byteLength; i++) {
      const itemId = ilocVersion < 2 ? readU16BE(p, cursor) : readU32BE(p, cursor);
      cursor += ilocVersion < 2 ? 2 : 4;
      let constructionMethod = 0;
      if (ilocVersion === 1 || ilocVersion === 2) {
        constructionMethod = readU16BE(p, cursor) & 0x0f;
        cursor += 2;
      }
      const dataReferenceIndex = readU16BE(p, cursor);
      cursor += 2;
      const baseOffset = readUIntBE(p, cursor, baseOffsetSize);
      cursor += baseOffsetSize;
      const extentCount = readU16BE(p, cursor);
      cursor += 2;

      const extents: IlocExtent[] = [];
      for (let e = 0; e < extentCount; e++) {
        let extentIndex: number | undefined;
        if ((ilocVersion === 1 || ilocVersion === 2) && indexSize > 0) {
          extentIndex = readUIntBE(p, cursor, indexSize);
          cursor += indexSize;
        }
        const offset = readUIntBE(p, cursor, offsetSize);
        cursor += offsetSize;
        const length = readUIntBE(p, cursor, lengthSize);
        cursor += lengthSize;
        extents.push({ extentIndex, offset, length });
      }
      ilocItems.push({ itemId, constructionMethod, dataReferenceIndex, baseOffset, extents });
    }
  }

  return {
    versionFlags,
    children,
    iinfItems,
    ilocVersion,
    ilocFlags,
    offsetSize,
    lengthSize,
    baseOffsetSize,
    indexSize,
    ilocItems,
  };
}

function isHeifMetadataItem(item: IinfItem): boolean {
  if (item.itemType === 'Exif') return true;
  if (item.itemType === 'mime') {
    const ct = item.contentType.toLowerCase();
    const nm = item.itemName.toLowerCase();
    if (ct.includes('rdf+xml') || ct.includes('xmp') || nm.includes('xmp')) return true;
    return true;
  }
  return false;
}

// ---------- Video Atom Inspection & Scrubbing ----------

const STRIPPED_VIDEO_CHILDREN = new Set(['udta', 'meta', 'free', 'skip', 'wide', 'uuid', 'XMP_']);

function inspectUdtaOrMeta(box: IsoBox, prefix: string, entries: MetadataEntry[]): void {
  if (box.type === 'udta') {
    const children = parseBoxes(box.payload, 0, box.payload.byteLength);
    if (children.length === 0) {
      entries.push({
        id: `${prefix}-udta`,
        group: 'CONTAINER',
        key: 'udta Atom',
        value: `${box.payload.byteLength} bytes`,
        byteSize: box.size,
        sensitive: true,
      });
      return;
    }
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.type === 'meta') {
        inspectUdtaOrMeta(c, `${prefix}-udta`, entries);
      } else if (c.type === 'XMP_') {
        entries.push(...extractXmpEntries(decodeUtf8(c.payload), `${prefix}-XMP`));
      } else {
        const readable = decodeUtf8(c.payload).replace(/[^\x20-\x7e]/g, ' ').trim();
        entries.push({
          id: `${prefix}-udta-${c.type}-${i}`,
          group: 'CONTAINER',
          key: `udta.${c.type}`,
          value: readable.slice(0, 120) || `${c.payload.byteLength} bytes`,
          byteSize: c.size,
          sensitive: true,
        });
      }
    }
    return;
  }

  if (box.type === 'meta') {
    // meta in MP4/QuickTime can be a FullBox (4-byte version/flags) or classic QuickTime meta
    const startOff =
      box.payload.byteLength >= 4 && box.payload[0] === 0 && box.payload[1] === 0 && box.payload[2] === 0 && box.payload[3] === 0
        ? 4
        : 0;
    const children = parseBoxes(box.payload, startOff, box.payload.byteLength);
    const ilst = children.find((c) => c.type === 'ilst');
    const keysBox = children.find((c) => c.type === 'keys');
    const keyNames: string[] = [];

    if (keysBox && keysBox.payload.byteLength >= 8) {
      const keyCount = readU32BE(keysBox.payload, 4);
      let kp = 8;
      for (let k = 0; k < keyCount && kp + 8 <= keysBox.payload.byteLength; k++) {
        const kSize = readU32BE(keysBox.payload, kp);
        if (kSize < 8 || kp + kSize > keysBox.payload.byteLength) break;
        keyNames.push(decodeUtf8(keysBox.payload, kp + 8, kp + kSize));
        kp += kSize;
      }
    }

    if (ilst) {
      const items = parseBoxes(ilst.payload, 0, ilst.payload.byteLength);
      items.forEach((it, idx) => {
        let keyName = it.type;
        if (/^[\x00-\x1f]/.test(it.type) || it.type.charCodeAt(0) === 0) {
          const keyIdx = readU32BE(encodeRaw4(it.type), 0) - 1;
          keyName = keyNames[keyIdx] ?? `key#${keyIdx + 1}`;
        } else if (it.type.charCodeAt(0) === 0xa9) {
          keyName = `©${it.type.slice(1)}`;
        }
        const dataBox = parseBoxes(it.payload, 0, it.payload.byteLength).find((d) => d.type === 'data');
        const val = dataBox && dataBox.payload.byteLength > 8
          ? decodeUtf8(dataBox.payload, 8).trim()
          : `${it.payload.byteLength} bytes`;
        entries.push({
          id: `${prefix}-ilst-${idx}`,
          group: keyName.toLowerCase().includes('location') || keyName.includes('xyz') ? 'GPS' : 'CONTAINER',
          key: keyName,
          value: val.slice(0, 140) || '<present>',
          byteSize: it.size,
          sensitive: true,
        });
      });
      return;
    }

    entries.push({
      id: `${prefix}-meta`,
      group: 'CONTAINER',
      key: 'meta Atom',
      value: `${box.payload.byteLength} bytes`,
      byteSize: box.size,
      sensitive: true,
    });
  }
}

function encodeRaw4(s: string): Uint8Array {
  return new Uint8Array([
    s.charCodeAt(0) & 0xff,
    s.charCodeAt(1) & 0xff,
    s.charCodeAt(2) & 0xff,
    s.charCodeAt(3) & 0xff,
  ]);
}

function readHeaderTimestamps(box: IsoBox): { created: number; modified: number } | null {
  if (box.payload.byteLength < 12) return null;
  const ver = box.payload[0];
  if (ver === 0 && box.payload.byteLength >= 12) {
    return {
      created: readU32BE(box.payload, 4),
      modified: readU32BE(box.payload, 8),
    };
  }
  if (ver === 1 && box.payload.byteLength >= 20) {
    return {
      created: readU64BE(box.payload, 4),
      modified: readU64BE(box.payload, 12),
    };
  }
  return null;
}

function zeroHeaderTimestamps(box: IsoBox): Uint8Array {
  const payload = new Uint8Array(box.payload);
  const ver = payload[0];
  if (ver === 0 && payload.byteLength >= 12) {
    writeU32BE(payload, 4, 0);
    writeU32BE(payload, 8, 0);
  } else if (ver === 1 && payload.byteLength >= 20) {
    writeU64BE(payload, 4, 0);
    writeU64BE(payload, 12, 0);
  }
  return makeBox(box.type, payload);
}

function getHandlerType(hdlr: IsoBox): string {
  if (hdlr.payload.byteLength < 12) return '';
  return decodeAscii(hdlr.payload, 8, 12);
}

function getHandlerName(hdlr: IsoBox): string {
  if (hdlr.payload.byteLength <= 24) return '';
  return decodeUtf8(hdlr.payload, 24).replace(/\0+$/g, '').trim();
}

function scrubHandlerName(hdlr: IsoBox): Uint8Array {
  if (hdlr.payload.byteLength <= 24) return hdlr.raw;
  const base = new Uint8Array(25);
  base.set(hdlr.payload.subarray(0, 24), 0);
  base[24] = 0; // empty null-terminated handler name
  return makeBox('hdlr', base);
}

export function inspectIsobmff(buf: Uint8Array, format: MediaFormat): InspectResult {
  const topBoxes = parseBoxes(buf, 0, buf.byteLength);
  const entries: MetadataEntry[] = [];
  const payloadChunks: Uint8Array[] = [];
  const isImage = format === 'heic' || format === 'avif';

  if (isImage) {
    const metaBox = topBoxes.find((b) => b.type === 'meta');
    if (metaBox) {
      const parsed = parseMetaBox(metaBox.payload);
      const metaItemIds = new Set<number>();
      for (const item of parsed.iinfItems) {
        if (isHeifMetadataItem(item)) {
          metaItemIds.add(item.itemId);
          const iloc = parsed.ilocItems.find((l) => l.itemId === item.itemId);
          const itemChunks: Uint8Array[] = [];
          if (iloc && iloc.constructionMethod === 0) {
            for (const ext of iloc.extents) {
              const abs = iloc.baseOffset + ext.offset;
              if (abs + ext.length <= buf.byteLength) {
                itemChunks.push(buf.subarray(abs, abs + ext.length));
              }
            }
          }
          const rawItem = concatBytes(itemChunks);
          if (item.itemType === 'Exif' && rawItem.byteLength > 4) {
            // HEIF Exif item starts with 4-byte offset to TIFF header
            const tiffOffset = readU32BE(rawItem, 0);
            const tiffStart = 4 + tiffOffset;
            if (tiffStart < rawItem.byteLength) {
              const tiffMeta = parseTiffMetadata(rawItem.subarray(tiffStart), `HEIF-EXIF-${item.itemId}`);
              if (tiffMeta.entries.length > 0) {
                entries.push(...tiffMeta.entries);
                continue;
              }
            }
            entries.push({
              id: `HEIF-EXIF-${item.itemId}`,
              group: 'EXIF',
              key: 'HEIF/AVIF Exif Item',
              value: `${rawItem.byteLength} bytes`,
              byteSize: rawItem.byteLength,
              sensitive: true,
            });
          } else if (item.itemType === 'mime') {
            entries.push(...extractXmpEntries(decodeUtf8(rawItem), `HEIF-XMP-${item.itemId}`));
          }
        }
      }

      // Check ICC colr boxes in iprp/ipco
      const iprp = parsed.children.find((c) => c.type === 'iprp');
      if (iprp) {
        const ipco = parseBoxes(iprp.payload, 0, iprp.payload.byteLength).find((c) => c.type === 'ipco');
        if (ipco) {
          const props = parseBoxes(ipco.payload, 0, ipco.payload.byteLength);
          props.forEach((p, idx) => {
            if (p.type === 'colr' && p.payload.byteLength >= 4) {
              const ctype = decodeAscii(p.payload, 0, 4);
              if (ctype === 'prof' || ctype === 'rICC') {
                entries.push({
                  id: `HEIF-ICC-${idx}`,
                  group: 'ICC',
                  key: `ICC Color Profile (${ctype})`,
                  value: `${p.payload.byteLength} bytes`,
                  byteSize: p.size,
                  sensitive: false,
                });
              }
            }
          });
        }
      }

      // Payload = non-metadata item extents in mdat
      for (const iloc of parsed.ilocItems) {
        if (!metaItemIds.has(iloc.itemId) && iloc.constructionMethod === 0) {
          for (const ext of iloc.extents) {
            const abs = iloc.baseOffset + ext.offset;
            if (abs + ext.length <= buf.byteLength) {
              payloadChunks.push(buf.subarray(abs, abs + ext.length));
            }
          }
        }
      }
    }

    if (payloadChunks.length === 0) {
      for (const b of topBoxes) {
        if (b.type === 'mdat') payloadChunks.push(b.payload);
      }
    }
  } else {
    // Video MP4/MOV/M4V
    for (let i = 0; i < topBoxes.length; i++) {
      const b = topBoxes[i];
      if (b.type === 'mdat') {
        payloadChunks.push(b.payload);
        continue;
      }
      if (b.type === 'udta' || b.type === 'meta') {
        inspectUdtaOrMeta(b, `TOP-${i}`, entries);
        continue;
      }
      if (b.type === 'XMP_') {
        entries.push(...extractXmpEntries(decodeUtf8(b.payload), `TOP-XMP-${i}`));
        continue;
      }
      if (b.type === 'uuid') {
        entries.push({
          id: `TOP-uuid-${i}`,
          group: 'CONTAINER',
          key: 'Top-Level UUID Metadata Box',
          value: `${b.payload.byteLength} bytes`,
          byteSize: b.size,
          sensitive: true,
        });
        continue;
      }
      if (b.type === 'moov') {
        const moovKids = parseBoxes(b.payload, 0, b.payload.byteLength);
        moovKids.forEach((mk, mkIdx) => {
          if (mk.type === 'udta' || mk.type === 'meta') {
            inspectUdtaOrMeta(mk, `MOOV-${mkIdx}`, entries);
          } else if (mk.type === 'mvhd') {
            const ts = readHeaderTimestamps(mk);
            if (ts && (ts.created !== 0 || ts.modified !== 0)) {
              entries.push({
                id: 'MOOV-mvhd-ts',
                group: 'TIME',
                key: 'mvhd Creation/Mod Timestamp',
                value: `${ts.created} / ${ts.modified}`,
                byteSize: 8,
                sensitive: true,
              });
            }
          } else if (mk.type === 'trak') {
            const trakKids = parseBoxes(mk.payload, 0, mk.payload.byteLength);
            let isMetaTrack = false;
            for (let tkIdx = 0; tkIdx < trakKids.length; tkIdx++) {
              const tk = trakKids[tkIdx];
              if (tk.type === 'udta' || tk.type === 'meta') {
                inspectUdtaOrMeta(tk, `TRAK${mkIdx}-${tkIdx}`, entries);
              } else if (tk.type === 'tkhd') {
                const ts = readHeaderTimestamps(tk);
                if (ts && (ts.created !== 0 || ts.modified !== 0)) {
                  entries.push({
                    id: `TRAK${mkIdx}-tkhd-ts`,
                    group: 'TIME',
                    key: `Track ${mkIdx + 1} tkhd Timestamp`,
                    value: `${ts.created} / ${ts.modified}`,
                    byteSize: 8,
                    sensitive: true,
                  });
                }
              } else if (tk.type === 'mdia') {
                const mdiaKids = parseBoxes(tk.payload, 0, tk.payload.byteLength);
                for (const md of mdiaKids) {
                  if (md.type === 'mdhd') {
                    const ts = readHeaderTimestamps(md);
                    if (ts && (ts.created !== 0 || ts.modified !== 0)) {
                      entries.push({
                        id: `TRAK${mkIdx}-mdhd-ts`,
                        group: 'TIME',
                        key: `Track ${mkIdx + 1} mdhd Timestamp`,
                        value: `${ts.created} / ${ts.modified}`,
                        byteSize: 8,
                        sensitive: true,
                      });
                    }
                  } else if (md.type === 'hdlr') {
                    const ht = getHandlerType(md);
                    if (ht === 'meta' || ht === 'tmcd') {
                      isMetaTrack = true;
                    }
                    const hn = getHandlerName(md);
                    if (hn) {
                      entries.push({
                        id: `TRAK${mkIdx}-hdlr-name`,
                        group: 'DEVICE',
                        key: `Track ${mkIdx + 1} Handler Name (${ht || '?'})`,
                        value: hn,
                        byteSize: hn.length,
                        sensitive: true,
                      });
                    }
                  } else if (md.type === 'minf') {
                    const minfKids = parseBoxes(md.payload, 0, md.payload.byteLength);
                    const stbl = minfKids.find((x) => x.type === 'stbl');
                    if (stbl) {
                      const stsd = parseBoxes(stbl.payload, 0, stbl.payload.byteLength).find((x) => x.type === 'stsd');
                      if (stsd) {
                        const comps = readVisualCompressorName(stsd);
                        comps.forEach((comp, cIdx) => {
                          entries.push({
                            id: `TRAK${mkIdx}-stsd-comp-${cIdx}`,
                            group: 'DEVICE',
                            key: `Track ${mkIdx + 1} Compressor (${comp.codec})`,
                            value: comp.name,
                            byteSize: 32,
                            sensitive: true,
                          });
                        });
                      }
                    }
                  }
                }
              }
            }
            if (isMetaTrack) {
              entries.push({
                id: `TRAK${mkIdx}-metatrack`,
                group: 'GPS',
                key: `Hidden Metadata/Timecode Track #${mkIdx + 1}`,
                value: `${mk.size} bytes`,
                byteSize: mk.size,
                sensitive: true,
              });
            }
          }
        });
      }
    }
  }

  return {
    format,
    kind: isImage ? 'image' : 'video',
    entries,
    payloadChunks,
    warnings: [],
  };
}

function stripHeifMetaAndMdat(buf: Uint8Array, options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const topBoxes = parseBoxes(buf, 0, buf.byteLength);
  const metaBox = topBoxes.find((b) => b.type === 'meta');
  if (!metaBox) {
    // Fallback: remove top-level udta/free/skip
    const kept = topBoxes
      .filter((b) => !STRIPPED_VIDEO_CHILDREN.has(b.type))
      .map((b) => b.raw);
    return { output: concatBytes(kept), warnings: [] };
  }

  const parsed = parseMetaBox(metaBox.payload);
  const removedItemIds = new Set<number>();
  for (const item of parsed.iinfItems) {
    if (isHeifMetadataItem(item)) {
      removedItemIds.add(item.itemId);
    }
  }

  // Build new mdat containing ONLY non-metadata iloc extents (if iloc uses file offsets)
  const keptExtentsData: Uint8Array[] = [];
  const extentNewOffsets = new Map<string, number>();

  const hasFileOffsets = parsed.ilocItems.some((it) => it.constructionMethod === 0 && it.extents.length > 0);
  let mdatDataOffsetFromFileStart = 0;

  // Compute new meta box children first EXCEPT iloc (which depends on mdat start offset!)
  const newMetaKidsNoIloc: Uint8Array[] = [];
  let newPitmId: number | undefined;
  const pitmBox = parsed.children.find((c) => c.type === 'pitm');
  if (pitmBox && pitmBox.payload.byteLength >= 6) {
    newPitmId = pitmBox.payload[0] === 0 ? readU16BE(pitmBox.payload, 4) : readU32BE(pitmBox.payload, 4);
  }

  for (const child of parsed.children) {
    if (child.type === 'iloc') continue;

    if (child.type === 'iinf') {
      const ver = child.payload[0];
      const keptInfes = parsed.iinfItems
        .filter((it) => !removedItemIds.has(it.itemId))
        .map((it) => it.rawBox);
      const countBuf = new Uint8Array(ver === 0 ? 2 : 4);
      if (ver === 0) writeU16BE(countBuf, 0, keptInfes.length);
      else writeU32BE(countBuf, 0, keptInfes.length);
      newMetaKidsNoIloc.push(
        makeFullBox('iinf', ver, (child.payload[1] << 16) | (child.payload[2] << 8) | child.payload[3], concatBytes([countBuf, ...keptInfes]))
      );
      continue;
    }

    if (child.type === 'iref') {
      const ver = child.payload[0];
      const idSize = ver === 0 ? 2 : 4;
      const refs = parseBoxes(child.payload, 4, child.payload.byteLength);
      const keptRefs: Uint8Array[] = [];
      for (const r of refs) {
        if (r.payload.byteLength < idSize * 2) continue;
        const fromId = readUIntBE(r.payload, 0, idSize);
        if (removedItemIds.has(fromId)) continue;
        const refCount = readU16BE(r.payload, idSize);
        const keptToIds: number[] = [];
        for (let k = 0; k < refCount; k++) {
          const off = idSize + 2 + k * idSize;
          if (off + idSize > r.payload.byteLength) break;
          const toId = readUIntBE(r.payload, off, idSize);
          if (!removedItemIds.has(toId)) keptToIds.push(toId);
        }
        if (keptToIds.length > 0) {
          const refBody = new Uint8Array(idSize + 2 + keptToIds.length * idSize);
          writeUIntBE(refBody, 0, idSize, fromId);
          writeU16BE(refBody, idSize, keptToIds.length);
          keptToIds.forEach((id, k) => writeUIntBE(refBody, idSize + 2 + k * idSize, idSize, id));
          keptRefs.push(makeBox(r.type, refBody));
        }
      }
      if (keptRefs.length > 0) {
        newMetaKidsNoIloc.push(makeFullBox('iref', ver, 0, concatBytes(keptRefs)));
      }
      continue;
    }

    if (child.type === 'iprp' && !options.preserveColorProfile) {
      const iprpKids = parseBoxes(child.payload, 0, child.payload.byteLength);
      const ipcoBox = iprpKids.find((k) => k.type === 'ipco');
      if (ipcoBox) {
        const props = parseBoxes(ipcoBox.payload, 0, ipcoBox.payload.byteLength);
        const indexMap = new Map<number, number>(); // old 1-based -> new 1-based
        const keptProps: Uint8Array[] = [];
        props.forEach((p, idx) => {
          const old1 = idx + 1;
          if (p.type === 'colr' && p.payload.byteLength >= 4) {
            const ct = decodeAscii(p.payload, 0, 4);
            if (ct === 'prof' || ct === 'rICC') {
              return;
            }
          }
          keptProps.push(p.raw);
          indexMap.set(old1, keptProps.length);
        });

        const rebuiltIprp: Uint8Array[] = [makeBox('ipco', concatBytes(keptProps))];
        for (const k of iprpKids) {
          if (k.type === 'ipco') continue;
          if (k.type === 'ipma') {
            const ver = k.payload[0];
            const flags = (k.payload[1] << 16) | (k.payload[2] << 8) | k.payload[3];
            const idLen = ver < 1 ? 2 : 4;
            const assocLen = (flags & 1) ? 2 : 1;
            const entryCount = readU32BE(k.payload, 4);
            let pos = 8;
            const newEntries: Uint8Array[] = [];
            for (let e = 0; e < entryCount && pos + idLen + 1 <= k.payload.byteLength; e++) {
              const itemId = readUIntBE(k.payload, pos, idLen);
              pos += idLen;
              const assocCount = k.payload[pos++];
              const keptAssocs: Array<{ essential: number; propIdx: number }> = [];
              for (let a = 0; a < assocCount && pos + assocLen <= k.payload.byteLength; a++) {
                const rawAssoc = assocLen === 1 ? k.payload[pos] : readU16BE(k.payload, pos);
                pos += assocLen;
                const mask = assocLen === 1 ? 0x7f : 0x7fff;
                const essential = assocLen === 1 ? (rawAssoc >> 7) & 1 : (rawAssoc >> 15) & 1;
                const oldIdx = rawAssoc & mask;
                const mapped = oldIdx === 0 ? 0 : indexMap.get(oldIdx);
                if (mapped !== undefined) {
                  keptAssocs.push({ essential, propIdx: mapped });
                }
              }
              if (!removedItemIds.has(itemId)) {
                const entryBuf = new Uint8Array(idLen + 1 + keptAssocs.length * assocLen);
                writeUIntBE(entryBuf, 0, idLen, itemId);
                entryBuf[idLen] = keptAssocs.length;
                keptAssocs.forEach((as, idx) => {
                  const v = (as.essential << (assocLen === 1 ? 7 : 15)) | as.propIdx;
                  if (assocLen === 1) entryBuf[idLen + 1 + idx] = v;
                  else writeU16BE(entryBuf, idLen + 1 + idx * 2, v);
                });
                newEntries.push(entryBuf);
              }
            }
            const countBuf = new Uint8Array(4);
            writeU32BE(countBuf, 0, newEntries.length);
            rebuiltIprp.push(makeFullBox('ipma', ver, flags, concatBytes([countBuf, ...newEntries])));
          } else {
            rebuiltIprp.push(k.raw);
          }
        }
        newMetaKidsNoIloc.push(makeBox('iprp', concatBytes(rebuiltIprp)));
        continue;
      }
    }

    newMetaKidsNoIloc.push(child.raw);
  }

  // Keep only non-removed iloc items
  const keptIlocItems = parsed.ilocItems.filter((it) => !removedItemIds.has(it.itemId));
  let mdatOffsetInExtent = 0;
  for (const iloc of keptIlocItems) {
    if (iloc.constructionMethod === 0) {
      for (let eIdx = 0; eIdx < iloc.extents.length; eIdx++) {
        const ext = iloc.extents[eIdx];
        const abs = iloc.baseOffset + ext.offset;
        if (abs + ext.length <= buf.byteLength) {
          keptExtentsData.push(buf.subarray(abs, abs + ext.length));
          extentNewOffsets.set(`${iloc.itemId}:${eIdx}`, mdatOffsetInExtent);
          mdatOffsetInExtent += ext.length;
        }
      }
    }
  }

  // Compute exact size of iloc box so we know exact mdat offset!
  const buildIlocBox = (mdatPayloadStart: number): Uint8Array => {
    const v = parsed.ilocVersion;
    const oSize = 4; // use 4-byte offsets & lengths cleanly (or 8 if >4GB)
    const lSize = 4;
    const bSize = 0;
    const idxSize = parsed.indexSize;
    const idSize = v < 2 ? 2 : 4;

    let bodySize = 2 + idSize; // sizes bytes + item_count
    for (const it of keptIlocItems) {
      bodySize += idSize + (v === 1 || v === 2 ? 2 : 0) + 2 + bSize + 2;
      bodySize += it.extents.length * ((v === 1 || v === 2 ? idxSize : 0) + oSize + lSize);
    }
    const body = new Uint8Array(bodySize);
    body[0] = (oSize << 4) | lSize;
    body[1] = (bSize << 4) | (v === 1 || v === 2 ? idxSize : 0);
    let c = 2;
    writeUIntBE(body, c, idSize, keptIlocItems.length);
    c += idSize;

    for (const it of keptIlocItems) {
      writeUIntBE(body, c, idSize, it.itemId);
      c += idSize;
      if (v === 1 || v === 2) {
        writeU16BE(body, c, it.constructionMethod & 0x0f);
        c += 2;
      }
      writeU16BE(body, c, it.dataReferenceIndex);
      c += 2;
      writeU16BE(body, c, it.extents.length);
      c += 2;
      for (let eIdx = 0; eIdx < it.extents.length; eIdx++) {
        const ext = it.extents[eIdx];
        if ((v === 1 || v === 2) && idxSize > 0) {
          writeUIntBE(body, c, idxSize, ext.extentIndex ?? 0);
          c += idxSize;
        }
        const rel = extentNewOffsets.get(`${it.itemId}:${eIdx}`);
        const newOff = it.constructionMethod === 0 && rel !== undefined ? mdatPayloadStart + rel : ext.offset;
        writeUIntBE(body, c, oSize, newOff);
        c += oSize;
        writeUIntBE(body, c, lSize, ext.length);
        c += lSize;
      }
    }
    return makeFullBox('iloc', v, parsed.ilocFlags, body);
  };

  // Two-pass size calculation for exact iloc offset
  const dummyIloc = buildIlocBox(0);
  const newMetaBox = makeBox(
    'meta',
    concatBytes([parsed.versionFlags, ...newMetaKidsNoIloc, dummyIloc])
  );

  // Assemble top-level boxes before/after mdat
  const ftypBox = topBoxes.find((b) => b.type === 'ftyp');
  const otherBoxes = topBoxes.filter(
    (b) => b.type !== 'ftyp' && b.type !== 'meta' && b.type !== 'mdat' && !STRIPPED_VIDEO_CHILDREN.has(b.type)
  );
  const prefixSize =
    (ftypBox ? ftypBox.raw.byteLength : 0) +
    newMetaBox.byteLength +
    otherBoxes.reduce((acc, b) => acc + b.raw.byteLength, 0);

  if (hasFileOffsets) {
    const newMdatPayload = concatBytes(keptExtentsData);
    const mdatHeaderSize = 8 + newMdatPayload.byteLength > 0xffffffff ? 16 : 8;
    mdatDataOffsetFromFileStart = prefixSize + mdatHeaderSize;
    const realIloc = buildIlocBox(mdatDataOffsetFromFileStart);
    const realMetaBox = makeBox(
      'meta',
      concatBytes([parsed.versionFlags, ...newMetaKidsNoIloc, realIloc])
    );
    const newMdatBox = makeBox('mdat', newMdatPayload);
    const outParts: Uint8Array[] = [];
    if (ftypBox) outParts.push(ftypBox.raw);
    outParts.push(realMetaBox);
    for (const ob of otherBoxes) outParts.push(ob.raw);
    if (newMdatPayload.byteLength > 0) outParts.push(newMdatBox);
    if (newPitmId !== undefined && removedItemIds.has(newPitmId)) {
      return { output: concatBytes(outParts), warnings: ['Primary item was flagged as metadata.'] };
    }
    return { output: concatBytes(outParts), warnings: [] };
  }

  // Fallback if idat construction method used
  const origMdats = topBoxes.filter((b) => b.type === 'mdat').map((b) => b.raw);
  const outParts: Uint8Array[] = [];
  if (ftypBox) outParts.push(ftypBox.raw);
  outParts.push(newMetaBox);
  for (const ob of otherBoxes) outParts.push(ob.raw);
  outParts.push(...origMdats);
  return { output: concatBytes(outParts), warnings: [] };
}

function adjustChunkOffsetsInStbl(
  stblBox: IsoBox,
  shiftOffset: (oldOffset: number) => number
): Uint8Array {
  const kids = parseBoxes(stblBox.payload, 0, stblBox.payload.byteLength);
  const outKids = kids.map((k) => {
    if (k.type === 'stsd') {
      return scrubStsdBox(k);
    }
    if (k.type === 'stco' && k.payload.byteLength >= 8) {
      const count = readU32BE(k.payload, 4);
      const copy = new Uint8Array(k.payload);
      for (let i = 0; i < count && 8 + i * 4 + 4 <= copy.byteLength; i++) {
        const oldOff = readU32BE(copy, 8 + i * 4);
        writeU32BE(copy, 8 + i * 4, shiftOffset(oldOff));
      }
      return makeBox('stco', copy);
    }
    if (k.type === 'co64' && k.payload.byteLength >= 8) {
      const count = readU32BE(k.payload, 4);
      const copy = new Uint8Array(k.payload);
      for (let i = 0; i < count && 8 + i * 8 + 8 <= copy.byteLength; i++) {
        const oldOff = readU64BE(copy, 8 + i * 8);
        writeU64BE(copy, 8 + i * 8, shiftOffset(oldOff));
      }
      return makeBox('co64', copy);
    }
    return k.raw;
  });
  return makeBox('stbl', concatBytes(outKids));
}

function getTrackId(trakBox: IsoBox): number | null {
  const kids = parseBoxes(trakBox.payload, 0, trakBox.payload.byteLength);
  const tkhd = kids.find((k) => k.type === 'tkhd');
  if (!tkhd || tkhd.payload.byteLength < 16) return null;
  const ver = tkhd.payload[0];
  return ver === 1 && tkhd.payload.byteLength >= 24
    ? readU32BE(tkhd.payload, 20)
    : readU32BE(tkhd.payload, 12);
}

function scrubTrefBox(trefBox: IsoBox, droppedTrackIds: Set<number>): Uint8Array | null {
  if (droppedTrackIds.size === 0) return trefBox.raw;
  const refs = parseBoxes(trefBox.payload, 0, trefBox.payload.byteLength);
  const keptRefs: Uint8Array[] = [];
  for (const r of refs) {
    const ids: number[] = [];
    for (let i = 0; i + 4 <= r.payload.byteLength; i += 4) {
      const id = readU32BE(r.payload, i);
      if (!droppedTrackIds.has(id)) ids.push(id);
    }
    if (ids.length > 0) {
      const p = new Uint8Array(ids.length * 4);
      ids.forEach((id, idx) => writeU32BE(p, idx * 4, id));
      keptRefs.push(makeBox(r.type, p));
    }
  }
  return keptRefs.length > 0 ? makeBox('tref', concatBytes(keptRefs)) : null;
}

function rebuildVideoContainer(
  box: IsoBox,
  shiftOffset: (oldOffset: number) => number,
  droppedTrackIds: Set<number>
): Uint8Array | null {
  if (STRIPPED_VIDEO_CHILDREN.has(box.type)) return null;

  if (box.type === 'mvhd' || box.type === 'tkhd' || box.type === 'mdhd') {
    return zeroHeaderTimestamps(box);
  }
  if (box.type === 'hdlr') {
    return scrubHandlerName(box);
  }
  if (box.type === 'stbl') {
    return adjustChunkOffsetsInStbl(box, shiftOffset);
  }
  if (box.type === 'tref') {
    return scrubTrefBox(box, droppedTrackIds);
  }

  if (box.type === 'trak') {
    // Check if hidden metadata/timecode track
    const kids = parseBoxes(box.payload, 0, box.payload.byteLength);
    const mdia = kids.find((k) => k.type === 'mdia');
    if (mdia) {
      const mdiaKids = parseBoxes(mdia.payload, 0, mdia.payload.byteLength);
      const hdlr = mdiaKids.find((k) => k.type === 'hdlr');
      if (hdlr) {
        const ht = getHandlerType(hdlr);
        if (ht === 'meta' || ht === 'tmcd') {
          const tid = getTrackId(box);
          if (tid !== null) droppedTrackIds.add(tid);
          return null;
        }
      }
    }
  }

  if (CONTAINER_BOXES.has(box.type)) {
    const kids = parseBoxes(box.payload, 0, box.payload.byteLength);
    const rebuiltKids: Uint8Array[] = [];
    for (const k of kids) {
      const res = rebuildVideoContainer(k, shiftOffset, droppedTrackIds);
      if (res) rebuiltKids.push(res);
    }
    return makeBox(box.type, concatBytes(rebuiltKids));
  }

  return box.raw;
}

function stripVideoIsobmff(buf: Uint8Array): { output: Uint8Array; warnings: string[] } {
  const topBoxes = parseBoxes(buf, 0, buf.byteLength);
  const keptTop = topBoxes.filter((b) => !STRIPPED_VIDEO_CHILDREN.has(b.type));

  // Pre-scan dropped meta/tmcd track IDs so any tref references can be pruned
  const droppedTrackIds = new Set<number>();
  const moovBox = keptTop.find((b) => b.type === 'moov');
  if (moovBox) {
    for (const k of parseBoxes(moovBox.payload, 0, moovBox.payload.byteLength)) {
      if (k.type === 'trak') {
        const mdia = parseBoxes(k.payload, 0, k.payload.byteLength).find((x) => x.type === 'mdia');
        const hdlr = mdia ? parseBoxes(mdia.payload, 0, mdia.payload.byteLength).find((x) => x.type === 'hdlr') : undefined;
        if (hdlr) {
          const ht = getHandlerType(hdlr);
          if (ht === 'meta' || ht === 'tmcd') {
            const tid = getTrackId(k);
            if (tid !== null) droppedTrackIds.add(tid);
          }
        }
      }
    }
  }

  // Two-pass layout: pass 1 uses identity offset shift to measure exact rebuilt box sizes (moov size)
  // Pass 2 computes exact new start offsets of every top-level box (including mdat) and rewrites stco/co64!
  const identityShift = (o: number) => o;
  const pass1Sizes = keptTop.map((b) => {
    if (b.type === 'moov') {
      return rebuildVideoContainer(b, identityShift, droppedTrackIds)!.byteLength;
    }
    return b.raw.byteLength;
  });

  // Map old file range [start, end) -> delta (newStart - oldStart)
  const rangeDeltas: Array<{ oldStart: number; oldEnd: number; delta: number }> = [];
  let newCursor = 0;
  for (let i = 0; i < keptTop.length; i++) {
    const b = keptTop[i];
    rangeDeltas.push({
      oldStart: b.start,
      oldEnd: b.end,
      delta: newCursor - b.start,
    });
    newCursor += pass1Sizes[i];
  }

  const shiftOffset = (oldOffset: number): number => {
    for (const rd of rangeDeltas) {
      if (oldOffset >= rd.oldStart && oldOffset < rd.oldEnd) {
        return oldOffset + rd.delta;
      }
    }
    return oldOffset;
  };

  const outParts = keptTop.map((b) => {
    if (b.type === 'moov') {
      return rebuildVideoContainer(b, shiftOffset, droppedTrackIds)!;
    }
    return b.raw;
  });

  return { output: concatBytes(outParts), warnings: [] };
}

export function stripIsobmff(
  buf: Uint8Array,
  format: MediaFormat,
  options: ScrubOptions
): { output: Uint8Array; warnings: string[] } {
  if (format === 'heic' || format === 'avif') {
    return stripHeifMetaAndMdat(buf, options);
  }
  return stripVideoIsobmff(buf);
}
