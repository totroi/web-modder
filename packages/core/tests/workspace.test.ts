import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  OfflineFirmwareTransport,
  SCHEMA_VERSION,
  buildStarterPromptForAi,
  buildUsbPendrivePackage,
  captureDeviceBundle,
  createSimpleZipBuffer,
  exportAiWorkspaceToZip,
  inspectBundleZip,
  repackAiWorkspaceZip,
  sha256Hex,
  unpackArtifactToEditableFiles,
  type PartitionConstraint
} from '../src/index.js';

function makeMinimalPng(extraText = 'LOGO'): Uint8Array {
  // Valid PNG signature + IHDR + tEXt + IEND
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdr = [
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
    0x90, 0x77, 0x53, 0xde
  ];
  const textBytes = Array.from(new TextEncoder().encode(extraText));
  const len = textBytes.length;
  const textChunk = [
    (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff,
    0x74, 0x45, 0x58, 0x74, // tEXt
    ...textBytes,
    0x00, 0x00, 0x00, 0x00
  ];
  const iend = [
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82
  ];
  return new Uint8Array([...sig, ...ihdr, ...textChunk, ...iend]);
}

function makeFakeSunplusFirmwareWithEmbeddedAssets(): Uint8Array {
  const buf = new Uint8Array(16 * 1024);
  buf.fill(0x00);
  // Header token
  buf.set(new TextEncoder().encode('ISPBOOOT_SPHE8368_1024x600'), 0);
  // Embedded PNG at 0x200 with 64 bytes of trailing 0x00 padding
  const png = makeMinimalPng('CAR');
  buf.set(png, 0x200);
  // Embedded JSON config at 0x800 followed by 0x00 padding
  const cfg = new TextEncoder().encode('{"theme":"stock","bright":70,"screen":"1024x600"}');
  buf.set(cfg, 0x800);
  // Sentinel byte after 0x800 + 256 so maxSlotBytes stops cleanly
  buf[0x800 + 256] = 0x55;
  return buf;
}

describe('AI Workspace Unpack, Export, Diff & Repack Engine', () => {
  it('unpacks ZIP, JSON config, and binary firmware with embedded PNG + JSON slots', async () => {
    const zipPart: PartitionConstraint = {
      name: 'app_carplay',
      kind: 'software',
      offsetBytes: 0,
      maxBytes: 64 * 1024,
      eraseBlockBytes: 4096,
      pageSizeBytes: 2048,
      filesystem: 'zip',
      expectedMagicHex: '504b0304',
      protected: false,
      immutable: false,
      readable: true,
      writable: true
    };
    const zipBytes = createSimpleZipBuffer({ 'ui/layout.json': '{"title":"Car"}' });
    const zipUnpacked = await unpackArtifactToEditableFiles(zipPart, 'app_carplay.zip', zipBytes);
    expect(zipUnpacked.recipe.strategy).toBe('zip-repack');
    expect(zipUnpacked.editableFiles['editable/app_carplay/ui/layout.json']).toBeDefined();

    const cfgPart: PartitionConstraint = {
      name: 'config',
      kind: 'config',
      offsetBytes: 0,
      maxBytes: 8192,
      eraseBlockBytes: 4096,
      pageSizeBytes: 2048,
      filesystem: 'raw',
      protected: false,
      immutable: false,
      readable: true,
      writable: true
    };
    const cfgBytes = new Uint8Array(4096);
    cfgBytes.fill(0x20);
    const jsonBytes = new TextEncoder().encode('{"volume":12}');
    cfgBytes.set(jsonBytes, 0);
    const cfgUnpacked = await unpackArtifactToEditableFiles(cfgPart, 'config.bin', cfgBytes);
    expect(cfgUnpacked.recipe.strategy).toBe('config-pad');
    expect(cfgUnpacked.editableFiles['editable/config/config.json']).toBeDefined();

    const fwPart: PartitionConstraint = {
      name: 'firmware_image',
      kind: 'firmware',
      offsetBytes: 0,
      maxBytes: 16 * 1024,
      eraseBlockBytes: 4096,
      pageSizeBytes: 2048,
      filesystem: 'ispbooot',
      protected: false,
      immutable: false,
      readable: true,
      writable: true
    };
    const rawFw = makeFakeSunplusFirmwareWithEmbeddedAssets();
    const fwUnpacked = await unpackArtifactToEditableFiles(fwPart, 'ISPBOOOT.BIN', rawFw);
    expect(fwUnpacked.recipe.strategy).toBe('offset-patch');
    expect(fwUnpacked.recipe.slots?.length).toBe(2);
    expect(fwUnpacked.recipe.slots?.[0]?.kind).toBe('png');
    expect(fwUnpacked.recipe.slots?.[0]?.offsetBytes).toBe(0x200);
    expect(fwUnpacked.recipe.slots?.[1]?.kind).toBe('json');
    expect(fwUnpacked.recipe.slots?.[1]?.offsetBytes).toBe(0x800);
    expect(fwUnpacked.recipe.slots?.[1]?.maxSlotBytes).toBe(256);
  });

  it('exports AI workspace compatible with inspectBundleZip and repacks valid edits with diffs', async () => {
    const transport = new OfflineFirmwareTransport();
    const rawFw = makeFakeSunplusFirmwareWithEmbeddedAssets();
    const dev = await transport.loadFirmwareFile('ISPBOOOT.BIN', rawFw);
    await transport.connect(dev.id);

    const bundle = await captureDeviceBundle(transport);
    expect(bundle.constraints.identity.socFamily).toBe('Sunplus');
    expect(bundle.constraints.display?.widthPx).toBe(1024);
    expect(bundle.constraints.display?.heightPx).toBe(600);
    expect(bundle.constraints.usbUpdateFileName).toBe('ISPBOOOT.BIN');

    const aiZip = await exportAiWorkspaceToZip({
      manifest: bundle.manifest,
      profile: bundle.profile,
      constraints: bundle.constraints,
      artifacts: bundle.artifacts
    });

    // Backward compatible with inspectBundleZip
    const inspected = await inspectBundleZip(aiZip);
    expect(inspected.manifest.deviceId).toBe(bundle.constraints.deviceId);

    const entries = unzipSync(aiZip);
    expect(entries['AI_BRIEF.md']).toBeDefined();
    expect(entries['AGENTS.md']).toBeDefined();
    expect(entries['repack-manifest.json']).toBeDefined();

    const brief = new TextDecoder().decode(entries['AI_BRIEF.md']);
    expect(brief).toContain('1024 × 600');
    expect(brief).toContain('ISPBOOOT.BIN');

    const prompt = buildStarterPromptForAi(bundle.constraints, bundle.profile, []);
    expect(prompt).toContain('1024x600');

    // Modify the embedded JSON slot within maxSlotBytes
    const jsonKey = Object.keys(entries).find((k) => k.endsWith('.json') && k.startsWith('editable/firmware_image/assets/'));
    expect(jsonKey).toBeDefined();
    entries[jsonKey!] = new TextEncoder().encode('{"theme":"zafira-modern","bright":95}');

    const modifiedZip = zipSync(entries, { level: 6 });
    const repacked = await repackAiWorkspaceZip(modifiedZip, bundle.constraints, bundle);

    expect(repacked.blockingErrors).toEqual([]);
    expect(repacked.changedPartitions).toEqual(['firmware_image']);
    expect(repacked.diffs).toHaveLength(1);
    expect(repacked.diffs[0]?.status).toBe('modified');
    expect(repacked.preparedMods).toHaveLength(1);
    expect(repacked.validationReports['firmware_image']?.canProceed).toBe(true);

    // Verify spliced bytes appear at exact 0x800 offset in repacked firmware!
    const patchedPayload = repacked.preparedMods[0]!.payload;
    expect(patchedPayload.byteLength).toBe(rawFw.byteLength);
    const sliceText = new TextDecoder().decode(patchedPayload.subarray(0x800, 0x800 + 37));
    expect(sliceText).toBe('{"theme":"zafira-modern","bright":95}');
  });

  it('fails closed when AI mod exceeds embedded slot ceiling or mismatches target device', async () => {
    const transport = new OfflineFirmwareTransport();
    const rawFw = makeFakeSunplusFirmwareWithEmbeddedAssets();
    const dev = await transport.loadFirmwareFile('ISPBOOOT.BIN', rawFw);
    await transport.connect(dev.id);
    const bundle = await captureDeviceBundle(transport);

    const aiZip = await exportAiWorkspaceToZip({
      manifest: bundle.manifest,
      profile: bundle.profile,
      constraints: bundle.constraints,
      artifacts: bundle.artifacts
    });

    const entries = unzipSync(aiZip);
    const jsonKey = Object.keys(entries).find((k) => k.endsWith('.json') && k.startsWith('editable/firmware_image/assets/'))!;
    // Exceed 256-byte maxSlotBytes
    entries[jsonKey] = new TextEncoder().encode(`{"oversized":"${'x'.repeat(400)}"}`);

    const oversizedRes = await repackAiWorkspaceZip(zipSync(entries, { level: 6 }), bundle.constraints, bundle);
    expect(oversizedRes.blockingErrors.length).toBeGreaterThan(0);
    expect(oversizedRes.blockingErrors[0]).toMatch(/exceeds its hardware slot ceiling/i);

    // Cross-device rejection
    const otherConstraints = {
      ...bundle.constraints,
      deviceId: 'other-device-999'
    };
    await expect(
      repackAiWorkspaceZip(zipSync(entries, { level: 6 }), otherConstraints, bundle)
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('supports OfflineFirmwareTransport for Android APK & WebModder ZIP bundles and stages writes', async () => {
    const transport = new OfflineFirmwareTransport();
    const fakeApk = createSimpleZipBuffer({
      'AndroidManifest.xml': '<manifest package="com.car.launcher"/>',
      'res/layout/home.xml': '<LinearLayout/>'
    });
    const apkDev = await transport.loadFirmwareFile('CarLauncher.apk', fakeApk);
    await transport.connect(apkDev.id);

    const constraints = await transport.readHardwareConstraints();
    expect(constraints.schemaVersion).toBe(SCHEMA_VERSION);
    expect(constraints.partitions[0]?.name).toBe('app_package');
    expect(constraints.partitions[0]?.filesystem).toBe('apk');

    const bundle = await captureDeviceBundle(transport);
    const updatedApk = createSimpleZipBuffer({
      'AndroidManifest.xml': '<manifest package="com.car.launcher"/>',
      'res/layout/home.xml': '<LinearLayout background="#0f172a"/>'
    });
    const writeRes = await transport.writeArtifact('app_package', updatedApk);
    expect(writeRes.bytesWritten).toBe(updatedApk.byteLength);
    expect(writeRes.readbackSha256).toBe(await sha256Hex(updatedApk));
    expect(await transport.verifyPartition('app_package', writeRes.readbackSha256!)).toBe(true);
    expect(bundle.manifest.artifacts[0]?.partitionName).toBe('app_package');
  });

  it('parses real Melis Config.ini metadata and performs lossless unpadded AI workspace round-trip', async () => {
    const originalIni = [
      '[CONFIG]',
      'factoryPaswword=113266',
      'logoPassword=0000',
      'appUpdateFile=XFHF133.img',
      'mcuUpdateFile=XFH5301B.bin',
      'uiType=2',
      'uiID=1',
      'uiBpp=24',
      'lvdsBits=8',
      '[BT]',
      'btLocalName=CAR BT',
      '[LINK]',
      'carplayCarName=XFH',
      'bLinkAutoPlay=0',
      ''
    ].join('\r\n');
    const rawIniBytes = new TextEncoder().encode(originalIni);

    const transport = new OfflineFirmwareTransport();
    const dev = await transport.loadFirmwareFile('Config.ini', rawIniBytes);
    await transport.connect(dev.id);
    const bundle = await captureDeviceBundle(transport);

    expect(bundle.constraints.identity.socFamily).toBe('Allwinner');
    expect(bundle.constraints.identity.architecture).toBe('riscv64');
    expect(bundle.constraints.usbUpdateFileName).toBe('Config.ini');
    const notesText = bundle.constraints.notes.join('\n');
    expect(notesText).toContain('XFHF133.img');
    expect(notesText).toContain('XFH5301B.bin');

    const aiZip = await exportAiWorkspaceToZip({
      manifest: bundle.manifest,
      profile: bundle.profile,
      constraints: bundle.constraints,
      artifacts: bundle.artifacts
    });
    const entries = unzipSync(aiZip);
    const iniEntryKey = 'editable/device_config/Config.ini';
    expect(entries[iniEntryKey]).toBeDefined();
    expect(new TextDecoder().decode(entries['AI_BRIEF.md'])).toContain('XFHF133.img');

    const modifiedIni = originalIni.replace('carplayCarName=XFH', 'carplayCarName=Zafira');
    const modifiedExpectedBytes = new TextEncoder().encode(modifiedIni);
    entries[iniEntryKey] = modifiedExpectedBytes;

    const repacked = await repackAiWorkspaceZip(
      zipSync(entries, { level: 6 }),
      bundle.constraints,
      bundle
    );
    expect(repacked.blockingErrors).toEqual([]);
    expect(repacked.changedPartitions).toEqual(['device_config']);
    expect(repacked.validationReports['device_config']?.canProceed).toBe(true);
    expect(repacked.preparedMods).toHaveLength(1);
    expect(repacked.preparedMods[0]?.payload).toEqual(modifiedExpectedBytes);

    const exportedBrief = new TextDecoder().decode(
      unzipSync(aiZip)['AI_BRIEF.md']
    );
    expect(exportedBrief).toContain('Data source:');
    expect(exportedBrief).toContain('Editable Config.ini Keys');
    expect(exportedBrief).toContain('carplayCarName');
    expect(exportedBrief).toContain('XFHF133.img');

    const prompt = buildStarterPromptForAi(
      bundle.constraints,
      bundle.profile,
      [],
      'rename the CarPlay label'
    );
    expect(prompt).toContain('rename the CarPlay label');

    const pendrive = buildUsbPendrivePackage({
      fileName: 'Config.ini',
      payload: modifiedExpectedBytes,
      constraints: bundle.constraints,
      sha256: await sha256Hex(modifiedExpectedBytes),
      kind: 'config'
    });
    const stickEntries = unzipSync(pendrive);
    expect(new TextDecoder().decode(stickEntries['Config.ini'])).toBe(modifiedIni);
    expect(new TextDecoder().decode(stickEntries['HOW_TO_INSTALL_IN_CAR.txt'])).toContain(
      '113266'
    );
    const installManifest = JSON.parse(
      new TextDecoder().decode(stickEntries['INSTALL_MANIFEST.json'])
    ) as { fileName: string; kind: string; dataSource: { source: string } };
    expect(installManifest.fileName).toBe('Config.ini');
    expect(installManifest.kind).toBe('config');
    expect(installManifest.dataSource.source).toBe('user-export');
  });
});
