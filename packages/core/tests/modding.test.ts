import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  SimulatedTransport,
  TransportError,
  buildSafeModPayload,
  captureDeviceBundle,
  classifyTransportFailure,
  exportBundleToZip,
  inspectBundleZip,
  inspectCapturedArtifact,
  validateDeploymentPackage,
  type PartitionConstraint
} from '../src/index.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function makePartition(overrides: Partial<PartitionConstraint> = {}): PartitionConstraint {
  return {
    name: 'app_carplay',
    kind: 'software',
    offsetBytes: 0,
    maxBytes: 128 * 1024,
    eraseBlockBytes: 4096,
    pageSizeBytes: 2048,
    filesystem: 'zip',
    expectedMagicHex: '504b0304',
    protected: false,
    immutable: false,
    readable: true,
    writable: true,
    ...overrides
  };
}

describe('inspectCapturedArtifact', () => {
  it('inspects valid zip archives, UTF-8 JSON configs, and hardware safety classes', () => {
    const zipBytes = zipSync({
      'assets/logo.txt': enc.encode('CarPlay Theme'),
      'manifest.json': enc.encode('{"version":1}')
    });
    const zipPart = makePartition();
    const zipSummary = inspectCapturedArtifact(zipBytes, zipPart);

    expect(zipSummary.safetyClass).toBe('safe-to-mod');
    expect(zipSummary.magicDetected).toBe('zip');
    expect(zipSummary.zipEntries).toEqual(['assets/logo.txt', 'manifest.json']);
    expect(zipSummary.supportsInAppBuild).toBe(true);

    const cfgBytes = enc.encode(JSON.stringify({ theme: 'midnight', brightness: 80 }));
    const cfgPart = makePartition({
      name: 'config',
      kind: 'config',
      filesystem: 'fat32',
      expectedMagicHex: undefined,
      maxBytes: 16384
    });
    const cfgSummary = inspectCapturedArtifact(cfgBytes, cfgPart);
    expect(cfgSummary.safetyClass).toBe('safe-to-mod');
    expect(cfgSummary.magicDetected).toBe('json');
    expect(cfgSummary.textPreview).toContain('"theme": "midnight"'.replace(': ', ':') ? '"midnight"' : 'midnight');
    expect(cfgSummary.supportsInAppBuild).toBe(true);

    const kernelPart = makePartition({
      name: 'kernel',
      kind: 'kernel',
      filesystem: 'android-boot',
      expectedMagicHex: '414e44524f494421'
    });
    const kernelBytes = new Uint8Array(4096);
    kernelBytes.set(enc.encode('ANDROID!'), 0);
    const kernelSummary = inspectCapturedArtifact(kernelBytes, kernelPart);
    expect(kernelSummary.safetyClass).toBe('safe-to-mod');
    expect(kernelSummary.magicDetected).toBe('android-boot');
    expect(kernelSummary.supportsInAppBuild).toBe(false);

    const simKernelSummary = inspectCapturedArtifact(kernelBytes, kernelPart, {
      isSimulatedDevice: true
    });
    expect(simKernelSummary.supportsInAppBuild).toBe(true);

    const protectedSummary = inspectCapturedArtifact(
      new Uint8Array(1024),
      makePartition({ name: 'boot0', kind: 'bootloader', filesystem: 'raw', protected: true })
    );
    expect(protectedSummary.safetyClass).toBe('protected');
    expect(protectedSummary.supportsInAppBuild).toBe(false);

    const immutableSummary = inspectCapturedArtifact(
      new Uint8Array(1024),
      makePartition({
        name: 'brom',
        kind: 'bootloader',
        filesystem: 'raw',
        protected: true,
        immutable: true,
        writable: false
      })
    );
    expect(immutableSummary.safetyClass).toBe('immutable');
    expect(immutableSummary.supportsInAppBuild).toBe(false);

    const readOnlySummary = inspectCapturedArtifact(
      new Uint8Array(1024),
      makePartition({ name: 'oem_ro', writable: false })
    );
    expect(readOnlySummary.safetyClass).toBe('read-only');
    expect(readOnlySummary.supportsInAppBuild).toBe(false);

    const magicConfigPart = makePartition({
      name: 'config',
      kind: 'config',
      filesystem: 'fat32',
      expectedMagicHex: 'eb5890',
      maxBytes: 16384
    });
    const magicConfigSummary = inspectCapturedArtifact(new Uint8Array(4096), magicConfigPart);
    expect(magicConfigSummary.supportsInAppBuild).toBe(false);
    expect(
      inspectCapturedArtifact(new Uint8Array(4096), magicConfigPart, { isSimulatedDevice: true })
        .supportsInAppBuild
    ).toBe(true);
  });
});

describe('buildSafeModPayload', () => {
  it('repacks a real .zip with webmodder-mod.json and internal stored alignment with zero bytes after EOCD', async () => {
    const originalZip = zipSync({
      'res/icon.txt': enc.encode('original-icon'),
      'config.json': enc.encode('{"ui":"classic"}')
    });
    const partition = makePartition({ eraseBlockBytes: 4096, maxBytes: 128 * 1024 });

    const prepared = await buildSafeModPayload({
      partition,
      originalBytes: originalZip,
      deviceId: 'real-t113-unit',
      modName: 'Dark Splash Mod',
      customConfig: { accent: 'teal' }
    });

    expect(prepared.modType).toBe('zip-repack');
    expect(prepared.payload.byteLength % 4096).toBe(0);
    expect(prepared.alignedBytes).toBe(prepared.payload.byteLength);

    // Zero trailing bytes after ZIP EOCD (PK\x05\x06 at length - 22 with 0 comment length)
    const eocdOffset = prepared.payload.byteLength - 22;
    expect(prepared.payload[eocdOffset]).toBe(0x50);
    expect(prepared.payload[eocdOffset + 1]).toBe(0x4b);
    expect(prepared.payload[eocdOffset + 2]).toBe(0x05);
    expect(prepared.payload[eocdOffset + 3]).toBe(0x06);
    expect(prepared.payload[eocdOffset + 20]).toBe(0);
    expect(prepared.payload[eocdOffset + 21]).toBe(0);

    // Must unpack cleanly with fflate.unzipSync
    const unpacked = unzipSync(prepared.payload);
    expect(dec.decode(unpacked['res/icon.txt'])).toBe('original-icon');
    expect(dec.decode(unpacked['config.json'])).toBe('{"ui":"classic"}');
    const modJson = JSON.parse(dec.decode(unpacked['webmodder-mod.json'])) as Record<string, unknown>;
    expect(modJson['webmodder']).toBe(true);
    expect(modJson['modName']).toBe('Dark Splash Mod');

    // Must also pass full bundle export/inspect roundtrip
    const sim = new SimulatedTransport();
    await sim.connect('sim-allwinner-carplay');
    const bundle = await captureDeviceBundle(sim);
    const simPart = bundle.constraints.partitions.find((p) => p.name === 'app_carplay')!;
    const simMod = await buildSafeModPayload({
      partition: simPart,
      originalBytes: bundle.artifacts.get('app_carplay.zip'),
      isSimulatedDevice: true,
      deviceId: bundle.constraints.deviceId,
      modName: 'Practice ZIP Mod'
    });
    expect(simMod.payload.byteLength % simPart.eraseBlockBytes).toBe(0);
    const simUnpacked = unzipSync(simMod.payload);
    expect(simUnpacked['webmodder-mod.json']).toBeDefined();

    const validation = await validateDeploymentPackage(
      simMod,
      bundle.constraints,
      bundle.manifest
    );
    expect(validation.valid).toBe(true);

    const exportedZip = exportBundleToZip(bundle);
    const inspected = await inspectBundleZip(exportedZip);
    expect(inspected.manifest.deviceId).toBe('sim-allwinner-carplay');
  });

  it('builds erase-block aligned parseable UTF-8 JSON for config partitions', async () => {
    const configPart = makePartition({
      name: 'config',
      kind: 'config',
      filesystem: 'fat32',
      expectedMagicHex: undefined,
      maxBytes: 16384,
      eraseBlockBytes: 4096
    });

    const prepared = await buildSafeModPayload({
      partition: configPart,
      modName: 'Audio EQ Preset',
      customConfig: { bassBoost: true, eqMode: 'warm' }
    });

    expect(prepared.modType).toBe('config-update');
    expect(prepared.payload.byteLength % 4096).toBe(0);
    const parsed = JSON.parse(dec.decode(prepared.payload)) as {
      modName: string;
      settings: { bassBoost: boolean };
    };
    expect(parsed.modName).toBe('Audio EQ Preset');
    expect(parsed.settings.bassBoost).toBe(true);
  });

  it('rejects real-hardware kernel, rootfs, system, firmware, protected, and immutable partitions', async () => {
    const kernelPart = makePartition({
      name: 'kernel',
      kind: 'kernel',
      filesystem: 'android-boot',
      expectedMagicHex: '414e44524f494421'
    });
    await expect(
      buildSafeModPayload({ partition: kernelPart, isSimulatedDevice: false })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const rootfsPart = makePartition({
      name: 'rootfs',
      kind: 'rootfs',
      filesystem: 'squashfs',
      expectedMagicHex: '68737173'
    });
    await expect(
      buildSafeModPayload({ partition: rootfsPart })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const systemPart = makePartition({
      name: 'system',
      kind: 'rootfs',
      filesystem: 'ext4',
      expectedMagicHex: undefined
    });
    await expect(
      buildSafeModPayload({ partition: systemPart })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const firmwarePart = makePartition({
      name: 'firmware',
      kind: 'firmware',
      filesystem: 'raw',
      expectedMagicHex: undefined
    });
    await expect(
      buildSafeModPayload({ partition: firmwarePart })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const protectedPart = makePartition({
      name: 'boot0',
      kind: 'bootloader',
      filesystem: 'raw',
      protected: true
    });
    await expect(
      buildSafeModPayload({ partition: protectedPart, isSimulatedDevice: true })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const immutablePart = makePartition({
      name: 'brom',
      kind: 'bootloader',
      filesystem: 'raw',
      protected: true,
      immutable: true,
      writable: false
    });
    await expect(
      buildSafeModPayload({ partition: immutablePart, isSimulatedDevice: true })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const magicConfigPart = makePartition({
      name: 'config',
      kind: 'config',
      filesystem: 'fat32',
      expectedMagicHex: 'eb5890',
      maxBytes: 16384
    });
    try {
      await buildSafeModPayload({ partition: magicConfigPart, isSimulatedDevice: false });
      throw new Error('Expected magic config rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(TransportError);
      expect((err as TransportError).code).toBe('VALIDATION_FAILED');
      expect((err as Error).message).not.toMatch(/0x[0-9a-f]+/i);
    }
  });

  it('allows Practice Mode (isSimulatedDevice: true) on writable non-protected partitions while keeping magic', async () => {
    const simKernel = makePartition({
      name: 'kernel',
      kind: 'kernel',
      filesystem: 'android-boot',
      expectedMagicHex: '414e44524f494421',
      maxBytes: 64 * 1024
    });
    const prepared = await buildSafeModPayload({
      partition: simKernel,
      isSimulatedDevice: true,
      modName: 'Practice Kernel'
    });
    expect(prepared.modType).toBe('simulated-pattern');
    expect(prepared.payload.byteLength % 4096).toBe(0);
    expect(dec.decode(prepared.payload.subarray(0, 8))).toBe('ANDROID!');
  });
});

describe('classifyTransportFailure', () => {
  it('classifies all 14 FailureScenarioId cases accurately', () => {
    expect(
      classifyTransportFailure(
        new TransportError('PERMISSION_DENIED', 'WebUSB device selection cancelled or denied: No device selected.'),
        { osBrand: 'windows', stage: 'connect' }
      ).scenarioId
    ).toBe('permission-cancelled');

    expect(
      classifyTransportFailure(new DOMException('User cancelled', 'NotFoundError'), {
        osBrand: 'linux'
      }).scenarioId
    ).toBe('permission-cancelled');

    expect(
      classifyTransportFailure(
        new TransportError('PERMISSION_DENIED', 'Failed to open/claim WebUSB interface: Access denied.'),
        { osBrand: 'windows', stage: 'connect' }
      ).scenarioId
    ).toBe('windows-driver-locked');

    expect(
      classifyTransportFailure(new DOMException('Access denied.', 'SecurityError'), {
        osBrand: 'linux',
        stage: 'connect'
      }).scenarioId
    ).toBe('linux-udev-permission');

    expect(
      classifyTransportFailure(new DOMException('Unable to claim interface.', 'NetworkError'), {
        osBrand: 'macos',
        stage: 'connect'
      }).scenarioId
    ).toBe('macos-driver-locked');

    expect(
      classifyTransportFailure(
        new TransportError('PERMISSION_DENIED', 'Failed to open/claim WebUSB interface: claimInterface failed.'),
        { osBrand: 'chromeos', stage: 'connect' }
      ).scenarioId
    ).toBe('chromeos-usb-blocked');

    expect(
      classifyTransportFailure(
        new TransportError('PERMISSION_DENIED', 'Companion Bridge closed connection (4001: invalid pairing token).'),
        { transportKind: 'bridge', stage: 'bridge-auth' }
      ).scenarioId
    ).toBe('bridge-auth-invalid');

    expect(
      classifyTransportFailure(
        new TransportError('PERMISSION_DENIED', 'device unauthorized. Please check the confirmation dialog on your device.'),
        { transportKind: 'bridge', protocol: 'adb' }
      ).scenarioId
    ).toBe('adb-unauthorized');

    expect(
      classifyTransportFailure(
        new TransportError('UNSUPPORTED_PROTOCOL', 'Direct WebUSB does not support protocol "qualcomm-edl".'),
        { transportKind: 'webusb', supportLevel: 'advisory-only', protocol: 'qualcomm-edl' }
      ).scenarioId
    ).toBe('advisory-only-device');

    // Practice Mode (simulated) must never be blocked as advisory-only-device
    expect(
      classifyTransportFailure(new TransportError('TIMEOUT', 'Timed out'), {
        transportKind: 'simulated',
        supportLevel: 'advisory-only'
      }).scenarioId
    ).toBe('operation-timeout');

    expect(
      classifyTransportFailure(
        new TransportError('UNSUPPORTED_PROTOCOL', 'Bootloader rejected Fastboot fetch for "boot": readback disabled'),
        { transportKind: 'webusb', stage: 'read' }
      ).scenarioId
    ).toBe('readback-unsupported');

    expect(
      classifyTransportFailure(
        new TransportError('DISCONNECTED', 'USB connection lost mid-write while flashing "config".'),
        { transportKind: 'simulated', stage: 'write' }
      ).scenarioId
    ).toBe('disconnected-mid-write');

    expect(
      classifyTransportFailure(
        new TransportError('NOT_CONNECTED', 'No USB device is connected.'),
        { stage: 'write' }
      ).scenarioId
    ).toBe('disconnected-mid-write');

    expect(
      classifyTransportFailure(
        new TransportError('NOT_CONNECTED', 'No USB device is connected.'),
        { stage: 'verify' }
      ).scenarioId
    ).toBe('disconnected-mid-write');

    const notConnectedConnect = classifyTransportFailure(
      new TransportError('NOT_CONNECTED', 'No USB device is connected.'),
      { stage: 'connect' }
    );
    expect(notConnectedConnect.scenarioId).toBe('unknown-error');
    expect(notConnectedConnect.title).toBe('Device Not Connected');
    expect(notConnectedConnect.retryable).toBe(true);

    expect(
      classifyTransportFailure(
        new TransportError('VALIDATION_FAILED', 'Post-write readback SHA-256 mismatch for "config".'),
        { stage: 'verify' }
      ).scenarioId
    ).toBe('checksum-mismatch');

    expect(
      classifyTransportFailure(new TransportError('TIMEOUT', 'Bridge action timed out.')).scenarioId
    ).toBe('operation-timeout');

    expect(
      classifyTransportFailure(new TransportError('ABORTED', 'USB operation was aborted by caller.')).scenarioId
    ).toBe('operation-cancelled');

    expect(classifyTransportFailure(new Error('Unexpected generic failure')).scenarioId).toBe(
      'unknown-error'
    );
  });
});
