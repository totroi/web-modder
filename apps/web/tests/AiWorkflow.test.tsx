import { unzipSync, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CapabilityEnvironment } from '@web-modder/core';
import { App } from '../src/App';
import { buildHelperLauncherScript } from '../src/guided/helperLauncher';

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

function makeSunplusFirmwareBytes(): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(16 * 1024));
  buf.set(new TextEncoder().encode('ISPBOOOT_SPHE8368_1280x480'), 0);
  const cfg = new TextEncoder().encode('{"theme":"stock-blue","bright":65,"screen":"1280x480"}');
  buf.set(cfg, 0x400);
  buf[0x400 + 256] = 0x42;
  return buf;
}

describe('AI Modding Loop, Offline Firmware, Wizard & 1-Click Helper', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('auto-pairs from #bridgeToken fragment, scrubs URL hash, and downloads 1-click helper script', async () => {
    window.history.pushState({}, '', '/?bridgeUrl=http://127.0.0.1:8765#bridgeToken=secret-hash-token');

    const capturedDownloads: Array<{ filename: string; blob: Blob }> = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedDownloads.push({ filename: '', blob: obj as Blob });
      return 'blob:mock-helper-url';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(<App capabilityEnvironment={DESKTOP_CHROME_ENV} />);

    // Hash should be scrubbed immediately and token populated in bridge input
    await waitFor(() => {
      expect(window.location.hash).toBe('');
      expect(screen.getByTestId('guided-bridge-box')).toBeInTheDocument();
      const input = screen.getByTestId('guided-bridge-token-input') as HTMLInputElement;
      expect(input.value).toBe('secret-hash-token');
    });

    fireEvent.click(screen.getByTestId('guided-download-helper-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-helper-downloaded-alert')).toBeInTheDocument();
    });
    expect(capturedDownloads.length).toBeGreaterThanOrEqual(1);
    const scriptText = new TextDecoder().decode(await readBlobBytes(capturedDownloads[0]!.blob));
    expect(scriptText).toContain('--open-web');

    const macScript = buildHelperLauncherScript('macos', { webOrigin: 'https://my.netlify.app' });
    expect(macScript.fileName).toBe('Start-WebModder-Helper.command');
    expect(macScript.content).toContain('--allow-origin "https://my.netlify.app"');
  });

  it('guides an MP5 head-unit user through offline ISPBOOOT.BIN -> AI export/diff/repack -> USB flash drive deploy', async () => {
    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob);
      return `blob:mock-${capturedBlobs.length}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    });

    render(<App capabilityEnvironment={DESKTOP_CHROME_ENV} />);

    // Open 60-second Head-Unit Wizard -> choose MP5 -> click wizard CTA to switch to offline mode
    fireEvent.click(screen.getByTestId('guided-headunit-wizard-toggle'));
    fireEvent.click(screen.getByTestId('wizard-screen-mp5-btn'));
    expect(screen.getByTestId('headunit-wizard-result-mp5')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('wizard-choose-offline-btn'));

    // Load ISPBOOOT.BIN
    const offlineInput = screen.getByTestId('guided-offline-file-input') as HTMLInputElement;
    const fwFile = new File([makeSunplusFirmwareBytes()], 'ISPBOOOT.BIN', {
      type: 'application/octet-stream'
    });
    fireEvent.change(offlineInput, { target: { files: [fwFile] } });

    await waitFor(() => {
      expect(screen.getByTestId('guided-connected-summary')).toBeInTheDocument();
    });

    // Step 2: Capture
    fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-capture-btn')).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId('guided-capture-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-backup-verified-card')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-next-to-mod-btn'));

    // Step 3: Export AI Workspace & Copy Starter Prompt
    await waitFor(() => {
      expect(screen.getByTestId('guided-ai-handoff-card')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-copy-ai-prompt-btn'));
    fireEvent.click(screen.getByTestId('guided-export-ai-workspace-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-ai-workspace-saved-pill')).toBeInTheDocument();
    });
    expect(capturedBlobs.length).toBeGreaterThanOrEqual(1);

    // Inspect exported AI zip, modify embedded JSON slot, re-zip, and drop back into Step 3
    const aiZipBytes = await readBlobBytes(capturedBlobs[0]!);
    const entries = unzipSync(aiZipBytes);
    expect(entries['AI_BRIEF.md']).toBeDefined();
    expect(entries['repack-manifest.json']).toBeDefined();

    const slotKey = Object.keys(entries).find(
      (k) => k.startsWith('editable/firmware_image/assets/') && k.endsWith('.json')
    )!;
    entries[slotKey] = new TextEncoder().encode('{"theme":"zafira-clean-ui","bright":90}');
    const modifiedAiZip = zipSync(entries, { level: 6 });

    const importAiInput = screen.getByTestId('guided-import-ai-workspace-input') as HTMLInputElement;
    const modZipFile = new File([new Uint8Array(modifiedAiZip)], 'ai-modded.zip', {
      type: 'application/zip'
    });
    fireEvent.change(importAiInput, { target: { files: [modZipFile] } });

    await waitFor(() => {
      expect(screen.getByTestId('guided-ai-diff-card')).toBeInTheDocument();
      expect(screen.getByTestId('guided-prepared-mod-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('guided-diff-modified')).toBeInTheDocument();

    // Step 4 -> Step 5
    fireEvent.click(screen.getByTestId('guided-next-to-export-btn'));
    fireEvent.click(screen.getByTestId('guided-next-to-deploy-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-validation-overall-badge')).toHaveTextContent(
        'All 9 Checks Passed'
      );
    });

    const phrase = screen.getByTestId('guided-expected-confirm-phrase').textContent ?? '';
    fireEvent.change(screen.getByTestId('guided-confirm-phrase-input'), {
      target: { value: phrase }
    });

    // Save ready-to-copy ISPBOOOT.BIN for USB flash drive
    expect(screen.getByTestId('guided-usb-stick-deploy-card')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('guided-usb-stick-download-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-usb-stick-saved')).toBeInTheDocument();
    });
  });
});
