import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  captureDeviceBundle,
  inspectBundleZip,
  SimulatedTransport
} from '@web-modder/core';
import { ExportPanel } from '../src/components/ExportPanel';

async function makeCapturedBundle() {
  const sim = new SimulatedTransport();
  await sim.connect('sim-allwinner-carplay');
  return captureDeviceBundle(sim, { partitionNames: ['app_carplay', 'config'] });
}

describe('ExportPanel', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (globalThis as { google?: unknown }).google;
  });

  it('downloads a portable .zip bundle and delays URL.revokeObjectURL by 10,000 ms', async () => {
    const bundle = await makeCapturedBundle();
    vi.useFakeTimers();

    let capturedBlob: Blob | null = null;
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((obj: Blob | MediaSource) => {
        capturedBlob = obj as Blob;
        return 'blob:http://localhost/test-bundle-zip';
      });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    render(
      <ExportPanel
        capturedBundle={bundle}
        constraints={bundle.constraints}
        defaultGoogleClientId=""
        onLog={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId('download-zip-btn'));

    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrlSpy).not.toHaveBeenCalled();

    // Advance 9,999ms — still not revoked
    vi.advanceTimersByTime(9999);
    expect(revokeUrlSpy).not.toHaveBeenCalled();

    // Advance 1ms more (10,000ms total) — revoked now
    vi.advanceTimersByTime(1);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:http://localhost/test-bundle-zip');

    expect(capturedBlob).not.toBeNull();
    vi.useRealTimers();
    const zipBytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
      reader.readAsArrayBuffer(capturedBlob!);
    });
    const inspected = await inspectBundleZip(zipBytes);
    expect(inspected.manifest.captureId).toBe(bundle.manifest.captureId);
    expect(inspected.artifacts.has('app_carplay.zip')).toBe(true);
    expect(inspected.artifacts.has('config.bin')).toBe(true);

    // Individual JSON download trigger
    fireEvent.click(screen.getByTestId('download-constraints-json-btn'));
    fireEvent.click(screen.getByTestId('download-manifest-json-btn'));
    expect(createUrlSpy).toHaveBeenCalledTimes(3);
  });

  it('displays setup banner when unconfigured and completes Google Drive upload using runtime Client ID + mocked GIS/fetch', async () => {
    const bundle = await makeCapturedBundle();

    // Mock Google Identity Services in window.google.accounts.oauth2
    (globalThis as unknown as { google?: unknown }).google = {
      accounts: {
        oauth2: {
          initTokenClient: vi.fn((cfg: { callback: (r: { access_token: string }) => void }) => ({
            requestAccessToken: () => {
              cfg.callback({ access_token: 'mock-oauth-token-xyz' });
            }
          }))
        }
      }
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [{ id: 'folder-123', name: 'WebModder Backups' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'drive-file-999',
            name: `${bundle.manifest.captureId}.zip`,
            webViewLink: 'https://drive.google.com/file/d/drive-file-999/view',
            size: '4096'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    render(
      <ExportPanel
        capturedBundle={bundle}
        constraints={bundle.constraints}
        defaultGoogleClientId=""
        onLog={vi.fn()}
      />
    );

    expect(screen.getByTestId('drive-setup-banner')).toBeInTheDocument();
    expect(screen.getByTestId('upload-drive-btn')).toBeDisabled();

    fireEvent.change(screen.getByTestId('google-client-id-input'), {
      target: { value: '123456-runtime.apps.googleusercontent.com' }
    });

    expect(screen.getByTestId('upload-drive-btn')).toBeEnabled();
    fireEvent.click(screen.getByTestId('upload-drive-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('drive-upload-result')).toBeInTheDocument();
    });

    expect(screen.getByTestId('drive-upload-result')).toHaveTextContent('drive-file-999');
    expect(screen.getByTestId('drive-upload-result')).toHaveTextContent('Open in Google Drive');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
