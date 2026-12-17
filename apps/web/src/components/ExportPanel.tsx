import React, { useMemo, useState } from 'react';
import {
  exportBundleToZip,
  requestGoogleAccessToken,
  uploadBundleToDrive,
  type CapturedBundle,
  type DriveUploadResult,
  type HardwareConstraints
} from '@web-modder/core';
import { formatBytes, triggerDelayedBlobDownload } from '../utils/format';

export interface ExportPanelProps {
  capturedBundle: CapturedBundle | null;
  constraints: HardwareConstraints | null;
  defaultGoogleClientId?: string;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
  onProceedToDeploy?: () => void;
  requestAccessTokenImpl?: typeof requestGoogleAccessToken;
  uploadBundleImpl?: typeof uploadBundleToDrive;
}

export const ExportPanel: React.FC<ExportPanelProps> = ({
  capturedBundle,
  constraints,
  defaultGoogleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '',
  onLog,
  onProceedToDeploy,
  requestAccessTokenImpl = requestGoogleAccessToken,
  uploadBundleImpl = uploadBundleToDrive
}) => {
  const [runtimeClientId, setRuntimeClientId] = useState<string>(defaultGoogleClientId);
  const [folderName, setFolderName] = useState<string>('WebModder Backups');
  const [busy, setBusy] = useState(false);
  const [driveProgress, setDriveProgress] = useState<number | null>(null);
  const [driveResult, setDriveResult] = useState<DriveUploadResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localSuccessMsg, setLocalSuccessMsg] = useState<string | null>(null);

  const effectiveClientId = runtimeClientId.trim();
  const bundleZipName = useMemo(() => {
    if (!capturedBundle) return 'webmodder-bundle.zip';
    return `${capturedBundle.manifest.captureId}.zip`;
  }, [capturedBundle]);

  const handleDownloadZip = () => {
    if (!capturedBundle) return;
    setErrorMsg(null);
    setLocalSuccessMsg(null);
    try {
      const zipBytes = exportBundleToZip({
        manifest: capturedBundle.manifest,
        profile: capturedBundle.profile,
        constraints: capturedBundle.constraints,
        artifacts: capturedBundle.artifacts
      });
      const blob = new Blob([zipBytes as BlobPart], { type: 'application/zip' });
      triggerDelayedBlobDownload(blob, bundleZipName, 10_000);
      const msg = `Prepared portable bundle ${bundleZipName} (${formatBytes(zipBytes.byteLength)}).`;
      setLocalSuccessMsg(msg);
      onLog('info', 'export', msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'export', msg);
    }
  };

  const handleDownloadJson = (fileName: string, payload: unknown) => {
    setErrorMsg(null);
    try {
      const text = JSON.stringify(payload, null, 2);
      const blob = new Blob([text], { type: 'application/json' });
      triggerDelayedBlobDownload(blob, fileName, 10_000);
      onLog('info', 'export', `Downloaded ${fileName}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'export', msg);
    }
  };

  const handleGoogleDriveUpload = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!capturedBundle) return;
    if (!effectiveClientId) {
      setErrorMsg(
        'Enter your Google OAuth Web Client ID (or configure VITE_GOOGLE_CLIENT_ID) before uploading.'
      );
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setDriveResult(null);
    setDriveProgress(0);

    try {
      onLog('info', 'export', 'Requesting Google Drive OAuth access token...');
      const accessToken = await requestAccessTokenImpl(effectiveClientId);
      const zipBytes = exportBundleToZip({
        manifest: capturedBundle.manifest,
        profile: capturedBundle.profile,
        constraints: capturedBundle.constraints,
        artifacts: capturedBundle.artifacts
      });
      onLog('info', 'export', `Uploading ${bundleZipName} to Google Drive folder "${folderName}"...`);
      const result = await uploadBundleImpl({
        fileName: bundleZipName,
        data: zipBytes,
        mimeType: 'application/zip',
        folderName: folderName.trim() || 'WebModder Backups',
        accessToken,
        onProgress: (pct) => setDriveProgress(pct)
      });
      setDriveResult(result);
      onLog('info', 'export', `Uploaded ${result.name} to Google Drive (fileId=${result.fileId}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'export', `Google Drive export failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const activeConstraints = capturedBundle?.constraints ?? constraints;

  return (
    <section className="panel" aria-label="Export Studio" data-testid="export-panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Export Studio (Local Archive &amp; Google Drive)</h2>
          <p className="panel-desc">
            Download a portable `.zip` bundle containing your captured images, SHA-256 manifest, and
            `hardware-constraints.json`, or upload directly to Google Drive.
          </p>
        </div>

        {capturedBundle && onProceedToDeploy && (
          <button
            type="button"
            className="btn btn--sm"
            onClick={onProceedToDeploy}
            data-testid="proceed-to-deploy-btn"
          >
            Proceed to Validate &amp; Flash →
          </button>
        )}
      </div>

      {!capturedBundle && (
        <div className="alert alert--warning" data-testid="export-no-bundle">
          No captured bundle in this session yet. Run Stage 2 (Capture &amp; Hardware Limits) to
          package firmware/software artifacts into a portable `.zip` archive.
        </div>
      )}

      {errorMsg && (
        <div className="alert alert--error" role="alert" data-testid="export-error">
          {errorMsg}
        </div>
      )}

      {localSuccessMsg && (
        <div className="alert alert--success" data-testid="export-local-success">
          {localSuccessMsg}
        </div>
      )}

      <div className="card-grid">
        <div className="card" data-testid="local-export-card">
          <h3 className="card-title">Local Portable Archive &amp; Metadata</h3>
          <p className="panel-desc" style={{ margin: 0 }}>
            Works on desktop and mobile browsers (delays object URL revocation by 10s for iOS
            Safari download reliability).
          </p>

          <div className="btn-row">
            <button
              type="button"
              className="btn btn--primary"
              disabled={!capturedBundle || busy}
              onClick={handleDownloadZip}
              data-testid="download-zip-btn"
            >
              Download Portable Bundle (.zip)
            </button>
          </div>

          <div className="btn-row">
            <button
              type="button"
              className="btn btn--sm"
              disabled={!activeConstraints}
              onClick={() =>
                activeConstraints &&
                handleDownloadJson('hardware-constraints.json', activeConstraints)
              }
              data-testid="download-constraints-json-btn"
            >
              hardware-constraints.json
            </button>
            <button
              type="button"
              className="btn btn--sm"
              disabled={!capturedBundle}
              onClick={() =>
                capturedBundle &&
                handleDownloadJson('capture-manifest.json', capturedBundle.manifest)
              }
              data-testid="download-manifest-json-btn"
            >
              capture-manifest.json
            </button>
            <button
              type="button"
              className="btn btn--sm"
              disabled={!capturedBundle}
              onClick={() =>
                capturedBundle &&
                handleDownloadJson('device-profile.json', capturedBundle.profile)
              }
              data-testid="download-profile-json-btn"
            >
              device-profile.json
            </button>
          </div>
        </div>

        <form className="card" onSubmit={handleGoogleDriveUpload} data-testid="google-drive-card">
          <h3 className="card-title">Upload to Google Drive</h3>

          {!effectiveClientId && (
            <div className="alert alert--info" data-testid="drive-setup-banner">
              <div className="alert-title">Google OAuth Client ID Setup</div>
              <div>
                No <code>VITE_GOOGLE_CLIENT_ID</code> is configured. Create an OAuth 2.0 Web
                Application Client ID in Google Cloud Console (authorized JS origin = this site,
                scope <code>drive.file</code>) and paste it below. Kept in memory only — zero
                secrets are stored or bundled.
              </div>
            </div>
          )}

          <label className="field">
            <span className="field-label">Google OAuth Web Client ID</span>
            <input
              type="text"
              className="input input--mono"
              value={runtimeClientId}
              onChange={(e) => setRuntimeClientId(e.target.value)}
              placeholder="1234567890-xxxx.apps.googleusercontent.com"
              data-testid="google-client-id-input"
            />
          </label>

          <label className="field">
            <span className="field-label">Destination Drive Folder</span>
            <input
              type="text"
              className="input"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder="WebModder Backups"
              data-testid="google-folder-input"
            />
          </label>

          {driveProgress !== null && (
            <div className="progress-wrap" data-testid="drive-upload-progress">
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                <span>Google Drive Upload</span>
                <span className="mono">{driveProgress}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${driveProgress}%` }} />
              </div>
            </div>
          )}

          <div className="btn-row">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={!capturedBundle || !effectiveClientId || busy}
              data-testid="upload-drive-btn"
            >
              Upload to Google Drive
            </button>
          </div>

          {driveResult && (
            <div className="alert alert--success" data-testid="drive-upload-result">
              <div>
                Uploaded <strong>{driveResult.name}</strong> ({formatBytes(driveResult.sizeBytes)})
              </div>
              <div className="mono" style={{ fontSize: '0.78rem' }}>
                File ID: {driveResult.fileId}
              </div>
              {driveResult.webViewLink && (
                <a
                  href={driveResult.webViewLink}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'var(--accent)' }}
                >
                  Open in Google Drive
                </a>
              )}
            </div>
          )}
        </form>
      </div>
    </section>
  );
};
