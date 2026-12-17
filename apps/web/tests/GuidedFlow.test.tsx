import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  captureDeviceBundle,
  exportBundleToZip,
  inspectBundleZip,
  SimulatedTransport,
  type CapabilityEnvironment,
  type SimulatedDeviceSpec
} from '@web-modder/core';
import { App } from '../src/App';

const DESKTOP_CHROME_ENV: CapabilityEnvironment = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  platform: 'Win32',
  isSecureContext: true,
  hasWebUsb: true,
  hasWebSerial: true,
  hasWebHid: true
};

function makeAlignedZipPayload(sizeBytes: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(sizeBytes));
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x03;
  buf[3] = 0x04;
  for (let i = 4; i < sizeBytes; i++) {
    buf[i] = (i * 17 + 9) & 0xff;
  }
  return buf;
}

async function enterPracticeConnectAndCapture(deviceId = 'sim-allwinner-carplay') {
  fireEvent.click(screen.getByTestId('guided-practice-mode-btn'));
  await waitFor(() => {
    expect(screen.getByTestId(`guided-connect-device-${deviceId}`)).toBeInTheDocument();
  });
  fireEvent.click(screen.getByTestId(`guided-connect-device-${deviceId}`));

  await waitFor(() => {
    expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
  });
  fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));

  await waitFor(() => {
    expect(screen.getByTestId('guided-capture-btn')).toBeEnabled();
  });
  fireEvent.click(screen.getByTestId('guided-capture-btn'));

  await waitFor(() => {
    expect(screen.getByTestId('guided-backup-verified-card')).toBeInTheDocument();
  });
}

describe('Guided Mode 5-Step Flow & Safety Guardrails', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.restoreAllMocks();
    delete (globalThis as { google?: unknown }).google;
  });

  it('completes full 5-step Guided journey: Connect -> Capture -> Inspect & Mod -> Export (.zip + Google Drive) -> Deploy & 1-Click Restore', async () => {
    window.history.pushState({}, '', '/');

    let exportedBlob: Blob | null = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      exportedBlob = obj as Blob;
      return 'blob:http://localhost/guided-export-zip';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    // Mock Google Identity Services + Drive API fetch
    (globalThis as unknown as { google?: unknown }).google = {
      accounts: {
        oauth2: {
          initTokenClient: vi.fn((cfg: { callback: (r: { access_token: string }) => void }) => ({
            requestAccessToken: () => {
              cfg.callback({ access_token: 'mock-guided-drive-token' });
            }
          }))
        }
      }
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [{ id: 'drv-folder-1', name: 'WebModder Backups' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'drv-file-42',
            name: 'webmodder-backup-sim-allwinner-carplay.zip',
            webViewLink: 'https://drive.google.com/file/d/drv-file-42/view',
            size: '8192'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    render(<App capabilityEnvironment={DESKTOP_CHROME_ENV} />);

    // Verify clutter-free Step 1
    expect(screen.getByTestId('guided-connect-step')).toBeInTheDocument();
    expect(screen.queryByTestId('operation-console')).not.toBeInTheDocument();

    // Step 1 & Step 2
    await enterPracticeConnectAndCapture('sim-allwinner-carplay');
    expect(screen.getByTestId('guided-backup-artifact-app_carplay')).toHaveTextContent(
      /Safety fingerprint check \(verified\)/i
    );

    // Step 3: Inspect & Customize
    fireEvent.click(screen.getByTestId('guided-next-to-mod-btn'));
    expect(screen.getByTestId('guided-mod-step')).toBeInTheDocument();

    const overview = screen.getByTestId('guided-device-overview-card');
    expect(overview).toHaveTextContent('1024 × 600');
    expect(overview).not.toHaveTextContent(/0x[0-9a-f]{4}/i);
    expect(overview).not.toHaveTextContent('armeabi-v7a');
    expect(screen.getByTestId('guided-mod-step')).not.toHaveTextContent('eraseBlockBytes');

    // Build safe .zip mod for app_carplay
    fireEvent.click(screen.getByTestId('guided-area-app_carplay'));
    fireEvent.change(screen.getByTestId('guided-mod-name-input'), {
      target: { value: 'Sunny Theme' }
    });
    fireEvent.click(screen.getByTestId('guided-build-mod-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-prepared-mod-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('guided-prepared-mod-banner')).toHaveTextContent('Ready for Step 5');

    // Step 4: Download .zip + Mocked Google Drive upload
    fireEvent.click(screen.getByTestId('guided-next-to-export-btn'));
    expect(screen.getByTestId('guided-export-step')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('guided-export-zip-btn'));
    expect(screen.getByTestId('guided-export-saved-badge')).toHaveTextContent('Saved!');
    expect(exportedBlob).not.toBeNull();

    const zipBytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
      reader.readAsArrayBuffer(exportedBlob!);
    });
    const inspected = await inspectBundleZip(zipBytes);
    expect(inspected.constraints.deviceId).toBe('sim-allwinner-carplay');
    expect(inspected.artifacts.has('app_carplay.zip')).toBe(true);

    // Optional Google Drive backup
    fireEvent.click(screen.getByTestId('guided-drive-toggle-btn'));
    expect(screen.getByTestId('guided-drive-help')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('guided-drive-client-id-input'), {
      target: { value: '987654-test.apps.googleusercontent.com' }
    });
    fireEvent.click(screen.getByTestId('guided-export-drive-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-drive-success')).toBeInTheDocument();
    });
    expect(screen.getByTestId('guided-drive-success')).toHaveTextContent('Saved to Google Drive!');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Step 5: Validate, confirm, flash, and verify 1-Click Restore Original Backup
    fireEvent.click(screen.getByTestId('guided-next-to-deploy-btn'));
    expect(screen.getByTestId('guided-deploy-step')).toBeInTheDocument();
    expect(screen.getByTestId('guided-backup-status-badge')).toHaveTextContent('Safety Backup Ready');

    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'All 9 Checks Passed'
      );
    });

    const expectedPhrase = screen.getByTestId('guided-expected-confirm-phrase').textContent?.trim() ?? '';
    expect(expectedPhrase).toBe('FLASH app_carplay ON sim-allwinner-carplay');

    // Flash button stays disabled without exact phrase
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();
    fireEvent.change(screen.getByTestId('guided-confirm-phrase-input'), {
      target: { value: 'FLASH app_carplay' }
    });
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();

    fireEvent.change(screen.getByTestId('guided-confirm-phrase-input'), {
      target: { value: expectedPhrase }
    });
    expect(screen.getByTestId('guided-flash-btn')).toBeEnabled();
    fireEvent.click(screen.getByTestId('guided-flash-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-flash-success')).toBeInTheDocument();
    });

    // 1-Click Restore Original Backup
    fireEvent.click(screen.getByTestId('guided-restore-backup-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-selected-update-pill')).toHaveTextContent(
        'Original Backup Selected'
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'All 9 Checks Passed'
      );
    });
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();

    fireEvent.change(screen.getByTestId('guided-confirm-phrase-input'), {
      target: { value: expectedPhrase }
    });
    fireEvent.click(screen.getByTestId('guided-flash-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-flash-success')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('operation-console')).not.toBeInTheDocument();
  });

  it('enforces fail-closed safety guardrails: blocks missing backup, cross-device backup, protected/immutable areas without bypass, and oversized/misaligned/bad-magic files', async () => {
    window.history.pushState({}, '', '/?demo=1');
    render(<App capabilityEnvironment={DESKTOP_CHROME_ENV} />);

    await waitFor(() => {
      expect(screen.getByTestId('guided-connect-device-sim-allwinner-carplay')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-connect-device-sim-allwinner-carplay'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
    });

    // 1. Go to Step 2 to read device specs (without saving a backup), then jump to Step 5 -> must block flashing
    fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-capture-btn')).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId('guided-step-deploy'));
    expect(screen.getByTestId('guided-backup-status-badge')).toHaveTextContent('Backup Needed');
    expect(screen.getByTestId('guided-go-capture-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('allow-protected-toggle')).not.toBeInTheDocument();

    const validMod = makeAlignedZipPayload(16 * 1024);
    fireEvent.change(screen.getByTestId('guided-deploy-file-input'), {
      target: { files: [new File([validMod], 'app_carplay.zip', { type: 'application/zip' })] }
    });
    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'Stopped for Safety'
      );
    });
    expect(screen.getByTestId('guided-check-backup-present-guard')).toHaveTextContent(
      /No verified safety backup/i
    );
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();

    // 2. Import cross-device backup from sim-rockchip-px5 -> must block with Different Device Backup
    const px5Sim = new SimulatedTransport();
    await px5Sim.connect('sim-rockchip-px5');
    const px5Bundle = await captureDeviceBundle(px5Sim);
    const px5Zip = exportBundleToZip({
      manifest: px5Bundle.manifest,
      profile: px5Bundle.profile,
      constraints: px5Bundle.constraints,
      artifacts: px5Bundle.artifacts
    });
    fireEvent.change(screen.getByTestId('guided-import-backup-input'), {
      target: {
        files: [new File([new Uint8Array(px5Zip)], 'px5-backup.zip', { type: 'application/zip' })]
      }
    });
    await waitFor(() => {
      expect(screen.getByTestId('guided-backup-status-badge')).toHaveTextContent(
        'Different Device Backup'
      );
    });
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();

    // 3. Now save a real backup for sim-allwinner-carplay in Step 2
    fireEvent.click(screen.getByTestId('guided-step-capture'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-capture-btn')).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId('guided-capture-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-backup-verified-card')).toBeInTheDocument();
    });

    // 4. Step 3: Verify protected (boot0/uboot) and immutable (brom) areas are locked with NO bypass
    fireEvent.click(screen.getByTestId('guided-next-to-mod-btn'));
    fireEvent.click(screen.getByTestId('guided-area-boot0'));
    expect(screen.getByTestId('guided-area-locked-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('guided-safe-builder')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guided-upload-mod-input')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('guided-area-brom'));
    expect(screen.getByTestId('guided-area-locked-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('allow-protected-toggle')).not.toBeInTheDocument();

    // 5. Step 3: Oversized, misaligned, and bad-magic uploads show plain-language fix messages
    fireEvent.click(screen.getByTestId('guided-area-app_carplay'));

    // Bad magic + misaligned + oversized
    const badFile = new File(
      [new Uint8Array(new ArrayBuffer(200 * 1024)).fill(0xaa)],
      'broken_app.zip',
      { type: 'application/zip' }
    );
    fireEvent.change(screen.getByTestId('guided-upload-mod-input'), {
      target: { files: [badFile] }
    });
    await waitFor(() => {
      expect(screen.getByTestId('guided-upload-validation-feedback')).toHaveTextContent(
        'Please fix this before installing:'
      );
    });
    expect(screen.getByTestId('guided-upload-validation-feedback')).toHaveTextContent(/How to fix:/i);
    expect(screen.getByTestId('guided-upload-validation-feedback')).toHaveTextContent(/too big/i);
    expect(screen.getByTestId('guided-upload-validation-feedback')).toHaveTextContent(
      /right file header/i
    );

    // Misaligned payload on config
    fireEvent.click(screen.getByTestId('guided-area-config'));
    const misalignedConfig = new File([new Uint8Array(5000).fill(0x30)], 'config-odd.bin', {
      type: 'application/octet-stream'
    });
    fireEvent.change(screen.getByTestId('guided-upload-mod-input'), {
      target: { files: [misalignedConfig] }
    });
    await waitFor(() => {
      expect(screen.getByTestId('guided-upload-validation-feedback')).toHaveTextContent(
        /memory blocks/i
      );
    });

    // 6. Step 5: Selecting protected/immutable partitions locks install and exposes NO bypass checkbox
    fireEvent.click(screen.getByTestId('guided-next-to-export-btn'));
    fireEvent.click(screen.getByTestId('guided-next-to-deploy-btn'));
    expect(screen.queryByTestId('allow-protected-toggle')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('guided-deploy-partition-select'), {
      target: { value: 'boot0' }
    });
    expect(screen.getByTestId('guided-deploy-locked-notice')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'Stopped for Safety'
      );
    });
    expect(screen.getByTestId('guided-check-protected-partition-guard')).toHaveTextContent(
      /keeps it locked for safety/i
    );
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();

    fireEvent.change(screen.getByTestId('guided-deploy-partition-select'), {
      target: { value: 'brom' }
    });
    expect(screen.getByTestId('guided-deploy-locked-notice')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'Stopped for Safety'
      );
    });
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();
  });

  it('handles 0-readable-partition telemetry-only devices cleanly and blocks Step 5 flashing', async () => {
    window.history.pushState({}, '', '/?demo=1');

    const telemetryOnlyDevice: SimulatedDeviceSpec = {
      id: 'sim-telemetry-only',
      usb: {
        vendorId: 0x1b20,
        productId: 0x0201,
        manufacturerName: 'SigmaStar',
        productName: 'SSD202D Telemetry Console'
      },
      firmwareVersion: '1.0',
      constraints: {
        identity: {
          vendorId: 0x1b20,
          productId: 0x0201,
          manufacturer: 'SigmaStar',
          product: 'SSD202D Telemetry Console',
          serialNumber: 'SS-001',
          socFamily: 'SigmaStar',
          boardName: 'ssd202d',
          architecture: 'armv7l',
          abi: 'armeabi-v7a'
        },
        memory: { ramBytes: 64 * 1024 * 1024, usableRamBytes: 56 * 1024 * 1024 },
        storage: {
          type: 'spi-nand',
          totalBytes: 128 * 1024 * 1024,
          pageSizeBytes: 2048,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: true
        },
        bootloader: { type: 'U-Boot', protocol: 'cdc-acm', locked: true },
        notes: ['Telemetry-only serial device']
      },
      partitions: [
        {
          fileName: 'mtd0.bin',
          constraint: {
            name: 'mtd0',
            kind: 'firmware',
            offsetBytes: 0,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'raw',
            protected: true,
            immutable: false,
            readable: false,
            writable: false
          }
        }
      ]
    };

    render(
      <App
        capabilityEnvironment={DESKTOP_CHROME_ENV}
        simulatedTransportOptions={{ customDevices: [telemetryOnlyDevice] }}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('guided-connect-device-sim-telemetry-only')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-connect-device-sim-telemetry-only'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));

    // Automatically detects 0 readable partitions and prepares telemetry-only report
    await waitFor(() => {
      expect(screen.getByTestId('fallback-card-no-readable-partitions')).toBeInTheDocument();
    });
    expect(screen.getByTestId('guided-next-to-export-report-btn')).toBeInTheDocument();

    // Can export the hardware report in Step 4
    fireEvent.click(screen.getByTestId('guided-next-to-export-report-btn'));
    expect(screen.getByTestId('guided-export-step')).toHaveTextContent('Save Your Hardware Report');

    // Step 5 keeps flashing blocked since no binary backup artifacts exist
    fireEvent.click(screen.getByTestId('guided-next-to-deploy-btn'));
    expect(screen.getByTestId('guided-backup-status-badge')).toHaveTextContent('Backup Needed');
    fireEvent.change(screen.getByTestId('guided-deploy-file-input'), {
      target: {
        files: [new File([new Uint8Array(4096)], 'mtd0.bin', { type: 'application/octet-stream' })]
      }
    });
    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'Stopped for Safety'
      );
    });
    expect(screen.getByTestId('guided-check-backup-present-guard')).toHaveTextContent(
      /No verified safety backup/i
    );
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();
  });

  it('detects cross-device .zip backup mismatch directly from Step 1 -> Step 5 even when constraints are null', async () => {
    window.history.pushState({}, '', '/?demo=1');
    render(<App capabilityEnvironment={DESKTOP_CHROME_ENV} />);

    // Connect sim-allwinner-carplay in Step 1 and jump straight to Step 5 WITHOUT visiting Step 2 (constraints === null)
    await waitFor(() => {
      expect(screen.getByTestId('guided-connect-device-sim-allwinner-carplay')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-connect-device-sim-allwinner-carplay'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('guided-step-deploy'));
    expect(screen.getByTestId('guided-backup-status-badge')).toHaveTextContent('Backup Needed');

    // Export a valid .zip backup for a different device (sim-rockchip-px5) and import it
    const px5Sim = new SimulatedTransport();
    await px5Sim.connect('sim-rockchip-px5');
    const px5Bundle = await captureDeviceBundle(px5Sim);
    const px5Zip = exportBundleToZip({
      manifest: px5Bundle.manifest,
      profile: px5Bundle.profile,
      constraints: px5Bundle.constraints,
      artifacts: px5Bundle.artifacts
    });

    fireEvent.change(screen.getByTestId('guided-import-backup-input'), {
      target: {
        files: [new File([new Uint8Array(px5Zip)], 'px5-backup.zip', { type: 'application/zip' })]
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId('guided-backup-status-badge')).toHaveTextContent(
        'Different Device Backup'
      );
    });
    expect(screen.getByTestId('guided-backup-check-card')).toHaveTextContent(
      /belongs to a different device, so installing is blocked for safety/i
    );
    expect(screen.queryByTestId('guided-restore-backup-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guided-deploy-target-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('guided-flash-btn')).not.toBeInTheDocument();
  });

  it('handles mid-write USB disconnect cleanly and reconnects via 1-click Restore Original Backup without NOT_CONNECTED', async () => {
    window.history.pushState({}, '', '/?demo=1');
    render(
      <App
        capabilityEnvironment={DESKTOP_CHROME_ENV}
        simulatedTransportOptions={{ simulateDisconnectOnWrite: true }}
      />
    );

    // Step 1 -> Step 2 (connect & save backup)
    await waitFor(() => {
      expect(screen.getByTestId('guided-connect-device-sim-allwinner-carplay')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-connect-device-sim-allwinner-carplay'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-capture-btn')).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId('guided-capture-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-backup-verified-card')).toBeInTheDocument();
    });

    // Step 3: Build safe mod on app_carplay
    fireEvent.click(screen.getByTestId('guided-next-to-mod-btn'));
    fireEvent.click(screen.getByTestId('guided-area-app_carplay'));
    fireEvent.click(screen.getByTestId('guided-build-mod-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-prepared-mod-banner')).toBeInTheDocument();
    });

    // Step 4 -> Step 5
    fireEvent.click(screen.getByTestId('guided-next-to-export-btn'));
    fireEvent.click(screen.getByTestId('guided-next-to-deploy-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'All 9 Checks Passed'
      );
    });

    const phrase = screen.getByTestId('guided-expected-confirm-phrase').textContent?.trim() ?? '';
    fireEvent.change(screen.getByTestId('guided-confirm-phrase-input'), {
      target: { value: phrase }
    });
    fireEvent.click(screen.getByTestId('guided-flash-btn'));

    // Mid-write disconnect triggers disconnected-mid-write card (NOT unknown-error) & disables flash
    await waitFor(() => {
      expect(screen.getByTestId('fallback-card-disconnected-mid-write')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('fallback-card-unknown-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('guided-reconnect-usb-notice')).toBeInTheDocument();
    expect(screen.getByTestId('guided-flash-btn')).toBeDisabled();

    // Clicking Restore Original Backup reconnects transport cleanly without NOT_CONNECTED
    fireEvent.click(screen.getByTestId('fallback-action-restore-backup'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-selected-update-pill')).toHaveTextContent(
        'Original Backup Selected'
      );
    });
    expect(screen.queryByTestId('guided-reconnect-usb-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fallback-card-disconnected-mid-write')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fallback-card-unknown-error')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'All 9 Checks Passed'
      );
    });
    fireEvent.change(screen.getByTestId('guided-confirm-phrase-input'), {
      target: { value: phrase }
    });
    expect(screen.getByTestId('guided-flash-btn')).toBeEnabled();
  });

  it('re-displays Practice Mode device cards after returning to Step 1 and clicking Switch / Disconnect Device', async () => {
    window.history.pushState({}, '', '/?demo=1');
    render(<App capabilityEnvironment={DESKTOP_CHROME_ENV} />);

    await waitFor(() => {
      expect(screen.getByTestId('guided-connect-device-sim-allwinner-carplay')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-connect-device-sim-allwinner-carplay'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
    });

    // Advance to Step 2
    fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));
    expect(screen.getByTestId('guided-capture-step')).toBeInTheDocument();

    // Return to Step 1 via stepper and disconnect
    fireEvent.click(screen.getByTestId('guided-step-connect'));
    expect(screen.getByTestId('guided-disconnect-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('guided-disconnect-btn'));

    // Practice Mode device cards automatically re-display (no empty screen)
    await waitFor(() => {
      expect(screen.getByTestId('guided-device-list')).toBeInTheDocument();
    });
    expect(screen.getByTestId('guided-device-card-sim-allwinner-carplay')).toBeInTheDocument();
    expect(screen.getByTestId('guided-device-card-sim-rockchip-px5')).toBeInTheDocument();
    expect(screen.getByTestId('guided-device-card-sim-sunplus-dongle')).toBeInTheDocument();
  });
});
