import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  createBuiltinSimulatedDevices,
  detectBrowserCapabilities,
  identifyChipset,
  SimulatedTransport,
  validateDeploymentPackage,
  type BrowserBrand,
  type CapabilityEnvironment,
  type DiscoveredDevice,
  type OsBrand
} from '@web-modder/core';
import {
  detectInitialEnvironmentFallback,
  resolveFallbackGuidance
} from '../src/guided/fallbackMatrix';
import {
  formatBrowserLabel,
  formatFriendlyDeviceCategory,
  formatFriendlyDeviceDescription,
  formatFriendlyDeviceSpecs,
  formatFriendlyDeviceTitle,
  formatFriendlyPartitionName,
  formatFriendlySafetyBadge,
  formatOsLabel,
  groupPartitionsBySafety,
  partitionDiscoveredDevices,
  translateValidationChecks
} from '../src/guided/plainLanguage';
import type { FallbackScenarioId } from '../src/guided/types';
import {
  parseGuidedQueryParams,
  useEnvironmentAutoDetect
} from '../src/guided/useEnvironmentAutoDetect';

const ALL_FALLBACK_SCENARIOS: FallbackScenarioId[] = [
  'insecure-context',
  'ios-unsupported',
  'unsupported-browser',
  'permission-cancelled',
  'windows-driver-locked',
  'linux-udev-permission',
  'macos-driver-locked',
  'chromeos-usb-blocked',
  'bridge-unreachable',
  'bridge-auth-invalid',
  'adb-unauthorized',
  'advisory-only-device',
  'no-readable-partitions',
  'readback-unsupported',
  'no-device-found',
  'disconnected-mid-write',
  'checksum-mismatch',
  'operation-timeout',
  'operation-cancelled',
  'unknown-error'
];

describe('fallbackMatrix', () => {
  it('resolves all 20 fallback scenarios with clear steps and actions across OS & browser combos', () => {
    const combos: Array<{ osBrand: OsBrand; browserBrand: BrowserBrand }> = [
      { osBrand: 'windows', browserBrand: 'chrome' },
      { osBrand: 'windows', browserBrand: 'edge' },
      { osBrand: 'macos', browserBrand: 'safari' },
      { osBrand: 'linux', browserBrand: 'firefox' },
      { osBrand: 'linux', browserBrand: 'brave' },
      { osBrand: 'chromeos', browserBrand: 'chrome' },
      { osBrand: 'android', browserBrand: 'chrome' },
      { osBrand: 'ios', browserBrand: 'webkit-ios' },
      { osBrand: 'unknown', browserBrand: 'opera' }
    ];

    for (const scenarioId of ALL_FALLBACK_SCENARIOS) {
      for (const combo of combos) {
        const card = resolveFallbackGuidance(scenarioId, {
          osBrand: combo.osBrand,
          browserBrand: combo.browserBrand,
          origin: 'https://webmodder.example',
          bridgeUrl: 'http://127.0.0.1:8765',
          deviceLabel: 'Car Media Screen',
          errorDetail: 'Sample detail'
        });

        expect(card.scenarioId).toBe(scenarioId);
        expect(card.title.trim().length).toBeGreaterThan(5);
        expect(card.summary.trim().length).toBeGreaterThan(10);
        expect(card.steps.length).toBeGreaterThanOrEqual(2);
        expect(card.actions.length).toBeGreaterThanOrEqual(1);
        expect(card.actions.some((a) => a.primary)).toBe(true);
      }
    }
  });

  it('tailors specific OS, browser, and origin details accurately', () => {
    const firefoxWindows = resolveFallbackGuidance('unsupported-browser', {
      osBrand: 'windows',
      browserBrand: 'firefox',
      origin: 'https://app.webmodder.dev'
    });
    expect(firefoxWindows.title).toContain('Mozilla Firefox on Windows');
    expect(firefoxWindows.commandSnippet).toBe('npm run bridge -- --allow-origin https://app.webmodder.dev');

    const braveCancelled = resolveFallbackGuidance('permission-cancelled', {
      osBrand: 'linux',
      browserBrand: 'brave'
    });
    expect(braveCancelled.secondaryTip).toMatch(/Brave Shields/i);

    const androidCancelled = resolveFallbackGuidance('permission-cancelled', {
      osBrand: 'android',
      browserBrand: 'chrome'
    });
    expect(androidCancelled.secondaryTip).toMatch(/USB OTG/i);
    expect(androidCancelled.summary).toMatch(/empty/i);
    expect(androidCancelled.summary).toMatch(/Flash-Drive/i);
    expect(androidCancelled.actions.some((a) => a.kind === 'switch-to-offline')).toBe(true);

    const winDriver = resolveFallbackGuidance('windows-driver-locked', {
      osBrand: 'windows',
      browserBrand: 'edge'
    });
    expect(winDriver.steps.join(' ')).toMatch(/Zadig/i);
    expect(winDriver.steps.join(' ')).toMatch(/Companion Helper/i);
    expect(winDriver.secondaryTip).toMatch(/mouse/i);

    const linuxUdev = resolveFallbackGuidance('linux-udev-permission', {
      osBrand: 'linux',
      browserBrand: 'chrome'
    });
    expect(linuxUdev.commandSnippet).toContain('udevadm control --reload-rules');

    const macDriver = resolveFallbackGuidance('macos-driver-locked', {
      osBrand: 'macos',
      browserBrand: 'chrome'
    });
    expect(macDriver.commandSnippet).toContain('brew install');

    const edlAdvisory = resolveFallbackGuidance('advisory-only-device', {
      osBrand: 'windows',
      browserBrand: 'chrome',
      deviceLabel: 'Qualcomm HS-USB QDLoader 9008',
      chipsetName: 'Qualcomm EDL'
    });
    expect(edlAdvisory.summary).toMatch(/emergency loader/i);

    const midDisconnect = resolveFallbackGuidance('disconnected-mid-write', {
      osBrand: 'windows',
      browserBrand: 'chrome'
    });
    expect(midDisconnect.severity).toBe('error');
    expect(midDisconnect.actions.some((a) => a.kind === 'restore-backup')).toBe(true);
  });

  it('detectInitialEnvironmentFallback selects insecure, ios, or unsupported-browser correctly', () => {
    const insecure = detectBrowserCapabilities({
      userAgent: 'Mozilla/5.0 Chrome/133.0.0.0',
      platform: 'Win32',
      isSecureContext: false,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(detectInitialEnvironmentFallback(insecure)).toBe('insecure-context');

    const ios = detectBrowserCapabilities({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(detectInitialEnvironmentFallback(ios)).toBe('ios-unsupported');

    const firefox = detectBrowserCapabilities({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(detectInitialEnvironmentFallback(firefox)).toBe('unsupported-browser');

    const desktopChrome = detectBrowserCapabilities({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });
    expect(detectInitialEnvironmentFallback(desktopChrome)).toBeNull();
  });
});

describe('plainLanguage translators', () => {
  it('formats browser, OS, device categories, titles, and partition names without raw hex jargon', () => {
    expect(formatBrowserLabel('brave')).toBe('Brave Browser');
    expect(formatBrowserLabel('webkit-ios')).toBe('iPhone / iPad Safari');
    expect(formatOsLabel('chromeos')).toBe('Chromebook (ChromeOS)');
    expect(formatFriendlyDeviceCategory('car-head-unit')).toBe('Car Media Screen');
    expect(formatFriendlyDeviceCategory('carplay-dongle')).toBe('CarPlay Adapter Dongle');

    expect(formatFriendlyPartitionName('app_carplay')).toBe('CarPlay App');
    expect(formatFriendlyPartitionName('config')).toBe('Saved Settings');
    expect(formatFriendlyPartitionName('carplay_ui')).toBe('Screen Interface');
    expect(formatFriendlyPartitionName('rootfs')).toBe('Device System');
    expect(formatFriendlyPartitionName('kernel')).toBe('Startup Kernel');
    expect(formatFriendlyPartitionName('boot0')).toBe('Startup Loader (Protected)');
    expect(formatFriendlyPartitionName('uboot')).toBe('Startup Loader (Protected)');
    expect(formatFriendlyPartitionName('spl')).toBe('Startup Loader (Protected)');
    expect(formatFriendlyPartitionName('brom')).toBe('Permanent Chip Memory (Locked)');

    expect(formatFriendlySafetyBadge('safe-to-mod').label).toBe('Safe to customize');
    expect(formatFriendlySafetyBadge('protected').label).toBe('Locked for safety');
    expect(formatFriendlySafetyBadge('immutable').label).toBe('Cannot be changed');
    expect(formatFriendlySafetyBadge('read-only').label).toBe('Backup only');
  });

  it('formats device specs and groups partitions without exposing ABI or VID:PID hex', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');
    const constraints = await transport.readHardwareConstraints();

    const specs = formatFriendlyDeviceSpecs(constraints);
    expect(specs.screenSize).toBe('1024 × 600');
    expect(specs.storageSpace).toContain('128');
    expect(specs.memorySize).toContain('256');
    expect(specs.safetyStatus).toMatch(/customizable/i);

    const combinedSpecText = Object.values(specs).join(' ');
    expect(combinedSpecText).not.toMatch(/0x[0-9a-f]{4}/i);
    expect(combinedSpecText).not.toContain('armeabi-v7a');

    const groups = groupPartitionsBySafety(constraints.partitions);
    expect(groups.map((g) => g.id)).toEqual(['customizable', 'protected']);
  });

  it('translates all 9 ValidationReport checks in both passing and failing states', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');
    const constraints = await transport.readHardwareConstraints();
    const { meta } = await transport.readArtifact('app_carplay');

    const manifest = {
      schemaVersion: '1.0.0' as const,
      captureId: 'cap-1',
      createdAt: new Date().toISOString(),
      deviceId: constraints.deviceId,
      transportKind: 'simulated' as const,
      hardwareConstraintsFile: 'hardware-constraints.json' as const,
      deviceProfileFile: 'device-profile.json' as const,
      artifacts: [meta],
      totalBytes: meta.sizeBytes
    };

    const validPayload = new Uint8Array(4096);
    validPayload.set([0x50, 0x4b, 0x03, 0x04], 0);
    const passingReport = await validateDeploymentPackage(
      {
        partitionName: 'app_carplay',
        fileName: 'app_carplay.zip',
        payload: validPayload
      },
      constraints,
      manifest
    );

    const passingChecks = translateValidationChecks(passingReport, constraints, 'app_carplay');
    expect(passingChecks).toHaveLength(9);
    expect(passingChecks.every((c) => c.passed)).toBe(true);
    expect(passingChecks.map((c) => c.id)).toEqual([
      'target-identity-match',
      'partition-exists',
      'partition-writable',
      'protected-partition-guard',
      'size-within-limit',
      'alignment-check',
      'checksum-integrity',
      'backup-present-guard',
      'format-magic-check'
    ]);

    // Now test failing conditions across all checks
    const badPayload = new Uint8Array(constraints.partitions.find((p) => p.name === 'boot0')!.maxBytes + 123);
    const failingReport = await validateDeploymentPackage(
      {
        partitionName: 'boot0',
        fileName: 'boot0.bin',
        payload: badPayload,
        expectedSha256: 'f'.repeat(64),
        targetDeviceMetadata: {
          vendorId: 0x9999,
          socFamily: 'OtherVendor'
        }
      },
      constraints,
      null,
      {
        allowProtectedPartitionWrite: false,
        requireVerifiedBackup: true
      }
    );

    const failingChecks = translateValidationChecks(failingReport, constraints, 'boot0');
    expect(failingChecks).toHaveLength(9);
    const byId = Object.fromEntries(failingChecks.map((c) => [c.id, c]));
    expect(byId['target-identity-match']?.passed).toBe(false);
    expect(byId['target-identity-match']?.fixAction).toBeTruthy();
    expect(byId['protected-partition-guard']?.passed).toBe(false);
    expect(byId['protected-partition-guard']?.fixAction).toBeTruthy();
    expect(byId['size-within-limit']?.passed).toBe(false);
    expect(byId['alignment-check']?.passed).toBe(false);
    expect(byId['checksum-integrity']?.passed).toBe(false);
    expect(byId['backup-present-guard']?.passed).toBe(false);

    // 0-byte empty payload should produce the empty-file explanation, not "too big"
    const emptyReport = await validateDeploymentPackage(
      {
        partitionName: 'app_carplay',
        fileName: 'empty.zip',
        payload: new Uint8Array(0)
      },
      constraints,
      manifest
    );
    const emptyChecks = translateValidationChecks(emptyReport, constraints, 'app_carplay');
    const emptySizeCheck = emptyChecks.find((c) => c.id === 'size-within-limit');
    expect(emptySizeCheck?.passed).toBe(false);
    expect(emptySizeCheck?.explanation).toBe(
      'This file is empty (0 bytes). Choose a non-empty update file to install.'
    );
    expect(emptySizeCheck?.explanation).not.toMatch(/too big/i);

    // Oversized payload ending in 0 (e.g., 204800 bytes) must still report "too big", not "empty"
    const oversizedReport = await validateDeploymentPackage(
      {
        partitionName: 'app_carplay',
        fileName: 'oversized.zip',
        payload: new Uint8Array(204800)
      },
      constraints,
      manifest
    );
    const oversizedChecks = translateValidationChecks(oversizedReport, constraints, 'app_carplay');
    const oversizedSizeCheck = oversizedChecks.find((c) => c.id === 'size-within-limit');
    expect(oversizedSizeCheck?.passed).toBe(false);
    expect(oversizedSizeCheck?.explanation).toMatch(/too big/i);
    expect(oversizedSizeCheck?.explanation).not.toMatch(/empty/i);
  });

  it('formats jargon-free friendly device descriptions across all built-in simulated devices and EDL 0x05C6:0x9008', async () => {
    const simTransport = new SimulatedTransport();
    const simDevices = await simTransport.listDevices();

    const edlDevice: DiscoveredDevice = {
      id: 'usb-05c6-9008',
      transportKind: 'webusb',
      usb: {
        vendorId: 0x05c6,
        productId: 0x9008,
        productName: 'Qualcomm HS-USB QDLoader 9008'
      },
      chipset: identifyChipset({ vendorId: 0x05c6, productId: 0x9008 }),
      connected: false
    };

    const fastbootDevice: DiscoveredDevice = {
      id: 'usb-1f3a-1007',
      transportKind: 'webusb',
      usb: {
        vendorId: 0x1f3a,
        productId: 0x1007,
        productName: 'Allwinner Fastboot Unit'
      },
      chipset: identifyChipset({ vendorId: 0x1f3a, productId: 0x1007 }),
      connected: false
    };

    const bannedJargon =
      /\b(CDC-ACM|WebSerial|MaskROM|Rockusb|rkdeveloptool|FEL|SRAM|EDL|Sahara|Firehose|advisory-only)\b|\.elf|\.mbn|0x[0-9a-f]+|`/i;

    const allDevices = [...simDevices, edlDevice, fastbootDevice];
    const buckets = partitionDiscoveredDevices(allDevices);

    for (const dev of allDevices) {
      const desc = formatFriendlyDeviceDescription(dev);
      expect(desc.trim().length).toBeGreaterThan(15);
      expect(desc).not.toMatch(bannedJargon);
      expect(buckets.summaries[dev.id]?.description).toBe(desc);
    }

    const sunplus = simDevices.find((d) => d.id === 'sim-sunplus-dongle')!;
    const rockchip = simDevices.find((d) => d.id === 'sim-rockchip-px5')!;
    expect(formatFriendlyDeviceDescription(sunplus)).toBe(
      'Virtual dongle for practicing device info checks (read-only settings).'
    );
    expect(formatFriendlyDeviceDescription(rockchip)).toBe(
      'Virtual practice device for safely testing backups, mods, and USB updates.'
    );
    expect(formatFriendlyDeviceDescription(edlDevice)).toBe(
      'Currently in a special recovery or file mode — follow the steps above to switch modes before backing up.'
    );
    expect(formatFriendlyDeviceDescription(fastbootDevice)).toBe(
      'Ready to read device info, save a safety backup, and install verified updates.'
    );
  });

  it('partitions host peripherals separately while keeping sim-rockchip-px5 as a primary Practice Mode device', async () => {
    const simTransport = new SimulatedTransport();
    const simDevices = await simTransport.listDevices();
    expect(simDevices.some((d) => d.id === 'sim-rockchip-px5')).toBe(true);

    const hostKeyboard: DiscoveredDevice = {
      id: 'bridge-usb-046d-c52b',
      transportKind: 'bridge',
      usb: {
        vendorId: 0x046d,
        productId: 0xc52b,
        manufacturerName: 'Logitech',
        productName: 'USB Receiver (VID 0x046d)'
      },
      chipset: identifyChipset({ vendorId: 0x046d, productId: 0xc52b }),
      connected: false
    };

    const realTarget: DiscoveredDevice = {
      id: 'bridge-fastboot-1',
      transportKind: 'bridge',
      usb: {
        vendorId: 0x1f3a,
        productId: 0x1007,
        productName: 'Allwinner Fastboot Unit'
      },
      chipset: identifyChipset({ vendorId: 0x1f3a, productId: 0x1007 }),
      connected: false
    };

    const buckets = partitionDiscoveredDevices([
      ...simDevices,
      hostKeyboard,
      realTarget
    ]);

    expect(buckets.targetDevices.map((d) => d.id)).toContain('sim-rockchip-px5');
    expect(buckets.targetDevices.map((d) => d.id)).toContain('sim-allwinner-carplay');
    expect(buckets.targetDevices.map((d) => d.id)).toContain('sim-sunplus-dongle');
    expect(buckets.targetDevices.map((d) => d.id)).toContain('bridge-fastboot-1');
    expect(buckets.otherUsbItems.map((d) => d.id)).toEqual(['bridge-usb-046d-c52b']);

    // Verify friendly title stripped raw hex VID
    expect(formatFriendlyDeviceTitle(hostKeyboard)).not.toMatch(/0x046d/i);
    expect(buckets.summaries['sim-rockchip-px5']?.isPracticeDevice).toBe(true);
    expect(buckets.summaries['bridge-usb-046d-c52b']?.isHostPeripheral).toBe(true);
  });

  it('includes built-in simulated device count sanity', () => {
    expect(createBuiltinSimulatedDevices()).toHaveLength(3);
  });
});

describe('useEnvironmentAutoDetect & parseGuidedQueryParams', () => {
  it('parses guided query params accurately', () => {
    expect(
      parseGuidedQueryParams('?demo=1&view=advanced&bridgeUrl=http://127.0.0.1:18765&autoProbeBridge=1&simInsecure=1')
    ).toEqual({
      demo: true,
      view: 'advanced',
      bridgeUrl: 'http://127.0.0.1:18765',
      autoProbeBridge: true,
      simInsecure: true
    });

    expect(parseGuidedQueryParams('')).toEqual({
      demo: false,
      view: null,
      bridgeUrl: null,
      autoProbeBridge: false,
      simInsecure: false
    });
  });

  it('applies ?simInsecure=1 strictly as a tightening-only override', () => {
    const secureChrome: CapabilityEnvironment = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    };

    const { result: tightened } = renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: secureChrome,
        querySearch: '?simInsecure=1'
      })
    );
    expect(tightened.current.capabilities.isSecureContext).toBe(false);
    expect(tightened.current.probeState.initialFallbackScenario).toBe('insecure-context');
    expect(tightened.current.probeState.recommendedAction).toBe('fix-https');

    // Never weakens real insecure context to true when simInsecure is absent
    const insecureChrome: CapabilityEnvironment = {
      ...secureChrome,
      isSecureContext: false
    };
    const { result: staysInsecure } = renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: insecureChrome,
        querySearch: ''
      })
    );
    expect(staysInsecure.current.capabilities.isSecureContext).toBe(false);
    expect(staysInsecure.current.probeState.initialFallbackScenario).toBe('insecure-context');
  });

  it('does NOT fire mount-time fetch on Desktop Firefox without ?bridgeUrl= or ?autoProbeBridge=1', async () => {
    const fetchMock = vi.fn();
    const firefoxEnv: CapabilityEnvironment = {
      userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0',
      platform: 'Linux x86_64',
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    };

    const { result } = renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: firefoxEnv,
        querySearch: '',
        fetchImpl: fetchMock as unknown as typeof fetch
      })
    );

    // Allow effects to settle
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.bridgeStatus).toBe('unchecked');
    expect(result.current.probeState.bridgeReachable).toBeNull();
    expect(result.current.probeState.initialFallbackScenario).toBe('unsupported-browser');
  });

  it('probes bridge health on mount when ?bridgeUrl= or ?autoProbeBridge=1 is set on non-mobile, and skips on mobile', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          version: '1.0.0',
          mode: 'simulated',
          os: 'linux',
          pairingRequired: true,
          adapters: ['simulated']
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const firefoxEnv: CapabilityEnvironment = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    };

    const { result } = renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: firefoxEnv,
        querySearch: '?bridgeUrl=http://127.0.0.1:18765',
        fetchImpl: fetchMock as unknown as typeof fetch
      })
    );

    await waitFor(() => {
      expect(result.current.bridgeStatus).toBe('reachable');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://127.0.0.1:18765/health');
    expect(result.current.probeState.bridgeReachable).toBe(true);
    expect(result.current.probeState.bridgeVersion).toBe('1.0.0');

    // Mobile browsers must skip mount-time localhost bridge probe even with ?autoProbeBridge=1
    fetchMock.mockClear();
    const androidEnv: CapabilityEnvironment = {
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: false,
      hasWebHid: false
    };

    renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: androidEnv,
        querySearch: '?autoProbeBridge=1',
        fetchImpl: fetchMock as unknown as typeof fetch
      })
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks navigator.usb.getDevices() when WebUSB is supported and not ?demo=1, and supports explicit probeBridgeNow()', async () => {
    const getDevicesMock = vi.fn().mockResolvedValue([{}, {}]);
    const fetchMock = vi.fn().mockRejectedValue(new Error('Connection refused'));

    const chromeEnv: CapabilityEnvironment = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    };

    const { result } = renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: chromeEnv,
        querySearch: '',
        usbNavigator: { getDevices: getDevicesMock },
        fetchImpl: fetchMock as unknown as typeof fetch
      })
    );

    await waitFor(() => {
      expect(result.current.probeState.pairedDeviceCount).toBe(2);
    });
    expect(getDevicesMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // Explicit user-triggered bridge check
    await act(async () => {
      const health = await result.current.probeBridgeNow('http://127.0.0.1:8765');
      expect(health).toBeNull();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.bridgeStatus).toBe('unreachable');
    expect(result.current.probeState.bridgeReachable).toBe(false);

    // ?demo=1 skips getDevices()
    getDevicesMock.mockClear();
    const { result: demoRes } = renderHook(() =>
      useEnvironmentAutoDetect({
        capabilityEnvironment: chromeEnv,
        querySearch: '?demo=1',
        usbNavigator: { getDevices: getDevicesMock },
        fetchImpl: fetchMock as unknown as typeof fetch
      })
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(getDevicesMock).not.toHaveBeenCalled();
    expect(demoRes.current.probeState.pairedDeviceCount).toBe(0);
  });
});
