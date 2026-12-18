import React, { useEffect, useMemo, useState } from 'react';
import {
  buildSafeModPayload,
  buildStarterPromptForAi,
  buildUsbPendrivePackage,
  exportAiWorkspaceToZip,
  inspectCapturedArtifact,
  repackAiWorkspaceZip,
  sha256Hex,
  unpackArtifactToEditableFiles,
  validateDeploymentPackage,
  type CapturedBundle,
  type DiscoveredDevice,
  type HardwareConstraints,
  type PartitionConstraint,
  type PartitionRepackRecipe,
  type RepackedWorkspaceResult
} from '@web-modder/core';
import {
  createDiagnosticErrorEvent,
  type DiagnosticErrorEvent
} from '../../guided/diagnostics';
import {
  formatFriendlyDeviceSpecs,
  formatFriendlyPartitionName,
  formatFriendlySafetyBadge,
  getPartitionSafetyClass,
  groupPartitionsBySafety,
  translateValidationChecks
} from '../../guided/plainLanguage';
import type { PlainSafetyCheck, PreparedModState } from '../../guided/types';
import { formatBytes, triggerDelayedBlobDownload } from '../../utils/format';

export interface GuidedInspectModStepProps {
  connectedDevice: DiscoveredDevice | null;
  constraints: HardwareConstraints | null;
  capturedBundle: CapturedBundle | null;
  preparedMod: PreparedModState | null;
  onPreparedModChange: (mod: PreparedModState | null) => void;
  onBackToCapture: () => void;
  onProceedToExport: () => void;
  onRecordError?: (event: DiagnosticErrorEvent) => void;
  onOpenDebugReport?: () => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
}

async function readUploadedBytes(file: File): Promise<Uint8Array> {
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
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file.'));
    reader.readAsArrayBuffer(file);
  });
}

export const GuidedInspectModStep: React.FC<GuidedInspectModStepProps> = ({
  connectedDevice,
  constraints,
  capturedBundle,
  preparedMod,
  onPreparedModChange,
  onBackToCapture,
  onProceedToExport,
  onRecordError,
  onOpenDebugReport,
  onLog
}) => {
  const effectiveConstraints = constraints ?? capturedBundle?.constraints ?? null;
  const isSimulatedDevice =
    connectedDevice?.transportKind === 'simulated' ||
    capturedBundle?.manifest.transportKind === 'simulated';

  const [selectedPartitionName, setSelectedPartitionName] = useState<string>('');
  const [modName, setModName] = useState<string>('My Custom Look');
  const [modNote, setModNote] = useState<string>('Created safely in WebModder');
  const [userGoal, setUserGoal] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [uploadChecks, setUploadChecks] = useState<PlainSafetyCheck[] | null>(null);
  const [uploadPassed, setUploadPassed] = useState<boolean | null>(null);
  const [aiBusy, setAiBusy] = useState<boolean>(false);
  const [aiWorkspaceSaved, setAiWorkspaceSaved] = useState<boolean>(false);
  const [aiPromptCopied, setAiPromptCopied] = useState<boolean>(false);
  const [aiRecipes, setAiRecipes] = useState<PartitionRepackRecipe[]>([]);
  const [repackedResult, setRepackedResult] = useState<RepackedWorkspaceResult | null>(null);
  const [repackError, setRepackError] = useState<string | null>(null);

  // Select first customizable area by default
  useEffect(() => {
    if (!effectiveConstraints || effectiveConstraints.partitions.length === 0) return;
    const stillExists = effectiveConstraints.partitions.some(
      (p) => p.name === selectedPartitionName
    );
    if (!stillExists) {
      const preferred =
        effectiveConstraints.partitions.find(
          (p) => getPartitionSafetyClass(p) === 'safe-to-mod'
        ) ?? effectiveConstraints.partitions[0];
      if (preferred) {
        setSelectedPartitionName(preferred.name);
      }
    }
  }, [effectiveConstraints, selectedPartitionName]);

  const specs = useMemo(
    () => (effectiveConstraints ? formatFriendlyDeviceSpecs(effectiveConstraints) : null),
    [effectiveConstraints]
  );

  const partitionGroups = useMemo(
    () =>
      effectiveConstraints ? groupPartitionsBySafety(effectiveConstraints.partitions) : [],
    [effectiveConstraints]
  );

  const selectedPartition: PartitionConstraint | null = useMemo(
    () =>
      effectiveConstraints?.partitions.find((p) => p.name === selectedPartitionName) ?? null,
    [effectiveConstraints, selectedPartitionName]
  );

  const selectedCapturedBytes = useMemo(() => {
    if (!selectedPartition || !capturedBundle) return undefined;
    const meta = capturedBundle.manifest.artifacts.find(
      (a) => a.partitionName === selectedPartition.name
    );
    return meta ? capturedBundle.artifacts.get(meta.fileName) : undefined;
  }, [capturedBundle, selectedPartition]);

  const selectedInspection = useMemo(() => {
    if (!selectedPartition) return null;
    return inspectCapturedArtifact(
      selectedCapturedBytes ?? new Uint8Array(0),
      selectedPartition,
      { isSimulatedDevice }
    );
  }, [isSimulatedDevice, selectedCapturedBytes, selectedPartition]);

  useEffect(() => {
    let cancelled = false;
    if (!capturedBundle || !effectiveConstraints) {
      setAiRecipes([]);
      return;
    }
    const buildPreviewRecipes = async () => {
      const list: PartitionRepackRecipe[] = [];
      for (const meta of capturedBundle.manifest.artifacts) {
        const part = effectiveConstraints.partitions.find((p) => p.name === meta.partitionName);
        const bytes = capturedBundle.artifacts.get(meta.fileName);
        if (part && bytes && part.writable && !part.immutable && !part.protected) {
          const unpacked = await unpackArtifactToEditableFiles(part, meta.fileName, bytes);
          list.push(unpacked.recipe);
        }
      }
      if (!cancelled) {
        setAiRecipes(list);
      }
    };
    void buildPreviewRecipes();
    return () => {
      cancelled = true;
    };
  }, [capturedBundle, effectiveConstraints]);

  const starterPrompt = useMemo(() => {
    if (!effectiveConstraints || !capturedBundle) return '';
    return buildStarterPromptForAi(
      effectiveConstraints,
      capturedBundle.profile,
      aiRecipes,
      userGoal
    );
  }, [aiRecipes, capturedBundle, effectiveConstraints, userGoal]);

  const handleDownloadPendrivePackage = async () => {
    if (!effectiveConstraints) return;
    const payload = preparedMod?.payload ?? selectedCapturedBytes;
    if (!payload) {
      setRepackError('No file is ready to copy to a USB stick yet. Make a customization or load a mod file first.');
      return;
    }
    setRepackError(null);
    try {
      const fileName =
        preparedMod?.fileName ||
        effectiveConstraints.usbUpdateFileName ||
        'Config.ini';
      const zipBytes = buildUsbPendrivePackage({
        fileName,
        payload,
        constraints: effectiveConstraints,
        sha256: preparedMod?.sha256 ?? (await sha256Hex(payload)),
        kind: fileName.toLowerCase().endsWith('.ini') ? 'config' : 'firmware'
      });
      const cleanId = effectiveConstraints.deviceId.replace(/[^a-zA-Z0-9_-]/g, '-');
      triggerDelayedBlobDownload(
        new Blob([zipBytes as BlobPart], { type: 'application/zip' }),
        `webmodder-usb-pendrive-${cleanId}.zip`,
        10_000
      );
      onLog(
        'info',
        'export',
        `Built FAT32 pendrive package for "${fileName}" (${formatBytes(zipBytes.byteLength)}). Copy "${fileName}" to the root of the stick.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRepackError(msg);
      onLog('error', 'export', `Could not build USB pendrive package: ${msg}`);
    }
  };

  const handleDownloadAiWorkspace = async () => {
    if (!capturedBundle) return;
    setAiBusy(true);
    setRepackError(null);
    try {
      const zipBytes = await exportAiWorkspaceToZip({
        manifest: capturedBundle.manifest,
        profile: capturedBundle.profile,
        constraints: capturedBundle.constraints,
        artifacts: capturedBundle.artifacts
      });
      const cleanId = capturedBundle.constraints.deviceId.replace(/[^a-zA-Z0-9_-]/g, '-');
      const fileName = `webmodder-ai-workspace-${cleanId}.zip`;
      triggerDelayedBlobDownload(new Blob([zipBytes as BlobPart], { type: 'application/zip' }), fileName, 10_000);
      setAiWorkspaceSaved(true);
      onLog('info', 'export', `Exported AI-ready workspace "${fileName}" (${formatBytes(zipBytes.byteLength)}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRepackError(msg);
      onLog('error', 'export', `AI workspace export failed: ${msg}`);
    } finally {
      setAiBusy(false);
    }
  };

  const handleCopyStarterPrompt = async () => {
    if (!starterPrompt) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(starterPrompt);
      } else if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea');
        ta.value = starterPrompt;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setAiPromptCopied(true);
      setTimeout(() => setAiPromptCopied(false), 2500);
    } catch {
      setRepackError('Could not copy automatically — open "Preview starter prompt" below to copy it.');
    }
  };

  const handleImportAiWorkspaceZip = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file || !effectiveConstraints) return;
    setAiBusy(true);
    setRepackError(null);
    setRepackedResult(null);
    setBuildError(null);

    try {
      const bytes = await readUploadedBytes(file);
      const res = await repackAiWorkspaceZip(bytes, effectiveConstraints, capturedBundle);
      setRepackedResult(res);

      if (res.blockingErrors.length > 0) {
        const msg = res.blockingErrors[0] ?? 'Safety check blocked one or more modified files.';
        setRepackError(msg);
        onRecordError?.(
          createDiagnosticErrorEvent(new Error(res.blockingErrors.join(' | ')), {
            stage: 'mod-repack',
            deviceId: effectiveConstraints.deviceId
          })
        );
        onLog('warn', 'mod', `AI workspace "${file.name}" blocked: ${res.blockingErrors.join(' | ')}`);
        return;
      }

      if (res.preparedMods.length === 0) {
        const msg =
          'No modified files were found inside editable/ yet. Edit a file inside editable/ first, re-zip, and drop it here.';
        setRepackError(msg);
        return;
      }

      const firstMod = res.preparedMods[0]!;
      setSelectedPartitionName(firstMod.partitionName);
      onPreparedModChange({
        partitionName: firstMod.partitionName,
        source: 'uploaded-file',
        fileName: firstMod.fileName,
        payload: firstMod.payload,
        sha256: firstMod.sha256,
        summary: `${firstMod.summary} — verified ready for Step 5`
      });
      onLog('info', 'mod', `Repacked AI workspace "${file.name}" (${res.diffs.length} file change(s)).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRepackError(msg);
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'mod-repack',
          deviceId: effectiveConstraints.deviceId
        })
      );
      onLog('error', 'mod', `Could not repack AI workspace "${file.name}": ${msg}`);
    } finally {
      setAiBusy(false);
    }
  };

  const handleBuildSafeMod = async () => {
    if (!selectedPartition || !effectiveConstraints) return;
    setBusy(true);
    setBuildError(null);
    setUploadChecks(null);
    setUploadPassed(null);

    try {
      const pkg = await buildSafeModPayload({
        partition: selectedPartition,
        originalBytes: selectedCapturedBytes,
        isSimulatedDevice,
        deviceId: effectiveConstraints.deviceId,
        modName,
        note: modNote
      });

      const modState: PreparedModState = {
        partitionName: pkg.partitionName,
        source: 'guided-builder',
        fileName: pkg.fileName,
        payload: pkg.payload,
        sha256: pkg.sha256,
        modType: pkg.modType,
        summary: pkg.summary
      };
      onPreparedModChange(modState);
      onLog('info', 'mod', `Prepared safe customization "${pkg.fileName}" for ${selectedPartition.name}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBuildError(msg);
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'mod-build',
          deviceId: effectiveConstraints.deviceId
        })
      );
      onLog('warn', 'mod', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadModFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file || !selectedPartition || !effectiveConstraints) return;

    setBusy(true);
    setBuildError(null);
    setUploadChecks(null);
    setUploadPassed(null);

    try {
      const bytes = await readUploadedBytes(file);
      const sha256 = await sha256Hex(bytes);

      const manifestForDevice =
        capturedBundle && capturedBundle.manifest.deviceId === effectiveConstraints.deviceId
          ? capturedBundle.manifest
          : null;
      const verifiedBackupArt = manifestForDevice?.artifacts.find(
        (a) => a.partitionName === selectedPartition.name && a.verifiedReadback
      );

      const report = await validateDeploymentPackage(
        {
          partitionName: selectedPartition.name,
          fileName: file.name,
          payload: bytes
        },
        effectiveConstraints,
        manifestForDevice,
        {
          allowProtectedPartitionWrite: false,
          requireVerifiedBackup: true,
          verifiedBackupPartitionSha256: verifiedBackupArt?.sha256
        }
      );

      const plainChecks = translateValidationChecks(
        report,
        effectiveConstraints,
        selectedPartition.name
      );
      setUploadChecks(plainChecks);
      setUploadPassed(report.canProceed);

      onPreparedModChange({
        partitionName: selectedPartition.name,
        source: 'uploaded-file',
        fileName: file.name,
        payload: bytes,
        sha256,
        summary: report.canProceed
          ? `Ready to install "${file.name}" (${formatBytes(bytes.byteLength)})`
          : `Checked "${file.name}" — please fix the highlighted issue below before installing.`,
        ...(report.canProceed ? {} : { error: report.blockingReasons[0] })
      });

      onLog(
        report.canProceed ? 'info' : 'warn',
        'mod',
        `Checked uploaded mod "${file.name}" for ${selectedPartition.name}: ${report.canProceed ? 'ready' : 'blocked by safety checks'}.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBuildError(msg);
      onLog('error', 'mod', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleKeepOriginal = () => {
    setBuildError(null);
    setUploadChecks(null);
    setUploadPassed(null);
    onPreparedModChange({
      partitionName: selectedPartition?.name ?? '',
      source: 'none',
      fileName: '',
      payload: null,
      sha256: '',
      summary: 'Keeping original device software (backup only).'
    });
    onProceedToExport();
  };

  if (!effectiveConstraints || !specs) {
    return (
      <section className="guided-panel" data-testid="guided-mod-step">
        <div className="guided-card guided-card--warn">
          <h2 className="guided-h2">Save Your Backup First</h2>
          <p className="guided-body-text">
            Please finish Step 2 so WebModder can read what is inside your device safely.
          </p>
          <div>
            <button type="button" className="btn--cta-primary" onClick={onBackToCapture}>
              Go to Step 2: Save Backup
            </button>
          </div>
        </div>
      </section>
    );
  }

  const safetyClass = selectedPartition
    ? getPartitionSafetyClass(selectedPartition)
    : 'read-only';
  const safetyBadge = formatFriendlySafetyBadge(safetyClass);
  const isLockedArea = safetyClass !== 'safe-to-mod';

  return (
    <section
      className="guided-panel"
      aria-label="Step 3: Inspect and Customize"
      data-testid="guided-mod-step"
    >
      <div className="guided-hero">
        <div className="guided-hero-copy">
          <span className="guided-step-kicker">Step 3 of 5</span>
          <h2 className="guided-h2">Inspect &amp; Customize Safely</h2>
          <p className="guided-lead">
            Explore what is inside your device, prepare a safe customization, or load a verified
            mod file. Important startup areas stay locked automatically.
          </p>
        </div>
        <div className="guided-hero-art" aria-hidden="true">
          <svg width="96" height="76" viewBox="0 0 96 76" fill="none">
            <rect x="14" y="14" width="68" height="48" rx="10" fill="#17253b" stroke="#38bdf8" strokeWidth="2" />
            <path d="M28 30h40M28 40h26M28 50h32" stroke="#5eead4" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="72" cy="52" r="12" fill="#0d9488" stroke="#a7f3d0" strokeWidth="2" />
            <path d="M67 52l3.5 3.5 6-6" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>

      {/* Device Overview Card */}
      <div className="guided-card" data-testid="guided-device-overview-card">
        <h3 className="guided-card-title">Device Overview — {specs.deviceTitle}</h3>
        <div className="kv-grid">
          <div className="kv-item">
            <div className="kv-label">Device Type</div>
            <div className="kv-value">{specs.deviceTypeLabel}</div>
          </div>
          <div className="kv-item">
            <div className="kv-label">Screen Size</div>
            <div className="kv-value">{specs.screenSize}</div>
          </div>
          <div className="kv-item">
            <div className="kv-label">Storage Space</div>
            <div className="kv-value">{specs.storageSpace}</div>
          </div>
          <div className="kv-item">
            <div className="kv-label">Memory</div>
            <div className="kv-value">{specs.memorySize}</div>
          </div>
          <div className="kv-item">
            <div className="kv-label">Safety Status</div>
            <div className="kv-value">{specs.safetyStatus}</div>
          </div>
          {effectiveConstraints.provenance && (
            <div className="kv-item" data-testid="guided-device-provenance">
              <div className="kv-label">Data Source</div>
              <div className="kv-value">
                {effectiveConstraints.provenance.source === 'user-export'
                  ? 'Exported from your unit'
                  : effectiveConstraints.provenance.source === 'stock-image'
                    ? 'Vendor / stock image'
                    : effectiveConstraints.provenance.source === 'simulated'
                      ? 'Simulated practice data'
                      : 'Live capture'}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Mod With Your AI Studio Card */}
      {capturedBundle && capturedBundle.manifest.artifacts.length > 0 && (
        <div className="guided-card" data-testid="guided-ai-handoff-card">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
            <div>
              <h3 className="guided-card-title">Mod With Your AI (Antigravity, Claude, or ChatGPT)</h3>
              <p className="guided-body-text">
                1. Download the AI-Ready Project, 2. Ask your AI to fix bugs or redesign the UI
                using your device’s real hardware limits, 3. Drop the AI’s modified .zip right back here.
              </p>
            </div>
            {aiWorkspaceSaved && (
              <span className="pill pill--ok" data-testid="guided-ai-workspace-saved-pill">
                AI Pack Ready
              </span>
            )}
          </div>

          <label className="field">
            <span className="field-label">What do you want to change? (one sentence)</span>
            <input
              type="text"
              className="guided-input"
              value={userGoal}
              onChange={(e) => setUserGoal(e.target.value)}
              placeholder="For example: make the UI larger and more modern, or rename the CarPlay label"
              data-testid="guided-ai-goal-input"
            />
          </label>

          <div className="guided-action-stack">
            <button
              type="button"
              className="btn btn--primary"
              disabled={aiBusy || busy}
              onClick={() => void handleDownloadAiWorkspace()}
              data-testid="guided-export-ai-workspace-btn"
            >
              {aiBusy ? 'Building AI Project...' : 'Download AI-Ready Project (.zip)'}
            </button>

            <button
              type="button"
              className="btn btn--soft"
              disabled={!starterPrompt}
              onClick={() => void handleCopyStarterPrompt()}
              data-testid="guided-copy-ai-prompt-btn"
            >
              {aiPromptCopied ? 'Starter Prompt Copied!' : 'Copy Starter Prompt for Your AI'}
            </button>

            <button
              type="button"
              className="btn btn--soft"
              disabled={!preparedMod?.payload && !selectedCapturedBytes}
              onClick={() => void handleDownloadPendrivePackage()}
              data-testid="guided-export-pendrive-btn"
            >
              Download FAT32 Pendrive Package (.zip)
            </button>
          </div>

          {starterPrompt && (
            <details className="guided-details">
              <summary data-testid="guided-ai-prompt-toggle">
                <span>Preview AI instructions &amp; hardware limits</span>
                <span className="pill pill--muted">{aiRecipes.length} editable area(s)</span>
              </summary>
              <pre className="guided-preview-box" style={{ marginTop: '8px' }} data-testid="guided-ai-prompt-preview">
                {starterPrompt}
              </pre>
            </details>
          )}

          <label className="field">
            <span className="field-label">Bring back your AI’s modded project (.zip)</span>
            <input
              type="file"
              accept=".zip,application/zip"
              className="guided-file-input"
              disabled={aiBusy || busy}
              onChange={(e) => void handleImportAiWorkspaceZip(e)}
              data-testid="guided-import-ai-workspace-input"
            />
          </label>

          {repackError && (
            <div className="alert alert--error" role="alert" data-testid="guided-ai-repack-error">
              <div>{repackError}</div>
              {onOpenDebugReport && (
                <div style={{ marginTop: '8px' }}>
                  <button type="button" className="btn btn--soft btn--sm" onClick={onOpenDebugReport}>
                    Save Error Report to Drive
                  </button>
                </div>
              )}
            </div>
          )}

          {repackedResult && repackedResult.diffs.length > 0 && (
            <div
              className={`guided-card ${repackedResult.blockingErrors.length > 0 ? 'guided-card--warn' : 'guided-card--ok'}`}
              style={{ background: '#111a2a' }}
              data-testid="guided-ai-diff-card"
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <h4 className="guided-card-title" style={{ fontSize: '0.98rem' }}>
                  Before vs. After Changes ({repackedResult.diffs.length} file{repackedResult.diffs.length === 1 ? '' : 's'})
                </h4>
                <span className={`pill ${repackedResult.blockingErrors.length > 0 ? 'pill--err' : 'pill--ok'}`}>
                  {repackedResult.blockingErrors.length > 0 ? 'Blocked for Safety' : 'Repacked & Verified'}
                </span>
              </div>

              <div className="guided-diff-list">
                {repackedResult.diffs.map((d) => (
                  <div key={`${d.partitionName}:${d.path}`} className="guided-diff-row" data-testid={`guided-diff-${d.status}`}>
                    <span className={`pill ${d.status === 'removed' ? 'pill--err' : d.status === 'added' ? 'pill--ok' : 'pill--info'}`}>
                      {d.status}
                    </span>
                    <span className="guided-diff-path">{d.path}</span>
                    <span className="guided-muted-text">
                      {formatBytes(d.originalBytes)} → {formatBytes(d.modifiedBytes)}
                    </span>
                  </div>
                ))}
              </div>

              {repackedResult.preparedMods.length > 1 && (
                <label className="field">
                  <span className="field-label">Select which changed area to install first</span>
                  <select
                    className="guided-input"
                    value={preparedMod?.partitionName ?? ''}
                    onChange={(e) => {
                      const picked = repackedResult.preparedMods.find((m) => m.partitionName === e.target.value);
                      if (picked) {
                        setSelectedPartitionName(picked.partitionName);
                        onPreparedModChange({
                          partitionName: picked.partitionName,
                          source: 'uploaded-file',
                          fileName: picked.fileName,
                          payload: picked.payload,
                          sha256: picked.sha256,
                          summary: `${picked.summary} — verified ready for Step 5`
                        });
                      }
                    }}
                    data-testid="guided-ai-select-mod-partition"
                  >
                    {repackedResult.preparedMods.map((m) => (
                      <option key={m.partitionName} value={m.partitionName}>
                        {formatFriendlyPartitionName(m.partitionName)} ({formatBytes(m.payload.byteLength)})
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
        </div>
      )}

      {/* What's Inside Your Device + Selected Area Inspector */}
      <div className="guided-grid-2">
        <div className="guided-card" data-testid="guided-device-areas-card">
          <h3 className="guided-card-title">What’s Inside Your Device</h3>
          <p className="guided-muted-text">
            Pick any area below to look inside or customize it.
          </p>

          {partitionGroups.map((group) => (
            <div
              key={group.id}
              style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              data-testid={`guided-area-group-${group.id}`}
            >
              <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#e2e8f0', marginTop: '4px' }}>
                {group.title}
              </div>
              <div className="guided-area-list">
                {group.partitions.map((part) => {
                  const sc = getPartitionSafetyClass(part);
                  const badge = formatFriendlySafetyBadge(sc);
                  const pillClass =
                    badge.tone === 'ok'
                      ? 'pill--ok'
                      : badge.tone === 'warn'
                        ? 'pill--warn'
                        : 'pill--muted';
                  const isSelected = part.name === selectedPartition?.name;
                  return (
                    <button
                      key={part.name}
                      type="button"
                      className={`guided-area-item ${isSelected ? 'guided-area-item--selected' : ''}`}
                      onClick={() => {
                        setSelectedPartitionName(part.name);
                        setBuildError(null);
                        setUploadChecks(null);
                        setUploadPassed(null);
                      }}
                      data-testid={`guided-area-${part.name}`}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700 }}>
                          {formatFriendlyPartitionName(part.name, part.kind)}
                        </div>
                        <div className="guided-muted-text">
                          Size limit: {formatBytes(part.maxBytes)}
                        </div>
                      </div>
                      <span className={`pill ${pillClass}`}>{badge.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {/* Inspector & Mod Builder for Selected Area */}
        {selectedPartition && selectedInspection && (
          <div className="guided-card" data-testid="guided-area-inspector-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
              <h3 className="guided-card-title">
                {formatFriendlyPartitionName(selectedPartition.name, selectedPartition.kind)}
              </h3>
              <span
                className={`pill ${
                  safetyBadge.tone === 'ok'
                    ? 'pill--ok'
                    : safetyBadge.tone === 'warn'
                      ? 'pill--warn'
                      : 'pill--muted'
                }`}
              >
                {safetyBadge.label}
              </span>
            </div>

            <p className="guided-body-text">{selectedInspection.summary}</p>

            {selectedInspection.zipEntries && selectedInspection.zipEntries.length > 0 && (
              <div data-testid="guided-zip-preview">
                <div className="field-label" style={{ marginBottom: '6px' }}>
                  Files found inside ({selectedInspection.zipEntries.length}):
                </div>
                <div className="guided-preview-box">
                  {selectedInspection.zipEntries.slice(0, 12).join('\n')}
                  {selectedInspection.zipEntries.length > 12
                    ? `\n...and ${selectedInspection.zipEntries.length - 12} more`
                    : ''}
                </div>
              </div>
            )}

            {selectedInspection.textPreview && (
              <div data-testid="guided-text-preview">
                <div className="field-label" style={{ marginBottom: '6px' }}>
                  Saved settings preview:
                </div>
                <div className="guided-preview-box">{selectedInspection.textPreview}</div>
              </div>
            )}

            {isLockedArea ? (
              <div
                className="guided-fallback guided-fallback--warning"
                data-testid="guided-area-locked-notice"
              >
                <div className="alert-title">Locked for Your Device’s Safety</div>
                <p className="guided-body-text">{safetyBadge.description}</p>
                <p className="guided-muted-text">
                  Choose one of the green “Safe to customize” areas on the left if you want to make
                  a change. (Advanced View only exposes overrides for experts with hardware
                  recovery tools.)
                </p>
              </div>
            ) : (
              <>
                {selectedInspection.supportsInAppBuild ? (
                  <div
                    className="guided-card"
                    style={{ background: '#111a2a' }}
                    data-testid="guided-safe-builder"
                  >
                    <h4 className="guided-card-title" style={{ fontSize: '0.98rem' }}>
                      Option 1: Guided Safe Customization
                    </h4>
                    <p className="guided-muted-text">
                      WebModder builds a valid customization package that fits your device’s memory
                      blocks cleanly.
                    </p>

                    <label className="field">
                      <span className="field-label">Customization Name</span>
                      <input
                        type="text"
                        className="guided-input"
                        value={modName}
                        onChange={(e) => setModName(e.target.value)}
                        placeholder="My Custom Look"
                        data-testid="guided-mod-name-input"
                      />
                    </label>

                    <label className="field">
                      <span className="field-label">Short Note</span>
                      <input
                        type="text"
                        className="guided-input"
                        value={modNote}
                        onChange={(e) => setModNote(e.target.value)}
                        placeholder="Created safely in WebModder"
                        data-testid="guided-mod-note-input"
                      />
                    </label>

                    <div>
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={busy}
                        onClick={() => void handleBuildSafeMod()}
                        data-testid="guided-build-mod-btn"
                      >
                        {busy ? 'Preparing Safe Mod...' : 'Prepare Safe Mod'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    className="guided-fallback guided-fallback--info"
                    data-testid="guided-external-only-notice"
                  >
                    <div className="alert-title">Requires an Official Mod File</div>
                    <p className="guided-body-text">
                      This system area on real hardware needs a verified update file built for your
                      exact device. Load a file below so WebModder can check it before installing.
                    </p>
                  </div>
                )}

                <div
                  className="guided-card"
                  style={{ background: '#111a2a' }}
                  data-testid="guided-upload-mod-card"
                >
                  <h4 className="guided-card-title" style={{ fontSize: '0.98rem' }}>
                    {selectedInspection.supportsInAppBuild
                      ? 'Option 2: Or Load a Mod File from Your Computer'
                      : 'Choose a Verified Mod File'}
                  </h4>
                  <label className="field">
                    <span className="field-label">Choose a mod file (.bin or .zip)</span>
                    <input
                      type="file"
                      accept=".bin,.zip,.img,application/zip,application/octet-stream"
                      className="guided-file-input"
                      disabled={busy}
                      onChange={(e) => void handleUploadModFile(e)}
                      data-testid="guided-upload-mod-input"
                    />
                  </label>
                </div>
              </>
            )}

            {buildError && (
              <div className="alert alert--error" role="alert" data-testid="guided-mod-error">
                <div>{buildError}</div>
                {onOpenDebugReport && (
                  <div style={{ marginTop: '8px' }}>
                    <button type="button" className="btn btn--soft btn--sm" onClick={onOpenDebugReport}>
                      Save Error Report to Drive
                    </button>
                  </div>
                )}
              </div>
            )}

            {uploadChecks && (
              <div
                className={`guided-card ${uploadPassed ? 'guided-card--ok' : 'guided-card--warn'}`}
                data-testid="guided-upload-validation-feedback"
              >
                <div style={{ fontWeight: 700 }}>
                  {uploadPassed
                    ? 'This file passed all safety checks!'
                    : 'Please fix this before installing:'}
                </div>
                <div className="guided-check-list">
                  {uploadChecks
                    .filter((c) => !c.passed)
                    .map((chk) => (
                      <div key={chk.id} className="guided-check-row guided-check-row--fail">
                        <span aria-hidden="true" style={{ color: '#f87171', fontWeight: 700 }}>
                          ✕
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 700 }}>{chk.label}</div>
                          <div className="guided-muted-text">{chk.explanation}</div>
                          {chk.fixAction && (
                            <div className="guided-muted-text" style={{ color: '#fde68a', marginTop: '3px' }}>
                              How to fix: {chk.fixAction}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Prepared Mod Summary */}
      {preparedMod && preparedMod.payload && (
        <div
          className={`guided-card ${preparedMod.error ? 'guided-card--warn' : 'guided-card--ok'}`}
          data-testid="guided-prepared-mod-banner"
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
            <div>
              <span className={`pill ${preparedMod.error ? 'pill--warn' : 'pill--ok'}`}>
                {preparedMod.error ? 'Needs Attention' : 'Ready for Step 5'}
              </span>
              <h3 className="guided-card-title" style={{ marginTop: '8px' }}>
                {preparedMod.fileName} — for{' '}
                {formatFriendlyPartitionName(preparedMod.partitionName)}
              </h3>
              {preparedMod.summary && (
                <p className="guided-body-text">{preparedMod.summary}</p>
              )}
            </div>
            <span className="pill pill--info">{formatBytes(preparedMod.payload.byteLength)}</span>
          </div>
        </div>
      )}

      {/* Step Footer Navigation */}
      <div className="guided-cta-bar">
        <button
          type="button"
          className="btn btn--soft"
          onClick={handleKeepOriginal}
          data-testid="guided-skip-mod-btn"
        >
          Keep Original (Backup Only)
        </button>

        <button
          type="button"
          className="btn--cta-primary"
          onClick={onProceedToExport}
          data-testid="guided-next-to-export-btn"
        >
          Continue to Step 4: Save Backup File
        </button>
      </div>
    </section>
  );
};
