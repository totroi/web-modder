import { zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import {
  SimulatedTransport,
  captureDeviceBundle,
  ensureDriveFolder,
  exportBundleToZip,
  inspectBundleZip,
  requestGoogleAccessToken,
  uploadBundleToDrive
} from '../src/index.js';

describe('archive export & inspection', () => {
  it('exports a portable .zip bundle and verifies every artifact SHA-256 on inspection', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');
    const bundle = await captureDeviceBundle(transport, {
      partitionNames: ['app_carplay', 'config']
    });

    const zipBytes = exportBundleToZip(bundle);
    expect(zipBytes.byteLength).toBeGreaterThan(100);

    const inspected = await inspectBundleZip(zipBytes);
    expect(inspected.manifest.captureId).toBe(bundle.manifest.captureId);
    expect(inspected.constraints.deviceId).toBe('sim-allwinner-carplay');
    expect(inspected.readmeText).toContain('WebModder Device Capture');
    expect(inspected.artifacts.get('app_carplay.zip')).toEqual(bundle.artifacts.get('app_carplay.zip'));
    expect(inspected.artifacts.get('config.bin')).toEqual(bundle.artifacts.get('config.bin'));
  });

  it('rejects zip-slip path traversal, oversized uncompressed archives, and tampered artifact checksums', async () => {
    const maliciousZip = zipSync({
      '../evil.txt': new TextEncoder().encode('pwned')
    });
    await expect(inspectBundleZip(maliciousZip)).rejects.toThrow(/traversal|zip-slip/i);

    const transport = new SimulatedTransport();
    await transport.connect('sim-sunplus-dongle');
    const bundle = await captureDeviceBundle(transport, { partitionNames: ['firmware'] });
    const validZip = exportBundleToZip(bundle);

    await expect(inspectBundleZip(validZip, 1024)).rejects.toThrow(/maximum allowed/i);

    // Tamper artifact bytes inside zip
    const tamperedArtifacts = new Map(bundle.artifacts);
    const badBytes = new Uint8Array(tamperedArtifacts.get('firmware.bin')!);
    badBytes[0] = (badBytes[0]! + 1) & 0xff;
    tamperedArtifacts.set('firmware.bin', badBytes);
    const tamperedZip = exportBundleToZip({ ...bundle, artifacts: tamperedArtifacts });
    await expect(inspectBundleZip(tamperedZip)).rejects.toThrow(/SHA-256 verification failed/i);
  });
});

describe('Google Drive client', () => {
  it('reuses existing folder or creates one when missing', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [] }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'folder-123', name: 'WebModder Backups' }), { status: 200 })
      );

    const folderId = await ensureDriveFolder('token-abc', 'WebModder Backups', fetchMock as unknown as typeof fetch);
    expect(folderId).toBe('folder-123');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses multipart upload for <= 5 MiB payloads and surfaces HTTP errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [{ id: 'folder-1', name: 'WebModder Backups' }] }), {
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-99',
            name: 'bundle.zip',
            webViewLink: 'https://drive.google.com/file/d/file-99/view',
            size: '128'
          }),
          { status: 200 }
        )
      );

    const res = await uploadBundleToDrive({
      fileName: 'bundle.zip',
      data: new Uint8Array(128).fill(7),
      accessToken: 'token-abc',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    expect(res.fileId).toBe('file-99');
    expect(res.folderId).toBe('folder-1');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('uploadType=multipart');

    const failFetch = vi.fn().mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
    await expect(
      uploadBundleToDrive({
        fileName: 'bundle.zip',
        data: new Uint8Array(32),
        accessToken: 'bad-token',
        fetchImpl: failFetch as unknown as typeof fetch
      })
    ).rejects.toThrow(/401/);
  });

  it('uses resumable upload for > 5 MiB payloads', async () => {
    const largePayload = new Uint8Array(5 * 1024 * 1024 + 512).fill(0x33);
    const progressValues: number[] = [];

    const fetchMock = vi
      .fn()
      // 1. ensureDriveFolder search
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [{ id: 'folder-large', name: 'WebModder Backups' }] }), {
          status: 200
        })
      )
      // 2. initiate resumable session
      .mockResolvedValueOnce(
        new Response('', {
          status: 200,
          headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=abc' }
        })
      )
      // 3. chunk 1 -> 308
      .mockResolvedValueOnce(new Response('', { status: 308 }))
      // 4. chunk 2 -> 308
      .mockResolvedValueOnce(new Response('', { status: 308 }))
      // 5. chunk 3 -> 200 final
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-large-1',
            name: 'large-bundle.zip',
            size: String(largePayload.byteLength)
          }),
          { status: 200 }
        )
      );

    const result = await uploadBundleToDrive({
      fileName: 'large-bundle.zip',
      data: largePayload,
      accessToken: 'token-abc',
      fetchImpl: fetchMock as unknown as typeof fetch,
      onProgress: (p) => progressValues.push(p)
    });

    expect(result.fileId).toBe('file-large-1');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('uploadType=resumable');
    expect(progressValues[progressValues.length - 1]).toBe(100);
  });

  it('fails cleanly when clientId is missing or running outside browser DOM', async () => {
    await expect(requestGoogleAccessToken('')).rejects.toThrow(/Client ID/i);
    await expect(requestGoogleAccessToken('12345.apps.googleusercontent.com')).rejects.toThrow(
      /unavailable/i
    );
  });
});
