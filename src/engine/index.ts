import { sha256Hex } from './bytes';
import { detectFormat, getMediaKind } from './detect';
import { inspectEbml, stripEbml } from './formats/ebml';
import { inspectGif, stripGif } from './formats/gif';
import { inspectIsobmff, stripIsobmff } from './formats/isobmff';
import { inspectJpeg, stripJpeg } from './formats/jpeg';
import { inspectPng, stripPng } from './formats/png';
import { inspectTiff, stripTiff } from './formats/tiff';
import { inspectWebp, stripWebp } from './formats/webp';
import {
  DEFAULT_SCRUB_OPTIONS,
  type InspectResult,
  type MediaFormat,
  type MetadataEntry,
  type ScrubOptions,
  type ScrubResult,
} from './types';

export * from './types';
export { detectFormat, getMediaKind } from './detect';
export { formatBytes } from './bytes';

export function inspectMedia(buf: Uint8Array, formatHint?: MediaFormat): InspectResult {
  const format = formatHint && formatHint !== 'unknown' ? formatHint : detectFormat(buf);
  switch (format) {
    case 'jpeg':
      return inspectJpeg(buf);
    case 'png':
      return inspectPng(buf);
    case 'webp':
      return inspectWebp(buf);
    case 'gif':
      return inspectGif(buf);
    case 'tiff':
      return inspectTiff(buf);
    case 'heic':
    case 'avif':
    case 'mp4':
    case 'mov':
    case 'm4v':
      return inspectIsobmff(buf, format);
    case 'mkv':
    case 'webm':
      return inspectEbml(buf, format);
    default:
      throw new Error('Unsupported or unrecognized media file format.');
  }
}

function stripByFormat(
  buf: Uint8Array,
  format: MediaFormat,
  options: ScrubOptions
): { output: Uint8Array; warnings: string[] } {
  switch (format) {
    case 'jpeg':
      return stripJpeg(buf, options);
    case 'png':
      return stripPng(buf, options);
    case 'webp':
      return stripWebp(buf, options);
    case 'gif':
      return stripGif(buf, options);
    case 'tiff':
      return stripTiff(buf, options);
    case 'heic':
    case 'avif':
    case 'mp4':
    case 'mov':
    case 'm4v':
      return stripIsobmff(buf, format, options);
    case 'mkv':
    case 'webm':
      return stripEbml(buf, options);
    default:
      throw new Error('Unsupported or unrecognized media file format.');
  }
}

function markPreservedEntries(entries: MetadataEntry[], options: ScrubOptions): MetadataEntry[] {
  return entries.map((e) => {
    const isPreservedIcc = options.preserveColorProfile && e.group === 'ICC';
    const isPreservedOrient = options.preserveOrientation && e.key === 'Orientation';
    if (isPreservedIcc || isPreservedOrient) {
      return { ...e, preserved: true, sensitive: false };
    }
    return e;
  });
}

export async function scrubMedia(
  buf: Uint8Array,
  partialOptions?: Partial<ScrubOptions>
): Promise<ScrubResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const options: ScrubOptions = { ...DEFAULT_SCRUB_OPTIONS, ...partialOptions };
  const format = detectFormat(buf);
  const kind = getMediaKind(format);

  if (format === 'unknown') {
    throw new Error(
      'Unsupported file format. Supported: JPEG, PNG, WebP, GIF, TIFF, HEIC, AVIF, MP4, MOV, M4V, MKV, WebM.'
    );
  }

  const beforeInspect = inspectMedia(buf, format);
  const payloadHashBefore = await sha256Hex(beforeInspect.payloadChunks);

  const { output, warnings } = stripByFormat(buf, format, options);

  const afterInspect = inspectMedia(output, format);
  const payloadHashAfter = await sha256Hex(afterInspect.payloadChunks);
  const payloadBitExact = payloadHashBefore === payloadHashAfter;

  if (!payloadBitExact) {
    warnings.push('Payload hash mismatch detected after container rebuild.');
  }

  const metadataAfter = markPreservedEntries(afterInspect.entries, options);
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    format,
    kind,
    originalSize: buf.byteLength,
    cleanedSize: output.byteLength,
    bytesRemoved: Math.max(0, buf.byteLength - output.byteLength),
    metadataBefore: beforeInspect.entries,
    metadataAfter,
    payloadHashBefore,
    payloadHashAfter,
    payloadBitExact,
    output,
    warnings: [...beforeInspect.warnings, ...warnings, ...afterInspect.warnings],
    durationMs: Math.max(1, Math.round(t1 - t0)),
  };
}
