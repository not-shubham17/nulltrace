import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scrubMedia } from '../src/engine/index';

function runCmd(bin: string, args: string[]): string {
  return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function hasFfmpeg(): boolean {
  try {
    runCmd('ffmpeg', ['-version']);
    runCmd('ffprobe', ['-version']);
    return true;
  } catch {
    return false;
  }
}

describe('Real FFmpeg / FFprobe Zero-Compression Integration', () => {
  const available = hasFfmpeg();
  let tmpDir = '';

  beforeAll(() => {
    if (!available) return;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulltrace-ffmpeg-'));
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const mediaSpecs: Array<{
    name: string;
    ext: string;
    makeArgs: (outPath: string) => string[];
    allowedFormatTags?: string[];
  }> = [
    {
      name: 'JPEG photo with metadata',
      ext: 'jpg',
      makeArgs: (out) => [
        '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=1', '-frames:v', '1',
        '-metadata', 'comment=SECRET_JPEG_COMMENT',
        '-metadata', 'artist=SECRET_ARTIST',
        '-metadata', 'copyright=SECRET_CORP',
        out,
      ],
    },
    {
      name: 'PNG image with metadata',
      ext: 'png',
      makeArgs: (out) => [
        '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=1', '-frames:v', '1',
        '-metadata', 'Author=SECRET_AUTHOR',
        '-metadata', 'Software=SECRET_SOFTWARE',
        '-metadata', 'Creation Time=2026-12-13',
        out,
      ],
    },
    {
      name: 'WebP image with metadata',
      ext: 'webp',
      makeArgs: (out) => [
        '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=1', '-frames:v', '1',
        out,
      ],
    },
    {
      name: 'GIF animation with comment',
      ext: 'gif',
      makeArgs: (out) => [
        '-y', '-f', 'lavfi', '-i', 'testsrc=size=48x48:rate=5:duration=1',
        '-metadata', 'comment=SECRET_GIF_COMMENT',
        out,
      ],
    },
    {
      name: 'TIFF image with metadata',
      ext: 'tiff',
      makeArgs: (out) => [
        '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=1', '-frames:v', '1',
        '-metadata', 'artist=SECRET_TIFF_ARTIST',
        '-metadata', 'software=SECRET_TIFF_SOFT',
        out,
      ],
    },
    {
      name: 'MP4 H.264+AAC video with metadata',
      ext: 'mp4',
      makeArgs: (out) => [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=128x72:rate=10:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-metadata', 'title=SECRET_VIDEO_TITLE',
        '-metadata', 'artist=SECRET_DEVICE_OWNER',
        '-metadata', 'location=+37.7749-122.4194/',
        '-metadata', 'creation_time=2026-12-13T10:20:30Z',
        out,
      ],
      allowedFormatTags: ['major_brand', 'minor_version', 'compatible_brands'],
    },
    {
      name: 'MOV QuickTime video with metadata',
      ext: 'mov',
      makeArgs: (out) => [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=128x72:rate=10:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-metadata', 'title=SECRET_MOV_TITLE',
        '-metadata', 'com.apple.quicktime.location.ISO6709=+47.3769+008.5417/',
        '-metadata', 'creation_time=2026-12-13T10:20:30Z',
        out,
      ],
      allowedFormatTags: ['major_brand', 'minor_version', 'compatible_brands'],
    },
    {
      name: 'MKV Matroska video with tags and encoder metadata',
      ext: 'mkv',
      makeArgs: (out) => [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=128x72:rate=10:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-metadata', 'title=SECRET_MKV_TITLE',
        '-metadata', 'artist=SECRET_MKV_AUTHOR',
        '-metadata', 'creation_time=2026-12-13T10:20:30Z',
        out,
      ],
    },
    {
      name: 'WebM VP9+Opus video with tags',
      ext: 'webm',
      makeArgs: (out) => [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=128x72:rate=10:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libvpx-vp9', '-b:v', '100k',
        '-c:a', 'libopus',
        '-metadata', 'title=SECRET_WEBM_TITLE',
        '-metadata', 'creation_time=2026-12-13T10:20:30Z',
        out,
      ],
    },
  ];

  it.skipIf(!available)(
    'strips all real FFmpeg-encoded image and video containers with zero decode errors and bit-exact payloads',
    async () => {
      for (const spec of mediaSpecs) {
        const srcPath = path.join(tmpDir, `src.${spec.ext}`);
        const cleanPath = path.join(tmpDir, `clean.${spec.ext}`);

        runCmd('ffmpeg', spec.makeArgs(srcPath));
        const inputBytes = new Uint8Array(fs.readFileSync(srcPath));

        const res = await scrubMedia(inputBytes);
        expect(res.payloadBitExact, `${spec.name} payload must be bit-exact`).toBe(true);
        expect(res.metadataAfter.length, `${spec.name} post-scrub entries must be 0`).toBe(0);

        fs.writeFileSync(cleanPath, res.output);

        // Verify ffprobe decodes clean container with 0 errors
        const probeJson = runCmd('ffprobe', [
          '-v', 'error',
          '-show_format',
          '-show_streams',
          '-print_format', 'json',
          cleanPath,
        ]);
        const parsed = JSON.parse(probeJson) as {
          format: { tags?: Record<string, string> };
          streams: Array<{ codec_name: string; width?: number; height?: number; tags?: Record<string, string> }>;
        };

        expect(parsed.streams.length, `${spec.name} must preserve streams`).toBeGreaterThan(0);

        // Ensure no secret metadata leaked in format tags
        const fmtTags = parsed.format.tags ?? {};
        const allowed = new Set(spec.allowedFormatTags ?? []);
        for (const [k, v] of Object.entries(fmtTags)) {
          if (allowed.has(k)) continue;
          // Note: FFmpeg reports handler_name='VideoHandler' default if empty in MP4, or language='und'
          if (k === 'encoder') {
            throw new Error(`${spec.name} still has encoder tag: ${v}`);
          }
          expect(v).not.toMatch(/SECRET_|Lavf|Lavc|2026-12-13/i);
        }

        // Ensure no stream tags leaked
        for (const s of parsed.streams) {
          for (const [k, v] of Object.entries(s.tags ?? {})) {
            if (k === 'language' || k === 'vendor_id' || k === 'handler_name') {
              expect(v).not.toMatch(/SECRET_|Core Media|Lavc|IsoMedia/i);
              continue;
            }
            expect(v, `${spec.name} stream tag ${k}`).not.toMatch(/SECRET_|Lavf|Lavc|2026-12-13/i);
          }
        }

        // Verify full frame decode succeeds without any corruption
        runCmd('ffmpeg', ['-v', 'error', '-i', cleanPath, '-f', 'null', '-']);

        // Verify secret strings are physically absent from output bytes
        const rawText = Buffer.from(res.output).toString('latin1');
        expect(rawText).not.toContain('SECRET_');
      }
    },
    60000
  );
});
