import { concatBytes, decodeUtf8, readU64BE } from '../bytes';
import type { InspectResult, MediaFormat, MetadataEntry, ScrubOptions } from '../types';

// EBML Element IDs (big-endian raw ID bytes)
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CHAPTERS = 0x1043a770;
const ID_CLUSTER = 0x1f43b675;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TRACK_POS = 0xb7;
const ID_CUE_CLUSTER_POS = 0xf1;
const ID_ATTACHMENTS = 0x1941a469;
const ID_TAGS = 0x1254c367;
const ID_VOID = 0xec;

// Info child metadata IDs to strip
const INFO_STRIP_IDS: Record<number, { key: string; group: 'CONTAINER' | 'TIME' | 'DEVICE' }> = {
  0x73a4: { key: 'SegmentUID', group: 'CONTAINER' },
  0x7384: { key: 'SegmentFilename', group: 'CONTAINER' },
  0x3cb923: { key: 'PrevUID', group: 'CONTAINER' },
  0x3eb923: { key: 'NextUID', group: 'CONTAINER' },
  0x4444: { key: 'SegmentFamily', group: 'CONTAINER' },
  0x4461: { key: 'DateUTC', group: 'TIME' },
  0x7ba9: { key: 'Title', group: 'CONTAINER' },
  0x4d80: { key: 'MuxingApp', group: 'DEVICE' },
  0x5741: { key: 'WritingApp', group: 'DEVICE' },
};

interface EbmlElem {
  id: number;
  idBytes: Uint8Array;
  headerSize: number;
  size: number;
  unknownSize: boolean;
  start: number;
  dataStart: number;
  end: number;
  raw: Uint8Array;
  data: Uint8Array;
}

function readVintId(buf: Uint8Array, pos: number): { id: number; len: number } {
  const first = buf[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || pos + len > buf.byteLength) {
    throw new Error(`Invalid EBML element ID at offset ${pos}.`);
  }
  let id = 0;
  for (let i = 0; i < len; i++) {
    id = id * 256 + buf[pos + i];
  }
  return { id, len };
}

function readVintSize(buf: Uint8Array, pos: number): { size: number; len: number; unknown: boolean } {
  const first = buf[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || pos + len > buf.byteLength) {
    throw new Error(`Invalid EBML size VINT at offset ${pos}.`);
  }

  let val = first & ~mask;
  let allOnes = val === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i];
    val = val * 256 + b;
    if (b !== 0xff) allOnes = false;
  }

  return { size: val, len, unknown: allOnes };
}

function encodeVintSize(size: number): Uint8Array {
  for (let len = 1; len <= 8; len++) {
    const maxVal = Math.pow(2, 7 * len) - 2;
    if (size <= maxVal) {
      const out = new Uint8Array(len);
      let rem = size;
      for (let i = len - 1; i >= 0; i--) {
        out[i] = rem & 0xff;
        rem = Math.floor(rem / 256);
      }
      out[0] |= 1 << (8 - len);
      return out;
    }
  }
  throw new Error('EBML element too large.');
}

function encodeUintCompact(val: number): Uint8Array {
  if (val === 0) return new Uint8Array([0]);
  const bytes: number[] = [];
  let v = val;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(bytes);
}

function makeEbmlElement(idBytes: Uint8Array, data: Uint8Array): Uint8Array {
  const sizeBytes = encodeVintSize(data.byteLength);
  return concatBytes([idBytes, sizeBytes, data]);
}

function parseEbmlChildren(buf: Uint8Array, start: number, end: number): EbmlElem[] {
  const elems: EbmlElem[] = [];
  let pos = start;
  while (pos < end) {
    const { id, len: idLen } = readVintId(buf, pos);
    const { size, len: sizeLen, unknown } = readVintSize(buf, pos + idLen);
    const headerSize = idLen + sizeLen;
    const dataStart = pos + headerSize;
    const elemEnd = unknown ? end : Math.min(end, dataStart + size);
    elems.push({
      id,
      idBytes: buf.subarray(pos, pos + idLen),
      headerSize,
      size: elemEnd - dataStart,
      unknownSize: unknown,
      start: pos,
      dataStart,
      end: elemEnd,
      raw: buf.subarray(pos, elemEnd),
      data: buf.subarray(dataStart, elemEnd),
    });
    pos = elemEnd;
  }
  return elems;
}

function readEbmlUint(buf: Uint8Array): number {
  let v = 0;
  for (let i = 0; i < buf.byteLength; i++) {
    v = v * 256 + buf[i];
  }
  return v;
}

function extractSimpleTags(tagsData: Uint8Array, entries: MetadataEntry[]): void {
  const tagNodes = parseEbmlChildren(tagsData, 0, tagsData.byteLength);
  tagNodes.forEach((tag, tIdx) => {
    if (tag.id !== 0x7373) return; // Tag
    const sub = parseEbmlChildren(tag.data, 0, tag.data.byteLength);
    for (let i = 0; i < sub.length; i++) {
      if (sub[i].id === 0x67c8) {
        // SimpleTag
        const fields = parseEbmlChildren(sub[i].data, 0, sub[i].data.byteLength);
        const nameEl = fields.find((f) => f.id === 0x45a3);
        const valEl = fields.find((f) => f.id === 0x4487);
        const name = nameEl ? decodeUtf8(nameEl.data).trim() : `Tag#${tIdx}`;
        const val = valEl ? decodeUtf8(valEl.data).trim() : '<binary>';
        entries.push({
          id: `EBML-TAG-${tIdx}-${i}`,
          group: 'CONTAINER',
          key: `Tag: ${name}`,
          value: val.slice(0, 140),
          byteSize: sub[i].raw.byteLength,
          sensitive: true,
        });
      }
    }
  });
}

function rebuildCues(
  cuesElem: EbmlElem,
  clusterDeltaMap: Array<{ oldRelOffset: number; delta: number }>
): Uint8Array {
  const cuePoints = parseEbmlChildren(cuesElem.data, 0, cuesElem.data.byteLength);
  const shiftRel = (oldRel: number): number => {
    for (const entry of clusterDeltaMap) {
      if (entry.oldRelOffset === oldRel) return oldRel + entry.delta;
    }
    // Nearest prior cluster delta fallback
    for (let i = clusterDeltaMap.length - 1; i >= 0; i--) {
      if (oldRel >= clusterDeltaMap[i].oldRelOffset) {
        return oldRel + clusterDeltaMap[i].delta;
      }
    }
    return oldRel;
  };

  const rebuiltPoints: Uint8Array[] = [];
  for (const cp of cuePoints) {
    if (cp.id !== ID_CUE_POINT) {
      rebuiltPoints.push(cp.raw);
      continue;
    }
    const cpChildren = parseEbmlChildren(cp.data, 0, cp.data.byteLength);
    const rebuiltCpChildren = cpChildren.map((child) => {
      if (child.id !== ID_CUE_TRACK_POS) return child.raw;
      const posChildren = parseEbmlChildren(child.data, 0, child.data.byteLength);
      const rebuiltPosChildren = posChildren.map((pc) => {
        if (pc.id !== ID_CUE_CLUSTER_POS) return pc.raw;
        const oldPos = readEbmlUint(pc.data);
        const newPos = shiftRel(oldPos);
        return makeEbmlElement(pc.idBytes, encodeUintCompact(newPos));
      });
      return makeEbmlElement(child.idBytes, concatBytes(rebuiltPosChildren));
    });
    rebuiltPoints.push(makeEbmlElement(cp.idBytes, concatBytes(rebuiltCpChildren)));
  }
  return makeEbmlElement(cuesElem.idBytes, concatBytes(rebuiltPoints));
}

export function inspectEbml(buf: Uint8Array, format: MediaFormat): InspectResult {
  const top = parseEbmlChildren(buf, 0, buf.byteLength);
  const entries: MetadataEntry[] = [];
  const payloadChunks: Uint8Array[] = [];

  const segment = top.find((e) => e.id === ID_SEGMENT);
  if (!segment) {
    throw new Error('Invalid Matroska/WebM file: missing Segment element.');
  }

  const segKids = parseEbmlChildren(segment.data, 0, segment.data.byteLength);
  segKids.forEach((el, idx) => {
    if (el.id === ID_CLUSTER) {
      payloadChunks.push(el.raw);
      return;
    }

    if (el.id === ID_INFO) {
      const infoKids = parseEbmlChildren(el.data, 0, el.data.byteLength);
      infoKids.forEach((ik, iIdx) => {
        const infoMeta = INFO_STRIP_IDS[ik.id];
        if (infoMeta) {
          let val = '';
          if (ik.id === 0x4461 && ik.data.byteLength === 8) {
            // DateUTC nanoseconds since 2001-01-01
            val = `DateUTC (${readU64BE(ik.data, 0)})`;
          } else if (ik.id === 0x73a4 || ik.id === 0x3cb923 || ik.id === 0x3eb923 || ik.id === 0x4444) {
            val = `${ik.data.byteLength} bytes UID`;
          } else {
            val = decodeUtf8(ik.data).replace(/\0+$/g, '').trim();
          }
          entries.push({
            id: `EBML-INFO-${iIdx}`,
            group: infoMeta.group,
            key: infoMeta.key,
            value: val.slice(0, 140) || '<present>',
            byteSize: ik.raw.byteLength,
            sensitive: true,
          });
        }
      });
      return;
    }

    if (el.id === ID_TAGS) {
      const beforeCount = entries.length;
      extractSimpleTags(el.data, entries);
      if (entries.length === beforeCount) {
        entries.push({
          id: `EBML-TAGS-${idx}`,
          group: 'CONTAINER',
          key: 'Matroska Tags Element',
          value: `${el.data.byteLength} bytes`,
          byteSize: el.raw.byteLength,
          sensitive: true,
        });
      }
      return;
    }

    if (el.id === ID_CHAPTERS) {
      entries.push({
        id: `EBML-CHAPS-${idx}`,
        group: 'CONTAINER',
        key: 'Chapters Element',
        value: `${el.data.byteLength} bytes`,
        byteSize: el.raw.byteLength,
        sensitive: true,
      });
      return;
    }

    if (el.id === ID_ATTACHMENTS) {
      entries.push({
        id: `EBML-ATTACH-${idx}`,
        group: 'CONTAINER',
        key: 'Attachments Element',
        value: `${el.data.byteLength} bytes`,
        byteSize: el.raw.byteLength,
        sensitive: true,
      });
    }
  });

  return {
    format,
    kind: 'video',
    entries,
    payloadChunks,
    warnings: [],
  };
}

export function stripEbml(buf: Uint8Array, _options: ScrubOptions): { output: Uint8Array; warnings: string[] } {
  const top = parseEbmlChildren(buf, 0, buf.byteLength);
  const ebmlHeader = top.find((e) => e.id === ID_EBML);
  const segment = top.find((e) => e.id === ID_SEGMENT);
  if (!ebmlHeader || !segment) {
    throw new Error('Invalid EBML/Matroska file.');
  }

  const segKids = parseEbmlChildren(segment.data, 0, segment.data.byteLength);
  const segDataStartOld = segment.dataStart;

  const rebuiltPreCues: Array<{ id: number; oldRelStart: number; bytes: Uint8Array }> = [];
  let cuesElem: EbmlElem | undefined;

  for (const el of segKids) {
    if (
      el.id === ID_TAGS ||
      el.id === ID_CHAPTERS ||
      el.id === ID_ATTACHMENTS ||
      el.id === ID_SEEK_HEAD ||
      el.id === ID_VOID
    ) {
      continue;
    }
    if (el.id === ID_CUES) {
      cuesElem = el;
      continue;
    }
    if (el.id === ID_INFO) {
      const infoKids = parseEbmlChildren(el.data, 0, el.data.byteLength);
      const keptInfo = infoKids.filter((ik) => !(ik.id in INFO_STRIP_IDS)).map((ik) => ik.raw);
      rebuiltPreCues.push({
        id: ID_INFO,
        oldRelStart: el.start - segDataStartOld,
        bytes: makeEbmlElement(el.idBytes, concatBytes(keptInfo)),
      });
      continue;
    }
    if (el.id === ID_TRACKS) {
      // Keep Tracks verbatim so all codec/stream parameters remain 100% intact
      rebuiltPreCues.push({
        id: ID_TRACKS,
        oldRelStart: el.start - segDataStartOld,
        bytes: el.raw,
      });
      continue;
    }
    rebuiltPreCues.push({
      id: el.id,
      oldRelStart: el.start - segDataStartOld,
      bytes: el.raw,
    });
  }

  // Compute new relative offsets of all Clusters inside Segment
  const clusterDeltaMap: Array<{ oldRelOffset: number; delta: number }> = [];
  let newRelCursor = 0;
  for (const item of rebuiltPreCues) {
    if (item.id === ID_CLUSTER) {
      clusterDeltaMap.push({
        oldRelOffset: item.oldRelStart,
        delta: newRelCursor - item.oldRelStart,
      });
    }
    newRelCursor += item.bytes.byteLength;
  }

  const finalSegParts = rebuiltPreCues.map((i) => i.bytes);
  if (cuesElem) {
    // Rebuilding Cues at the end of Segment (valid Matroska; or before Clusters if we did 2-pass,
    // putting Cues after Clusters keeps Cluster positions fixed on 1 pass!)
    finalSegParts.push(rebuildCues(cuesElem, clusterDeltaMap));
  }

  const segPayload = concatBytes(finalSegParts);
  const newSegment = makeEbmlElement(segment.idBytes, segPayload);
  return { output: concatBytes([ebmlHeader.raw, newSegment]), warnings: [] };
}
