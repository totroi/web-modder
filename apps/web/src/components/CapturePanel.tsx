import React, { useEffect, useRef, useState } from 'react';
import {
  captureDeviceBundle,
  type CapturedBundle,
  type DeviceTransport,
  type DiscoveredDevice,
  type HardwareConstraints,
  type ProgressEvent
} from '@web-modder/core';
import { formatBytes, formatErrorWithHint, formatVidPid } from '../utils/format';

export interface CapturePanelProps {
  transport: DeviceTransport | null;
  connectedDevice: DiscoveredDevice | null;
  constraints: HardwareConstraints | null;
  capturedBundle: CapturedBundle | null;
  onConstraintsLoaded: (constraints: HardwareConstraints) => void;
  onBundleCaptured: (bundle: CapturedBundle) => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
  onProceedToExport?: () => void;
}

export const CapturePanel: React.FC<CapturePanelProps> = ({
  transport,
  connectedDevice,
  constraints,
  capturedBundle,
  onConstraintsLoaded,
  onBundleCaptured,
  onLog,
  onProceedToExport
}) => {
  const [selectedPartitions, setSelectedPartitions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadConstraints = async () => {
    if (!transport || !connectedDevice) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const read = await transport.readHardwareConstraints();
      onConstraintsLoaded(read);
      setSelectedPartitions(read.partitions.filter((p) => p.readable).map((p) => p.name));
      onLog(
        'info',
        'identify',
        `Loaded hardware constraints for ${read.identity.socFamily} (${read.partitions.length} partition(s)).`
      );
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'identify', msg);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (transport && connectedDevice && (!constraints || constraints.deviceId !== connectedDevice.id)) {
      void loadConstraints();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport, connectedDevice?.id]);

  useEffect(() => {
    if (constraints && selectedPartitions.length === 0) {
      setSelectedPartitions(constraints.partitions.filter((p) => p.readable).map((p) => p.name));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [constraints?.deviceId]);

  const togglePartition = (name: string) => {
    setSelectedPartitions((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]
    );
  };

  const handleCapture = async () => {
    if (!transport || !connectedDevice) return;
    if (selectedPartitions.length === 0) {
      setErrorMsg('Select at least one readable partition to capture.');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setErrorMsg(null);
    setProgress({
      stage: 'read',
      bytesProcessed: 0,
      totalBytes: 1,
      percent: 0,
      message: 'Starting USB capture...'
    });

    try {
      const bundle = await captureDeviceBundle(transport, {
        partitionNames: selectedPartitions,
        onProgress: (ev) => setProgress(ev),
        signal: controller.signal
      });
      onConstraintsLoaded(bundle.constraints);
      onBundleCaptured(bundle);
      setProgress({
        stage: 'verify',
        bytesProcessed: bundle.manifest.totalBytes,
        totalBytes: bundle.manifest.totalBytes,
        percent: 100,
        message: `Verified ${bundle.manifest.artifacts.length} partition(s) (${formatBytes(bundle.manifest.totalBytes)}).`
      });
      onLog(
        'info',
        'capture',
        `Captured & SHA-256 verified ${bundle.manifest.artifacts.length} partition(s) into ${bundle.manifest.captureId}.`
      );
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'capture', msg);
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  if (!transport || !connectedDevice) {
    return (
      <section className="panel" data-testid="capture-panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Capture &amp; Hardware Limits</h2>
            <p className="panel-desc">
              Connect to a USB device or Simulated Lab Device in Stage 1 to inspect hardware
              limitations and capture firmware/software partitions.
            </p>
          </div>
        </div>
        <div className="alert alert--warning" data-testid="capture-no-device">
          No active USB device connected.
        </div>
      </section>
    );
  }

  return (
    <section
      className="panel"
      aria-label="Capture and Hardware Limits"
      data-testid="capture-panel"
    >
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Capture &amp; Hardware Limits</h2>
          <p className="panel-desc">
            Read structured hardware-limitation parameters and capture SHA-256 verified firmware &amp;
            software partitions.
          </p>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn--sm"
            disabled={busy}
            onClick={loadConstraints}
            data-testid="refresh-constraints-btn"
          >
            Re-read Hardware Limits
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || !constraints || selectedPartitions.length === 0}
            onClick={handleCapture}
            data-testid="capture-selected-btn"
          >
            Capture Selected &amp; Verify SHA-256
          </button>
          {busy && (
            <button
              type="button"
              className="btn btn--danger btn--sm"
              onClick={handleCancel}
              data-testid="cancel-capture-btn"
            >
              Cancel
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="alert alert--error" role="alert" data-testid="capture-error">
          {errorMsg}
        </div>
      )}

      {progress && (
        <div className="progress-wrap" data-testid="capture-progress">
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
            <span>{progress.message}</span>
            <span className="mono">{progress.percent}%</span>
          </div>
          <div
            className="progress-track"
            role="progressbar"
            aria-valuenow={progress.percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="progress-fill" style={{ width: `${progress.percent}%` }} />
          </div>
        </div>
      )}

      {constraints && (
        <>
          <div className="kv-grid" data-testid="hardware-constraints-summary">
            <div className="kv-item">
              <div className="kv-label">Device &amp; VID:PID</div>
              <div className="kv-value mono">
                {constraints.identity.product} ({formatVidPid(constraints.identity.vendorId, constraints.identity.productId)})
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">SoC / Board</div>
              <div className="kv-value">
                {constraints.identity.socFamily} · <span className="mono">{constraints.identity.boardName}</span>
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">Arch / ABI</div>
              <div className="kv-value mono">
                {constraints.identity.architecture} ({constraints.identity.abi})
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">RAM (Total / Usable)</div>
              <div className="kv-value mono">
                {formatBytes(constraints.memory.ramBytes)} / {formatBytes(constraints.memory.usableRamBytes)}
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">Flash Storage</div>
              <div className="kv-value mono">
                {constraints.storage.type} · {formatBytes(constraints.storage.totalBytes)}
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">Page / Erase Block</div>
              <div className="kv-value mono">
                {constraints.storage.pageSizeBytes} B / {constraints.storage.eraseBlockBytes} B
                {constraints.storage.requireEraseBlockAlignment ? ' (erase-aligned)' : ''}
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">Display Limits</div>
              <div className="kv-value mono">
                {constraints.display
                  ? `${constraints.display.widthPx}×${constraints.display.heightPx} @ ${constraints.display.dpi} dpi (${constraints.display.colorFormat})`
                  : 'Not reported'}
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-label">Bootloader</div>
              <div className="kv-value">
                {constraints.bootloader.type} ({constraints.bootloader.protocol},{' '}
                {constraints.bootloader.locked ? 'Locked' : 'Unlocked'})
              </div>
            </div>
          </div>

          {constraints.notes.length > 0 && (
            <div className="alert alert--info" data-testid="hardware-notes">
              {constraints.notes.map((n, idx) => (
                <div key={idx}>{n}</div>
              ))}
            </div>
          )}

          <div>
            <div className="panel-header" style={{ marginBottom: '8px' }}>
              <h3 className="card-title">Partition Layout &amp; Limits</h3>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() =>
                    setSelectedPartitions(
                      constraints.partitions.filter((p) => p.readable).map((p) => p.name)
                    )
                  }
                  data-testid="select-all-partitions-btn"
                >
                  Select All Readable
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => setSelectedPartitions([])}
                  data-testid="clear-partitions-btn"
                >
                  Clear Selection
                </button>
              </div>
            </div>

            <div className="table-wrap">
              <table className="data-table" data-testid="partition-table">
                <thead>
                  <tr>
                    <th>Capture</th>
                    <th>Partition</th>
                    <th>Kind</th>
                    <th>Max Size</th>
                    <th>Erase / Page</th>
                    <th>Format / Magic</th>
                    <th>Safety Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {constraints.partitions.map((part) => {
                    const checked = selectedPartitions.includes(part.name);
                    return (
                      <tr key={part.name} data-testid={`partition-row-${part.name}`}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Select partition ${part.name}`}
                            checked={checked}
                            disabled={!part.readable || busy}
                            onChange={() => togglePartition(part.name)}
                            data-testid={`partition-checkbox-${part.name}`}
                          />
                        </td>
                        <td className="mono" style={{ fontWeight: 700 }}>
                          {part.name}
                        </td>
                        <td>{part.kind}</td>
                        <td className="mono">{formatBytes(part.maxBytes)}</td>
                        <td className="mono">
                          {part.eraseBlockBytes} / {part.pageSizeBytes} B
                        </td>
                        <td className="mono">
                          {part.filesystem ?? 'raw'}
                          {part.expectedMagicHex ? ` (0x${part.expectedMagicHex})` : ''}
                        </td>
                        <td>
                          <div className="pill-row">
                            {part.immutable && (
                              <span className="pill pill--err" data-testid={`badge-immutable-${part.name}`}>
                                immutable
                              </span>
                            )}
                            {part.protected && (
                              <span className="pill pill--warn" data-testid={`badge-protected-${part.name}`}>
                                protected
                              </span>
                            )}
                            {!part.writable && !part.immutable && (
                              <span className="pill pill--muted">read-only</span>
                            )}
                            {!part.protected && !part.immutable && part.writable && (
                              <span className="pill pill--ok">modifiable</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {capturedBundle && (
        <div className="card" data-testid="capture-manifest-summary">
          <div className="panel-header">
            <div>
              <h3 className="card-title">Verified Capture Manifest</h3>
              <div className="mono" style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                ID: {capturedBundle.manifest.captureId} · Total:{' '}
                {formatBytes(capturedBundle.manifest.totalBytes)} · Bundle SHA-256:{' '}
                {capturedBundle.manifest.bundleSha256?.slice(0, 16)}...
              </div>
            </div>

            {onProceedToExport && (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={onProceedToExport}
                data-testid="proceed-to-export-btn"
              >
                Continue to Export Studio →
              </button>
            )}
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Partition</th>
                  <th>File</th>
                  <th>Size</th>
                  <th>SHA-256</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {capturedBundle.manifest.artifacts.map((art) => (
                  <tr key={art.id} data-testid={`manifest-artifact-${art.partitionName}`}>
                    <td className="mono">{art.partitionName}</td>
                    <td className="mono">{art.fileName}</td>
                    <td className="mono">{formatBytes(art.sizeBytes)}</td>
                    <td className="mono" title={art.sha256}>
                      {art.sha256.slice(0, 16)}…
                    </td>
                    <td>
                      <span className={`pill ${art.verifiedReadback ? 'pill--ok' : 'pill--warn'}`}>
                        {art.verifiedReadback ? 'SHA-256 Verified' : 'Unverified'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
};
