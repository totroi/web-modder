import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  detectBrowserCapabilities,
  identifyChipset,
  type CapabilityEnvironment,
  type DiscoveredDevice,
  type DriveUploadOptions
} from '@web-modder/core';
import { App } from '../src/App';
import {
  buildDiagnosticReport,
  createDiagnosticErrorEvent,
  sanitizeDiagnosticText
} from '../src/guided/diagnostics';

const DESKTOP_CHROME_ENV: CapabilityEnvironment = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  platform: 'Win32',
  isSecureContext: true,
  hasWebUsb: true,
  hasWebSerial: true,
  hasWebHid: true
};

function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Could not read Blob bytes.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
    reader.readAsArrayBuffer(blob);
  });
}

describe('Diagnostic Error Capture & Google Drive Upload', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('scrubs tokens/secrets and formats VID/PID hex and USB interface descriptors', () => {
    const scrubbed = sanitizeDiagnosticText(
      'Authorization: Bearer secret-jwt-123 bridgeToken=abcdef987654 ya29.a0AfB_secret'
    );
    expect(scrubbed).not.toContain('secret-jwt-123');
    expect(scrubbed).not.toContain('abcdef987654');
    expect(scrubbed).not.toContain('ya29.a0AfB_secret');
    expect(scrubbed).toContain('[REDACTED]');

    const usbDesc = {
      vendorId: 0x04fc,
      productId: 0x8368,
      manufacturerName: 'Sunplus',
      productName: '1-DIN CarPlay Head Unit',
      interfaces: [{ interfaceNumber: 0, interfaceClass: 0xff, interfaceSubclass: 0x00, interfaceProtocol: 0x00 }]
    };
    const dev: DiscoveredDevice = {
      id: 'webusb-04fc:8368-idx0',
      transportKind: 'webusb',
      usb: usbDesc,
      chipset: identifyChipset(usbDesc),
      connected: false
    };

    const errEv = createDiagnosticErrorEvent(new Error('Access denied with Bearer topsecret999'), {
      stage: 'connect',
      scenarioId: 'windows-driver-locked',
      transportKind: 'webusb',
      deviceId: dev.id
    });
    expect(errEv.rawMessage).not.toContain('topsecret999');
    expect(errEv.scenarioId).toBe('windows-driver-locked');

    const report = buildDiagnosticReport({
      appContext: {
        origin: 'https://web-modder-studio.netlify.app',
        viewMode: 'guided',
        guidedStep: 'connect',
        connectionMode: 'direct',
        bridgeUrl: 'http://127.0.0.1:8765',
        bridgeStatus: 'unchecked',
        bridgeAvailableTools: []
      },
      environment: detectBrowserCapabilities(DESKTOP_CHROME_ENV),
      discoveredDevices: [dev],
      connectedDevice: null,
      constraints: null,
      capturedBundle: null,
      errorEvents: [errEv],
      logs: [],
      userNote: 'Tested on Zafira front port'
    });

    expect(report.discoveredDevices[0]?.vendorIdHex).toBe('0x04fc');
    expect(report.discoveredDevices[0]?.productIdHex).toBe('0x8368');
    expect(report.userNote).toBe('Tested on Zafira front port');
    expect(report.errorEvents).toHaveLength(1);
  });

  it('captures WebUSB errors on fallback cards and uploads diagnostic JSON to Google Drive + offline download', async () => {
    const uploadedCalls: DriveUploadOptions[] = [];
    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob);
      return 'blob:mock-debug-url';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const mockUsbDev = {
      vendorId: 0x1f3a,
      productId: 0x1007,
      manufacturerName: 'Allwinner',
      productName: '1-DIN Zafira Unit',
      serialNumber: 'AW-ZAFIRA-01',
      opened: false,
      configuration: {
        configurationValue: 1,
        interfaces: [
          {
            interfaceNumber: 0,
            alternate: {
              alternateSetting: 0,
              interfaceClass: 0xff,
              interfaceSubclass: 0x42,
              interfaceProtocol: 0x03,
              endpoints: []
            },
            alternates: []
          }
        ]
      },
      configurations: [],
      open: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      selectConfiguration: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockRejectedValue(new DOMException('Unable to claim interface.', 'SecurityError')),
      transferIn: vi.fn(),
      transferOut: vi.fn(),
      controlTransferIn: vi.fn(),
      controlTransferOut: vi.fn()
    };

    Object.defineProperty(navigator, 'usb', {
      configurable: true,
      value: {
        getDevices: vi.fn().mockResolvedValue([mockUsbDev]),
        requestDevice: vi.fn().mockResolvedValue(mockUsbDev)
      }
    });

    const mockToken = vi.fn().mockResolvedValue('mock-oauth-token');
    const mockUpload = vi.fn(async (opts: DriveUploadOptions) => {
      uploadedCalls.push(opts);
      return {
        fileId: 'drive-dbg-1',
        name: opts.fileName,
        folderId: 'folder-diag',
        webViewLink: 'https://drive.google.com/file/d/drive-dbg-1/view',
        sizeBytes: opts.data.byteLength
      };
    });

    render(
      <App
        capabilityEnvironment={DESKTOP_CHROME_ENV}
        defaultGoogleClientId="521433875933-test.apps.googleusercontent.com"
        requestGoogleAccessTokenImpl={mockToken}
        uploadBundleToDriveImpl={mockUpload}
      />
    );

    // Trigger WebUSB Windows driver lock failure
    fireEvent.click(screen.getByTestId('guided-connect-primary-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('fallback-card-windows-driver-locked')).toBeInTheDocument();
    });
    expect(screen.getByTestId('header-debug-report-btn')).toHaveTextContent('Save Debug Info (1)');

    // Click "Save Error Report to Drive" right from the fallback card
    fireEvent.click(screen.getByTestId('fallback-action-save-debug-report'));
    await waitFor(() => {
      expect(screen.getByTestId('debug-report-panel')).toBeInTheDocument();
    });
    expect(screen.getByTestId('debug-report-error-count')).toHaveTextContent('Errors captured: 1');

    fireEvent.change(screen.getByTestId('debug-report-note-input'), {
      target: { value: 'Zafira radio showed USB icon then failed' }
    });

    // Upload to Google Drive
    fireEvent.click(screen.getByTestId('debug-report-drive-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('debug-report-drive-success')).toBeInTheDocument();
    });

    expect(uploadedCalls).toHaveLength(1);
    expect(uploadedCalls[0]?.folderName).toBe('WebModder Diagnostics');
    expect(uploadedCalls[0]?.mimeType).toBe('application/json');
    expect(uploadedCalls[0]?.fileName).toMatch(/^webmodder-debug-.*\.json$/);

    const parsed = JSON.parse(new TextDecoder().decode(uploadedCalls[0]!.data));
    expect(parsed.userNote).toBe('Zafira radio showed USB icon then failed');
    expect(parsed.discoveredDevices[0]?.vendorIdHex).toBe('0x1f3a');
    expect(parsed.discoveredDevices[0]?.productIdHex).toBe('0x1007');
    expect(parsed.errorEvents).toHaveLength(1);
    expect(parsed.errorEvents[0].scenarioId).toBe('windows-driver-locked');
    expect(parsed.errorEvents[0].rawMessage).toContain('Unable to claim interface');

    // Offline download also works
    fireEvent.click(screen.getByTestId('debug-report-download-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('debug-report-download-success')).toBeInTheDocument();
    });
    expect(capturedBlobs).toHaveLength(1);
    const downloadedJson = JSON.parse(new TextDecoder().decode(await readBlobBytes(capturedBlobs[0]!)));
    expect(downloadedJson.errorEvents[0].scenarioId).toBe('windows-driver-locked');
  });
});
