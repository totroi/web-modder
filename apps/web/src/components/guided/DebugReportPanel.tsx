import React, { useState } from 'react';
import {
  requestGoogleAccessToken,
  uploadBundleToDrive,
  type DriveUploadResult
} from '@web-modder/core';
import {
  buildDiagnosticFileName,
  sanitizeDiagnosticText,
  type DiagnosticReportPayload
} from '../../guided/diagnostics';
import { formatBytes, triggerDelayedBlobDownload } from '../../utils/format';

export interface DebugReportPanelProps {
  open: boolean;
  onClose: () => void;
  report: DiagnosticReportPayload;
  defaultGoogleClientId?: string;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
  requestAccessTokenImpl?: typeof requestGoogleAccessToken;
  uploadBundleImpl?: typeof uploadBundleToDrive;
}

export const DebugReportPanel: React.FC<DebugReportPanelProps> = ({
  open,
  onClose,
  report,
  defaultGoogleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '',
  onLog,
  requestAccessTokenImpl = requestGoogleAccessToken,
  uploadBundleImpl = uploadBundleToDrive
}) => {
  const [userNote, setUserNote] = useState('');
  const [clientId, setClientId] = useState(defaultGoogleClientId);
  const [busy, setBusy] = useState(false);
  const [driveResult, setDriveResult] = useState<DriveUploadResult | null>(null);
  const [downloadSavedName, setDownloadSavedName] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!open) return null;

  const effectiveClientId = clientId.trim();
  const hasPrefilledClientId = Boolean(defaultGoogleClientId.trim());

  const encodeReportBytes = (): { fileName: string; bytes: Uint8Array } => {
    const cleanedNote = userNote.trim();
    const payload: DiagnosticReportPayload = {
      ...report,
      ...(cleanedNote ? { userNote: sanitizeDiagnosticText(cleanedNote) } : {})
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const bytes = new TextEncoder().encode(jsonText);
    const fileName = buildDiagnosticFileName(report.connectedDevice?.id);
    return { fileName, bytes };
  };

  const handleDownloadJson = () => {
    setErrorMsg(null);
    const { fileName, bytes } = encodeReportBytes();
    triggerDelayedBlobDownload(
      new Blob([bytes as BlobPart], { type: 'application/json' }),
      fileName,
      10_000
    );
    setDownloadSavedName(fileName);
    onLog('info', 'diagnostics', `Downloaded debug report "${fileName}" (${formatBytes(bytes.byteLength)}).`);
  };

  const handleUploadToDrive = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!effectiveClientId) {
      setErrorMsg('Enter your Google App ID (Client ID) first to upload to Google Drive.');
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setDriveResult(null);
    try {
      const accessToken = await requestAccessTokenImpl(effectiveClientId);
      const { fileName, bytes } = encodeReportBytes();
      const res = await uploadBundleImpl({
        fileName,
        data: bytes,
        mimeType: 'application/json',
        folderName: 'WebModder Diagnostics',
        accessToken
      });
      setDriveResult(res);
      onLog('info', 'diagnostics', `Uploaded debug report "${res.name}" to Google Drive (WebModder Diagnostics).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      onLog('error', 'diagnostics', `Debug report Google Drive upload failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="guided-card guided-card--warn"
      aria-label="Save Error and Device Debug Report"
      data-testid="debug-report-panel"
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
        <div>
          <span className="pill pill--info">Diagnostics</span>
          <h3 className="guided-card-title" style={{ marginTop: '6px' }}>
            Send Error &amp; Device Details to Google Drive
          </h3>
        </div>
        <button
          type="button"
          className="btn btn--soft btn--sm"
          onClick={onClose}
          data-testid="debug-report-close-btn"
        >
          Close
        </button>
      </div>

      <p className="guided-body-text">
        Saves what USB devices your computer saw, the exact error message, and your browser/helper
        details so we can fix any issue for your exact car radio. Passwords and pairing codes are
        automatically removed.
      </p>

      <div className="pill-row">
        <span className="pill pill--muted" data-testid="debug-report-error-count">
          Errors captured: {report.errorEvents.length}
        </span>
        <span className="pill pill--muted" data-testid="debug-report-device-count">
          USB devices seen: {report.discoveredDevices.length}
        </span>
        <span className="pill pill--muted">
          Activity notes: {report.logs.length}
        </span>
      </div>

      <form
        onSubmit={(e) => void handleUploadToDrive(e)}
        style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
      >
        <label className="field">
          <span className="field-label">What happened? (optional)</span>
          <input
            type="text"
            className="guided-input"
            value={userNote}
            onChange={(e) => setUserNote(e.target.value)}
            placeholder="For example: plugged into car radio front port, screen showed..."
            data-testid="debug-report-note-input"
          />
        </label>

        {!hasPrefilledClientId ? (
          <label className="field">
            <span className="field-label">Google App ID (Client ID)</span>
            <input
              type="text"
              className="guided-input guided-input--mono"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="1234567890-xxxx.apps.googleusercontent.com"
              data-testid="debug-report-client-id-input"
            />
          </label>
        ) : (
          <details className="guided-details">
            <summary>
              <span>Google Drive account ready</span>
              <span className="pill pill--ok">Pre-configured</span>
            </summary>
            <div style={{ marginTop: '10px' }}>
              <label className="field">
                <span className="field-label">Google App ID (Client ID)</span>
                <input
                  type="text"
                  className="guided-input guided-input--mono"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  data-testid="debug-report-client-id-input"
                />
              </label>
            </div>
          </details>
        )}

        {errorMsg && (
          <div className="alert alert--error" role="alert" data-testid="debug-report-error">
            {errorMsg}
          </div>
        )}

        {driveResult && (
          <div className="alert alert--success" data-testid="debug-report-drive-success">
            <strong>Uploaded to Google Drive!</strong> Saved <strong>{driveResult.name}</strong> in
            your <strong>WebModder Diagnostics</strong> folder.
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

        {downloadSavedName && (
          <div className="alert alert--success" data-testid="debug-report-download-success">
            <strong>Downloaded!</strong> Saved <strong>{downloadSavedName}</strong> to your device.
          </div>
        )}

        <div className="guided-action-stack">
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy || !effectiveClientId}
            data-testid="debug-report-drive-btn"
          >
            {busy ? 'Uploading to Google Drive...' : 'Upload Debug Report to Google Drive'}
          </button>

          <button
            type="button"
            className="btn btn--soft"
            disabled={busy}
            onClick={handleDownloadJson}
            data-testid="debug-report-download-btn"
          >
            Download Debug Report (.json)
          </button>
        </div>
      </form>
    </section>
  );
};
