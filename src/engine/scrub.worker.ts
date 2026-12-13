import { scrubMedia } from './index';
import type { ScrubOptions, ScrubResult } from './types';

export interface WorkerRequest {
  id: string;
  buffer: ArrayBuffer;
  options: ScrubOptions;
}

export interface WorkerResponse {
  id: string;
  ok: boolean;
  result?: Omit<ScrubResult, 'output'> & { outputBuffer: ArrayBuffer };
  error?: string;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, buffer, options } = event.data;
  try {
    const input = new Uint8Array(buffer);
    const res = await scrubMedia(input, options);
    // Ensure output has its own exact ArrayBuffer for zero-copy transfer
    const exactCopy = new Uint8Array(res.output.byteLength);
    exactCopy.set(res.output);
    const response: WorkerResponse = {
      id,
      ok: true,
      result: {
        format: res.format,
        kind: res.kind,
        originalSize: res.originalSize,
        cleanedSize: res.cleanedSize,
        bytesRemoved: res.bytesRemoved,
        metadataBefore: res.metadataBefore,
        metadataAfter: res.metadataAfter,
        payloadHashBefore: res.payloadHashBefore,
        payloadHashAfter: res.payloadHashAfter,
        payloadBitExact: res.payloadBitExact,
        warnings: res.warnings,
        durationMs: res.durationMs,
        outputBuffer: exactCopy.buffer,
      },
    };
    (self as unknown as Worker).postMessage(response, [exactCopy.buffer]);
  } catch (err) {
    const response: WorkerResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    (self as unknown as Worker).postMessage(response);
  }
};
