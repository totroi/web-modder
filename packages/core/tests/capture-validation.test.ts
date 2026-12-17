import { describe, expect, it } from 'vitest';
import {
  SimulatedTransport,
  captureDeviceBundle,
  deployWithSafetyGate,
  sha256Hex,
  validateDeploymentPackage
} from '../src/index.js';

function makeAlignedPayload(sizeBytes: number, magicHex?: string): Uint8Array {
  const buf = new Uint8Array(sizeBytes).fill(0x42);
  if (magicHex) {
    for (let i = 0; i + 1 < magicHex.length; i += 2) {
      buf[i / 2] = Number.parseInt(magicHex.slice(i, i + 2), 16);
    }
  }
  return buf;
}

describe('captureDeviceBundle & safety validation engine', () => {
  it('captures verified bundle with SHA-256 checksums and hardware constraints', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');

    const bundle = await captureDeviceBundle(transport);
    expect(bundle.manifest.schemaVersion).toBe('1.0.0');
    expect(bundle.profile.schemaVersion).toBe('1.0.0');
    expect(bundle.constraints.schemaVersion).toBe('1.0.0');
    expect(bundle.manifest.artifacts.length).toBe(7);

    for (const meta of bundle.manifest.artifacts) {
      const bytes = bundle.artifacts.get(meta.fileName);
      expect(bytes).toBeDefined();
      expect(meta.verifiedReadback).toBe(true);
      expect(await sha256Hex(bytes!)).toBe(meta.sha256);
    }
  });

  it('enforces all fail-closed safety invariants before any USB write', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');
    const bundle = await captureDeviceBundle(transport, {
      partitionNames: ['brom', 'boot0', 'rootfs', 'app_carplay', 'config']
    });

    // 1. Immutable partition (`brom`) is ALWAYS rejected even with override
    const bromPayload = makeAlignedPayload(4096);
    const bromReport = await validateDeploymentPackage(
      { partitionName: 'brom', fileName: 'brom.bin', payload: bromPayload },
      bundle.constraints,
      bundle.manifest,
      { allowProtectedPartitionWrite: true, requireVerifiedBackup: false }
    );
    expect(bromReport.canProceed).toBe(false);
    expect(bromReport.checks.find((c) => c.id === 'partition-writable')?.passed).toBe(false);

    // 2. Protected partition (`boot0`) rejected by default, allowed with warning when overridden
    const boot0Payload = makeAlignedPayload(8192);
    const boot0Blocked = await validateDeploymentPackage(
      { partitionName: 'boot0', fileName: 'boot0.bin', payload: boot0Payload },
      bundle.constraints,
      bundle.manifest
    );
    expect(boot0Blocked.canProceed).toBe(false);
    expect(boot0Blocked.checks.find((c) => c.id === 'protected-partition-guard')?.passed).toBe(false);

    const boot0Allowed = await validateDeploymentPackage(
      { partitionName: 'boot0', fileName: 'boot0.bin', payload: boot0Payload },
      bundle.constraints,
      bundle.manifest,
      { allowProtectedPartitionWrite: true }
    );
    expect(boot0Allowed.canProceed).toBe(true);
    expect(boot0Allowed.warnings.length).toBeGreaterThan(0);

    // 3. Oversized, empty, and maxBytes <= 0 payloads rejected
    const oversized = makeAlignedPayload(200 * 1024, '68737173');
    const oversizedReport = await validateDeploymentPackage(
      { partitionName: 'rootfs', fileName: 'rootfs.squashfs', payload: oversized },
      bundle.constraints,
      bundle.manifest
    );
    expect(oversizedReport.canProceed).toBe(false);
    expect(oversizedReport.checks.find((c) => c.id === 'size-within-limit')?.passed).toBe(false);

    const emptyReport = await validateDeploymentPackage(
      { partitionName: 'config', fileName: 'config.bin', payload: new Uint8Array(0) },
      bundle.constraints,
      bundle.manifest
    );
    expect(emptyReport.canProceed).toBe(false);

    // 4. Target metadata mismatch rejected
    const mismatchMetaReport = await validateDeploymentPackage(
      {
        partitionName: 'config',
        fileName: 'config.bin',
        payload: makeAlignedPayload(4096),
        targetDeviceMetadata: {
          vendorId: 0x2207,
          socFamily: 'Rockchip',
          architecture: 'aarch64'
        }
      },
      bundle.constraints,
      bundle.manifest
    );
    expect(mismatchMetaReport.canProceed).toBe(false);
    expect(mismatchMetaReport.checks.find((c) => c.id === 'target-identity-match')?.passed).toBe(false);

    // 5. Non-positive eraseBlockBytes / pageSizeBytes fails closed (no NaN modulo) + unaligned payload rejected
    const brokenConstraints = structuredClone(bundle.constraints);
    brokenConstraints.partitions.find((p) => p.name === 'config')!.eraseBlockBytes = 0;
    const zeroEraseReport = await validateDeploymentPackage(
      { partitionName: 'config', fileName: 'config.bin', payload: makeAlignedPayload(4096) },
      brokenConstraints,
      bundle.manifest
    );
    expect(zeroEraseReport.canProceed).toBe(false);
    expect(zeroEraseReport.checks.find((c) => c.id === 'alignment-check')?.passed).toBe(false);

    const unalignedReport = await validateDeploymentPackage(
      { partitionName: 'config', fileName: 'config.bin', payload: makeAlignedPayload(4097) },
      bundle.constraints,
      bundle.manifest
    );
    expect(unalignedReport.canProceed).toBe(false);
    expect(unalignedReport.checks.find((c) => c.id === 'alignment-check')?.passed).toBe(false);

    // 6. Missing verified backup rejected
    const noBackupReport = await validateDeploymentPackage(
      { partitionName: 'config', fileName: 'config.bin', payload: makeAlignedPayload(4096) },
      bundle.constraints,
      null
    );
    expect(noBackupReport.canProceed).toBe(false);
    expect(noBackupReport.checks.find((c) => c.id === 'backup-present-guard')?.passed).toBe(false);

    // 7. Checksum mismatch rejected
    const badShaReport = await validateDeploymentPackage(
      {
        partitionName: 'config',
        fileName: 'config.bin',
        payload: makeAlignedPayload(4096),
        expectedSha256: 'f'.repeat(64)
      },
      bundle.constraints,
      bundle.manifest
    );
    expect(badShaReport.canProceed).toBe(false);
    expect(badShaReport.checks.find((c) => c.id === 'checksum-integrity')?.passed).toBe(false);

    // 8. Magic header mismatch rejected
    const badMagicReport = await validateDeploymentPackage(
      {
        partitionName: 'rootfs',
        fileName: 'rootfs.squashfs',
        payload: makeAlignedPayload(8192, 'deadbeef')
      },
      bundle.constraints,
      bundle.manifest
    );
    expect(badMagicReport.canProceed).toBe(false);
    expect(badMagicReport.checks.find((c) => c.id === 'format-magic-check')?.passed).toBe(false);
  });

  it('blocks mismatched device / wrong confirmation phrase / readback mismatch and flashes valid payload', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');
    const bundle = await captureDeviceBundle(transport, {
      partitionNames: ['app_carplay', 'config']
    });

    const validPayload = makeAlignedPayload(16384, '504b0304');
    const validSha = await sha256Hex(validPayload);
    const pkg = {
      partitionName: 'app_carplay',
      fileName: 'app_carplay_mod.zip',
      payload: validPayload,
      expectedSha256: validSha
    };

    // Wrong confirmation phrase blocks write
    await expect(
      deployWithSafetyGate(transport, pkg, bundle.constraints, bundle.manifest, {}, 'WRONG PHRASE')
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    // Mismatched connected device blocks write
    await transport.connect('sim-sunplus-dongle');
    await expect(
      deployWithSafetyGate(
        transport,
        pkg,
        bundle.constraints,
        bundle.manifest,
        {},
        `FLASH app_carplay ON ${bundle.constraints.deviceId}`
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    // Reconnect matching device and succeed
    await transport.connect('sim-allwinner-carplay');
    const result = await deployWithSafetyGate(
      transport,
      pkg,
      bundle.constraints,
      bundle.manifest,
      {},
      `FLASH app_carplay ON ${bundle.constraints.deviceId}`
    );
    expect(result.bytesWritten).toBe(16384);
    expect(result.readbackSha256).toBe(validSha);

    // Readback checksum mismatch fails closed
    transport.setFaultOptions({ simulateChecksumMismatchOnVerify: true });
    await expect(
      deployWithSafetyGate(
        transport,
        pkg,
        bundle.constraints,
        bundle.manifest,
        {},
        `FLASH app_carplay ON ${bundle.constraints.deviceId}`
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});
