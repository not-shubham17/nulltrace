import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { zipSync } from 'fflate';

export interface DesktopBridge {
  isElectron: boolean;
  platform: string;
  saveFile: (defaultName: string, data: Uint8Array) => Promise<{ saved: boolean; filePath?: string }>;
  saveBatchToDir: (
    files: Array<{ name: string; data: Uint8Array }>
  ) => Promise<{ saved: boolean; count: number; directory?: string }>;
}

declare global {
  interface Window {
    nulltraceDesktop?: DesktopBridge;
  }
}

export function getRuntimePlatform(): string {
  if (typeof window !== 'undefined' && window.nulltraceDesktop?.isElectron) {
    return `DESKTOP (${window.nulltraceDesktop.platform.toUpperCase()})`;
  }
  if (Capacitor.isNativePlatform()) {
    return `MOBILE (${Capacitor.getPlatform().toUpperCase()})`;
  }
  return 'OFFLINE PWA / WEB';
}

export function makeCleanFilename(originalName: string): string {
  const safe = originalName.split(/[/\\]/).pop() || 'cleaned_file';
  const dot = safe.lastIndexOf('.');
  if (dot <= 0) return `${safe}_clean`;
  return `${safe.slice(0, dot)}_clean${safe.slice(dot)}`;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const sub = bytes.subarray(i, Math.min(i + chunk, bytes.byteLength));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function triggerBrowserDownload(filename: string, data: Uint8Array, mimeType: string): void {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const blob = new Blob([copy.buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function exportSingleFile(
  cleanName: string,
  data: Uint8Array,
  mimeType = 'application/octet-stream'
): Promise<string> {
  if (typeof window !== 'undefined' && window.nulltraceDesktop?.isElectron) {
    const res = await window.nulltraceDesktop.saveFile(cleanName, data);
    return res.saved ? `Saved to ${res.filePath}` : 'Save cancelled';
  }

  if (Capacitor.isNativePlatform()) {
    const written = await Filesystem.writeFile({
      path: cleanName,
      data: uint8ToBase64(data),
      directory: Directory.Cache,
    });
    await Share.share({
      title: cleanName,
      url: written.uri,
      dialogTitle: 'Save or Share Cleaned Media',
    });
    return `Shared ${cleanName}`;
  }

  triggerBrowserDownload(cleanName, data, mimeType);
  return `Downloaded ${cleanName}`;
}

export async function exportBatchFiles(
  files: Array<{ name: string; data: Uint8Array }>
): Promise<string> {
  if (files.length === 0) return 'No cleaned files to export';

  if (typeof window !== 'undefined' && window.nulltraceDesktop?.isElectron) {
    const res = await window.nulltraceDesktop.saveBatchToDir(files);
    return res.saved ? `Saved ${res.count} files to ${res.directory}` : 'Batch export cancelled';
  }

  // Deduplicate filenames inside ZIP
  const used = new Map<string, number>();
  const zipMap: Record<string, Uint8Array> = {};
  for (const f of files) {
    let name = f.name;
    const count = used.get(name) ?? 0;
    if (count > 0) {
      const dot = name.lastIndexOf('.');
      name = dot > 0 ? `${name.slice(0, dot)}_${count}${name.slice(dot)}` : `${name}_${count}`;
    }
    used.set(f.name, count + 1);
    zipMap[name] = f.data;
  }

  // Level 0 STORE mode: zero extra compression, instant batch packaging
  const zipBytes = zipSync(zipMap, { level: 0 });

  if (Capacitor.isNativePlatform()) {
    const zipName = `nulltrace_clean_${Date.now()}.zip`;
    const written = await Filesystem.writeFile({
      path: zipName,
      data: uint8ToBase64(zipBytes),
      directory: Directory.Cache,
    });
    await Share.share({
      title: zipName,
      url: written.uri,
      dialogTitle: 'Save Cleaned Media Archive',
    });
    return `Shared ${zipName}`;
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const zipName = `nulltrace_clean_${stamp}.zip`;
  triggerBrowserDownload(zipName, zipBytes, 'application/zip');
  return `Downloaded ${zipName} (${files.length} files)`;
}
