import { describe, expect, it } from 'vitest';
import { detectBrowserCapabilities } from '../src/capabilities/index.js';

describe('detectBrowserCapabilities', () => {
  it('detects Windows Chromium with advisory bridge recommendation', () => {
    const caps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      maxTouchPoints: 0,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });

    expect(caps.os).toBe('windows');
    expect(caps.browser).toBe('chromium');
    expect(caps.isMobile).toBe(false);
    expect(caps.webUsbSupported).toBe(true);
    expect(caps.webSerialSupported).toBe(true);
    expect(caps.directUsbMode).toBe('full');
    expect(caps.bridgeRecommended).toBe(true);
    expect(caps.guidance.some((g) => g.id === 'windows-winusb-bridge')).toBe(true);
  });

  it('detects macOS and Linux Chromium with direct USB full support', () => {
    const macCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });
    expect(macCaps.os).toBe('macos');
    expect(macCaps.directUsbMode).toBe('full');
    expect(macCaps.bridgeRecommended).toBe(false);

    const linuxCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: false
    });
    expect(linuxCaps.os).toBe('linux');
    expect(linuxCaps.directUsbMode).toBe('full');
    expect(linuxCaps.guidance.some((g) => g.id === 'linux-udev-rules')).toBe(true);
  });

  it('detects Android Chromium with WebUSB OTG and WebSerial disabled', () => {
    const caps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true, // Even if spoofed, Android Chrome lacks WebSerial
      hasWebHid: false
    });

    expect(caps.os).toBe('android');
    expect(caps.browser).toBe('chromium');
    expect(caps.isMobile).toBe(true);
    expect(caps.webUsbSupported).toBe(true);
    expect(caps.webSerialSupported).toBe(false);
    expect(caps.directUsbMode).toBe('full');
    expect(caps.guidance.some((g) => g.id === 'android-usb-otg')).toBe(true);
  });

  it('treats iPhone and desktop-mode iPadOS (MacIntel + maxTouchPoints > 1) as unsupported on iOS WebKit', () => {
    const iphoneCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(iphoneCaps.os).toBe('ios');
    expect(iphoneCaps.browser).toBe('webkit-ios');
    expect(iphoneCaps.isMobile).toBe(true);
    expect(iphoneCaps.webUsbSupported).toBe(false);
    expect(iphoneCaps.directUsbMode).toBe('unsupported');
    expect(iphoneCaps.bridgeRecommended).toBe(true);

    const ipadDesktopCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });
    expect(ipadDesktopCaps.os).toBe('ios');
    expect(ipadDesktopCaps.browser).toBe('webkit-ios');
    expect(ipadDesktopCaps.isMobile).toBe(true);
    expect(ipadDesktopCaps.webUsbSupported).toBe(false);
    expect(ipadDesktopCaps.webSerialSupported).toBe(false);
    expect(ipadDesktopCaps.directUsbMode).toBe('unsupported');
    expect(ipadDesktopCaps.guidance.some((g) => g.id === 'ios-webkit-restriction')).toBe(true);
  });

  it('marks Firefox and Desktop Safari as unsupported and recommends Companion Bridge', () => {
    const ffCaps = detectBrowserCapabilities({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(ffCaps.browser).toBe('firefox');
    expect(ffCaps.directUsbMode).toBe('unsupported');
    expect(ffCaps.bridgeRecommended).toBe(true);

    const safariCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(safariCaps.browser).toBe('safari');
    expect(safariCaps.directUsbMode).toBe('unsupported');
    expect(safariCaps.bridgeRecommended).toBe(true);
  });

  it('disables direct USB/Serial when !isSecureContext and surfaces HTTPS guidance', () => {
    const insecureCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      isSecureContext: false,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });

    expect(insecureCaps.isSecureContext).toBe(false);
    expect(insecureCaps.webUsbSupported).toBe(false);
    expect(insecureCaps.webSerialSupported).toBe(false);
    expect(insecureCaps.directUsbMode).toBe('unsupported');
    expect(insecureCaps.guidance.some((g) => g.id === 'insecure-context')).toBe(true);
  });

  it('detects granular osBrand (including ChromeOS) and browserBrand while preserving os/browser invariants', () => {
    const crosCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });
    expect(crosCaps.os).toBe('linux');
    expect(crosCaps.osBrand).toBe('chromeos');
    expect(crosCaps.browser).toBe('chromium');
    expect(crosCaps.browserBrand).toBe('chrome');
    expect(crosCaps.guidance.some((g) => g.id === 'linux-udev-rules')).toBe(true);

    const edgeCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    });
    expect(edgeCaps.osBrand).toBe('windows');
    expect(edgeCaps.browser).toBe('chromium');
    expect(edgeCaps.browserBrand).toBe('edge');

    const operaCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 OPR/117.0.0.0',
      platform: 'MacIntel',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: false
    });
    expect(operaCaps.osBrand).toBe('macos');
    expect(operaCaps.browserBrand).toBe('opera');

    const braveFlagCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: false,
      hasBrave: true
    });
    expect(braveFlagCaps.browser).toBe('chromium');
    expect(braveFlagCaps.browserBrand).toBe('brave');

    const chromiumCaps = detectBrowserCapabilities({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(chromiumCaps.browserBrand).toBe('chromium');

    const unknownCaps = detectBrowserCapabilities({
      userAgent: 'CustomEmbeddedBrowser/1.0',
      platform: 'CustomOS',
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    });
    expect(unknownCaps.osBrand).toBe('unknown');
    expect(unknownCaps.browserBrand).toBe('unknown');
  });
});
