import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  FileArchive,
  FileCheck2,
  FolderUp,
  Layers,
  Moon,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
} from 'lucide-react';
import { formatBytes } from './engine/bytes';
import { createSyntheticTestFiles } from './engine/demoSample';
import { DEFAULT_SCRUB_OPTIONS, type MetadataEntry, type ScrubOptions, type ScrubResult } from './engine/types';
import { scrubInWorker } from './engine/workerClient';
import { exportBatchFiles, exportSingleFile, getRuntimePlatform, makeCleanFilename } from './platform/export';

interface QueueItem {
  id: string;
  name: string;
  mimeType: string;
  rawBytes: Uint8Array;
  status: 'processing' | 'done' | 'error';
  result?: ScrubResult;
  error?: string;
  previewUrl?: string;
}

const MIME_BY_FORMAT: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  tiff: 'image/tiff',
  heic: 'image/heic',
  avif: 'image/avif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
};

export function App(): React.ReactElement {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [options, setOptions] = useState<ScrubOptions>(DEFAULT_SCRUB_OPTIONS);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'removed' | 'remaining'>('removed');
  const [dragActive, setDragActive] = useState(false);
  const [copiedHash, setCopiedHash] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>('100% OFFLINE · ZERO RECOMPRESSION · BIT-EXACT PAYLOADS');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef<QueueItem[]>([]);
  itemsRef.current = items;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const processOneItem = useCallback(async (id: string, rawBytes: Uint8Array, opts: ScrubOptions) => {
    try {
      const result = await scrubInWorker(rawBytes, opts);
      const mime = MIME_BY_FORMAT[result.format] ?? 'application/octet-stream';
      const copy = new Uint8Array(result.output.byteLength);
      copy.set(result.output);
      const previewUrl = URL.createObjectURL(new Blob([copy.buffer], { type: mime }));

      setItems((prev) =>
        prev.map((it) => {
          if (it.id !== id) return it;
          if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
          return { ...it, status: 'done', result, error: undefined, previewUrl, mimeType: mime };
        })
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setItems((prev) =>
        prev.map((it) => (it.id === id ? { ...it, status: 'error', error: message } : it))
      );
    }
  }, []);

  const enqueueFiles = useCallback(
    async (incoming: Array<{ name: string; bytes: Uint8Array; type?: string }>) => {
      if (incoming.length === 0) return;
      const created: QueueItem[] = incoming.map((f, idx) => ({
        id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        name: f.name,
        mimeType: f.type || 'application/octet-stream',
        rawBytes: f.bytes,
        status: 'processing',
      }));

      setItems((prev) => [...created, ...prev]);
      setSelectedId((curr) => curr ?? created[0].id);
      setStatusMessage(`Scrubbing ${incoming.length} file(s) locally...`);

      // Bounded concurrency (2 files at a time) to keep RAM predictable on large video batches
      const CONCURRENCY = 2;
      let cursor = 0;
      const runNext = async () => {
        while (cursor < created.length) {
          const item = created[cursor++];
          await processOneItem(item.id, item.rawBytes, options);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, created.length) }, () => runNext())
      );
      setStatusMessage(`Completed ${incoming.length} file(s) with zero recompression.`);
    },
    [options, processOneItem]
  );

  const handleFileList = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      const loaded = await Promise.all(
        Array.from(fileList).map(async (file) => ({
          name: file.name,
          type: file.type,
          bytes: new Uint8Array(await file.arrayBuffer()),
        }))
      );
      await enqueueFiles(loaded);
    },
    [enqueueFiles]
  );

  const updatePolicy = useCallback(
    (patch: Partial<ScrubOptions>) => {
      const next = { ...options, ...patch };
      setOptions(next);
      for (const item of itemsRef.current) {
        void processOneItem(item.id, item.rawBytes, next);
      }
    },
    [options, processOneItem]
  );

  const handleLoadSamples = useCallback(async () => {
    const samples = createSyntheticTestFiles();
    await enqueueFiles(samples);
  }, [enqueueFiles]);

  const handleRemoveItem = useCallback((id: string) => {
    setItems((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      const next = prev.filter((i) => i.id !== id);
      if (selectedId === id) {
        setSelectedId(next[0]?.id ?? null);
      }
      return next;
    });
  }, [selectedId]);

  const handleClearAll = useCallback(() => {
    for (const item of itemsRef.current) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setItems([]);
    setSelectedId(null);
    setStatusMessage('Queue cleared.');
  }, []);

  const handleSaveOne = useCallback(async (item: QueueItem) => {
    if (!item.result) return;
    const msg = await exportSingleFile(
      makeCleanFilename(item.name),
      item.result.output,
      item.mimeType
    );
    setStatusMessage(msg);
  }, []);

  const handleExportBatch = useCallback(async () => {
    const ready = items
      .filter((i) => i.status === 'done' && i.result)
      .map((i) => ({ name: makeCleanFilename(i.name), data: i.result!.output }));
    const msg = await exportBatchFiles(ready);
    setStatusMessage(msg);
  }, [items]);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? items[0] ?? null,
    [items, selectedId]
  );

  const stats = useMemo(() => {
    let processed = 0;
    let tagsRemoved = 0;
    let bytesRemoved = 0;
    let bitExactCount = 0;
    for (const item of items) {
      if (item.status === 'done' && item.result) {
        processed++;
        const unpreservedAfter = item.result.metadataAfter.filter((e) => !e.preserved).length;
        tagsRemoved += Math.max(0, item.result.metadataBefore.length - unpreservedAfter);
        bytesRemoved += item.result.bytesRemoved;
        if (item.result.payloadBitExact) bitExactCount++;
      }
    }
    return { processed, tagsRemoved, bytesRemoved, bitExactCount };
  }, [items]);

  const displayedEntries: MetadataEntry[] = useMemo(() => {
    if (!selectedItem?.result) return [];
    return inspectorTab === 'removed'
      ? selectedItem.result.metadataBefore
      : selectedItem.result.metadataAfter;
  }, [selectedItem, inspectorTab]);

  const platformLabel = useMemo(() => getRuntimePlatform(), []);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <ShieldCheck size={16} strokeWidth={2.2} />
          </div>
          <div>
            <div className="brand-title">NULLTRACE</div>
            <div className="brand-sub">Zero-Compression Metadata Scrubber</div>
          </div>
        </div>

        <div className="topbar-meta">
          <span className="pill mono">{platformLabel}</span>
          <span className="pill pill-solid mono">OFFLINE ENGINE</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            aria-label="Toggle monochrome theme"
          >
            {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
            <span>{theme === 'dark' ? 'LIGHT' : 'DARK'}</span>
          </button>
        </div>
      </header>

      <section className="control-strip">
        <div
          className={`dropzone ${dragActive ? 'active' : ''}`}
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            void handleFileList(e.dataTransfer.files);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,video/*,.heic,.heif,.avif,.tif,.tiff,.mkv,.webm,.mov,.m4v,.mp4,.webp,.gif,.png,.jpg,.jpeg"
            style={{ display: 'none' }}
            onChange={(e) => {
              void handleFileList(e.target.files);
              e.currentTarget.value = '';
            }}
          />

          <div className="dropzone-main">
            <FolderUp size={24} strokeWidth={1.75} />
            <div>
              <div className="dropzone-title">Drop Images or Videos Here — Or Click to Select</div>
              <div className="dropzone-sub mono">
                JPEG · PNG · WEBP · GIF · TIFF · HEIC · AVIF · MP4 · MOV · M4V · MKV · WEBM
              </div>
            </div>
          </div>

          <div
            className="dropzone-actions"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => fileInputRef.current?.click()}
            >
              Select Files
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleLoadSamples()}
            >
              <Sparkles size={13} />
              <span>Test Samples</span>
            </button>
          </div>
        </div>

        <aside className="policy-box" aria-label="Scrubbing policy">
          <div className="policy-heading mono">Scrubbing Policy (Strict Default)</div>

          <label className="toggle-row">
            <span>Preserve ICC Color Profile</span>
            <input
              type="checkbox"
              checked={options.preserveColorProfile}
              onChange={(e) => updatePolicy({ preserveColorProfile: e.target.checked })}
              style={{ position: 'absolute', opacity: 0, pointerEvents: 'none' }}
            />
            <span className={`toggle-box ${options.preserveColorProfile ? 'checked' : ''}`}>
              {options.preserveColorProfile && <Check size={12} strokeWidth={3} />}
            </span>
          </label>

          <label className="toggle-row">
            <span>Preserve EXIF Orientation Only</span>
            <input
              type="checkbox"
              checked={options.preserveOrientation}
              onChange={(e) => updatePolicy({ preserveOrientation: e.target.checked })}
              style={{ position: 'absolute', opacity: 0, pointerEvents: 'none' }}
            />
            <span className={`toggle-box ${options.preserveOrientation ? 'checked' : ''}`}>
              {options.preserveOrientation && <Check size={12} strokeWidth={3} />}
            </span>
          </label>
        </aside>
      </section>

      <section className="telemetry-grid" aria-label="Session summary">
        <div className="telemetry-cell">
          <div className="telemetry-label mono">Files Cleaned</div>
          <div className="telemetry-value mono">{stats.processed}</div>
        </div>
        <div className="telemetry-cell">
          <div className="telemetry-label mono">Tags Removed</div>
          <div className="telemetry-value mono">{stats.tagsRemoved}</div>
        </div>
        <div className="telemetry-cell">
          <div className="telemetry-label mono">Metadata Stripped</div>
          <div className="telemetry-value mono">{formatBytes(stats.bytesRemoved)}</div>
        </div>
        <div className="telemetry-cell">
          <div className="telemetry-label mono">Bit-Exact Payloads</div>
          <div className="telemetry-value mono">
            {stats.bitExactCount} / {stats.processed}
          </div>
        </div>
      </section>

      <main className="workspace">
        <section className="pane pane-left">
          <div className="pane-header">
            <div className="pane-title mono">Processing Queue ({items.length})</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={stats.processed === 0}
                onClick={() => void handleExportBatch()}
              >
                <FileArchive size={13} />
                <span>Export All</span>
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={items.length === 0}
                onClick={handleClearAll}
              >
                <Trash2 size={13} />
                <span>Clear</span>
              </button>
            </div>
          </div>

          <div className="queue-list">
            {items.length === 0 ? (
              <div className="queue-empty mono">
                NO FILES IN QUEUE.
                <br />
                DROP MEDIA OR CLICK &ldquo;TEST SAMPLES&rdquo; TO VERIFY LOSS-FREE METADATA REMOVAL.
              </div>
            ) : (
              items.map((item) => {
                const isSelected = selectedItem?.id === item.id;
                const res = item.result;
                return (
                  <div
                    key={item.id}
                    className={`queue-item ${isSelected ? 'selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="queue-select-btn"
                      onClick={() => setSelectedId(item.id)}
                    >
                      <div className="item-name">{item.name}</div>
                      <div className="item-meta mono">
                        {item.status === 'processing' && <span>SCRUBBING...</span>}
                        {item.status === 'error' && <span className="tag tag-solid">ERROR</span>}
                        {res && (
                          <>
                            <span className="tag">{res.format}</span>
                            <span>
                              {formatBytes(res.originalSize)} → {formatBytes(res.cleanedSize)}
                            </span>
                            <span>-{res.metadataBefore.length} TAGS</span>
                            {res.payloadBitExact && (
                              <span className="tag tag-solid">BIT-EXACT</span>
                            )}
                          </>
                        )}
                      </div>
                    </button>

                    <div className="item-actions">
                      {res && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleSaveOne(item)}
                          title="Save clean file"
                        >
                          <Download size={13} />
                          <span>Save</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => handleRemoveItem(item.id)}
                        aria-label={`Remove ${item.name}`}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="pane">
          <div className="pane-header">
            <div className="pane-title mono">Forensic Inspector</div>
            {selectedItem?.result && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
                {selectedItem.result.durationMs} ms
              </span>
            )}
          </div>

          {!selectedItem ? (
            <div className="queue-empty mono">
              SELECT A FILE FROM THE QUEUE TO INSPECT REMOVED METADATA AND PAYLOAD SHA-256 PROOF.
            </div>
          ) : selectedItem.status === 'error' ? (
            <div className="inspector-body">
              <div className="error-banner mono">
                PROCESSING ERROR: {selectedItem.error}
              </div>
            </div>
          ) : !selectedItem.result ? (
            <div className="queue-empty mono">ANALYZING BINARY CONTAINER...</div>
          ) : (
            <div className="inspector-body">
              <div className="proof-card">
                <div className="proof-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FileCheck2 size={16} />
                    <span className="mono" style={{ fontSize: 12, fontWeight: 700 }}>
                      {selectedItem.result.payloadBitExact
                        ? '0% COMPRESSION VERIFIED · PAYLOAD BIT-EXACT'
                        : 'CONTAINER REBUILT'}
                    </span>
                  </div>
                  <span className="tag tag-solid mono">
                    {selectedItem.result.metadataAfter.filter((m) => !m.preserved).length} UNWANTED TAGS LEFT
                  </span>
                </div>

                <div className="hash-row mono">
                  <span className="hash-label">SHA-256 Before</span>
                  <span className="hash-val">{selectedItem.result.payloadHashBefore}</span>
                </div>
                <div className="hash-row mono">
                  <span className="hash-label">SHA-256 After</span>
                  <span className="hash-val" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span>{selectedItem.result.payloadHashAfter}</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      style={{ padding: '2px 7px', fontSize: 10 }}
                      onClick={() => {
                        void navigator.clipboard?.writeText(selectedItem.result!.payloadHashAfter);
                        setCopiedHash(true);
                        setTimeout(() => setCopiedHash(false), 1500);
                      }}
                    >
                      {copiedHash ? 'COPIED' : 'COPY'}
                    </button>
                  </span>
                </div>
              </div>

              {selectedItem.result.warnings.length > 0 && (
                <div className="proof-card mono" style={{ fontSize: 11 }}>
                  {selectedItem.result.warnings.map((w, i) => (
                    <div key={i}>NOTICE: {w}</div>
                  ))}
                </div>
              )}

              {selectedItem.previewUrl && (
                <div className="preview-box">
                  {selectedItem.result.kind === 'image' ? (
                    <img src={selectedItem.previewUrl} alt={`Cleaned preview of ${selectedItem.name}`} />
                  ) : (
                    <video src={selectedItem.previewUrl} controls muted playsInline />
                  )}
                </div>
              )}

              <div style={{ border: '1px solid var(--border)' }}>
                <div className="tab-bar">
                  <button
                    type="button"
                    className={`tab-btn mono ${inspectorTab === 'removed' ? 'active' : ''}`}
                    onClick={() => setInspectorTab('removed')}
                  >
                    Detected &amp; Stripped ({selectedItem.result.metadataBefore.length})
                  </button>
                  <button
                    type="button"
                    className={`tab-btn mono ${inspectorTab === 'remaining' ? 'active' : ''}`}
                    onClick={() => setInspectorTab('remaining')}
                  >
                    Post-Scrub Audit ({selectedItem.result.metadataAfter.length})
                  </button>
                </div>

                {displayedEntries.length === 0 ? (
                  <div className="queue-empty mono" style={{ padding: '28px 16px' }}>
                    {inspectorTab === 'removed'
                      ? 'NO METADATA TAGS WERE PRESENT IN SOURCE FILE.'
                      : 'CLEAN CONTAINER VERIFIED — 0 METADATA ENTRIES DETECTED.'}
                  </div>
                ) : (
                  <table className="meta-table">
                    <thead>
                      <tr>
                        <th className="mono">Group</th>
                        <th className="mono">Tag / Atom</th>
                        <th className="mono">Value</th>
                        <th className="mono">Bytes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedEntries.map((entry) => (
                        <tr key={entry.id}>
                          <td className="mono">
                            <span className="tag">
                              {entry.preserved ? `${entry.group}·KEPT` : entry.group}
                            </span>
                          </td>
                          <td className="mono">{entry.key}</td>
                          <td className="meta-val mono">{entry.value}</td>
                          <td className="mono">{entry.byteSize}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}
        </section>
      </main>

      <footer className="footer mono">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Layers size={12} />
          <span>{statusMessage}</span>
        </span>
        <span>LOCAL-ONLY PROCESSING · NO FILES LEAVE YOUR DEVICE</span>
      </footer>
    </div>
  );
}

export default App;
