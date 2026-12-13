export type MediaFormat =
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'gif'
  | 'tiff'
  | 'heic'
  | 'avif'
  | 'mp4'
  | 'mov'
  | 'm4v'
  | 'mkv'
  | 'webm'
  | 'unknown';

export type MediaKind = 'image' | 'video' | 'unknown';

export type MetadataGroup =
  | 'EXIF'
  | 'GPS'
  | 'XMP'
  | 'IPTC'
  | 'ICC'
  | 'CONTAINER'
  | 'CHUNK'
  | 'TIME'
  | 'DEVICE'
  | 'OTHER';

export interface MetadataEntry {
  id: string;
  group: MetadataGroup;
  key: string;
  value: string;
  byteSize: number;
  sensitive: boolean;
  preserved?: boolean;
}

export interface ScrubOptions {
  preserveColorProfile: boolean;
  preserveOrientation: boolean;
}

export const DEFAULT_SCRUB_OPTIONS: ScrubOptions = {
  preserveColorProfile: false,
  preserveOrientation: false,
};

export interface InspectResult {
  format: MediaFormat;
  kind: MediaKind;
  entries: MetadataEntry[];
  payloadChunks: Uint8Array[];
  warnings: string[];
}

export interface ScrubResult {
  format: MediaFormat;
  kind: MediaKind;
  originalSize: number;
  cleanedSize: number;
  bytesRemoved: number;
  metadataBefore: MetadataEntry[];
  metadataAfter: MetadataEntry[];
  payloadHashBefore: string;
  payloadHashAfter: string;
  payloadBitExact: boolean;
  output: Uint8Array;
  warnings: string[];
  durationMs: number;
}
