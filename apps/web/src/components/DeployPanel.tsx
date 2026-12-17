import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  deployWithSafetyGate,
  inspectBundleZip,
  SCHEMA_VERSION,
  validateDeploymentPackage,
  type CaptureManifest,
  type CapturedBundle,
  type DeployWithSafetyGateResult,
  type DeploymentTargetPackage,
  type DeviceTransport,
  type DiscoveredDevice,
  type HardwareConstraints,
  type ProgressEvent,
  type ValidationReport
} from '@web-modder/core';
import { formatBytes, formatErrorWithHint } from '../utils/format';

export interface DeployPanelProps {
  transport: DeviceTransport | null;
  connectedDevice: DiscoveredDevice | null;
  constraints: HardwareConstraints | null;
  capturedBundle: CapturedBundle | null;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
}

async function readFileAsBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    const buf = await file.arrayBuffer();
    return new Uint8Array(buf);
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Failed to read file as ArrayBuffer.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('File read error.'));
    reader.readAsArrayBuffer(file);
  });
}

export const DeployPanel: React.FC<DeployPanelProps> = ({
  transport,
  connectedDevice,
  constraints,
  capturedBundle,
  onLog
}) => {
  const [importedConstraints, setImportedConstraints] = useState<HardwareConstraints | null>(null);
  const [importedManifest, setImportedManifest] = useState<CaptureManifest | null>(null);
  const [backupImportInfo, setBackupImportInfo] = useState<string | null>(null);
  const [backupImportError, setBackupImportError] = useState<string | null>(null);

  const effectiveConstraints = constraints ?? importedConstraints;
  const effectiveManifest = importedManifest ?? capturedBundle?.manifest ?? null;
  const backupDeviceMismatch = Boolean(
    effectiveManifest &&
      effectiveConstraints &&
      effectiveManifest.deviceId !== effectiveConstraints.deviceId
  );
  const verifiedManifestForTarget = backupDeviceMismatch ? null : effectiveManifest;

  const [partitionName, setPartitionName] = useState<string>('');
  const [payloadFileName, setPayloadFileName] = useState<string>('');
  const [payloadBytes, setPayloadBytes] = useState<Uint8Array | null>(null);
  const [expectedSha256, setExpectedSha256] = useState<string>('');
  const [allowProtected, setAllowProtected] = useState<boolean>(false);

  const [report, setReport] = useState<ValidationReport | null>(null);
  const [confirmationInput, setConfirmationInput] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deployResult, setDeployResult] = useState<DeployWithSafetyGateResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Pick a sensible default writable non-protected partition when constraints load
  useEffect(() => {
    if (!effectiveConstraints || effectiveConstraints.partitions.length === 0) return;
    const stillExists = effectiveConstraints.partitions.some((p) => p.name === partitionName);
    if (!stillExists) {
      const preferred =
        effectiveConstraints.partitions.find((p) => p.writable && !p.protected && !p.immutable) ??
        effectiveConstraints.partitions[0];
      if (preferred) {
        setPartitionName(preferred.name);
      }
    }
  }, [effectiveConstraints, partitionName]);

  const selectedPartition = useMemo(
    () => effectiveConstraints?.partitions.find((p) => p.name === partitionName) ?? null,
    [effectiveConstraints, partitionName]
  );

  // Force allowProtected off if partition is immutable
  useEffect(() => {
    if (selectedPartition?.immutable && allowProtected) {
      setAllowProtected(false);
    }
  }, [selectedPartition, allowProtected]);

  const buildTargetPackage = (): DeploymentTargetPackage | null => {
    if (!payloadBytes || !partitionName) return null;
    return {
      partitionName,
      fileName: payloadFileName || `${partitionName}.bin`,
      payload: payloadBytes,
      expectedSha256: expectedSha256.trim() || undefined
    };
  };

  const runValidation = async () => {
    const pkg = buildTargetPackage();
    if (!pkg || !effectiveConstraints) {
      setReport(null);
      return;
    }

    const verifiedBackupArt = verifiedManifestForTarget?.artifacts.find(
      (a) => a.partitionName === pkg.partitionName && a.verifiedReadback
    );

    const validationReport = await validateDeploymentPackage(
      pkg,
      effectiveConstraints,
      verifiedManifestForTarget,
      {
        allowProtectedPartitionWrite: selectedPartition?.immutable ? false : allowProtected,
        requireVerifiedBackup: true,
        verifiedBackupPartitionSha256: verifiedBackupArt?.sha256
      }
    );
    setReport(validationReport);
    setDeployError(null);
    setDeployResult(null);
  };

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    const run = async () => {
      if (!payloadBytes || !partitionName || !effectiveConstraints) {
        return;
      }
      const pkg: DeploymentTargetPackage = {
        partitionName,
        fileName: payloadFileName || `${partitionName}.bin`,
        payload: payloadBytes,
        expectedSha256: expectedSha256.trim() || undefined
      };
      const verifiedBackupArt = verifiedManifestForTarget?.artifacts.find(
        (a) => a.partitionName === pkg.partitionName && a.verifiedReadback
      );
      const nextReport = await validateDeploymentPackage(
        pkg,
        effectiveConstraints,
        verifiedManifestForTarget,
        {
          allowProtectedPartitionWrite: selectedPartition?.immutable ? false : allowProtected,
          requireVerifiedBackup: true,
          verifiedBackupPartitionSha256: verifiedBackupArt?.sha256
        }
      );
      if (!cancelled) {
        setReport(nextReport);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [
    payloadBytes,
    payloadFileName,
    partitionName,
    expectedSha256,
    allowProtected,
    effectiveConstraints,
    verifiedManifestForTarget,
    selectedPartition
  ]);

  const handleImportBackupFiles = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = ev.target.files;
    if (!fileList || fileList.length === 0) return;

    setBackupImportError(null);
    setBackupImportInfo(null);

    try {
      const files = Array.from(fileList);
      const zipFile = files.find((f) => f.name.toLowerCase().endsWith('.zip'));
      if (zipFile) {
        const bytes = await readFileAsBytes(zipFile);
        const inspected = await inspectBundleZip(bytes);
        setImportedManifest(inspected.manifest);
        setImportedConstraints(inspected.constraints);
        const info = `Imported verified .zip backup "${zipFile.name}" (${inspected.manifest.artifacts.length} verified partition(s) for ${inspected.constraints.deviceId}).`;
        setBackupImportInfo(info);
        onLog('info', 'backup', info);
        return;
      }

      let nextManifest: CaptureManifest | null = importedManifest;
      let nextConstraints: HardwareConstraints | null = importedConstraints;

      for (const file of files) {
        const bytes = await readFileAsBytes(file);
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        if (parsed['schemaVersion'] !== SCHEMA_VERSION) {
          throw new Error(`Unsupported schemaVersion in "${file.name}".`);
        }
        if (Array.isArray(parsed['artifacts']) && typeof parsed['captureId'] === 'string') {
          nextManifest = parsed as unknown as CaptureManifest;
        } else if (Array.isArray(parsed['partitions']) && parsed['identity']) {
          nextConstraints = parsed as unknown as HardwareConstraints;
        } else {
          throw new Error(
            `Unrecognized JSON file "${file.name}". Expected capture-manifest.json or hardware-constraints.json.`
          );
        }
      }

      setImportedManifest(nextManifest);
      setImportedConstraints(nextConstraints);
      const parts: string[] = [];
      if (nextManifest) parts.push(`manifest (${nextManifest.artifacts.length} artifacts)`);
      if (nextConstraints) parts.push(`constraints (${nextConstraints.deviceId})`);
      const info = `Imported JSON backup metadata: ${parts.join(' + ')}.`;
      setBackupImportInfo(info);
      onLog('info', 'backup', info);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBackupImportError(msg);
      onLog('error', 'backup', `Backup import failed: ${msg}`);
    }
  };

  const handlePayloadFileChange = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    setDeployError(null);
    setDeployResult(null);
    try {
      const bytes = await readFileAsBytes(file);
      setPayloadFileName(file.name);
      setPayloadBytes(bytes);
      onLog('info', 'validate', `Loaded modified image "${file.name}" (${formatBytes(bytes.byteLength)}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDeployError(msg);
    }
  };

  const handleFlash = async () => {
    const pkg = buildTargetPackage();
    if (!pkg || !effectiveConstraints || !transport || !connectedDevice) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setDeployError(null);
    setDeployResult(null);
    setProgress({
      stage: 'validate',
      artifactName: pkg.partitionName,
      bytesProcessed: 0,
      totalBytes: pkg.payload.byteLength,
      percent: 0,
      message: `Preparing safety-gated write to ${pkg.partitionName}...`
    });

    try {
      const verifiedBackupArt = verifiedManifestForTarget?.artifacts.find(
        (a) => a.partitionName === pkg.partitionName && a.verifiedReadback
      );

      const res = await deployWithSafetyGate(
        transport,
        pkg,
        effectiveConstraints,
        verifiedManifestForTarget,
        {
          allowProtectedPartitionWrite: selectedPartition?.immutable ? false : allowProtected,
          requireVerifiedBackup: true,
          verifiedBackupPartitionSha256: verifiedBackupArt?.sha256
        },
        confirmationInput,
        (ev) => setProgress(ev),
        controller.signal
      );

      setDeployResult(res);
      setProgress({
        stage: 'write',
        artifactName: pkg.partitionName,
        bytesProcessed: res.bytesWritten,
        totalBytes: res.bytesWritten,
        percent: 100,
        message: `Flashed ${pkg.partitionName} (${formatBytes(res.bytesWritten)}) with verified SHA-256 readback.`
      });
      onLog(
        'info',
        'write',
        `Safety-gated flash succeeded for ${pkg.partitionName} (${res.bytesWritten} bytes, readback=${res.readbackSha256 ?? 'n/a'}).`
      );
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setDeployError(msg);
      onLog('error', 'write', `Deployment failed: ${msg}`);
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const confirmationMatches =
    Boolean(report) && confirmationInput === report?.expectedConfirmationPhrase;
  const canFlash =
    Boolean(report?.canProceed) &&
    confirmationMatches &&
    Boolean(transport) &&
    Boolean(connectedDevice) &&
    !busy;

  return (
    <section
      className="panel"
      aria-label="Pre-Deployment Validation and USB Flash"
      data-testid="deploy-panel"
    >
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Validate &amp; Deploy Modified Build over USB</h2>
          <p className="panel-desc">
            Fail-closed safety gate verifies target identity, partition limits, erase-block
            alignment, magic header, and verified backup before any USB write.
          </p>
        </div>
      </div>

      {/* Prior Backup Import */}
      <div className="card" data-testid="backup-import-card">
        <div className="panel-header">
          <div>
            <h3 className="card-title">1. Pre-Flash Verified Backup</h3>
            <p className="panel-desc" style={{ margin: 0 }}>
              {effectiveManifest
                ? `Active verified backup: ${effectiveManifest.captureId} (${effectiveManifest.artifacts.length} partition(s)).`
                : 'Capture a backup in Stage 2 or import a prior .zip / manifest+constraints JSON bundle from an earlier session.'}
            </p>
          </div>
          {backupDeviceMismatch ? (
            <span className="pill pill--err" data-testid="backup-status-pill">
              Device Mismatch
            </span>
          ) : effectiveManifest ? (
            <span className="pill pill--ok" data-testid="backup-status-pill">
              Backup Verified
            </span>
          ) : (
            <span className="pill pill--warn" data-testid="backup-status-pill">
              Backup Required
            </span>
          )}
        </div>

        {backupDeviceMismatch && effectiveManifest && effectiveConstraints && (
          <div className="alert alert--error" role="alert" data-testid="backup-device-mismatch">
            Imported backup belongs to device{' '}
            <code className="mono">{effectiveManifest.deviceId}</code>, which does not match the
            connected target device <code className="mono">{effectiveConstraints.deviceId}</code>.
          </div>
        )}

        <label className="field">
          <span className="field-label">
            Import Prior Backup Bundle (.zip or capture-manifest.json / hardware-constraints.json)
          </span>
          <input
            type="file"
            accept=".zip,.json,application/zip,application/json"
            multiple
            className="input"
            onChange={handleImportBackupFiles}
            data-testid="import-backup-input"
          />
        </label>

        {backupImportInfo && (
          <div className="alert alert--success" data-testid="backup-import-success">
            {backupImportInfo}
          </div>
        )}
        {backupImportError && (
          <div className="alert alert--error" role="alert" data-testid="backup-import-error">
            {backupImportError}
          </div>
        )}
      </div>

      {/* Modified Package Selection */}
      <div className="card" data-testid="package-selection-card">
        <h3 className="card-title">2. Select Target Partition &amp; Modified Firmware/Software Image</h3>

        {!effectiveConstraints ? (
          <div className="alert alert--warning" data-testid="deploy-no-constraints">
            Connect a device and read hardware constraints (Stage 2) or import a prior `.zip` backup
            bundle above to validate against hardware limits.
          </div>
        ) : (
          <>
            <div className="form-grid">
              <label className="field">
                <span className="field-label">Target Partition</span>
                <select
                  className="select mono"
                  value={partitionName}
                  onChange={(e) => setPartitionName(e.target.value)}
                  data-testid="target-partition-select"
                >
                  {effectiveConstraints.partitions.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name} — max {formatBytes(p.maxBytes)}
                      {p.immutable ? ' [IMMUTABLE]' : p.protected ? ' [PROTECTED]' : ''}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">Modified Firmware / Software Image File</span>
                <input
                  type="file"
                  className="input"
                  onChange={handlePayloadFileChange}
                  data-testid="payload-file-input"
                />
              </label>

              <label className="field">
                <span className="field-label">Expected Payload SHA-256 (optional)</span>
                <input
                  type="text"
                  className="input input--mono"
                  value={expectedSha256}
                  onChange={(e) => setExpectedSha256(e.target.value)}
                  placeholder="Optional 64-char hex checksum"
                  data-testid="expected-sha256-input"
                />
              </label>
            </div>

            {payloadBytes && (
              <div className="pill-row" data-testid="selected-payload-meta">
                <span className="pill pill--info">
                  File: {payloadFileName} ({formatBytes(payloadBytes.byteLength)} / {payloadBytes.byteLength} B)
                </span>
                {selectedPartition && (
                  <span className="pill pill--muted">
                    Limit: {formatBytes(selectedPartition.maxBytes)} · Align:{' '}
                    {effectiveConstraints.storage.requireEraseBlockAlignment
                      ? `${selectedPartition.eraseBlockBytes} B erase`
                      : `${selectedPartition.pageSizeBytes} B page`}
                  </span>
                )}
              </div>
            )}

            <div className="btn-row" style={{ justifyContent: 'space-between' }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowProtected}
                  disabled={!selectedPartition || selectedPartition.immutable}
                  onChange={(e) => setAllowProtected(e.target.checked)}
                  data-testid="allow-protected-toggle"
                />
                <span>
                  Allow protected partition overwrite
                  {selectedPartition?.immutable ? ' (Disabled: partition is hardware-immutable)' : ''}
                </span>
              </label>

              <button
                type="button"
                className="btn btn--sm"
                disabled={!payloadBytes || busy}
                onClick={runValidation}
                data-testid="revalidate-btn"
              >
                Re-run Safety Checks
              </button>
            </div>
          </>
        )}
      </div>

      {/* Validation Safety Table */}
      {report && (
        <div className="card" data-testid="validation-report-card">
          <div className="panel-header">
            <div>
              <h3 className="card-title">3. Pre-Deployment Hardware Safety Gate</h3>
              <div className="mono" style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                Payload SHA-256: {report.computedPayloadSha256}
              </div>
            </div>
            <span
              className={`pill ${report.canProceed ? 'pill--ok' : 'pill--err'}`}
              data-testid="validation-overall-badge"
            >
              {report.canProceed ? 'PASSED — SAFE TO AUTHORIZE' : 'BLOCKED — SAFETY CHECK FAILED'}
            </span>
          </div>

          {report.blockingReasons.length > 0 && (
            <div className="alert alert--error" role="alert" data-testid="validation-blocking-reasons">
              <div className="alert-title">Blocking Safety Violations</div>
              <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
                {report.blockingReasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            </div>
          )}

          {report.warnings.length > 0 && (
            <div className="alert alert--warning" data-testid="validation-warnings">
              {report.warnings.map((w, idx) => (
                <div key={idx}>{w}</div>
              ))}
            </div>
          )}

          <div className="table-wrap">
            <table className="data-table" data-testid="validation-checks-table">
              <thead>
                <tr>
                  <th>Check</th>
                  <th>Status</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {report.checks.map((chk) => (
                  <tr key={chk.id} data-testid={`check-row-${chk.id}`}>
                    <td style={{ fontWeight: 600 }}>{chk.label}</td>
                    <td>
                      <span
                        className={`pill ${
                          !chk.passed
                            ? 'pill--err'
                            : chk.severity === 'warning'
                              ? 'pill--warn'
                              : 'pill--ok'
                        }`}
                      >
                        {!chk.passed ? 'FAIL' : chk.severity === 'warning' ? 'WARN' : 'PASS'}
                      </span>
                    </td>
                    <td>{chk.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Explicit Confirmation Gate */}
          <div className="card" style={{ background: 'var(--bg-surface)' }} data-testid="confirmation-gate">
            <label className="field">
              <span className="field-label">
                Type exact confirmation phrase{' '}
                <code className="mono" data-testid="expected-confirmation-phrase">
                  {report.expectedConfirmationPhrase}
                </code>{' '}
                to enable flashing:
              </span>
              <input
                type="text"
                className="input input--mono"
                value={confirmationInput}
                onChange={(e) => setConfirmationInput(e.target.value)}
                placeholder={report.expectedConfirmationPhrase}
                data-testid="confirmation-phrase-input"
              />
            </label>

            {!connectedDevice && (
              <div className="alert alert--warning" data-testid="flash-requires-device-notice">
                Connect the target USB device in Stage 1 before executing the flash write.
              </div>
            )}

            <div className="btn-row">
              <button
                type="button"
                className="btn btn--danger"
                disabled={!canFlash}
                onClick={handleFlash}
                data-testid="flash-usb-btn"
              >
                Flash to USB Device
              </button>
              {busy && (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => abortRef.current?.abort()}
                  data-testid="cancel-flash-btn"
                >
                  Abort
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {progress && (
        <div className="progress-wrap" data-testid="deploy-progress">
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
            <span>{progress.message}</span>
            <span className="mono">{progress.percent}%</span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progress.percent}%` }} />
          </div>
        </div>
      )}

      {deployError && (
        <div className="alert alert--error" role="alert" data-testid="deploy-error">
          {deployError}
        </div>
      )}

      {deployResult && (
        <div className="alert alert--success" data-testid="deploy-success">
          <div className="alert-title">USB Flash &amp; Read-Back Verification Complete</div>
          <div>
            Wrote <span className="mono">{formatBytes(deployResult.bytesWritten)}</span> (
            <span className="mono">{deployResult.bytesWritten}</span> bytes) to{' '}
            <span className="mono">{partitionName}</span>.
          </div>
          {deployResult.readbackSha256 && (
            <div className="mono" style={{ fontSize: '0.78rem' }} data-testid="deploy-readback-sha">
              Verified Read-Back SHA-256: {deployResult.readbackSha256}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
