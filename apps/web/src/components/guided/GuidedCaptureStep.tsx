import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  captureDeviceBundle,
  classifyTransportFailure,
  type CapturedBundle,
  type DeviceTransport,
  type DiscoveredDevice,
  type HardwareConstraints,
  type ProgressEvent
} from '@web-modder/core';
import { resolveFallbackGuidance } from '../../guided/fallbackMatrix';
import {
  createDiagnosticErrorEvent,
  type DiagnosticErrorEvent
} from '../../guided/diagnostics';
import {
  formatFriendlyDeviceTitle,
  formatFriendlyPartitionName
} from '../../guided/plainLanguage';
import type {
  EnvironmentProbeState,
  FallbackAction,
  FallbackScenarioId
} from '../../guided/types';
import { formatBytes } from '../../utils/format';
import { FallbackGuidanceCard } from './FallbackGuidanceCard';

export interface GuidedCaptureStepProps {
  transport: DeviceTransport | null;
  connectedDevice: DiscoveredDevice | null;
  constraints: HardwareConstraints | null;
  capturedBundle: CapturedBundle | null;
  probeState: EnvironmentProbeState;
  onConstraintsLoaded: (constraints: HardwareConstraints) => void;
  onBundleCaptured: (bundle: CapturedBundle) => void;
  onBackToConnect: () => void;
  onProceedToMod: () => void;
  onProceedToExport?: () => void;
  onSwitchToBridge?: () => void;
  onSwitchToPracticeMode?: () => void;
  onRecordError?: (event: DiagnosticErrorEvent) => void;
  onOpenDebugReport?: () => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
}

export const GuidedCaptureStep: React.FC<GuidedCaptureStepProps> = ({
  transport,
  connectedDevice,
  constraints,
  capturedBundle,
  probeState,
  onConstraintsLoaded,
  onBundleCaptured,
  onBackToConnect,
  onProceedToMod,
  onProceedToExport,
  onSwitchToBridge,
  onSwitchToPracticeMode,
  onRecordError,
  onOpenDebugReport,
  onLog
}) => {
  const [busy, setBusy] = useState(false);
  const [loadingSpecs, setLoadingSpecs] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [fallbackScenario, setFallbackScenario] = useState<FallbackScenarioId | null>(null);
  const [fallbackDetail, setFallbackDetail] = useState<string | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);

  const loadConstraints = useCallback(async () => {
    if (!transport || !connectedDevice) return;
    setLoadingSpecs(true);
    setFallbackScenario(null);
    setFallbackDetail(undefined);
    try {
      const read = await transport.readHardwareConstraints();
      onConstraintsLoaded(read);
      onLog(
        'info',
        'identify',
        `Read device specs for ${formatFriendlyDeviceTitle(connectedDevice)} (${read.partitions.length} areas).`
      );

      // If 0 readable partitions (telemetry-only mode like WebSerial or ADB /proc/mtd),
      // automatically prepare the hardware report bundle cleanly.
      if (read.partitions.filter((p) => p.readable).length === 0) {
        const telemetryBundle = await captureDeviceBundle(transport, { partitionNames: [] });
        onBundleCaptured(telemetryBundle);
        setFallbackScenario('no-readable-partitions');
        onLog('info', 'capture', 'Saved hardware info report (telemetry-only connection).');
      }
    } catch (err) {
      const classified = classifyTransportFailure(err, {
        osBrand: probeState.osBrand,
        transportKind: transport.kind,
        stage: 'identify',
        protocol: connectedDevice.chipset.protocol,
        supportLevel: connectedDevice.chipset.supportLevel
      });
      setFallbackScenario(classified.scenarioId);
      setFallbackDetail(err instanceof Error ? err.message : String(err));
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'identify',
          scenarioId: classified.scenarioId,
          transportKind: transport.kind,
          deviceId: connectedDevice.id
        })
      );
      onLog('error', 'identify', classified.plainSummary);
    } finally {
      setLoadingSpecs(false);
    }
  }, [
    connectedDevice,
    onBundleCaptured,
    onConstraintsLoaded,
    onLog,
    probeState.osBrand,
    transport
  ]);

  useEffect(() => {
    if (transport && connectedDevice && (!constraints || constraints.deviceId !== connectedDevice.id)) {
      void loadConstraints();
    }
  }, [connectedDevice, constraints, loadConstraints, transport]);

  const readablePartitions = useMemo(
    () => (constraints ? constraints.partitions.filter((p) => p.readable) : []),
    [constraints]
  );

  const isTelemetryOnly = Boolean(constraints && readablePartitions.length === 0);

  const activeFallbackCard = useMemo(() => {
    const scenario =
      fallbackScenario ?? (isTelemetryOnly ? ('no-readable-partitions' as const) : null);
    if (!scenario) return null;
    const origin =
      typeof window !== 'undefined' && window.location?.origin ? window.location.origin : undefined;
    return resolveFallbackGuidance(scenario, {
      osBrand: probeState.osBrand,
      browserBrand: probeState.browserBrand,
      origin,
      deviceLabel: connectedDevice ? formatFriendlyDeviceTitle(connectedDevice) : undefined,
      errorDetail: fallbackDetail
    });
  }, [
    connectedDevice,
    fallbackDetail,
    fallbackScenario,
    isTelemetryOnly,
    probeState.browserBrand,
    probeState.osBrand
  ]);

  const handleSaveBackup = async () => {
    if (!transport || !connectedDevice) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setFallbackScenario(null);
    setFallbackDetail(undefined);
    setProgress({
      stage: 'read',
      bytesProcessed: 0,
      totalBytes: 1,
      percent: 0,
      message: 'Starting safety backup...'
    });

    try {
      const bundle = await captureDeviceBundle(transport, {
        partitionNames: readablePartitions.map((p) => p.name),
        onProgress: (ev) => {
          const friendlyArea = ev.artifactName
            ? formatFriendlyPartitionName(ev.artifactName)
            : 'your device';
          setProgress({
            ...ev,
            message:
              ev.stage === 'verify'
                ? `Checking safety fingerprint for ${friendlyArea}...`
                : `Saving ${friendlyArea}...`
          });
        },
        signal: controller.signal
      });
      onConstraintsLoaded(bundle.constraints);
      onBundleCaptured(bundle);
      setProgress({
        stage: 'verify',
        bytesProcessed: bundle.manifest.totalBytes,
        totalBytes: Math.max(1, bundle.manifest.totalBytes),
        percent: 100,
        message: 'Safety backup saved and verified!'
      });
      onLog(
        'info',
        'capture',
        `Saved safety backup (${bundle.manifest.artifacts.length} areas, ${formatBytes(bundle.manifest.totalBytes)}).`
      );
    } catch (err) {
      const classified = classifyTransportFailure(err, {
        osBrand: probeState.osBrand,
        transportKind: transport.kind,
        stage: 'read',
        protocol: connectedDevice.chipset.protocol,
        supportLevel: connectedDevice.chipset.supportLevel
      });
      setFallbackScenario(classified.scenarioId);
      setFallbackDetail(err instanceof Error ? err.message : String(err));
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'read',
          scenarioId: classified.scenarioId,
          transportKind: transport.kind,
          deviceId: connectedDevice.id
        })
      );
      onLog('error', 'capture', classified.plainSummary);
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const handleFallbackAction = (action: FallbackAction) => {
    switch (action.kind) {
      case 'retry-operation':
      case 'retry-scan':
        if (!constraints) {
          void loadConstraints();
        } else if (!isTelemetryOnly) {
          void handleSaveBackup();
        }
        break;
      case 'export-report':
        if (onProceedToExport) {
          onProceedToExport();
        } else {
          onProceedToMod();
        }
        break;
      case 'switch-to-bridge':
        onSwitchToBridge?.();
        break;
      case 'try-practice-mode':
        onSwitchToPracticeMode?.();
        break;
      default:
        break;
    }
  };

  if (!transport || !connectedDevice) {
    return (
      <section className="guided-panel" data-testid="guided-capture-step">
        <div className="guided-card guided-card--warn">
          <h2 className="guided-h2">Connect a Device First</h2>
          <p className="guided-body-text">
            Please connect your USB device or choose a Practice Mode device in Step 1 before saving
            a backup.
          </p>
          <div>
            <button type="button" className="btn--cta-primary" onClick={onBackToConnect}>
              Go to Step 1: Connect Device
            </button>
          </div>
        </div>
      </section>
    );
  }

  const hasMatchingBundle =
    Boolean(capturedBundle) && capturedBundle?.manifest.deviceId === connectedDevice.id;
  const hasVerifiedArtifacts = Boolean(hasMatchingBundle && capturedBundle!.manifest.artifacts.length > 0);
  const progressPct = progress ? Math.max(0, Math.min(100, Math.round(progress.percent))) : 0;

  return (
    <section
      className="guided-panel"
      aria-label="Step 2: Save a Safety Backup"
      data-testid="guided-capture-step"
    >
      <div className="guided-hero">
        <div className="guided-hero-copy">
          <span className="guided-step-kicker">Step 2 of 5</span>
          <h2 className="guided-h2">Save a Safety Backup First</h2>
          <p className="guided-lead">
            Before changing anything on{' '}
            <strong>{formatFriendlyDeviceTitle(connectedDevice)}</strong>, WebModder makes an exact
            copy of your device so you can always go back to how it started.
          </p>
        </div>
        <div className="guided-hero-art" aria-hidden="true">
          <svg width="96" height="76" viewBox="0 0 96 76" fill="none">
            <path
              d="M48 8l28 11v18c0 17-11.5 29-28 34C31.5 66 20 54 20 37V19L48 8z"
              fill="rgba(16, 185, 129, 0.16)"
              stroke="#34d399"
              strokeWidth="2.2"
            />
            <path
              d="M36 38.5l8 8 16-16"
              stroke="#6ee7b7"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </div>

      {loadingSpecs && (
        <div className="guided-card" data-testid="guided-capture-loading-specs">
          <p className="guided-body-text">Checking what areas are on your device...</p>
        </div>
      )}

      {activeFallbackCard && (
        <FallbackGuidanceCard
          card={activeFallbackCard}
          onAction={handleFallbackAction}
          onSaveDebugReport={onOpenDebugReport}
          busy={busy || loadingSpecs}
        />
      )}

      {constraints && !isTelemetryOnly && !hasVerifiedArtifacts && (
        <div className="guided-card" data-testid="guided-capture-ready-card">
          <h3 className="guided-card-title">
            Ready to Back Up {readablePartitions.length} Device Area
            {readablePartitions.length === 1 ? '' : 's'}
          </h3>
          <p className="guided-body-text">
            This takes a few seconds and does not change anything on your device. Keep the USB cable
            plugged in until it finishes.
          </p>

          <div className="pill-row">
            {readablePartitions.map((p) => (
              <span key={p.name} className="pill pill--info">
                {formatFriendlyPartitionName(p.name, p.kind)}
              </span>
            ))}
          </div>

          <div className="guided-action-stack">
            <button
              type="button"
              className="btn--cta-primary"
              disabled={busy || loadingSpecs || readablePartitions.length === 0}
              onClick={() => void handleSaveBackup()}
              data-testid="guided-capture-btn"
            >
              {busy ? 'Saving Safety Backup...' : 'Save Full Safety Backup'}
            </button>

            {busy && (
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => abortRef.current?.abort()}
                data-testid="guided-capture-cancel-btn"
              >
                Stop Safely
              </button>
            )}
          </div>
        </div>
      )}

      {progress && (
        <div className="guided-progress-box" data-testid="guided-capture-progress">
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

      {hasVerifiedArtifacts && capturedBundle && (
        <div className="guided-card guided-card--ok" data-testid="guided-backup-verified-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
            <div>
              <span className="pill pill--ok">Safety fingerprint check (verified)</span>
              <h3 className="guided-card-title" style={{ marginTop: '8px' }}>
                Your Original Backup Is Safe &amp; Verified
              </h3>
            </div>
            <span className="pill pill--info">
              {capturedBundle.manifest.artifacts.length} area
              {capturedBundle.manifest.artifacts.length === 1 ? '' : 's'} ·{' '}
              {formatBytes(capturedBundle.manifest.totalBytes)}
            </span>
          </div>

          <div className="guided-area-list">
            {capturedBundle.manifest.artifacts.map((art) => (
              <div
                key={art.id}
                className="guided-check-row guided-check-row--pass"
                data-testid={`guided-backup-artifact-${art.partitionName}`}
              >
                <span aria-hidden="true" style={{ color: '#34d399', fontWeight: 700 }}>
                  ✓
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 700 }}>
                    {formatFriendlyPartitionName(art.partitionName)}
                  </div>
                  <div className="guided-muted-text">
                    {formatBytes(art.sizeBytes)} · Safety fingerprint check (verified)
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="guided-cta-bar">
            <button
              type="button"
              className="btn btn--soft"
              disabled={busy}
              onClick={() => void handleSaveBackup()}
              data-testid="guided-recapture-btn"
            >
              Save Fresh Copy Again
            </button>

            <button
              type="button"
              className="btn--cta-primary"
              disabled={busy}
              onClick={onProceedToMod}
              data-testid="guided-next-to-mod-btn"
            >
              Continue to Step 3: Inspect &amp; Customize
            </button>
          </div>
        </div>
      )}

      {isTelemetryOnly && hasMatchingBundle && (
        <div className="guided-cta-bar">
          <button
            type="button"
            className="btn btn--soft"
            onClick={onProceedToMod}
            data-testid="guided-next-to-mod-btn"
          >
            Inspect Device Details
          </button>

          {onProceedToExport && (
            <button
              type="button"
              className="btn--cta-primary"
              onClick={onProceedToExport}
              data-testid="guided-next-to-export-report-btn"
            >
              Continue to Step 4: Save Hardware Report
            </button>
          )}
        </div>
      )}
    </section>
  );
};
