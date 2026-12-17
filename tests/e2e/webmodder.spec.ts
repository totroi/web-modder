import { readFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { unzipSync, zipSync } from 'fflate';
import { exportBundleToZip, inspectBundleZip, sha256Hex, SimulatedTransport } from '@web-modder/core';

const BRIDGE_URL = 'http://127.0.0.1:18765';
const BRIDGE_TOKEN = 'e2e-test-token-12345';

interface ErrorTracker {
  pageErrors: string[];
  consoleErrors: string[];
  failedResponses: string[];
  assertClean: () => void;
}

function attachErrorTracker(page: Page): ErrorTracker {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedResponses: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.stack ?? err.message);
  });

  page.on('response', (res) => {
    if (res.status() >= 400) {
      failedResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const locUrl = msg.location().url ?? '';
      consoleErrors.push(`${msg.text()} (${locUrl || 'no-location'})`);
    }
  });

  return {
    pageErrors,
    consoleErrors,
    failedResponses,
    assertClean() {
      expect(pageErrors, `Unexpected pageerror(s): ${pageErrors.join('\n')}`).toEqual([]);
      expect(failedResponses, `Unexpected HTTP >=400 response(s): ${failedResponses.join('\n')}`).toEqual([]);
      expect(consoleErrors, `Unexpected console.error(s): ${consoleErrors.join('\n')}`).toEqual([]);
    }
  };
}

async function openTrackedPage(
  context: BrowserContext,
  url = '/'
): Promise<{ page: Page; tracker: ErrorTracker }> {
  const page = await context.newPage();
  const tracker = attachErrorTracker(page);
  await page.goto(url);
  return { page, tracker };
}

async function openTrackedAdvancedPage(
  context: BrowserContext
): Promise<{ page: Page; tracker: ErrorTracker }> {
  const { page, tracker } = await openTrackedPage(context, '/?view=advanced');
  await expect(page.getByTestId('capability-banner')).toBeVisible();
  return { page, tracker };
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  expect(dims.scrollWidth).toBeLessThanOrEqual(dims.innerWidth);
}

test.describe('WebModder Advanced View Regression Suite', () => {
  test('capability detection accurately distinguishes Chromium vs restricted iOS Safari & Firefox', async ({
    browser
  }) => {
    // 1. Standard Chromium context
    const desktopCtx = await browser.newContext();
    try {
      const { page, tracker } = await openTrackedAdvancedPage(desktopCtx);
      await expect(page.getByTestId('pill-os-browser')).toContainText('Chromium');
      await expect(page.getByTestId('pill-secure-context')).toHaveText('Secure Context');
      await expect(page.getByTestId('capability-banner')).toBeVisible();
      tracker.assertClean();
    } finally {
      await desktopCtx.close();
    }

    // 2. Restricted iOS Safari emulation (no WebUSB / WebSerial / WebHID)
    const iosCtx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    });
    await iosCtx.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
      for (const prop of ['usb', 'serial', 'hid'] as const) {
        try {
          Object.defineProperty(navigator, prop, { get: () => undefined, configurable: true });
        } catch {
          // Ignore non-configurable properties
        }
      }
    });
    try {
      const { page, tracker } = await openTrackedAdvancedPage(iosCtx);
      await expect(page.getByTestId('pill-os-browser')).toContainText('iOS / iPadOS · iOS WebKit');
      await expect(page.getByTestId('pill-webusb')).toHaveText('WebUSB: Unavailable');
      await expect(page.getByTestId('guidance-ios-webkit-restriction')).toBeVisible();
      await expect(page.getByTestId('switch-to-bridge-btn')).toBeVisible();
      await expect(page.getByTestId('switch-to-sim-btn')).toBeVisible();
      tracker.assertClean();
    } finally {
      await iosCtx.close();
    }

    // 3. Restricted Desktop Firefox emulation (no WebUSB / WebSerial)
    const firefoxCtx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0'
    });
    await firefoxCtx.addInitScript(() => {
      for (const prop of ['usb', 'serial', 'hid'] as const) {
        try {
          Object.defineProperty(navigator, prop, { get: () => undefined, configurable: true });
        } catch {
          // Ignore non-configurable properties
        }
      }
    });
    try {
      const { page, tracker } = await openTrackedAdvancedPage(firefoxCtx);
      await expect(page.getByTestId('pill-os-browser')).toContainText('Firefox');
      await expect(page.getByTestId('pill-webusb')).toHaveText('WebUSB: Unavailable');
      await expect(page.getByTestId('guidance-unsupported-browser-engine')).toBeVisible();
      await expect(page.getByTestId('switch-to-bridge-btn')).toBeVisible();
      tracker.assertClean();
    } finally {
      await firefoxCtx.close();
    }
  });

  test('direct simulator full flow: connect, constraints, capture, zip inspection, and pre-flash safety gate', async ({
    page
  }) => {
    const tracker = attachErrorTracker(page);
    await page.goto('/?view=advanced');

    // Switch to Simulated Device Lab and connect Allwinner CarPlay device
    await page.getByTestId('mode-simulated').click();
    await expect(page.getByTestId('device-card-sim-allwinner-carplay')).toBeVisible();
    await expect(page.getByTestId('soc-badge-sim-allwinner-carplay')).toContainText('Allwinner');
    await page.getByTestId('connect-btn-sim-allwinner-carplay').click();
    await expect(page.getByTestId('header-connected-pill')).toContainText('F133/T113 CarPlay Media Unit');

    // Stage 2: Read hardware constraints & capture selected partitions
    await page.getByTestId('proceed-to-capture-btn').click();
    await expect(page.getByTestId('hardware-constraints-summary')).toBeVisible();
    await expect(page.getByTestId('hardware-constraints-summary')).toContainText('Allwinner');
    await expect(page.getByTestId('hardware-constraints-summary')).toContainText('t113-carplay-evb');
    await expect(page.getByTestId('hardware-constraints-summary')).toContainText('spi-nand');
    await expect(page.getByTestId('badge-immutable-brom')).toHaveText('immutable');
    await expect(page.getByTestId('badge-protected-boot0')).toHaveText('protected');

    // Select app_carplay and config partitions
    await page.getByTestId('clear-partitions-btn').click();
    await page.getByTestId('partition-checkbox-app_carplay').check();
    await page.getByTestId('partition-checkbox-config').check();
    await page.getByTestId('capture-selected-btn').click();

    await expect(page.getByTestId('capture-manifest-summary')).toBeVisible();
    await expect(page.getByTestId('manifest-artifact-app_carplay')).toContainText('SHA-256 Verified');
    await expect(page.getByTestId('manifest-artifact-config')).toContainText('SHA-256 Verified');
    await expect(page.getByTestId('header-bundle-pill')).toContainText('Backup: 2 partition(s)');

    // Stage 3: Download portable .zip bundle and inspect with inspectBundleZip
    await page.getByTestId('proceed-to-export-btn').click();
    await expect(page.getByTestId('export-panel')).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('download-zip-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.zip$/);

    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const zipBytes = new Uint8Array(await readFile(downloadedPath!));
    const inspected = await inspectBundleZip(zipBytes);

    expect(inspected.constraints.deviceId).toBe('sim-allwinner-carplay');
    expect(inspected.profile.deviceId).toBe('sim-allwinner-carplay');
    expect(inspected.readmeText).toContain('WebModder Device Capture & Hardware Constraints Bundle');
    expect(inspected.manifest.artifacts.map((a) => a.partitionName)).toEqual([
      'app_carplay',
      'config'
    ]);
    expect(inspected.artifacts.has('app_carplay.zip')).toBe(true);
    expect(inspected.artifacts.has('config.bin')).toBe(true);
    for (const meta of inspected.manifest.artifacts) {
      const buf = inspected.artifacts.get(meta.fileName);
      expect(buf).toBeDefined();
      expect(await sha256Hex(buf!)).toBe(meta.sha256);
    }

    // Stage 4: Pre-flash safety validation negative & positive cases
    await page.getByTestId('proceed-to-deploy-btn').click();
    await expect(page.getByTestId('deploy-panel')).toBeVisible();
    await expect(page.getByTestId('backup-status-pill')).toHaveText('Backup Verified');

    // Exercise cross-session .zip backup import in browser (inspectBundleZip)
    await page.getByTestId('import-backup-input').setInputFiles({
      name: download.suggestedFilename(),
      mimeType: 'application/zip',
      buffer: Buffer.from(zipBytes)
    });
    await expect(page.getByTestId('backup-import-success')).toContainText('Imported verified .zip backup');

    await page.getByTestId('target-partition-select').selectOption('config');
    await expect(page.getByTestId('validation-report-card')).toHaveCount(0);

    // Negative case 1: Oversized image (20 KiB > 16 KiB limit for config)
    const oversizedPayload = Buffer.alloc(20 * 1024, 0xaa);
    await page.getByTestId('payload-file-input').setInputFiles({
      name: 'oversized-config.bin',
      mimeType: 'application/octet-stream',
      buffer: oversizedPayload
    });

    await expect(page.getByTestId('validation-overall-badge')).toHaveText(
      'BLOCKED — SAFETY CHECK FAILED'
    );
    await expect(page.getByTestId('check-row-size-within-limit')).toContainText('FAIL');
    const phraseText = (
      await page.getByTestId('expected-confirmation-phrase').innerText()
    ).trim();
    await page.getByTestId('confirmation-phrase-input').fill(phraseText);
    await expect(page.getByTestId('flash-usb-btn')).toBeDisabled();

    // Negative case 2: Misaligned image (5000 B not divisible by 4096 B erase block)
    const misalignedPayload = Buffer.alloc(5000, 0x55);
    await page.getByTestId('payload-file-input').setInputFiles({
      name: 'misaligned-config.bin',
      mimeType: 'application/octet-stream',
      buffer: misalignedPayload
    });

    await expect(page.getByTestId('validation-overall-badge')).toHaveText(
      'BLOCKED — SAFETY CHECK FAILED'
    );
    await expect(page.getByTestId('check-row-alignment-check')).toContainText('FAIL');
    await expect(page.getByTestId('flash-usb-btn')).toBeDisabled();

    // Negative case 3: Hardware-immutable partition (brom) cannot be unlocked or flashed
    await page.getByTestId('target-partition-select').selectOption('brom');
    await expect(page.getByTestId('allow-protected-toggle')).toBeDisabled();
    await expect(page.getByTestId('check-row-partition-writable')).toContainText('FAIL');
    await expect(page.getByTestId('flash-usb-btn')).toBeDisabled();

    // Switch back to config for positive case
    await page.getByTestId('target-partition-select').selectOption('config');

    // Positive case: Valid 16 KiB aligned modified image for config
    const validPayload = Buffer.alloc(16 * 1024, 0x3c);
    const expectedModifiedSha = await sha256Hex(new Uint8Array(validPayload));

    await page.getByTestId('confirmation-phrase-input').fill('');
    await page.getByTestId('payload-file-input').setInputFiles({
      name: 'valid-config.bin',
      mimeType: 'application/octet-stream',
      buffer: validPayload
    });

    await expect(page.getByTestId('validation-overall-badge')).toHaveText(
      'PASSED — SAFE TO AUTHORIZE'
    );
    // Confirmation phrase is empty -> flash button must still be disabled
    await expect(page.getByTestId('flash-usb-btn')).toBeDisabled();

    await page.getByTestId('confirmation-phrase-input').fill(phraseText);
    await expect(page.getByTestId('flash-usb-btn')).toBeEnabled();
    await page.getByTestId('flash-usb-btn').click();

    await expect(page.getByTestId('deploy-success')).toBeVisible();
    await expect(page.getByTestId('deploy-readback-sha')).toContainText(expectedModifiedSha);

    tracker.assertClean();
  });

  test('live Companion Bridge WebSocket flow: health check, scan, connect, constraints, and capture', async ({
    page
  }) => {
    const tracker = attachErrorTracker(page);
    await page.goto('/?view=advanced');

    await page.getByTestId('mode-bridge').click();
    await page.getByTestId('bridge-url-input').fill(BRIDGE_URL);
    await page.getByTestId('bridge-token-input').fill(BRIDGE_TOKEN);

    await page.getByTestId('test-bridge-btn').click();
    await expect(page.getByTestId('bridge-health-result')).toContainText('simulate');
    await expect(page.getByTestId('pill-bridge-status')).toHaveText('Bridge: Reachable');

    await page.getByTestId('scan-bridge-btn').click();
    const card = page.getByTestId('device-card-sim-allwinner-carplay');
    await expect(card).toBeVisible();
    await expect(card).toContainText('bridge');

    await page.getByTestId('connect-btn-sim-allwinner-carplay').click();
    await expect(page.getByTestId('header-connected-pill')).toContainText('F133/T113 CarPlay Media Unit');

    await page.getByTestId('proceed-to-capture-btn').click();
    await expect(page.getByTestId('hardware-constraints-summary')).toContainText('Allwinner');
    await expect(page.getByTestId('partition-row-config')).toBeVisible();

    await page.getByTestId('clear-partitions-btn').click();
    await page.getByTestId('partition-checkbox-config').check();
    await page.getByTestId('capture-selected-btn').click();

    await expect(page.getByTestId('capture-manifest-summary')).toBeVisible();
    await expect(page.getByTestId('manifest-artifact-config')).toContainText('SHA-256 Verified');

    tracker.assertClean();
  });

  test('mobile viewport (390x844) renders without horizontal overflow or runtime errors', async ({
    browser
  }) => {
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    });
    try {
      const { page, tracker } = await openTrackedAdvancedPage(mobileCtx);

      await assertNoHorizontalOverflow(page);

      await page.getByTestId('mode-simulated').click();
      await expect(page.getByTestId('device-card-sim-allwinner-carplay')).toBeVisible();
      await page.getByTestId('connect-btn-sim-allwinner-carplay').click();
      await page.getByTestId('proceed-to-capture-btn').click();
      await expect(page.getByTestId('hardware-constraints-summary')).toBeVisible();

      await assertNoHorizontalOverflow(page);
      tracker.assertClean();
    } finally {
      await mobileCtx.close();
    }
  });
});

test.describe('WebModder Zero-Knowledge Guided Mode Suite', () => {
  test('5-step Guided Mode E2E journey (?demo=1 & manual Practice Mode) with .zip inspection, USB flash, and 1-click Restore Original Backup', async ({
    page
  }) => {
    const tracker = attachErrorTracker(page);
    await page.setViewportSize({ width: 1280, height: 800 });

    // 1. Auto-enter Practice Mode via ?demo=1
    await page.goto('/?demo=1');
    await expect(page.getByTestId('guided-stepper')).toBeVisible();
    await expect(page.getByTestId('operation-console')).toHaveCount(0);
    await expect(page.getByTestId('guided-device-card-sim-allwinner-carplay')).toBeVisible();
    await expect(page.getByTestId('guided-device-card-sim-rockchip-px5')).toBeVisible();
    await expect(page.getByTestId('guided-device-card-sim-sunplus-dongle')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // Connect Allwinner CarPlay practice device
    await page.getByTestId('guided-connect-device-sim-allwinner-carplay').click();
    await expect(page.getByTestId('guided-connected-summary')).toBeVisible();
    await page.getByTestId('guided-next-to-capture-btn').click();

    // Step 2: Save Full Safety Backup
    await expect(page.getByTestId('guided-capture-step')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await page.getByTestId('guided-capture-btn').click();
    await expect(page.getByTestId('guided-backup-verified-card')).toBeVisible();
    await expect(page.getByTestId('guided-backup-artifact-app_carplay')).toContainText(
      'Safety fingerprint check (verified)'
    );
    await page.getByTestId('guided-next-to-mod-btn').click();

    // Step 3: Inspect & Build Safe Mod (verify clutter-free copy)
    await expect(page.getByTestId('guided-mod-step')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    const overviewText = await page.getByTestId('guided-device-overview-card').innerText();
    expect(overviewText).toContain('1024 × 600');
    expect(overviewText).not.toMatch(/0x[0-9a-f]{4}/i);
    expect(overviewText).not.toContain('armeabi-v7a');

    // Also inspect config area, then build safe .zip mod on app_carplay
    await page.getByTestId('guided-area-config').click();
    await expect(page.getByTestId('guided-safe-builder')).toBeVisible();
    await page.getByTestId('guided-area-app_carplay').click();
    await page.getByTestId('guided-mod-name-input').fill('Clean Blue Theme');
    await page.getByTestId('guided-build-mod-btn').click();
    await expect(page.getByTestId('guided-prepared-mod-banner')).toContainText('Ready for Step 5');
    await page.getByTestId('guided-next-to-export-btn').click();

    // Step 4: Download Backup File (.zip) and inspect via inspectBundleZip
    await expect(page.getByTestId('guided-export-step')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('guided-export-zip-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.zip$/);
    await expect(page.getByTestId('guided-export-saved-badge')).toContainText('Saved!');

    const zipBytes = new Uint8Array(await readFile((await download.path())!));
    const inspected = await inspectBundleZip(zipBytes);
    expect(inspected.constraints.deviceId).toBe('sim-allwinner-carplay');
    expect(inspected.artifacts.has('app_carplay.zip')).toBe(true);
    expect(inspected.artifacts.has('config.bin')).toBe(true);

    await page.getByTestId('guided-next-to-deploy-btn').click();

    // Step 5: Validate & Install Safely + 1-Click Restore Original Backup
    await expect(page.getByTestId('guided-deploy-step')).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expect(page.getByTestId('guided-backup-status-badge')).toHaveText('Safety Backup Ready');
    await expect(page.getByTestId('guided-validation-overall-badge')).toHaveText(
      'All 9 Checks Passed'
    );

    const phrase = (
      await page.getByTestId('guided-expected-confirm-phrase').innerText()
    ).trim();
    expect(phrase).toBe('FLASH app_carplay ON sim-allwinner-carplay');
    await expect(page.getByTestId('guided-flash-btn')).toBeDisabled();

    await page.getByTestId('guided-confirm-phrase-input').fill(phrase);
    await expect(page.getByTestId('guided-flash-btn')).toBeEnabled();
    await page.getByTestId('guided-flash-btn').click();
    await expect(page.getByTestId('guided-flash-success')).toBeVisible();

    // 1-Click Restore Original Backup
    await page.getByTestId('guided-restore-backup-btn').click();
    await expect(page.getByTestId('guided-selected-update-pill')).toContainText(
      'Original Backup Selected'
    );
    await expect(page.getByTestId('guided-validation-overall-badge')).toHaveText(
      'All 9 Checks Passed'
    );
    await expect(page.getByTestId('guided-flash-btn')).toBeDisabled();
    await page.getByTestId('guided-confirm-phrase-input').fill(phrase);
    await page.getByTestId('guided-flash-btn').click();
    await expect(page.getByTestId('guided-flash-success')).toBeVisible();

    // 2. Manual Practice Mode entry from `/` on a second virtual device
    await page.goto('/');
    await expect(page.getByTestId('guided-connect-step')).toBeVisible();
    await page.getByTestId('guided-practice-mode-btn').click();
    await expect(page.getByTestId('guided-device-card-sim-sunplus-dongle')).toBeVisible();
    await page.getByTestId('guided-connect-device-sim-sunplus-dongle').click();
    await expect(page.getByTestId('guided-connected-summary')).toContainText('SPHE8368');

    tracker.assertClean();
  });

  test('automatic detection & tailored fallback matrix: iOS Safari, Desktop Firefox, ?simInsecure=1, and WebUSB failure/advisory-only states', async ({
    browser
  }) => {
    // 1. iOS Safari (390x844 mobile) -> plain-language iOS guidance + Practice Mode CTA
    const iosCtx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    });
    await iosCtx.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
      for (const prop of ['usb', 'serial', 'hid'] as const) {
        try {
          Object.defineProperty(navigator, prop, { get: () => undefined, configurable: true });
        } catch {
          // Ignore
        }
      }
    });
    try {
      const { page, tracker } = await openTrackedPage(iosCtx, '/');
      await expect(page.getByTestId('fallback-card-ios-unsupported')).toBeVisible();
      await expect(page.getByTestId('fallback-card-title')).toContainText(
        'iPhone and iPad browsers cannot talk to USB cables directly'
      );
      await assertNoHorizontalOverflow(page);

      // 1-click Practice Mode CTA works on iOS
      await page.getByTestId('fallback-action-try-practice-mode').click();
      await expect(page.getByTestId('guided-device-card-sim-allwinner-carplay')).toBeVisible();
      await assertNoHorizontalOverflow(page);
      tracker.assertClean();
    } finally {
      await iosCtx.close();
    }

    // 2. Desktop Firefox -> Firefox + Companion Helper guidance with zero console.error / failed fetch noise
    const firefoxCtx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
      viewport: { width: 1280, height: 800 }
    });
    await firefoxCtx.addInitScript(() => {
      for (const prop of ['usb', 'serial', 'hid'] as const) {
        try {
          Object.defineProperty(navigator, prop, { get: () => undefined, configurable: true });
        } catch {
          // Ignore
        }
      }
    });
    try {
      const { page, tracker } = await openTrackedPage(firefoxCtx, '/');
      await expect(page.getByTestId('fallback-card-unsupported-browser')).toBeVisible();
      await expect(page.getByTestId('fallback-card-title')).toContainText(
        'Mozilla Firefox on Windows'
      );
      await expect(page.getByTestId('fallback-snippet-box')).toContainText('npm run bridge');
      await assertNoHorizontalOverflow(page);
      tracker.assertClean();
    } finally {
      await firefoxCtx.close();
    }

    // 3. ?simInsecure=1 -> insecure-context plain-language guidance
    const insecureCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const { page, tracker } = await openTrackedPage(insecureCtx, '/?simInsecure=1');
      await expect(page.getByTestId('fallback-card-insecure-context')).toBeVisible();
      await expect(page.getByTestId('fallback-card-title')).toContainText('secure web address');
      await assertNoHorizontalOverflow(page);
      tracker.assertClean();
    } finally {
      await insecureCtx.close();
    }

    // 4. Chrome/Edge WebUSB mocked failures: cancelled picker, Windows driver lock, Linux udev, and Qualcomm EDL advisory-only
    const makeMockUsbContext = async (opts: {
      userAgent: string;
      platform: string;
      usbMode: 'cancel' | 'claim-error' | 'edl-advisory';
    }) => {
      const ctx = await browser.newContext({
        userAgent: opts.userAgent,
        viewport: { width: 1280, height: 800 }
      });
      await ctx.addInitScript(
        ({ platform, usbMode }) => {
          Object.defineProperty(navigator, 'platform', { get: () => platform, configurable: true });
          const pairedDevices: unknown[] = [];
          const mockUsb = {
            getDevices: async () => pairedDevices,
            requestDevice: async () => {
              if (usbMode === 'cancel') {
                throw new DOMException('No device selected.', 'NotAllowedError');
              }
              const dev =
                usbMode === 'edl-advisory'
                  ? {
                      vendorId: 0x05c6,
                      productId: 0x9008,
                      manufacturerName: 'Qualcomm',
                      productName: 'HS-USB QDLoader 9008',
                      serialNumber: 'EDL-9008',
                      opened: false,
                      configuration: {
                        configurationValue: 1,
                        interfaces: [
                          {
                            interfaceNumber: 0,
                            alternate: {
                              alternateSetting: 0,
                              interfaceClass: 0xff,
                              interfaceSubclass: 0xff,
                              interfaceProtocol: 0xff,
                              endpoints: []
                            },
                            alternates: []
                          }
                        ]
                      },
                      configurations: [],
                      open: async () => {},
                      close: async () => {},
                      selectConfiguration: async () => {},
                      claimInterface: async () => {},
                      transferIn: async () => ({ status: 'ok' }),
                      transferOut: async () => ({ status: 'ok' }),
                      controlTransferIn: async () => ({ status: 'ok' }),
                      controlTransferOut: async () => ({ status: 'ok' })
                    }
                  : {
                      vendorId: 0x1f3a,
                      productId: 0x1007,
                      manufacturerName: 'Allwinner',
                      productName: 'Allwinner Fastboot Unit',
                      serialNumber: 'AW-1007',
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
                              endpoints: [
                                { endpointNumber: 1, direction: 'in', type: 'bulk' },
                                { endpointNumber: 1, direction: 'out', type: 'bulk' }
                              ]
                            },
                            alternates: []
                          }
                        ]
                      },
                      configurations: [],
                      open: async () => {
                        if (platform.includes('Linux')) {
                          throw new DOMException('Access denied.', 'SecurityError');
                        }
                      },
                      close: async () => {},
                      selectConfiguration: async () => {},
                      claimInterface: async () => {
                        throw new DOMException('Unable to claim interface.', 'SecurityError');
                      },
                      transferIn: async () => ({ status: 'ok' }),
                      transferOut: async () => ({ status: 'ok' }),
                      controlTransferIn: async () => ({ status: 'ok' }),
                      controlTransferOut: async () => ({ status: 'ok' })
                    };
              pairedDevices.push(dev);
              return dev;
            }
          };
          Object.defineProperty(navigator, 'usb', { get: () => mockUsb, configurable: true });
        },
        { platform: opts.platform, usbMode: opts.usbMode }
      );
      return ctx;
    };

    // 4a. Cancelled USB chooser
    const cancelCtx = await makeMockUsbContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      usbMode: 'cancel'
    });
    try {
      const { page, tracker } = await openTrackedPage(cancelCtx, '/');
      await page.getByTestId('guided-connect-primary-btn').click();
      await expect(page.getByTestId('fallback-card-permission-cancelled')).toBeVisible();
      tracker.assertClean();
    } finally {
      await cancelCtx.close();
    }

    // 4b. Windows WinUSB driver lock
    const winLockCtx = await makeMockUsbContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/133.0.0.0 Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      usbMode: 'claim-error'
    });
    try {
      const { page, tracker } = await openTrackedPage(winLockCtx, '/');
      await page.getByTestId('guided-connect-primary-btn').click();
      await expect(page.getByTestId('fallback-card-windows-driver-locked')).toBeVisible();
      await expect(page.getByTestId('fallback-card-steps')).toContainText('Zadig');
      await expect(page.getByTestId('guided-device-list')).toHaveCount(0);
      tracker.assertClean();
    } finally {
      await winLockCtx.close();
    }

    // 4c. Linux udev permission denial
    const linuxUdevCtx = await makeMockUsbContext({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      usbMode: 'claim-error'
    });
    try {
      const { page, tracker } = await openTrackedPage(linuxUdevCtx, '/');
      await page.getByTestId('guided-connect-primary-btn').click();
      await expect(page.getByTestId('fallback-card-linux-udev-permission')).toBeVisible();
      await expect(page.getByTestId('fallback-snippet-box')).toContainText(
        'udevadm control --reload-rules'
      );
      await expect(page.getByTestId('guided-device-list')).toHaveCount(0);
      tracker.assertClean();
    } finally {
      await linuxUdevCtx.close();
    }

    // 4d. Qualcomm EDL 9008 (0x05C6:0x9008) advisory-only honesty check
    const edlCtx = await makeMockUsbContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      usbMode: 'edl-advisory'
    });
    try {
      const { page, tracker } = await openTrackedPage(edlCtx, '/');
      await page.getByTestId('guided-connect-primary-btn').click();
      await expect(page.getByTestId('fallback-card-advisory-only-device')).toBeVisible();
      await expect(page.getByTestId('fallback-card-advisory-only-device')).toContainText(
        /emergency loader|never guesses or fakes/i
      );
      await expect(page.getByTestId('guided-device-list')).toHaveCount(0);
      await expect(page.getByTestId('guided-connected-summary')).toHaveCount(0);
      tracker.assertClean();
    } finally {
      await edlCtx.close();
    }
  });

  test('live Companion Bridge via Guided pairing token input with wrong-token recovery', async ({
    page
  }) => {
    const tracker = attachErrorTracker(page);
    await page.goto(`/?bridgeUrl=${encodeURIComponent(BRIDGE_URL)}`);

    // Switch to Companion Helper mode
    await page.getByTestId('guided-switch-bridge-btn').click();
    await expect(page.getByTestId('guided-bridge-box')).toBeVisible();
    await expect(page.getByTestId('guided-bridge-url-input')).toHaveValue(BRIDGE_URL);

    // Wrong token -> bridge-auth-invalid fallback card
    await page.getByTestId('guided-bridge-token-input').fill('wrong-pairing-token');
    await page.getByTestId('guided-bridge-connect-btn').click();
    await expect(page.getByTestId('fallback-card-bridge-auth-invalid')).toBeVisible();

    // Recover using focus action + valid E2E token
    await page.getByTestId('fallback-action-focus-bridge-token').click();
    await page.getByTestId('guided-bridge-token-input').fill(BRIDGE_TOKEN);
    await page.getByTestId('guided-bridge-connect-btn').click();

    await expect(page.getByTestId('guided-device-card-sim-allwinner-carplay')).toBeVisible();
    await page.getByTestId('guided-connect-device-sim-allwinner-carplay').click();
    await expect(page.getByTestId('guided-connected-summary')).toContainText('F133/T113');

    await page.getByTestId('guided-next-to-capture-btn').click();
    await expect(page.getByTestId('guided-capture-btn')).toBeEnabled();
    await page.getByTestId('guided-capture-btn').click();
    await expect(page.getByTestId('guided-backup-verified-card')).toBeVisible();

    tracker.assertClean();
  });

  test('fail-closed safety guardrails in Guided Mode & clutter-free Advanced View toggle preserving session state', async ({
    page
  }) => {
    const tracker = attachErrorTracker(page);
    await page.goto('/?demo=1');

    // Verify no operation-console or raw hex in Guided Mode
    await expect(page.getByTestId('operation-console')).toHaveCount(0);
    await expect(page.getByTestId('guided-connect-device-sim-allwinner-carplay')).toBeVisible();
    await page.getByTestId('guided-connect-device-sim-allwinner-carplay').click();
    await expect(page.getByTestId('guided-next-to-capture-btn')).toBeVisible();

    // 1. Go to Step 2 to load device specs (without saving a backup), then jump to Step 5 -> blocked
    await page.getByTestId('guided-next-to-capture-btn').click();
    await expect(page.getByTestId('guided-capture-btn')).toBeEnabled();
    await page.getByTestId('guided-step-deploy').click();
    await expect(page.getByTestId('guided-backup-status-badge')).toHaveText('Backup Needed');
    await expect(page.getByTestId('guided-go-capture-btn')).toBeVisible();
    await expect(page.getByTestId('allow-protected-toggle')).toHaveCount(0);

    const validHeader = Buffer.alloc(16 * 1024, 0x22);
    validHeader[0] = 0x50;
    validHeader[1] = 0x4b;
    validHeader[2] = 0x03;
    validHeader[3] = 0x04;
    await page.getByTestId('guided-deploy-file-input').setInputFiles({
      name: 'app_carplay.zip',
      mimeType: 'application/zip',
      buffer: validHeader
    });
    await expect(page.getByTestId('guided-validation-overall-badge')).toHaveText(
      'Stopped for Safety'
    );
    await expect(page.getByTestId('guided-check-backup-present-guard')).toContainText(
      /No verified safety backup/i
    );
    await expect(page.getByTestId('guided-flash-btn')).toBeDisabled();

    // 2. Import cross-device backup (sim-rockchip-px5) -> Different Device Backup block
    const px5Sim = new SimulatedTransport();
    await px5Sim.connect('sim-rockchip-px5');
    const px5Bundle = await px5Sim.readHardwareConstraints().then(async (constraints) => {
      const { meta, data } = await px5Sim.readArtifact('oem_car_apk');
      const artifacts = new Map([[meta.fileName, data]]);
      const dev = px5Sim.getConnectedDevice()!;
      return exportBundleToZip({
        manifest: {
          schemaVersion: '1.0.0',
          captureId: 'px5-cap-e2e',
          createdAt: new Date().toISOString(),
          deviceId: constraints.deviceId,
          transportKind: 'simulated',
          hardwareConstraintsFile: 'hardware-constraints.json',
          deviceProfileFile: 'device-profile.json',
          artifacts: [meta],
          totalBytes: meta.sizeBytes
        },
        profile: {
          schemaVersion: '1.0.0',
          deviceId: constraints.deviceId,
          transportKind: 'simulated',
          usb: dev.usb,
          chipset: dev.chipset,
          capturedAt: new Date().toISOString()
        },
        constraints,
        artifacts
      });
    });

    await page.getByTestId('guided-import-backup-input').setInputFiles({
      name: 'px5-mismatch.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from(px5ZipBuffer(px5Bundle))
    });
    await expect(page.getByTestId('guided-backup-status-badge')).toHaveText(
      'Different Device Backup'
    );
    await expect(page.getByTestId('guided-flash-btn')).toBeDisabled();

    // 3. Complete Step 2 backup so we can test Step 3 & Step 5 upload/lock guardrails
    await page.getByTestId('guided-step-capture').click();
    await page.getByTestId('guided-capture-btn').click();
    await expect(page.getByTestId('guided-backup-verified-card')).toBeVisible();
    await page.getByTestId('guided-next-to-mod-btn').click();

    // Protected (boot0) and Immutable (brom) locked in Step 3 with no bypass
    await page.getByTestId('guided-area-boot0').click();
    await expect(page.getByTestId('guided-area-locked-notice')).toBeVisible();
    await expect(page.getByTestId('guided-safe-builder')).toHaveCount(0);
    await page.getByTestId('guided-area-brom').click();
    await expect(page.getByTestId('guided-area-locked-notice')).toBeVisible();

    // Oversized + bad-magic upload in Step 3
    await page.getByTestId('guided-area-app_carplay').click();
    await page.getByTestId('guided-upload-mod-input').setInputFiles({
      name: 'bad-oversized.zip',
      mimeType: 'application/zip',
      buffer: Buffer.alloc(200 * 1024, 0xaa)
    });
    await expect(page.getByTestId('guided-upload-validation-feedback')).toContainText('How to fix:');

    // Proceed to Step 5 and verify protected lock + toggle to Advanced View preserving state
    await page.getByTestId('guided-next-to-export-btn').click();
    await page.getByTestId('guided-next-to-deploy-btn').click();
    await page.getByTestId('guided-deploy-partition-select').selectOption('brom');
    await expect(page.getByTestId('guided-deploy-locked-notice')).toBeVisible();
    await expect(page.getByTestId('guided-validation-overall-badge')).toHaveText(
      'Stopped for Safety'
    );
    await expect(page.getByTestId('allow-protected-toggle')).toHaveCount(0);
    await expect(page.getByTestId('guided-flash-btn')).toBeDisabled();

    // Toggle to Advanced View -> capability-banner, operation-console, and preserved device/backup pills appear
    await page.getByTestId('view-mode-advanced-btn').click();
    await expect(page.getByTestId('capability-banner')).toBeVisible();
    await expect(page.getByTestId('operation-console')).toBeVisible();
    await expect(page.getByTestId('header-connected-pill')).toContainText('F133/T113');
    await expect(page.getByTestId('header-bundle-pill')).toContainText('Backup: 7 partition(s)');

    // Toggle back to Guided Mode -> state preserved and clutter removed
    await page.getByTestId('view-mode-guided-btn').click();
    await expect(page.getByTestId('guided-stepper')).toBeVisible();
    await expect(page.getByTestId('operation-console')).toHaveCount(0);
    await expect(page.getByTestId('header-connected-pill')).toBeVisible();
    await expect(page.getByTestId('header-bundle-pill')).toContainText('Backup: 7 area(s)');

    tracker.assertClean();
  });

  test('mobile viewport (390x844) Guided 5-step flow maintains zero horizontal overflow across all 5 steps', async ({
    browser
  }) => {
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    });
    try {
      const { page, tracker } = await openTrackedPage(mobileCtx, '/?demo=1');

      // Step 1: zero horizontal overflow, >= 40px mobile tap targets, and zero banned jargon
      await expect(page.getByTestId('guided-device-card-sim-allwinner-carplay')).toBeVisible();
      await assertNoHorizontalOverflow(page);

      const guidedBtnBox = await page.getByTestId('view-mode-guided-btn').boundingBox();
      const advBtnBox = await page.getByTestId('view-mode-advanced-btn').boundingBox();
      const connectBtnBox = await page
        .getByTestId('guided-connect-device-sim-allwinner-carplay')
        .boundingBox();
      expect(guidedBtnBox?.height ?? 0).toBeGreaterThanOrEqual(40);
      expect(advBtnBox?.height ?? 0).toBeGreaterThanOrEqual(40);
      expect(connectBtnBox?.height ?? 0).toBeGreaterThanOrEqual(40);

      const step1Text = await page.locator('.guided-shell').innerText();
      for (const jargon of ['CDC-ACM', 'MaskROM', 'Rockusb', 'rkdeveloptool', 'EDL Sahara']) {
        expect(step1Text).not.toContain(jargon);
      }

      await page.getByTestId('guided-connect-device-sim-allwinner-carplay').click();
      await expect(page.getByTestId('guided-next-to-capture-btn')).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-next-to-capture-btn').click();

      // Step 2
      await expect(page.getByTestId('guided-capture-btn')).toBeEnabled();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-capture-btn').click();
      await expect(page.getByTestId('guided-backup-verified-card')).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-next-to-mod-btn').click();

      // Step 3
      await expect(page.getByTestId('guided-mod-step')).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-build-mod-btn').click();
      await expect(page.getByTestId('guided-prepared-mod-banner')).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-next-to-export-btn').click();

      // Step 4
      await expect(page.getByTestId('guided-export-step')).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-drive-toggle-btn').click();
      await assertNoHorizontalOverflow(page);
      await page.getByTestId('guided-next-to-deploy-btn').click();

      // Step 5
      await expect(page.getByTestId('guided-deploy-step')).toBeVisible();
      await expect(page.getByTestId('guided-validation-overall-badge')).toHaveText(
        'All 9 Checks Passed'
      );
      await assertNoHorizontalOverflow(page);

      tracker.assertClean();
    } finally {
      await mobileCtx.close();
    }
  });

  test('full AI modding loop in Guided Mode: offline ISPBOOOT.BIN -> export AI workspace -> modify -> repack/diff -> USB stick deploy', async ({
    context
  }) => {
    const { page, tracker } = await openTrackedPage(context, '/');

    // Step 1: ensure zero banned jargon on Step 1 even with Head-Unit Wizard & Offline controls
    const step1Text = await page.locator('.guided-shell').innerText();
    for (const jargon of ['CDC-ACM', 'MaskROM', 'Rockusb', 'rkdeveloptool', 'EDL Sahara']) {
      expect(step1Text).not.toContain(jargon);
    }

    // Open Head-Unit Wizard -> pick MP5 -> enter offline firmware mode
    await page.getByTestId('guided-headunit-wizard-toggle').click();
    await page.getByTestId('wizard-screen-mp5-btn').click();
    await page.getByTestId('wizard-choose-offline-btn').click();
    await expect(page.getByTestId('guided-offline-box')).toBeVisible();

    // Build synthetic Sunplus ISPBOOOT.BIN with embedded JSON config slot
    const fwBuf = Buffer.alloc(16 * 1024, 0);
    fwBuf.write('ISPBOOOT_SPHE8368_1024x600', 0, 'utf8');
    fwBuf.write('{"theme":"stock","bright":70,"screen":"1024x600"}', 0x400, 'utf8');
    fwBuf[0x400 + 256] = 0x55;

    await page.getByTestId('guided-offline-file-input').setInputFiles({
      name: 'ISPBOOOT.BIN',
      mimeType: 'application/octet-stream',
      buffer: fwBuf
    });

    await expect(page.getByTestId('guided-connected-summary')).toBeVisible();
    await page.getByTestId('guided-next-to-capture-btn').click();

    // Step 2: Capture
    await page.getByTestId('guided-capture-btn').click();
    await expect(page.getByTestId('guided-backup-verified-card')).toBeVisible();
    await page.getByTestId('guided-next-to-mod-btn').click();

    // Step 3: Export AI Workspace .zip
    await expect(page.getByTestId('guided-ai-handoff-card')).toBeVisible();
    const [aiDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('guided-export-ai-workspace-btn').click()
    ]);
    const aiZipPath = await aiDownload.path();
    expect(aiZipPath).toBeTruthy();
    const aiZipBytes = new Uint8Array(await readFile(aiZipPath!));
    const inspected = await inspectBundleZip(aiZipBytes);
    expect(inspected.manifest.artifacts.length).toBe(1);

    const entries = unzipSync(aiZipBytes);
    expect(entries['AI_BRIEF.md']).toBeDefined();
    expect(entries['repack-manifest.json']).toBeDefined();
    const slotKey = Object.keys(entries).find(
      (k) => k.startsWith('editable/firmware_image/assets/') && k.endsWith('.json')
    );
    expect(slotKey).toBeDefined();

    // Simulate AI editing the unpacked JSON inside editable/
    entries[slotKey!] = new TextEncoder().encode('{"theme":"zafira-pro","bright":95}');
    const modifiedAiZip = zipSync(entries, { level: 6 });

    await page.getByTestId('guided-import-ai-workspace-input').setInputFiles({
      name: 'ai-modified-workspace.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from(modifiedAiZip)
    });

    await expect(page.getByTestId('guided-ai-diff-card')).toBeVisible();
    await expect(page.getByTestId('guided-diff-modified')).toBeVisible();
    await expect(page.getByTestId('guided-prepared-mod-banner')).toBeVisible();

    // Step 4 -> Step 5
    await page.getByTestId('guided-next-to-export-btn').click();
    await page.getByTestId('guided-next-to-deploy-btn').click();

    await expect(page.getByTestId('guided-validation-overall-badge')).toHaveText(
      'All 9 Checks Passed'
    );
    const phrase = (await page.getByTestId('guided-expected-confirm-phrase').innerText()).trim();
    await page.getByTestId('guided-confirm-phrase-input').fill(phrase);

    // Download USB flash drive update file + verify staged flash
    await expect(page.getByTestId('guided-usb-stick-deploy-card')).toBeVisible();
    const [usbFileDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('guided-usb-stick-download-btn').click()
    ]);
    expect(usbFileDownload.suggestedFilename()).toBe('ISPBOOOT.BIN');
    await expect(page.getByTestId('guided-usb-stick-saved')).toBeVisible();

    await page.getByTestId('guided-flash-btn').click();
    await expect(page.getByTestId('guided-flash-success')).toBeVisible();

    tracker.assertClean();
  });

  test('diagnostic error capture works from fallback card and header debug button (offline JSON download + mobile check)', async ({
    context
  }) => {
    const { page, tracker } = await openTrackedPage(context, '/');

    // Simulate WebUSB returning a real USB device whose claimInterface triggers Windows driver lock
    await page.addInitScript(() => {
      const mockDev = {
        vendorId: 0x1f3a,
        productId: 0x1007,
        manufacturerName: 'Allwinner',
        productName: 'Zafira 1-DIN Unit',
        serialNumber: 'AW-001',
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
        open: async () => {},
        close: async () => {},
        selectConfiguration: async () => {},
        claimInterface: async () => {
          throw new DOMException('Unable to claim interface on Zafira unit', 'SecurityError');
        },
        transferIn: async () => ({ status: 'ok' }),
        transferOut: async () => ({ status: 'ok' }),
        controlTransferIn: async () => ({ status: 'ok' }),
        controlTransferOut: async () => ({ status: 'ok' })
      };
      Object.defineProperty(navigator, 'usb', {
        configurable: true,
        value: {
          getDevices: async () => [mockDev],
          requestDevice: async () => mockDev
        }
      });
    });

    await page.goto('/?demo=0');
    await page.getByTestId('guided-connect-primary-btn').click();
    await expect(page.getByTestId('fallback-card-windows-driver-locked')).toBeVisible();
    await expect(page.getByTestId('header-debug-report-btn')).toContainText('Save Debug Info (1)');

    // Open debug report panel directly from fallback card button
    await page.getByTestId('fallback-action-save-debug-report').click();
    await expect(page.getByTestId('debug-report-panel')).toBeVisible();
    await page.getByTestId('debug-report-note-input').fill('Car test note');

    const [dbgDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('debug-report-download-btn').click()
    ]);
    expect(dbgDownload.suggestedFilename()).toMatch(/^webmodder-debug-.*\.json$/);
    const dbgPath = await dbgDownload.path();
    const dbgJson = JSON.parse(await readFile(dbgPath!, 'utf8')) as {
      userNote?: string;
      errorEvents: Array<{ scenarioId?: string; rawMessage: string }>;
    };
    expect(dbgJson.userNote).toBe('Car test note');
    expect(dbgJson.errorEvents[0]?.scenarioId).toBe('windows-driver-locked');
    expect(dbgJson.errorEvents[0]?.rawMessage).toContain('Zafira unit');

    tracker.assertClean();
  });
});

function px5ZipBuffer(bytes: Uint8Array): Uint8Array {
  return bytes;
}
