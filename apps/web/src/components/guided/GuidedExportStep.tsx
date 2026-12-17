import React, { useMemo, useState } from 'react';
import {
  exportAiWorkspaceToZip,
  exportBundleToZip,
  requestGoogleAccessToken,
  uploadBundleToDrive,
  type CapturedBundle,
  type DriveUploadResult
} from '@web-modder/core';
import { formatBytes, triggerDelayedBlobDownload } from '../../utils/format';

export interface GuidedExportStepProps {
  capturedBundle: CapturedBundle | null;
  defaultGoogleClientId?: string;
  onBackToCapture: () => void;
  onProceedToDeploy: () => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
  requestAccessTokenImpl?: typeof requestGoogleAccessToken;
  uploadBundleImpl?: typeof uploadBundleToDrive;
}

export const GuidedExportStep: React.FC<GuidedExportStepProps> = ({
  capturedBundle,
  defaultGoogleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '',
  onBackToCapture,
  onProceedToDeploy,
  onLog,
  requestAccessTokenImpl = requestGoogleAccessToken,
  uploadBundleImpl = uploadBundleToDrive
}) => {
  const [savedLocal, setSavedLocal] = useState(false);
  const [savedSizeBytes, setSavedSizeBytes] = useState<number | null>(null);
  const [driveOpen, setDriveOpen] = useState(false);
  const [clientId, setClientId] = useState(defaultGoogleClientId);
  const [folderName, setFolderName] = useState('WebModder Backups');
  const [busy, setBusy] = useState(false);
  const [driveProgress, setDriveProgress] = useState<number | null>(null);
  const [driveResult, setDriveResult] = useState<DriveUploadResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const effectiveClientId = clientId.trim();
  const isTelemetryOnly = Boolean(
    capturedBundle && capturedBundle.manifest.artifacts.length === 0
  );

  const zipFileName = useMemo(() => {
    if (!capturedBundle) return 'webmodder-backup.zip';
    const cleanDevice = capturedBundle.constraints.deviceId.replace(/[^a-zA-Z0-9_-]/g, '-');
    return isTelemetryOnly
      ? `webmodder-report-${cleanDevice}.zip`
      : `webmodder-backup-${cleanDevice}.zip`;
  }, [capturedBundle, isTelemetryOnly]);

  const handleDownloadZip = () => {
    if (!capturedBundle) return;
    setErrorMsg(null);
    try {
      const zipBytes = exportBundleToZip({
        manifest: capturedBundle.manifest,
        profile: capturedBundle.profile,
        constraints: capturedBundle.constraints,
        artifacts: capturedBundle.artifacts
      });
      const blob = new Blob([zipBytes as BlobPart], { type: 'application/zip' });
      triggerDelayedBlobDownload(blob, zipFileName, 10_000);
      setSavedLocal(true);
      setSavedSizeBytes(zipBytes.byteLength);
      onLog(
        'info',
        'export',
        `Downloaded safety backup archive "${zipFileName}" (${formatBytes(zipBytes.byteLength)}).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'export', msg);
    }
  };

  const handleDownloadAiPack = async () => {
    if (!capturedBundle) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const zipBytes = await exportAiWorkspaceToZip({
        manifest: capturedBundle.manifest,
        profile: capturedBundle.profile,
        constraints: capturedBundle.constraints,
        artifacts: capturedBundle.artifacts
      });
      const cleanDevice = capturedBundle.constraints.deviceId.replace(/[^a-zA-Z0-9_-]/g, '-');
      const aiName = `webmodder-ai-workspace-${cleanDevice}.zip`;
      triggerDelayedBlobDownload(new Blob([zipBytes as BlobPart], { type: 'application/zip' }), aiName, 10_000);
      setSavedLocal(true);
      setSavedSizeBytes(zipBytes.byteLength);
      onLog('info', 'export', `Downloaded AI workspace pack "${aiName}" (${formatBytes(zipBytes.byteLength)}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'export', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadDrive = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!capturedBundle) return;
    if (!effectiveClientId) {
      setErrorMsg(
        'Paste your Google App ID (Client ID) first so Google Drive knows you approved the upload.'
      );
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setDriveResult(null);
    setDriveProgress(0);
    try {
      const accessToken = await requestAccessTokenImpl(effectiveClientId);
      const bundleInput = {
        manifest: capturedBundle.manifest,
        profile: capturedBundle.profile,
        constraints: capturedBundle.constraints,
        artifacts: capturedBundle.artifacts
      };
      const zipBytes = isTelemetryOnly
        ? exportBundleToZip(bundleInput)
        : await exportAiWorkspaceToZip(bundleInput);
      const result = await uploadBundleImpl({
        fileName: zipFileName,
        data: zipBytes,
        mimeType: 'application/zip',
        folderName: folderName.trim() || 'WebModder Backups',
        accessToken,
        onProgress: (pct) => setDriveProgress(pct)
      });
      setDriveResult(result);
      onLog('info', 'export', `Saved backup "${result.name}" to Google Drive.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'export', `Google Drive backup failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  if (!capturedBundle) {
    return (
      <section className="guided-panel" data-testid="guided-export-step">
        <div className="guided-card guided-card--warn">
          <h2 className="guided-h2">No Safety Backup Ready Yet</h2>
          <p className="guided-body-text">
            Please save a safety backup in Step 2 before downloading your .zip backup file.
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

  const hasSavedSomewhere = savedLocal || Boolean(driveResult);

  return (
    <section
      className="guided-panel"
      aria-label="Step 4: Download or Back Up Online"
      data-testid="guided-export-step"
    >
      <div className="guided-hero">
        <div className="guided-hero-copy">
          <span className="guided-step-kicker">Step 4 of 5</span>
          <h2 className="guided-h2">
            {isTelemetryOnly ? 'Save Your Hardware Report' : 'Save Your Backup File'}
          </h2>
          <p className="guided-lead">
            {isTelemetryOnly
              ? 'Download a .zip copy of your device details to keep for your records or share if you need help.'
              : 'Save a .zip copy of your original device backup to your computer, phone, or Google Drive so you can always restore it later.'}
          </p>
        </div>
        <div className="guided-hero-art" aria-hidden="true">
          <svg width="96" height="76" viewBox="0 0 96 76" fill="none">
            <rect x="18" y="12" width="60" height="52" rx="10" fill="#17253b" stroke="#34d399" strokeWidth="2" />
            <path d="M48 22v22" stroke="#5eead4" strokeWidth="3" strokeLinecap="round" />
            <path
              d="M39 36l9 9 9-9"
              stroke="#5eead4"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M32 52h32" stroke="#38bdf8" strokeWidth="2.5" strokeLinecap="round" />
          </svg>
        </div>
      </div>

      {errorMsg && (
        <div className="alert alert--error" role="alert" data-testid="guided-export-error">
          {errorMsg}
        </div>
      )}

      {/* Primary Local .zip Download Card */}
      <div
        className={`guided-card ${savedLocal ? 'guided-card--ok' : ''}`}
        data-testid="guided-export-local-card"
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
          <h3 className="guided-card-title">
            {isTelemetryOnly
              ? '1. Download Hardware Report (.zip)'
              : '1. Save to Your Computer or Phone (.zip)'}
          </h3>
          {savedLocal && (
            <span className="pill pill--ok" data-testid="guided-export-saved-badge">
              Saved! {savedSizeBytes !== null ? `(${formatBytes(savedSizeBytes)})` : ''}
            </span>
          )}
        </div>

        <p className="guided-body-text">
          Keeps everything neatly packed in one .zip file. Keep this file somewhere safe — you
          can load it back into WebModder anytime to restore your device.
        </p>

        <div className="guided-action-stack">
          <button
            type="button"
            className={hasSavedSomewhere ? 'btn btn--soft' : 'btn--cta-primary'}
            disabled={busy}
            onClick={handleDownloadZip}
            data-testid="guided-export-zip-btn"
          >
            {savedLocal ? 'Download Backup File Again (.zip)' : 'Download Backup File (.zip)'}
          </button>

          {!isTelemetryOnly && (
            <button
              type="button"
              className="btn btn--soft"
              disabled={busy}
              onClick={() => void handleDownloadAiPack()}
              data-testid="guided-export-ai-pack-btn"
            >
              Download AI-Ready Project Pack (.zip)
            </button>
          )}
        </div>
      </div>

      {/* Optional Google Drive Backup Card */}
      <div className="guided-card" data-testid="guided-export-drive-card">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
          <div>
            <h3 className="guided-card-title">2. Save a Copy to Google Drive (Optional)</h3>
            <p className="guided-muted-text">
              Store your backup safely in your own Google Drive folder.
            </p>
          </div>
          <button
            type="button"
            className="btn btn--soft btn--sm"
            aria-expanded={driveOpen}
            onClick={() => setDriveOpen((open) => !open)}
            data-testid="guided-drive-toggle-btn"
          >
            {driveOpen ? 'Hide Google Drive' : 'Save a Copy to Google Drive'}
          </button>
        </div>

        {driveOpen && (
          <form
            onSubmit={(e) => void handleUploadDrive(e)}
            style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '4px' }}
          >
            {!effectiveClientId && (
              <div className="guided-fallback guided-fallback--info" data-testid="guided-drive-help">
                <div className="alert-title">How to connect your Google Drive</div>
                <p className="guided-body-text">
                  No Google App ID is pre-set on this website. To upload directly to your Drive,
                  paste a Google App ID (Client ID) below. It stays in your browser for this visit
                  only and is never saved.
                </p>
              </div>
            )}

            <label className="field">
              <span className="field-label">Google App ID (Client ID)</span>
              <input
                type="text"
                className="guided-input guided-input--mono"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="1234567890-xxxx.apps.googleusercontent.com"
                data-testid="guided-drive-client-id-input"
              />
            </label>

            <label className="field">
              <span className="field-label">Google Drive Folder Name</span>
              <input
                type="text"
                className="guided-input"
                value={folderName}
                onChange={(e) => setFolderName(e.target.value)}
                placeholder="WebModder Backups"
                data-testid="guided-drive-folder-input"
              />
            </label>

            {driveProgress !== null && (
              <div className="guided-progress-box" data-testid="guided-drive-progress">
                <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                  <span>Uploading to Google Drive...</span>
                  <span>{Math.round(driveProgress)}%</span>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${driveProgress}%` }} />
                </div>
              </div>
            )}

            <div>
              <button
                type="submit"
                className="btn btn--primary"
                disabled={busy || !effectiveClientId}
                data-testid="guided-export-drive-btn"
              >
                {busy ? 'Uploading to Google Drive...' : 'Upload Backup to Google Drive'}
              </button>
            </div>

            {driveResult && (
              <div className="alert alert--success" data-testid="guided-drive-success">
                <strong>Saved to Google Drive!</strong> Uploaded {driveResult.name} (
                {formatBytes(driveResult.sizeBytes)}).
                {driveResult.webViewLink && (
                  <div style={{ marginTop: '6px' }}>
                    <a
                      href={driveResult.webViewLink}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: '#5eead4', fontWeight: 600 }}
                    >
                      Open in Google Drive
                    </a>
                  </div>
                )}
              </div>
            )}
          </form>
        )}
      </div>

      {/* Next Action */}
      <div className="guided-cta-bar" style={{ justifyContent: 'flex-end' }}>
        <button
          type="button"
          className={hasSavedSomewhere ? 'btn--cta-primary' : 'btn btn--soft'}
          disabled={busy}
          onClick={onProceedToDeploy}
          data-testid="guided-next-to-deploy-btn"
        >
          Continue to Step 5: Install on Device
        </button>
      </div>
    </section>
  );
};
