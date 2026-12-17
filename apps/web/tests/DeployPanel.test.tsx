import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  captureDeviceBundle,
  exportBundleToZip,
  sha256Hex,
  SimulatedTransport
} from '@web-modder/core';
import { DeployPanel } from '../src/components/DeployPanel';

function makeAlignedZipPayload(sizeBytes: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(sizeBytes));
  // PK\x03\x04 magic header (504b0304)
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x03;
  buf[3] = 0x04;
  for (let i = 4; i < sizeBytes; i++) {
    buf[i] = (i * 13 + 7) & 0xff;
  }
  return buf;
}

describe('DeployPanel', () => {
  it('rejects oversized firmware image before write and disables protected toggle for immutable partitions', async () => {
    const sim = new SimulatedTransport();
    const dev = await sim.connect('sim-allwinner-carplay');
    const bundle = await captureDeviceBundle(sim);

    render(
      <DeployPanel
        transport={sim}
        connectedDevice={dev}
        constraints={bundle.constraints}
        capturedBundle={bundle}
        onLog={vi.fn()}
      />
    );

    // Selecting immutable partition 'brom' must disable the protected overwrite toggle
    fireEvent.change(screen.getByTestId('target-partition-select'), {
      target: { value: 'brom' }
    });
    expect(screen.getByTestId('allow-protected-toggle')).toBeDisabled();

    // Switch to 'app_carplay' (max 128 KiB) and upload an oversized 200 KiB payload
    fireEvent.change(screen.getByTestId('target-partition-select'), {
      target: { value: 'app_carplay' }
    });

    const oversized = makeAlignedZipPayload(200 * 1024);
    const badFile = new File([oversized], 'oversized_app.zip', { type: 'application/zip' });
    fireEvent.change(screen.getByTestId('payload-file-input'), {
      target: { files: [badFile] }
    });

    await waitFor(() => {
      expect(screen.getByTestId('validation-overall-badge')).toHaveTextContent('BLOCKED');
    });

    expect(screen.getByTestId('validation-blocking-reasons')).toHaveTextContent(
      /exceeds partition maxBytes/i
    );
    expect(screen.getByTestId('check-row-size-within-limit')).toHaveTextContent('FAIL');

    // Even if confirmation phrase is typed, Flash button MUST stay disabled
    const phrase = screen.getByTestId('expected-confirmation-phrase').textContent ?? '';
    fireEvent.change(screen.getByTestId('confirmation-phrase-input'), {
      target: { value: phrase }
    });
    expect(screen.getByTestId('flash-usb-btn')).toBeDisabled();
  });

  it('imports a prior .zip backup bundle cross-session, validates aligned image, and flashes after confirmation phrase', async () => {
    // Capture in an earlier session and export as .zip
    const earlierSim = new SimulatedTransport();
    await earlierSim.connect('sim-allwinner-carplay');
    const earlierBundle = await captureDeviceBundle(earlierSim);
    const zipBytes = exportBundleToZip({
      manifest: earlierBundle.manifest,
      profile: earlierBundle.profile,
      constraints: earlierBundle.constraints,
      artifacts: earlierBundle.artifacts
    });
    const zipFile = new File([new Uint8Array(zipBytes)], 'prior-backup.zip', {
      type: 'application/zip'
    });

    // Fresh session transport connected to device (no capturedBundle prop passed!)
    const freshSim = new SimulatedTransport();
    const freshDev = await freshSim.connect('sim-allwinner-carplay');
    const freshConstraints = await freshSim.readHardwareConstraints();

    render(
      <DeployPanel
        transport={freshSim}
        connectedDevice={freshDev}
        constraints={freshConstraints}
        capturedBundle={null}
        onLog={vi.fn()}
      />
    );

    expect(screen.getByTestId('backup-status-pill')).toHaveTextContent('Backup Required');

    // Upload valid aligned image before importing backup -> should block on backup-present-guard
    fireEvent.change(screen.getByTestId('target-partition-select'), {
      target: { value: 'app_carplay' }
    });
    const validPayload = makeAlignedZipPayload(64 * 1024);
    const expectedHash = await sha256Hex(validPayload);
    const validFile = new File([validPayload], 'mod_app_carplay.zip', {
      type: 'application/zip'
    });
    fireEvent.change(screen.getByTestId('payload-file-input'), {
      target: { files: [validFile] }
    });

    await waitFor(() => {
      expect(screen.getByTestId('check-row-backup-present-guard')).toHaveTextContent('FAIL');
    });

    // Now import prior .zip backup bundle
    fireEvent.change(screen.getByTestId('import-backup-input'), {
      target: { files: [zipFile] }
    });

    await waitFor(() => {
      expect(screen.getByTestId('backup-status-pill')).toHaveTextContent('Backup Verified');
    });

    await waitFor(() => {
      expect(screen.getByTestId('validation-overall-badge')).toHaveTextContent('PASSED');
    });

    const phrase = screen.getByTestId('expected-confirmation-phrase').textContent ?? '';
    expect(phrase).toBe('FLASH app_carplay ON sim-allwinner-carplay');

    // Flash button remains disabled until exact confirmation phrase is entered
    expect(screen.getByTestId('flash-usb-btn')).toBeDisabled();
    fireEvent.change(screen.getByTestId('confirmation-phrase-input'), {
      target: { value: phrase }
    });
    expect(screen.getByTestId('flash-usb-btn')).toBeEnabled();

    fireEvent.click(screen.getByTestId('flash-usb-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('deploy-success')).toBeInTheDocument();
    });

    expect(screen.getByTestId('deploy-readback-sha')).toHaveTextContent(expectedHash);
  });

  it('rejects cross-device backup bundle with Device Mismatch instead of showing Backup Verified', async () => {
    const px5Sim = new SimulatedTransport();
    await px5Sim.connect('sim-rockchip-px5');
    const px5Bundle = await captureDeviceBundle(px5Sim);
    const px5ZipBytes = exportBundleToZip({
      manifest: px5Bundle.manifest,
      profile: px5Bundle.profile,
      constraints: px5Bundle.constraints,
      artifacts: px5Bundle.artifacts
    });
    const px5ZipFile = new File([new Uint8Array(px5ZipBytes)], 'px5-backup.zip', {
      type: 'application/zip'
    });

    const awSim = new SimulatedTransport();
    const awDev = await awSim.connect('sim-allwinner-carplay');
    const awConstraints = await awSim.readHardwareConstraints();

    render(
      <DeployPanel
        transport={awSim}
        connectedDevice={awDev}
        constraints={awConstraints}
        capturedBundle={null}
        onLog={vi.fn()}
      />
    );

    fireEvent.change(screen.getByTestId('import-backup-input'), {
      target: { files: [px5ZipFile] }
    });

    await waitFor(() => {
      expect(screen.getByTestId('backup-device-mismatch')).toBeInTheDocument();
    });

    expect(screen.getByTestId('backup-status-pill')).toHaveTextContent('Device Mismatch');
    expect(screen.getByTestId('backup-device-mismatch')).toHaveTextContent('sim-rockchip-px5');
    expect(screen.getByTestId('backup-device-mismatch')).toHaveTextContent('sim-allwinner-carplay');
  });
});
