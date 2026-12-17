export type OsPlatform = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'unknown';
export type OsBrand = 'windows' | 'macos' | 'linux' | 'chromeos' | 'android' | 'ios' | 'unknown';
export type BrowserFamily = 'chromium' | 'firefox' | 'safari' | 'webkit-ios' | 'unknown';
export type BrowserBrand =
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'opera'
  | 'chromium'
  | 'firefox'
  | 'safari'
  | 'webkit-ios'
  | 'unknown';

export interface CapabilityEnvironment {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  isSecureContext: boolean;
  hasWebUsb: boolean;
  hasWebSerial: boolean;
  hasWebHid: boolean;
  hasBrave?: boolean;
}

export interface GuidanceItem {
  id: string;
  severity: 'info' | 'warning' | 'action';
  title: string;
  detail: string;
}

export interface BrowserCapabilities {
  os: OsPlatform;
  osBrand: OsBrand;
  browser: BrowserFamily;
  browserBrand: BrowserBrand;
  isMobile: boolean;
  isSecureContext: boolean;
  webUsbSupported: boolean;
  webSerialSupported: boolean;
  webHidSupported: boolean;
  directUsbMode: 'full' | 'serial-only' | 'unsupported';
  bridgeRecommended: boolean;
  bridgeRequiredForLowLevel: boolean;
  summary: string;
  reasons: string[];
  guidance: GuidanceItem[];
}

function readGlobalEnvironment(): CapabilityEnvironment {
  const nav = (globalThis as { navigator?: Partial<Navigator> }).navigator;
  const secureCtx = Boolean(
    (globalThis as { isSecureContext?: boolean }).isSecureContext
  );

  if (!nav) {
    return {
      userAgent: '',
      platform: '',
      maxTouchPoints: 0,
      isSecureContext: false,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false,
      hasBrave: false
    };
  }

  return {
    userAgent: nav.userAgent ?? '',
    platform: nav.platform ?? '',
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    isSecureContext: secureCtx,
    hasWebUsb: 'usb' in nav && Boolean((nav as { usb?: unknown }).usb),
    hasWebSerial: 'serial' in nav && Boolean((nav as { serial?: unknown }).serial),
    hasWebHid: 'hid' in nav && Boolean((nav as { hid?: unknown }).hid),
    hasBrave: 'brave' in nav && Boolean((nav as { brave?: unknown }).brave)
  };
}

function detectOs(userAgent: string, platform: string, maxTouchPoints: number): {
  os: OsPlatform;
  osBrand: OsBrand;
  isMobile: boolean;
} {
  // Desktop-mode iPadOS reports MacIntel with touch points > 1
  const isIpadDesktopMode = platform === 'MacIntel' && maxTouchPoints > 1;
  if (/iPhone|iPad|iPod/i.test(userAgent) || isIpadDesktopMode) {
    return { os: 'ios', osBrand: 'ios', isMobile: true };
  }
  if (/Android/i.test(userAgent)) {
    return { os: 'android', osBrand: 'android', isMobile: true };
  }
  if (/\bCrOS\b/i.test(userAgent)) {
    return { os: 'linux', osBrand: 'chromeos', isMobile: false };
  }
  if (/Windows|Win32|Win64/i.test(userAgent) || /^Win/i.test(platform)) {
    return { os: 'windows', osBrand: 'windows', isMobile: false };
  }
  if (/Macintosh|Mac OS X/i.test(userAgent) || /^Mac/i.test(platform)) {
    return { os: 'macos', osBrand: 'macos', isMobile: false };
  }
  if (/Linux|X11/i.test(userAgent) || /Linux/i.test(platform)) {
    return { os: 'linux', osBrand: 'linux', isMobile: false };
  }
  return {
    os: 'unknown',
    osBrand: 'unknown',
    isMobile: /Mobile|Tablet/i.test(userAgent)
  };
}

function detectBrowser(userAgent: string, os: OsPlatform): BrowserFamily {
  if (os === 'ios') {
    return 'webkit-ios';
  }
  if (/Firefox|FxiOS/i.test(userAgent)) {
    return 'firefox';
  }
  if (/Edg\/|EdgA\/|Chrome\/|Chromium\/|OPR\/|Brave\//i.test(userAgent)) {
    return 'chromium';
  }
  if (/Safari\//i.test(userAgent) && !/Chrome|Chromium|Edg/i.test(userAgent)) {
    return 'safari';
  }
  return 'unknown';
}

function detectBrowserBrand(
  userAgent: string,
  os: OsPlatform,
  hasBrave?: boolean
): BrowserBrand {
  if (os === 'ios') {
    return 'webkit-ios';
  }
  if (/Firefox|FxiOS/i.test(userAgent)) {
    return 'firefox';
  }
  if (/Edg\/|EdgA\//i.test(userAgent)) {
    return 'edge';
  }
  if (/OPR\//i.test(userAgent)) {
    return 'opera';
  }
  if (/Brave\//i.test(userAgent) || Boolean(hasBrave)) {
    return 'brave';
  }
  if (/Chrome\//i.test(userAgent)) {
    return 'chrome';
  }
  if (/Chromium\//i.test(userAgent)) {
    return 'chromium';
  }
  if (/Safari\//i.test(userAgent)) {
    return 'safari';
  }
  return 'unknown';
}

export function detectBrowserCapabilities(env?: CapabilityEnvironment): BrowserCapabilities {
  const effectiveEnv = env ?? readGlobalEnvironment();
  const platform = effectiveEnv.platform ?? '';
  const maxTouchPoints = effectiveEnv.maxTouchPoints ?? 0;
  const { os, osBrand, isMobile } = detectOs(effectiveEnv.userAgent, platform, maxTouchPoints);
  const browser = detectBrowser(effectiveEnv.userAgent, os);
  const browserBrand = detectBrowserBrand(effectiveEnv.userAgent, os, effectiveEnv.hasBrave);
  const isSecureContext = Boolean(effectiveEnv.isSecureContext);

  const reasons: string[] = [];
  const guidance: GuidanceItem[] = [];

  let webUsbSupported = false;
  let webSerialSupported = false;
  let webHidSupported = false;

  if (!isSecureContext) {
    reasons.push('Current page is not running in a Secure Context (HTTPS or localhost).');
    guidance.push({
      id: 'insecure-context',
      severity: 'action',
      title: 'HTTPS or localhost required for direct USB',
      detail:
        'Browsers disable WebUSB, WebSerial, and WebHID on insecure HTTP origins. Host over HTTPS or access via http://localhost / http://127.0.0.1.'
    });
  } else if (os === 'ios') {
    reasons.push('iOS / iPadOS WebKit does not expose WebUSB, WebSerial, or WebHID.');
    guidance.push({
      id: 'ios-webkit-restriction',
      severity: 'warning',
      title: 'Direct USB unavailable on iOS / iPadOS browsers',
      detail:
        'Apple restricts all iOS/iPadOS browsers to WebKit without WebUSB or WebSerial. Use a desktop browser with the Local Companion Bridge for USB capture/flashing, or import/export portable .zip bundles here.'
    });
  } else if (browser === 'firefox' || browser === 'safari') {
    reasons.push(
      `${browser === 'firefox' ? 'Firefox' : 'Desktop Safari'} does not support WebUSB or WebSerial.`
    );
    guidance.push({
      id: 'unsupported-browser-engine',
      severity: 'action',
      title: 'Switch to Chromium or start the Local Companion Bridge',
      detail:
        'Use Google Chrome or Microsoft Edge for direct browser USB access, or run the WebModder Companion Bridge locally to connect from this browser.'
    });
  } else if (browser === 'chromium') {
    webUsbSupported = Boolean(effectiveEnv.hasWebUsb);
    webSerialSupported = os === 'android' ? false : Boolean(effectiveEnv.hasWebSerial);
    webHidSupported = Boolean(effectiveEnv.hasWebHid);

    if (os === 'android') {
      reasons.push(
        webUsbSupported
          ? 'Android Chromium supports WebUSB over USB OTG; WebSerial is not exposed on Android.'
          : 'Android Chromium WebUSB API was not detected in this context.'
      );
      guidance.push({
        id: 'android-usb-otg',
        severity: 'info',
        title: 'Android USB OTG capture tips',
        detail:
          'Connect your target device via a USB OTG data cable and grant Android USB permission when prompted. Fastboot, Allwinner FEL, and USB DFU work directly; low-level vendor modes (Rockusb/EDL/BROM) require a desktop Companion Bridge.'
      });
    } else if (os === 'windows') {
      reasons.push(
        'Windows Chromium supports WebUSB/WebSerial, but kernel drivers (MTP, vendor CDC, Rockchip/MediaTek/Qualcomm) often claim USB interfaces.'
      );
      guidance.push({
        id: 'windows-winusb-bridge',
        severity: 'warning',
        title: 'Windows driver & Companion Bridge guidance',
        detail:
          'If WebUSB fails to claim your device interface on Windows, bind WinUSB with Zadig for Fastboot/FEL/DFU or run the Local Companion Bridge (`npm run bridge`).'
      });
    } else if (os === 'linux') {
      guidance.push({
        id: 'linux-udev-rules',
        severity: 'info',
        title: 'Linux USB permissions (udev)',
        detail:
          'Ensure your user belongs to the plugdev/dialout group or install udev rules for your SoC VID/PID so Chrome/Edge or the Companion Bridge can open the device without root.'
      });
    } else if (os === 'macos') {
      guidance.push({
        id: 'macos-usb-notes',
        severity: 'info',
        title: 'macOS direct USB & Companion Bridge',
        detail:
          'Fastboot, FEL, and DFU work directly in macOS Chrome/Edge. If macOS claims a serial or mass-storage interface, use the Local Companion Bridge.'
      });
    }
  } else {
    webUsbSupported = Boolean(effectiveEnv.hasWebUsb);
    webSerialSupported = Boolean(effectiveEnv.hasWebSerial);
    webHidSupported = Boolean(effectiveEnv.hasWebHid);
    if (!webUsbSupported && !webSerialSupported) {
      reasons.push('Browser engine could not be identified and WebUSB/WebSerial APIs are absent.');
      guidance.push({
        id: 'unknown-browser-fallback',
        severity: 'action',
        title: 'Use Companion Bridge or Chromium',
        detail:
          'Direct USB APIs are missing in this browser. Start the WebModder Companion Bridge or open this app in Chrome/Edge.'
      });
    }
  }

  let directUsbMode: BrowserCapabilities['directUsbMode'] = 'unsupported';
  if (webUsbSupported) {
    directUsbMode = 'full';
  } else if (webSerialSupported) {
    directUsbMode = 'serial-only';
  }

  const bridgeRecommended =
    !webUsbSupported || os === 'windows' || os === 'ios' || browser === 'firefox' || browser === 'safari';
  const bridgeRequiredForLowLevel = true;

  let summary: string;
  if (!isSecureContext) {
    summary = 'Direct USB disabled: insecure HTTP context. Use HTTPS/localhost or Companion Bridge.';
  } else if (os === 'ios') {
    summary = 'Direct USB unsupported on iOS/iPadOS WebKit. Use Desktop Companion Bridge or Bundle Lab.';
  } else if (directUsbMode === 'full' && os === 'windows') {
    summary =
      'Direct WebUSB & WebSerial available on Windows Chromium; Companion Bridge or WinUSB (Zadig) recommended for vendor modes.';
  } else if (directUsbMode === 'full') {
    summary = `Direct WebUSB (${webSerialSupported ? 'plus WebSerial' : 'OTG mode'}) available in ${browser} on ${os}.`;
  } else if (directUsbMode === 'serial-only') {
    summary = 'Only WebSerial is available; use Companion Bridge for binary WebUSB protocols.';
  } else {
    summary = `Direct WebUSB/WebSerial unavailable in ${browser} on ${os}. Use Companion Bridge or Chromium.`;
  }

  return {
    os,
    osBrand,
    browser,
    browserBrand,
    isMobile,
    isSecureContext,
    webUsbSupported,
    webSerialSupported,
    webHidSupported,
    directUsbMode,
    bridgeRecommended,
    bridgeRequiredForLowLevel,
    summary,
    reasons,
    guidance
  };
}
