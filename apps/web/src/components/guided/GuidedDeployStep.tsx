import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  classifyTransportFailure,
  deployWithSafetyGate,
  inspectBundleZip,
  sha256Hex,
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
import { resolveFallbackGuidance } from '../../guided/fallbackMatrix';
import {
  createDiagnosticErrorEvent,
  type DiagnosticErrorEvent
} from '../../guided/diagnostics';
import {
  formatFriendlyPartitionName,
  getPartitionSafetyClass,
  translateValidationChecks
} from '../../guided/plainLanguage';
import type {
  EnvironmentProbeState,
  FallbackAction,
  FallbackScenarioId,
  PreparedModState
} from '../../guided/types';
import { formatBytes, triggerDelayedBlobDownload } from '../../utils/format';
import { FallbackGuidanceCard } from './FallbackGuidanceCard';

export interface GuidedDeployStepProps {
  transport: DeviceTransport | null;
  connectedDevice: DiscoveredDevice | null;
  constraints: HardwareConstraints | null;
  capturedBundle: CapturedBundle | null;
  preparedMod: PreparedModState | null;
  probeState: EnvironmentProbeState;
  onPreparedModChange: (mod: PreparedModState | null) => void;
  onBackToConnect: () => void;
  onBackToCapture: () => void;
  onBackToMod: () => void;
  onRecordError?: (event: DiagnosticErrorEvent) => void;
  onOpenDebugReport?: () => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Could not read the selected file.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('File read error.'));
    reader.readAsArrayBuffer(file);
  });
}

export const GuidedDeployStep: React.FC<GuidedDeployStepProps> = ({
  transport,
  connectedDevice,
  constraints,
  capturedBundle,
  preparedMod,
  probeState,
  onPreparedModChange,
  onBackToConnect,
  onBackToCapture,
  onBackToMod,
  onRecordError,
  onOpenDebugReport,
  onLog
}) => {
  const [importedManifest, setImportedManifest] = useState<CaptureManifest | null>(null);
  const [importedConstraints, setImportedConstraints] = useState<HardwareConstraints | null>(null);
  const [importedArtifacts, setImportedArtifacts] = useState<Map<string, Uint8Array> | null>(null);
  const [backupImportMessage, setBackupImportMessage] = useState<string | null>(null);
  const [backupImportError, setBackupImportError] = useState<string | null>(null);

  const effectiveManifest = importedManifest ?? capturedBundle?.manifest ?? null;
  const effectiveArtifacts = importedArtifacts ?? capturedBundle?.artifacts ?? null;

  const targetDeviceId = constraints?.deviceId ?? connectedDevice?.id ?? null;

  const matchingCapturedConstraints =
    capturedBundle?.constraints &&
    (!targetDeviceId || capturedBundle.constraints.deviceId === targetDeviceId)
      ? capturedBundle.constraints
      : null;

  const matchingImportedConstraints =
    importedConstraints &&
    (!targetDeviceId || importedConstraints.deviceId === targetDeviceId)
      ? importedConstraints
      : null;

  const effectiveConstraints =
    constraints ?? matchingCapturedConstraints ?? matchingImportedConstraints ?? null;

  const backupDeviceMismatch = Boolean(
    effectiveManifest &&
      ((constraints && effectiveManifest.deviceId !== constraints.deviceId) ||
        (connectedDevice && effectiveManifest.deviceId !== connectedDevice.id) ||
        (effectiveConstraints && effectiveManifest.deviceId !== effectiveConstraints.deviceId))
  );
  const verifiedManifestForTarget = backupDeviceMismatch ? null : effectiveManifest;

  const [targetPartitionName, setTargetPartitionName] = useState<string>(
    () => preparedMod?.partitionName ?? ''
  );
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [confirmationInput, setConfirmationInput] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [deployResult, setDeployResult] = useState<DeployWithSafetyGateResult | null>(null);
  const [fallbackScenario, setFallbackScenario] = useState<FallbackScenarioId | null>(null);
  const [fallbackDetail, setFallbackDetail] = useState<string | undefined>(undefined);
  const [usbStickSavedMsg, setUsbStickSavedMsg] = useState<string | null>(null);
  const [usbStickError, setUsbStickError] = useState<string | null>(null);
  const [, setConnectionEpoch] = useState<number>(0);
  const abortRef = useRef<AbortController | null>(null);

  // Sync partition name from preparedMod or pick a sensible writable non-protected default
  useEffect(() => {
    if (preparedMod?.partitionName) {
      setTargetPartitionName(preparedMod.partitionName);
      return;
    }
    if (!effectiveConstraints || effectiveConstraints.partitions.length === 0) return;
    const exists = effectiveConstraints.partitions.some((p) => p.name === targetPartitionName);
    if (!exists) {
      const preferred =
        effectiveConstraints.partitions.find(
          (p) => getPartitionSafetyClass(p) === 'safe-to-mod'
        ) ?? effectiveConstraints.partitions[0];
      if (preferred) {
        setTargetPartitionName(preferred.name);
      }
    }
  }, [effectiveConstraints, preparedMod?.partitionName, targetPartitionName]);

  const selectedPartition = useMemo(
    () => effectiveConstraints?.partitions.find((p) => p.name === targetPartitionName) ?? null,
    [effectiveConstraints, targetPartitionName]
  );

  // Determine whether a verified backup artifact exists for restoring
  const restorableBackupCandidate = useMemo(() => {
    if (!verifiedManifestForTarget || !effectiveArtifacts || !effectiveConstraints) {
      return null;
    }

    const findRestorableForPartition = (partName: string) => {
      const partition = effectiveConstraints.partitions.find((p) => p.name === partName);
      if (!partition || getPartitionSafetyClass(partition) !== 'safe-to-mod') return null;
      const meta = verifiedManifestForTarget.artifacts.find(
        (a) => a.partitionName === partName && a.verifiedReadback
      );
      if (!meta) return null;
      const bytes = effectiveArtifacts.get(meta.fileName);
      if (!bytes) return null;
      return { partition, meta, bytes };
    };

    if (targetPartitionName) {
      const exact = findRestorableForPartition(targetPartitionName);
      if (exact) return exact;
    }

    for (const part of effectiveConstraints.partitions) {
      const candidate = findRestorableForPartition(part.name);
      if (candidate) return candidate;
    }
    return null;
  }, [effectiveArtifacts, effectiveConstraints, targetPartitionName, verifiedManifestForTarget]);

  const activePackage: DeploymentTargetPackage | null = useMemo(() => {
    if (!preparedMod || !preparedMod.payload || !targetPartitionName) return null;
    return {
      partitionName: targetPartitionName,
      fileName: preparedMod.fileName || `${targetPartitionName}.bin`,
      payload: preparedMod.payload
    };
  }, [preparedMod, targetPartitionName]);

  // Run fail-closed validation automatically whenever inputs change
  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setDeployResult(null);

    if (!activePackage || !effectiveConstraints) {
      return;
    }

    const run = async () => {
      const verifiedBackupArt = verifiedManifestForTarget?.artifacts.find(
        (a) => a.partitionName === activePackage.partitionName && a.verifiedReadback
      );

      const nextReport = await validateDeploymentPackage(
        activePackage,
        effectiveConstraints,
        verifiedManifestForTarget,
        {
          allowProtectedPartitionWrite: false,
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
  }, [activePackage, effectiveConstraints, verifiedManifestForTarget]);

  const plainChecks = useMemo(() => {
    if (!report || !effectiveConstraints) return [];
    return translateValidationChecks(report, effectiveConstraints, targetPartitionName);
  }, [effectiveConstraints, report, targetPartitionName]);

  const fallbackCard = useMemo(() => {
    if (!fallbackScenario) return null;
    const origin =
      typeof window !== 'undefined' && window.location?.origin ? window.location.origin : undefined;
    return resolveFallbackGuidance(fallbackScenario, {
      osBrand: probeState.osBrand,
      browserBrand: probeState.browserBrand,
      origin,
      errorDetail: fallbackDetail
    });
  }, [fallbackDetail, fallbackScenario, probeState.browserBrand, probeState.osBrand]);

  const handleImportBackupZip = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    setBackupImportError(null);
    setBackupImportMessage(null);
    try {
      const bytes = await readFileBytes(file);
      const inspected = await inspectBundleZip(bytes);
      setImportedManifest(inspected.manifest);
      setImportedConstraints(inspected.constraints);
      setImportedArtifacts(inspected.artifacts);
      setBackupImportMessage(
        `Loaded backup "${file.name}" (${inspected.manifest.artifacts.length} verified area${inspected.manifest.artifacts.length === 1 ? '' : 's'}).`
      );
      onLog(
        'info',
        'backup',
        `Loaded backup archive "${file.name}" (${inspected.manifest.artifacts.length} areas).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBackupImportError(
        `Could not open that backup file (${msg}). Make sure you chose a WebModder .zip backup.`
      );
      onLog('error', 'backup', `Backup .zip load failed: ${msg}`);
    }
  };

  const handleSelectModFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file || !targetPartitionName) return;
    setFallbackScenario(null);
    setDeployResult(null);
    try {
      const bytes = await readFileBytes(file);
      const sha256 = await sha256Hex(bytes);
      onPreparedModChange({
        partitionName: targetPartitionName,
        source: 'uploaded-file',
        fileName: file.name,
        payload: bytes,
        sha256,
        summary: `Selected "${file.name}" (${formatBytes(bytes.byteLength)})`
      });
      setConfirmationInput('');
      onLog('info', 'validate', `Selected mod file "${file.name}" in Step 5.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFallbackScenario('unknown-error');
      setFallbackDetail(msg);
    }
  };

  const handleReconnectDevice = useCallback(async (): Promise<boolean> => {
    if (!transport || !connectedDevice) {
      onBackToConnect();
      return false;
    }
    if (transport.isConnected()) {
      setConnectionEpoch((c) => c + 1);
      return true;
    }
    setBusy(true);
    try {
      await transport.connect(connectedDevice.id);
      setConnectionEpoch((c) => c + 1);
      setFallbackScenario(null);
      setFallbackDetail(undefined);
      onLog('info', 'connect', 'Reconnected USB device cleanly.');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setConnectionEpoch((c) => c + 1);
      setFallbackScenario('disconnected-mid-write');
      setFallbackDetail(msg);
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'reconnect',
          scenarioId: 'disconnected-mid-write',
          transportKind: transport.kind,
          deviceId: connectedDevice.id
        })
      );
      onLog('warn', 'connect', `Could not reconnect automatically: ${msg}`);
      onBackToConnect();
      return false;
    } finally {
      setBusy(false);
    }
  }, [connectedDevice, onBackToConnect, onLog, transport]);

  const handleRestoreOriginalBackup = useCallback(async () => {
    if (backupDeviceMismatch || !verifiedManifestForTarget || !restorableBackupCandidate) return;

    if (transport && connectedDevice && !transport.isConnected()) {
      const reconnected = await handleReconnectDevice();
      if (!reconnected) {
        return;
      }
    }

    const { partition, meta, bytes } = restorableBackupCandidate;
    setTargetPartitionName(partition.name);
    setConfirmationInput('');
    setDeployResult(null);
    setFallbackScenario(null);
    setFallbackDetail(undefined);
    onPreparedModChange({
      partitionName: partition.name,
      source: 'backup-restore',
      fileName: meta.fileName,
      payload: bytes,
      sha256: meta.sha256,
      summary: `Original verified backup for "${formatFriendlyPartitionName(partition.name, partition.kind)}" ready to restore.`
    });
    onLog(
      'info',
      'restore',
      `Loaded original verified backup for ${partition.name} (${formatBytes(bytes.byteLength)}).`
    );
  }, [
    backupDeviceMismatch,
    connectedDevice,
    handleReconnectDevice,
    onLog,
    onPreparedModChange,
    restorableBackupCandidate,
    transport,
    verifiedManifestForTarget
  ]);

  const isOfflineTransport = connectedDevice?.transportKind === 'offline-file';
  const usbUpdateFileName =
    effectiveConstraints?.usbUpdateFileName || activePackage?.fileName || 'update.bin';
  const supportsDirectoryPicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';

  const buildCarInstallGuideText = () =>
    [
      'WebModder — Car / Device USB Flash Drive Install Guide',
      '======================================================',
      `Update File Name: ${usbUpdateFileName}`,
      `Target Device:    ${effectiveConstraints?.identity.product || targetDeviceId || 'Connected Device'}`,
      `Payload SHA-256:  ${report?.computedPayloadSha256 ?? ''}`,
      '',
      'Steps to install safely:',
      '1. Format an empty USB flash drive as FAT32 (use a reliable 8 GB - 32 GB stick).',
      `2. Copy "${usbUpdateFileName}" directly to the TOP (root) folder of the USB flash drive.`,
      '3. Keep your original WebModder .zip backup safely on your computer or Google Drive.',
      '4. Turn your car key / accessory power ON (keep engine or battery stable — never turn off power mid-update).',
      '5. Plug the USB flash drive into your car media player’s USB port and follow its on-screen update prompt (or open Settings -> System Update).'
    ].join('\n');

  const handleDownloadUsbStickFile = () => {
    if (!activePackage || !report?.canProceed || !confirmationMatches) return;
    setUsbStickError(null);
    triggerDelayedBlobDownload(
      new Blob([activePackage.payload as BlobPart], { type: 'application/octet-stream' }),
      usbUpdateFileName,
      10_000
    );
    setUsbStickSavedMsg(
      `Saved "${usbUpdateFileName}" (${formatBytes(activePackage.payload.byteLength)}). Copy it to the top folder of a FAT32 USB flash drive and keep power steady while updating.`
    );
    onLog('info', 'export', `Prepared USB flash drive update "${usbUpdateFileName}".`);
  };

  const handleWriteToUsbFolder = async () => {
    if (!activePackage || !report?.canProceed || !confirmationMatches) return;
    setUsbStickError(null);
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker?: (opts?: { mode?: string }) => Promise<{
            getFileHandle(name: string, opts?: { create?: boolean }): Promise<{
              createWritable(): Promise<{
                write(data: Uint8Array | string): Promise<void>;
                close(): Promise<void>;
              }>;
            }>;
          }>;
        }
      ).showDirectoryPicker;
      if (!picker) {
        handleDownloadUsbStickFile();
        return;
      }
      const dirHandle = await picker({ mode: 'readwrite' });
      const fwHandle = await dirHandle.getFileHandle(usbUpdateFileName, { create: true });
      const fwStream = await fwHandle.createWritable();
      await fwStream.write(activePackage.payload);
      await fwStream.close();

      const guideHandle = await dirHandle.getFileHandle('HOW_TO_INSTALL_IN_CAR.txt', { create: true });
      const guideStream = await guideHandle.createWritable();
      await guideStream.write(buildCarInstallGuideText());
      await guideStream.close();

      setUsbStickSavedMsg(
        `Wrote "${usbUpdateFileName}" and HOW_TO_INSTALL_IN_CAR.txt directly onto your chosen USB flash drive!`
      );
      onLog('info', 'write', `Wrote "${usbUpdateFileName}" directly to USB flash drive folder.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/abort|cancel/i.test(msg)) {
        setUsbStickError(`Could not write to USB folder (${msg}). Use "Download Update File for USB Stick" instead.`);
      }
    }
  };

  const handleInstallSafely = async () => {
    if (
      backupDeviceMismatch ||
      !verifiedManifestForTarget ||
      !activePackage ||
      !effectiveConstraints ||
      !transport ||
      !connectedDevice
    ) {
      return;
    }
    if (!transport.isConnected()) {
      setConnectionEpoch((c) => c + 1);
      setFallbackScenario('disconnected-mid-write');
      return;
    }
    if (!report?.canProceed || confirmationInput !== report.expectedConfirmationPhrase) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setFallbackScenario(null);
    setFallbackDetail(undefined);
    setDeployResult(null);
    setProgress({
      stage: 'validate',
      artifactName: activePackage.partitionName,
      bytesProcessed: 0,
      totalBytes: activePackage.payload.byteLength,
      percent: 0,
      message: 'Checking safety rules before installing...'
    });

    try {
      const verifiedBackupArt = verifiedManifestForTarget?.artifacts.find(
        (a) => a.partitionName === activePackage.partitionName && a.verifiedReadback
      );

      const res = await deployWithSafetyGate(
        transport,
        activePackage,
        effectiveConstraints,
        verifiedManifestForTarget,
        {
          allowProtectedPartitionWrite: false,
          requireVerifiedBackup: true,
          verifiedBackupPartitionSha256: verifiedBackupArt?.sha256
        },
        confirmationInput,
        (ev) => {
          const areaName = formatFriendlyPartitionName(activePackage.partitionName);
          setProgress({
            ...ev,
            message:
              ev.stage === 'verify'
                ? `Verifying safety fingerprint on ${areaName}...`
                : ev.stage === 'write'
                  ? `Installing safely to ${areaName}...`
                  : `Checking ${areaName}...`
          });
        },
        controller.signal
      );

      setDeployResult(res);
      setProgress({
        stage: 'verify',
        artifactName: activePackage.partitionName,
        bytesProcessed: res.bytesWritten,
        totalBytes: res.bytesWritten,
        percent: 100,
        message: 'Installed and verified!'
      });
      onLog(
        'info',
        'write',
        `Guided install succeeded for ${activePackage.partitionName} (${formatBytes(res.bytesWritten)}).`
      );
    } catch (err) {
      setConnectionEpoch((c) => c + 1);
      const classified = classifyTransportFailure(err, {
        osBrand: probeState.osBrand,
        transportKind: transport.kind,
        stage: 'write',
        protocol: connectedDevice.chipset.protocol,
        supportLevel: connectedDevice.chipset.supportLevel
      });
      setFallbackScenario(classified.scenarioId);
      setFallbackDetail(err instanceof Error ? err.message : String(err));
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'write',
          scenarioId: classified.scenarioId,
          transportKind: transport.kind,
          deviceId: connectedDevice.id
        })
      );
      onLog('error', 'write', classified.plainSummary);
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const handleFallbackAction = (action: FallbackAction) => {
    switch (action.kind) {
      case 'restore-backup':
        void handleRestoreOriginalBackup();
        break;
      case 'retry-operation':
        setFallbackScenario(null);
        void handleInstallSafely();
        break;
      case 'retry-scan':
        if (connectedDevice && transport && !transport.isConnected()) {
          void handleReconnectDevice();
        } else {
          onBackToConnect();
        }
        break;
      default:
        break;
    }
  };

  const isTransportConnected = Boolean(transport?.isConnected());
  const isSelectedPartitionLocked = Boolean(
    selectedPartition && getPartitionSafetyClass(selectedPartition) !== 'safe-to-mod'
  );
  const hasVerifiedBackupForTarget = Boolean(
    verifiedManifestForTarget &&
      verifiedManifestForTarget.artifacts.some(
        (a) => a.partitionName === targetPartitionName && a.verifiedReadback
      )
  );
  const confirmationMatches =
    Boolean(report) && confirmationInput === report?.expectedConfirmationPhrase;

  const canFlash =
    Boolean(report?.canProceed) &&
    hasVerifiedBackupForTarget &&
    !backupDeviceMismatch &&
    !isSelectedPartitionLocked &&
    confirmationMatches &&
    Boolean(transport) &&
    Boolean(connectedDevice) &&
    isTransportConnected &&
    !busy;

  const progressPct = progress ? Math.max(0, Math.min(100, Math.round(progress.percent))) : 0;

  return (
    <section
      className="guided-panel"
      aria-label="Step 5: Install Safely over USB"
      data-testid="guided-deploy-step"
    >
      <div className="guided-hero">
        <div className="guided-hero-copy">
          <span className="guided-step-kicker">Step 5 of 5</span>
          <h2 className="guided-h2">Install Safely over USB</h2>
          <p className="guided-lead">
            WebModder runs 9 automatic safety checks first, confirms your original backup is ready,
            and verifies every byte after writing.
          </p>
        </div>
        <div className="guided-hero-art" aria-hidden="true">
          <svg width="96" height="76" viewBox="0 0 96 76" fill="none">
            <path
              d="M48 8l28 11v18c0 17-11.5 29-28 34C31.5 66 20 54 20 37V19L48 8z"
              fill="rgba(20, 184, 166, 0.18)"
              stroke="#2dd4bf"
              strokeWidth="2.2"
            />
            <path
              d="M49 23L38 40h10l-2 15 12-18H48l1-14z"
              fill="#5eead4"
            />
          </svg>
        </div>
      </div>

      {/* 1. Backup Check Card */}
      <div
        className={`guided-card ${
          backupDeviceMismatch || !verifiedManifestForTarget || !hasVerifiedBackupForTarget
            ? 'guided-card--warn'
            : 'guided-card--ok'
        }`}
        data-testid="guided-backup-check-card"
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
          <div>
            <h3 className="guided-card-title">1. Safety Backup Check</h3>
            <p className="guided-body-text">
              {backupDeviceMismatch
                ? 'That backup file belongs to a different device, so installing is blocked for safety.'
                : verifiedManifestForTarget && verifiedManifestForTarget.artifacts.length > 0
                  ? `Your original backup is verified (${verifiedManifestForTarget.artifacts.length} area${verifiedManifestForTarget.artifacts.length === 1 ? '' : 's'}).`
                  : 'A verified backup of this device is required before any update can be installed.'}
            </p>
          </div>
          <span
            className={`pill ${
              backupDeviceMismatch
                ? 'pill--err'
                : verifiedManifestForTarget && verifiedManifestForTarget.artifacts.length > 0
                  ? 'pill--ok'
                  : 'pill--warn'
            }`}
            data-testid="guided-backup-status-badge"
          >
            {backupDeviceMismatch
              ? 'Different Device Backup'
              : verifiedManifestForTarget && verifiedManifestForTarget.artifacts.length > 0
                ? 'Safety Backup Ready'
                : 'Backup Needed'}
          </span>
        </div>

        <div className="guided-action-stack">
          {(!verifiedManifestForTarget || verifiedManifestForTarget.artifacts.length === 0) && (
            <button
              type="button"
              className="btn btn--soft"
              onClick={onBackToCapture}
              data-testid="guided-go-capture-btn"
            >
              Go to Step 2: Save Backup
            </button>
          )}

          {restorableBackupCandidate && (
            <button
              type="button"
              className="btn btn--soft"
              disabled={busy}
              onClick={() => void handleRestoreOriginalBackup()}
              data-testid="guided-restore-backup-btn"
            >
              Restore Original Backup ({formatFriendlyPartitionName(restorableBackupCandidate.partition.name)})
            </button>
          )}
        </div>

        <label className="field">
          <span className="field-label">Or load a saved backup file (.zip) from earlier</span>
          <input
            type="file"
            accept=".zip,application/zip"
            className="guided-file-input"
            disabled={busy}
            onChange={(e) => void handleImportBackupZip(e)}
            data-testid="guided-import-backup-input"
          />
        </label>

        {backupImportMessage && (
          <div className="alert alert--success" data-testid="guided-import-backup-success">
            {backupImportMessage}
          </div>
        )}
        {backupImportError && (
          <div className="alert alert--error" role="alert" data-testid="guided-import-backup-error">
            {backupImportError}
          </div>
        )}
      </div>

      {/* 2. Target Area & File Selection */}
      {effectiveConstraints && (
        <div className="guided-card" data-testid="guided-deploy-target-card">
          <h3 className="guided-card-title">2. Choose What to Install</h3>

          <div className="guided-grid-2">
            <label className="field">
              <span className="field-label">Area on Your Device</span>
              <select
                className="guided-input"
                value={targetPartitionName}
                disabled={busy}
                onChange={(e) => {
                  const nextName = e.target.value;
                  setTargetPartitionName(nextName);
                  setConfirmationInput('');
                  if (preparedMod && preparedMod.partitionName !== nextName) {
                    onPreparedModChange({
                      ...preparedMod,
                      partitionName: nextName
                    });
                  }
                }}
                data-testid="guided-deploy-partition-select"
              >
                {effectiveConstraints.partitions.map((p) => {
                  const sc = getPartitionSafetyClass(p);
                  const suffix =
                    sc === 'immutable'
                      ? ' (Cannot be changed)'
                      : sc === 'protected'
                        ? ' (Locked for safety)'
                        : sc === 'read-only'
                          ? ' (Backup only)'
                          : '';
                  return (
                    <option key={p.name} value={p.name}>
                      {formatFriendlyPartitionName(p.name, p.kind)} — up to {formatBytes(p.maxBytes)}
                      {suffix}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="field">
              <span className="field-label">Update / Mod File (.bin or .zip)</span>
              <input
                type="file"
                accept=".bin,.zip,.img,application/zip,application/octet-stream"
                className="guided-file-input"
                disabled={busy}
                onChange={(e) => void handleSelectModFile(e)}
                data-testid="guided-deploy-file-input"
              />
            </label>
          </div>

          {activePackage ? (
            <div className="pill-row" data-testid="guided-selected-update-pill">
              <span className="pill pill--info">
                Ready to check: {activePackage.fileName} ({formatBytes(activePackage.payload.byteLength)})
              </span>
              {preparedMod?.source === 'backup-restore' && (
                <span className="pill pill--ok">Original Backup Selected</span>
              )}
            </div>
          ) : (
            <div className="guided-action-stack">
              <p className="guided-muted-text">
                No update file selected yet. Pick a file above, click “Restore Original Backup”, or
                create a safe customization in Step 3.
              </p>
              <button
                type="button"
                className="btn btn--soft btn--sm"
                onClick={onBackToMod}
                data-testid="guided-go-mod-btn"
              >
                Go to Step 3: Customize
              </button>
            </div>
          )}

          {isSelectedPartitionLocked && (
            <div
              className="guided-fallback guided-fallback--warning"
              data-testid="guided-deploy-locked-notice"
            >
              <div className="alert-title">This area is locked for your device’s safety</div>
              <p className="guided-body-text">
                Guided Mode protects startup and permanent factory memory so your device can always
                turn on. Pick a “Safe to customize” area instead.
              </p>
            </div>
          )}
        </div>
      )}

      {/* 3. Plain-Language 9-Check Safety Checklist */}
      {report && (
        <div className="guided-card" data-testid="guided-safety-gate-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
            <h3 className="guided-card-title">3. Automatic Safety Checklist (9 Checks)</h3>
            <span
              className={`pill ${report.canProceed ? 'pill--ok' : 'pill--err'}`}
              data-testid="guided-validation-overall-badge"
            >
              {report.canProceed ? 'All 9 Checks Passed' : 'Stopped for Safety'}
            </span>
          </div>

          <div className="guided-check-list" data-testid="guided-safety-checklist">
            {plainChecks.map((chk) => (
              <div
                key={chk.id}
                className={`guided-check-row ${
                  chk.passed ? 'guided-check-row--pass' : 'guided-check-row--fail'
                }`}
                data-testid={`guided-check-${chk.id}`}
              >
                <span
                  aria-hidden="true"
                  style={{
                    color: chk.passed ? '#34d399' : '#f87171',
                    fontWeight: 700,
                    fontSize: '1rem',
                    lineHeight: 1.4
                  }}
                >
                  {chk.passed ? '✓' : '✕'}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 700 }}>{chk.label}</div>
                  <div className="guided-muted-text">{chk.explanation}</div>
                  {!chk.passed && chk.fixAction && (
                    <div
                      className="guided-muted-text"
                      style={{ color: '#fde68a', marginTop: '4px' }}
                    >
                      How to fix: {chk.fixAction}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* 4. Final 3-Item Safety Reminder & Confirmation Code */}
          <div
            className="guided-card"
            style={{ background: '#101827' }}
            data-testid="guided-confirmation-box"
          >
            <h4 className="guided-card-title">4. Final Safety Confirmation</h4>
            <ol className="guided-steps-list">
              <li>Keep the USB cable plugged in until installing finishes.</li>
              <li>Do not turn off power on your device.</li>
              <li>Your original backup is safe if you ever want to restore it.</li>
            </ol>

            {!connectedDevice && (
              <div className="alert alert--warning" data-testid="guided-deploy-needs-device">
                Connect your USB device in Step 1 before installing.
                <div style={{ marginTop: '8px' }}>
                  <button
                    type="button"
                    className="btn btn--soft btn--sm"
                    onClick={onBackToConnect}
                  >
                    Go to Step 1: Connect Device
                  </button>
                </div>
              </div>
            )}

            {connectedDevice && !isTransportConnected && (
              <div className="alert alert--warning" data-testid="guided-reconnect-usb-notice">
                <strong>Reconnect USB Cable</strong> — Your device connection was interrupted.
                Plug the USB cable firmly back in before installing.
                <div style={{ marginTop: '8px' }}>
                  <button
                    type="button"
                    className="btn btn--soft btn--sm"
                    disabled={busy}
                    onClick={() => void handleReconnectDevice()}
                    data-testid="guided-reconnect-usb-btn"
                  >
                    Reconnect USB Cable
                  </button>
                </div>
              </div>
            )}

            <div className="field">
              <span className="field-label">
                Type this exact safety confirmation code to unlock the install button:
              </span>
              <code
                className="guided-confirm-code"
                data-testid="guided-expected-confirm-phrase"
              >
                {report.expectedConfirmationPhrase}
              </code>
              <input
                type="text"
                className="guided-input guided-input--mono"
                value={confirmationInput}
                disabled={busy || !report.canProceed}
                onChange={(e) => setConfirmationInput(e.target.value)}
                placeholder={report.expectedConfirmationPhrase}
                aria-label="Safety confirmation code"
                data-testid="guided-confirm-phrase-input"
              />
            </div>

            <div className="guided-action-stack">
              <button
                type="button"
                className="btn--cta-primary"
                disabled={!canFlash}
                onClick={() => void handleInstallSafely()}
                data-testid="guided-flash-btn"
              >
                {busy
                  ? 'Installing Safely...'
                  : isOfflineTransport
                    ? 'Verify & Stage Update Package'
                    : 'Install Update Safely'}
              </button>

              {busy && (
                <button
                  type="button"
                  className="btn btn--danger"
                  onClick={() => abortRef.current?.abort()}
                  data-testid="guided-cancel-flash-btn"
                >
                  Stop Safely
                </button>
              )}
            </div>

            {report.canProceed && activePackage && (() => {
              const isConfigIniUpdate = usbUpdateFileName.toLowerCase().endsWith('.ini');
              return (
              <div
                className="guided-card"
                style={{ background: '#0f1928', marginTop: '6px' }}
                data-testid="guided-usb-stick-deploy-card"
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <h4 className="guided-card-title" style={{ fontSize: '0.98rem' }}>
                    {isConfigIniUpdate
                      ? 'Save Config.ini to Your USB Flash Drive (Car Factory Menu Import)'
                      : isOfflineTransport
                        ? 'Copy to Your USB Flash Drive (Car Radio Install)'
                        : 'Or Save Update File for a USB Flash Drive'}
                  </h4>
                  <span className="pill pill--info">{usbUpdateFileName}</span>
                </div>
                {isConfigIniUpdate ? (
                  <>
                    <p className="guided-muted-text">
                      Save your edited <strong>{usbUpdateFileName}</strong> back onto a FAT32 USB
                      flash drive and import it cleanly from your car screen’s Factory Settings menu:
                    </p>
                    <ol className="guided-steps-list">
                      <li>
                        Plug your FAT32 USB flash drive into your computer and click{' '}
                        <strong>Save Directly to USB Flash Drive Folder</strong> (or copy{' '}
                        <strong>{usbUpdateFileName}</strong> to the top/root folder of the USB stick).
                      </li>
                      <li>Plug the USB flash drive into your car radio’s USB port.</li>
                      <li>
                        On your car screen, open <strong>Settings -&gt; Factory Settings</strong> (
                        <em>Configuração de fábrica</em>) -&gt; enter your factory password (e.g.{' '}
                        <strong>113266</strong>) -&gt; tap <strong>Import config file</strong> (
                        <em>importar arquivo de configuração</em>), then save/restart your radio.
                      </li>
                    </ol>
                  </>
                ) : (
                  <>
                    <p className="guided-muted-text">
                      For car screens that update from a USB thumb drive instead of a laptop cable, save{' '}
                      <strong>{usbUpdateFileName}</strong> onto a FAT32 USB flash drive.
                    </p>
                    <ol className="guided-steps-list">
                      <li>Format an empty USB flash drive as FAT32.</li>
                      <li>Place <strong>{usbUpdateFileName}</strong> in the top (root) folder of the USB stick.</li>
                      <li>Turn on car ignition/power (do not turn off power mid-update) and plug the USB stick into your car screen.</li>
                    </ol>
                  </>
                )}
                <div className="guided-action-stack">
                  <button
                    type="button"
                    className="btn btn--soft"
                    disabled={!confirmationMatches || busy}
                    onClick={handleDownloadUsbStickFile}
                    data-testid="guided-usb-stick-download-btn"
                  >
                    Download Update File for USB Stick
                  </button>
                  {supportsDirectoryPicker && (
                    <button
                      type="button"
                      className="btn btn--soft"
                      disabled={!confirmationMatches || busy}
                      onClick={() => void handleWriteToUsbFolder()}
                      data-testid="guided-usb-stick-folder-btn"
                    >
                      Save Directly to USB Flash Drive Folder
                    </button>
                  )}
                </div>
                {!confirmationMatches && (
                  <p className="guided-muted-text">
                    Type the safety confirmation code above first to unlock USB flash drive export.
                  </p>
                )}
                {usbStickSavedMsg && (
                  <div className="alert alert--success" data-testid="guided-usb-stick-saved">
                    {usbStickSavedMsg}
                  </div>
                )}
                {usbStickError && (
                  <div className="alert alert--error" role="alert">
                    {usbStickError}
                  </div>
                )}
              </div>
              );
            })()}
          </div>
        </div>
      )}

      {progress && (
        <div className="guided-progress-box" data-testid="guided-flash-progress">
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', fontWeight: 600 }}>
            <span>{progress.message}</span>
            <span>{progressPct}%</span>
          </div>
          <div
            className="progress-track"
            role="progressbar"
            aria-valuenow={progressPct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      )}

      {fallbackCard && (
        <FallbackGuidanceCard
          card={fallbackCard}
          onAction={handleFallbackAction}
          onSaveDebugReport={onOpenDebugReport}
          busy={busy}
        />
      )}

      {deployResult && (
        <div className="guided-card guided-card--ok" data-testid="guided-flash-success">
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="10" fill="rgba(16, 185, 129, 0.2)" stroke="#34d399" strokeWidth="2" />
              <path
                d="M7.5 12.5l3 3 6-6"
                stroke="#6ee7b7"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <div>
              <span className="pill pill--ok">Safety fingerprint check (verified)</span>
              <h3 className="guided-card-title" style={{ marginTop: '6px' }}>
                All Done! Installed &amp; Verified Safely
              </h3>
            </div>
          </div>
          <p className="guided-body-text">
            Updated <strong>{formatFriendlyPartitionName(targetPartitionName)}</strong> (
            {formatBytes(deployResult.bytesWritten)}) and verified that every byte on your device
            matches cleanly. You can safely unplug your USB cable or continue exploring.
          </p>
        </div>
      )}
    </section>
  );
};
