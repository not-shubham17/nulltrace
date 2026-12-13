import { scrubMedia } from './index';
import type { WorkerRequest, WorkerResponse } from './scrub.worker';
import type { ScrubOptions, ScrubResult } from './types';

let sharedWorker: Worker | null = null;
const pending = new Map<
  string,
  { resolve: (r: ScrubResult) => void; reject: (e: Error) => void }
>();

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL('./scrub.worker.ts', import.meta.url), {
      type: 'module',
    });
    sharedWorker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok && msg.result) {
        entry.resolve({
          ...msg.result,
          output: new Uint8Array(msg.result.outputBuffer),
        });
      } else {
        entry.reject(new Error(msg.error ?? 'Worker scrub failed.'));
      }
    };
    sharedWorker.onerror = (err) => {
      for (const [, entry] of pending) {
        entry.reject(new Error(err.message || 'Worker execution error.'));
      }
      pending.clear();
      sharedWorker?.terminate();
      sharedWorker = null;
    };
  }
  return sharedWorker;
}

export async function scrubInWorker(
  data: Uint8Array,
  options: ScrubOptions
): Promise<ScrubResult> {
  const worker = getWorker();
  if (!worker) {
    return scrubMedia(data, options);
  }

  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

  return new Promise<ScrubResult>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const req: WorkerRequest = { id, buffer: copy.buffer, options };
    worker.postMessage(req, [copy.buffer]);
  });
}
