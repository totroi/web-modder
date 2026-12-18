import type {
  BrowserBrand,
  BrowserCapabilities,
  OsBrand
} from '@web-modder/core';
import { formatBrowserLabel, formatOsLabel } from './plainLanguage';
import type {
  FallbackScenarioId,
  TailoredInstructionCard
} from './types';

export interface FallbackGuidanceContext {
  osBrand: OsBrand;
  browserBrand: BrowserBrand;
  origin?: string;
  bridgeUrl?: string;
  deviceLabel?: string;
  chipsetName?: string;
  errorDetail?: string;
}

function isLocalOrigin(origin?: string): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return true;
  }
}

function buildBridgeStartCommand(origin?: string): string {
  if (origin && !isLocalOrigin(origin)) {
    return `npm run bridge -- --allow-origin ${origin}`;
  }
  return 'npm run bridge';
}

function getCurrentPageUrl(origin?: string): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return window.location.href;
  }
  return origin || 'https://localhost:5173';
}

function describeAdvisoryDeviceMode(context: FallbackGuidanceContext): {
  modeDescription: string;
  switchSteps: string[];
} {
  const hintText = `${context.chipsetName ?? ''} ${context.errorDetail ?? ''} ${context.deviceLabel ?? ''}`.toLowerCase();

  if (hintText.includes('mass-storage') || hintText.includes('mass storage')) {
    return {
      modeDescription:
        'Your device is currently acting like a USB thumb drive (File Storage mode).',
      switchSteps: [
        'Unplug the USB cable from your device.',
        'Hold your device’s recovery or update button while plugging the USB cable back in (or restart into Fastboot / Bootloader mode from its menu).',
        'Click "Scan Again" once your device switches modes.'
      ]
    };
  }

  if (hintText.includes('mtp') || hintText.includes('media transfer')) {
    return {
      modeDescription:
        'Your device is currently in Media Transfer mode, which only shares photos and music folders.',
      switchSteps: [
        'On your device screen, open Settings -> System / Developer Options and turn on USB Debugging.',
        'If prompted on the device screen, tap "Allow USB Debugging".',
        'Start the WebModder Companion Helper on your computer, then click "Check Companion Helper".'
      ]
    };
  }

  if (hintText.includes('edl') || hintText.includes('9008') || hintText.includes('qualcomm')) {
    return {
      modeDescription:
        'Your device is in a factory emergency loader mode (Qualcomm EDL) that requires manufacturer-signed tools.',
      switchSteps: [
        'Hold the power button for 10–15 seconds to restart your device normally, or boot into Fastboot mode.',
        'If your device boots normally, turn on USB Debugging and connect with the WebModder Companion Helper.',
        'For emergency recovery only, use the manufacturer recovery tool for your exact model.'
      ]
    };
  }

  if (hintText.includes('brom') || hintText.includes('preloader') || hintText.includes('mediatek')) {
    return {
      modeDescription:
        'Your device is in a brief factory startup loader mode (MediaTek BROM) that closes after a couple of seconds.',
      switchSteps: [
        'Let the device finish booting normally or enter Fastboot mode.',
        'Turn on USB Debugging if available, then connect through the WebModder Companion Helper.',
        'Or try Practice Mode right now to test all steps safely without hardware risk.'
      ]
    };
  }

  if (hintText.includes('rockusb') || hintText.includes('rockchip') || hintText.includes('maskrom')) {
    return {
      modeDescription:
        'Your Rockchip device is in a special factory loader mode that web browsers cannot control directly.',
      switchSteps: [
        'Restart the device into normal mode with USB Debugging enabled, or switch it to Fastboot mode.',
        'Connect through the WebModder Companion Helper on your computer.',
        'Or try Practice Mode if you want to explore the workflow safely first.'
      ]
    };
  }

  return {
    modeDescription:
      'Your device is currently in a mode that does not allow safe reading or updating.',
    switchSteps: [
      'Restart your device into Fastboot, Update (DFU), or USB Debugging mode.',
      'Make sure you are using a USB data cable (not a charge-only cable).',
      'Click "Scan Again" or try the WebModder Companion Helper.'
    ]
  };
}

export function detectInitialEnvironmentFallback(
  caps: BrowserCapabilities
): FallbackScenarioId | null {
  if (!caps.isSecureContext) {
    return 'insecure-context';
  }
  if (caps.osBrand === 'ios') {
    return 'ios-unsupported';
  }
  if (!caps.webUsbSupported) {
    return 'unsupported-browser';
  }
  return null;
}

export function resolveFallbackGuidance(
  scenarioId: FallbackScenarioId,
  context: FallbackGuidanceContext
): TailoredInstructionCard {
  const osLabel = formatOsLabel(context.osBrand);
  const browserLabel = formatBrowserLabel(context.browserBrand);
  const bridgeCmd = buildBridgeStartCommand(context.origin);
  const pageUrl = getCurrentPageUrl(context.origin);

  switch (scenarioId) {
    case 'insecure-context':
      return {
        scenarioId,
        severity: 'action',
        title: 'Open WebModder on a secure web address (HTTPS)',
        summary:
          'Web browsers block USB connections on plain "http://" web pages to keep your devices safe.',
        steps: [
          'Change "http://" at the start of your browser address bar to "https://", or open WebModder at http://localhost.',
          'Reload the page so your browser unlocks USB device access.',
          'Want to look around right now? You can still open Practice Mode without a USB cable.'
        ],
        commandSnippet: 'http://localhost:5173',
        secondaryTip:
          'If you are opening WebModder on another computer on your home network, use an https:// address.',
        actions: [
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode (No Cable Needed)',
            primary: true
          },
          {
            id: 'copy-localhost',
            kind: 'copy-command',
            label: 'Copy Local Address',
            copyText: 'http://localhost:5173'
          }
        ]
      };

    case 'ios-unsupported':
      return {
        scenarioId,
        severity: 'warning',
        title: 'iPhone and iPad browsers cannot talk to USB cables directly',
        summary:
          'Apple does not allow Safari or other iPhone/iPad browsers to connect to USB mod cables. You can still practice every step here or open saved .zip backups.',
        steps: [
          'Tap "Try Practice Mode" below to walk through every step right here on your iPhone or iPad.',
          'When you are ready to connect a real USB cable, open WebModder in Chrome or Edge on a Windows PC, Mac, or Chromebook.',
          'You can also save or share backup .zip files between devices anytime.'
        ],
        secondaryTip:
          'Every browser on iOS (including Chrome on iPhone/iPad) has the same Apple USB restriction.',
        actions: [
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode (No Cable Needed)',
            primary: true
          },
          {
            id: 'copy-link',
            kind: 'copy-link',
            label: 'Copy Link for Your Computer',
            copyText: pageUrl
          }
        ]
      };

    case 'unsupported-browser': {
      const isAndroid = context.osBrand === 'android';
      const terminalHint =
        context.osBrand === 'windows'
          ? 'Open Command Prompt or PowerShell in the WebModder folder and run:'
          : 'Open Terminal in the WebModder folder and run:';

      return {
        scenarioId,
        severity: 'action',
        title: `${browserLabel} on ${osLabel} does not support direct USB`,
        summary: isAndroid
          ? `${browserLabel} on Android cannot access USB ports directly. Open this page in Google Chrome for Android to plug in with a USB OTG adapter.`
          : `${browserLabel} on ${osLabel} blocks direct USB access. You can either open WebModder in Google Chrome / Microsoft Edge, or start the WebModder Companion Helper.`,
        steps: isAndroid
          ? [
              'Copy this page link using the button below.',
              'Open Google Chrome on your Android phone or tablet and paste the link.',
              'Plug in your USB OTG cable and tap "Find & Connect My Device".'
            ]
          : [
              'Option 1 (Fastest): Copy this link and open it in Google Chrome or Microsoft Edge.',
              `Option 2: Keep using ${browserLabel} by starting the WebModder Companion Helper on your ${osLabel} computer. ${terminalHint}`,
              'Once the Companion Helper is running, click "Use Companion Helper" below.'
            ],
        ...(isAndroid ? {} : { commandSnippet: bridgeCmd }),
        secondaryTip:
          'Or click "Try Practice Mode" to explore the full 5-step process safely without a USB cable.',
        actions: isAndroid
          ? [
              {
                id: 'copy-link',
                kind: 'copy-link',
                label: 'Copy Link for Chrome',
                primary: true,
                copyText: pageUrl
              },
              {
                id: 'practice-mode',
                kind: 'try-practice-mode',
                label: 'Try Practice Mode'
              }
            ]
          : [
              {
                id: 'use-bridge',
                kind: 'switch-to-bridge',
                label: 'Use Companion Helper',
                primary: true
              },
              {
                id: 'copy-link',
                kind: 'copy-link',
                label: 'Copy Link for Chrome / Edge',
                copyText: pageUrl
              },
              {
                id: 'practice-mode',
                kind: 'try-practice-mode',
                label: 'Try Practice Mode'
              }
            ]
      };
    }

    case 'permission-cancelled': {
      const browserTip =
        context.browserBrand === 'brave'
          ? 'If using Brave Browser and no popup appears, click the Brave Shields lion icon in the address bar and allow permissions for this site.'
          : context.osBrand === 'android'
            ? 'On Android, make sure your USB OTG adapter is plugged in firmly and tap "OK" if Android asks to open Chrome for the USB device.'
            : `In ${browserLabel}, look near the top-left of your screen for the small USB device picker box.`;

      return {
        scenarioId,
        severity: 'info',
        title: 'No device was selected — or the popup list was empty',
        summary: `To keep your computer safe, ${browserLabel} asks you to choose your device in its popup. If the popup list was completely empty, many car media screens keep their front USB port in Flash-Drive mode while turned on, so a laptop plugged into that port won’t show up until the unit enters USB Recovery mode or you load a file from a USB stick / microSD card.`,
        steps: [
          'If you saw your device in the popup and closed it by mistake: click "Find & Connect My Device", pick your device, and click Connect.',
          'If the popup list was empty (fixed-menu / CarPlay / MP5 car radio): export config or copy firmware files onto a USB flash drive / microSD card, then click "Load Firmware / Config File" below.',
          'Or check if your radio has a rear USB service port or microSD slot for USB Recovery Mode, and use the Companion Helper instead.'
        ],
        secondaryTip: `${browserTip} Car Bluetooth is audio-only and cannot transfer firmware.`,
        actions: [
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Find & Connect My Device',
            primary: true
          },
          {
            id: 'scan-all-usb',
            kind: 'scan-all-usb',
            label: 'Show ALL USB Devices (Any Brand)'
          },
          {
            id: 'use-offline',
            kind: 'switch-to-offline',
            label: 'Load Firmware / Config File'
          },
          {
            id: 'use-bridge',
            kind: 'switch-to-bridge',
            label: 'Use Companion Helper'
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode Instead'
          }
        ]
      };
    }

    case 'windows-driver-locked':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Windows is holding onto your USB cable',
        summary:
          'Windows automatically grabbed your device with a built-in driver, so your browser cannot talk to it directly yet.',
        steps: [
          'Path A (Easiest): Start the WebModder Companion Helper on your Windows PC using the command below, then click "Use Companion Helper".',
          'Path B (Direct Browser USB): Download and open the free Zadig USB tool -> click Options -> List All Devices -> pick ONLY your target device (never your mouse or keyboard!) -> select WinUSB -> click Replace Driver.',
          'Unplug the USB cable, plug it back in, and try connecting again.'
        ],
        commandSnippet: bridgeCmd,
        secondaryTip:
          'Safety tip for Zadig: double-check the device name before replacing a driver so you never replace your mouse, keyboard, or webcam driver.',
        actions: [
          {
            id: 'use-bridge',
            kind: 'switch-to-bridge',
            label: 'Use Companion Helper (Easiest)',
            primary: true
          },
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Try Direct USB Again'
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode'
          }
        ]
      };

    case 'linux-udev-permission':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Linux needs permission to open this USB device',
        summary: `Linux blocks normal user accounts from opening USB flash devices until a permission rule is added for ${browserLabel}.`,
        steps: [
          'Open a Terminal window on your Linux computer.',
          'Add a USB permission rule (or add your user to the plugdev group) and reload rules with the command below.',
          'Unplug your USB cable, plug it back in, and click "Find & Connect My Device".'
        ],
        commandSnippet:
          'echo \'SUBSYSTEM=="usb", MODE="0666", GROUP="plugdev"\' | sudo tee /etc/udev/rules.d/99-webmodder.rules && sudo udevadm control --reload-rules && sudo udevadm trigger',
        secondaryTip:
          'Prefer not to edit system rules? You can also run the WebModder Companion Helper with sudo or proper udev permissions.',
        actions: [
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Scan Again After Replugging',
            primary: true
          },
          {
            id: 'copy-udev',
            kind: 'copy-command',
            label: 'Copy Linux Command',
            copyText:
              'echo \'SUBSYSTEM=="usb", MODE="0666", GROUP="plugdev"\' | sudo tee /etc/udev/rules.d/99-webmodder.rules && sudo udevadm control --reload-rules && sudo udevadm trigger'
          },
          {
            id: 'use-bridge',
            kind: 'switch-to-bridge',
            label: 'Use Companion Helper'
          }
        ]
      };

    case 'macos-driver-locked':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Your Mac is already using this USB connection',
        summary:
          'macOS claimed the USB port for a built-in driver, which blocks direct browser access. The WebModder Companion Helper works around this cleanly.',
        steps: [
          'Open the Terminal app on your Mac.',
          'Make sure the USB helper tools are installed (Homebrew command below) and start the Companion Helper.',
          'Click "Use Companion Helper" below and paste the pairing code printed in Terminal.'
        ],
        commandSnippet: `brew install android-platform-tools dfu-util sunxi-tools && ${bridgeCmd}`,
        secondaryTip:
          'For Allwinner F133 / Melis car screens in USB Recovery mode, also install xfel (github.com/xboot/xfel). If tools are already installed, just run "npm run bridge".',
        actions: [
          {
            id: 'use-bridge',
            kind: 'switch-to-bridge',
            label: 'Use Companion Helper',
            primary: true
          },
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Try Direct USB Again'
          }
        ]
      };

    case 'chromeos-usb-blocked':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Chromebook USB access was paused',
        summary:
          'ChromeOS or the Linux (Crostini) container is currently holding this USB device so WebModder cannot open it.',
        steps: [
          'If a Chromebook popup asked whether to share the device with Linux, choose ChromeOS (or cancel sharing with Linux).',
          'Unplug the USB cable from your Chromebook, wait 3 seconds, and plug it back in.',
          'Click "Find & Connect My Device" and choose your device from the popup.'
        ],
        secondaryTip:
          'Check Chromebook Settings -> Developers -> Linux development environment -> Manage USB devices if it stays locked.',
        actions: [
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Find & Connect My Device',
            primary: true
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode'
          }
        ]
      };

    case 'bridge-unreachable':
      return {
        scenarioId,
        severity: 'action',
        title: 'WebModder Companion Helper is not running yet',
        summary: `We could not reach the Companion Helper on ${context.bridgeUrl || 'your computer'}. Start it in a terminal window and click Check Again.`,
        steps: [
          `Open a terminal window on your ${osLabel} computer inside the WebModder folder.`,
          'Copy and run the Companion Helper command shown below. Leave that window open.',
          'Click "Check Companion Helper Again" below once it prints the Pairing Token.'
        ],
        commandSnippet: bridgeCmd,
        secondaryTip:
          'Want to try the app without installing or running anything locally? Click "Try Practice Mode".',
        actions: [
          {
            id: 'check-bridge',
            kind: 'check-bridge',
            label: 'Check Companion Helper Again',
            primary: true
          },
          {
            id: 'download-helper',
            kind: 'download-helper',
            label: 'Download 1-Click Helper Script'
          },
          {
            id: 'copy-bridge-cmd',
            kind: 'copy-command',
            label: 'Copy Helper Command',
            copyText: bridgeCmd
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode'
          }
        ]
      };

    case 'bridge-auth-invalid':
      return {
        scenarioId,
        severity: 'error',
        title: 'The Companion Helper pairing code did not match',
        summary:
          'Your Companion Helper uses a secret pairing code so no other website can touch your USB devices.',
        steps: [
          'Look at the Companion Helper terminal window on your computer.',
          'Copy the Pairing Token shown there (the long letters-and-numbers code).',
          'Paste it into the Pairing Code box and click "Check & Connect Companion Helper".'
        ],
        secondaryTip:
          'If you restarted the Companion Helper, it creates a brand-new pairing code every time it starts.',
        actions: [
          {
            id: 'focus-token',
            kind: 'focus-bridge-token',
            label: 'Enter Pairing Code',
            primary: true
          },
          {
            id: 'check-bridge',
            kind: 'check-bridge',
            label: 'Check Companion Helper'
          }
        ]
      };

    case 'adb-unauthorized':
      return {
        scenarioId,
        severity: 'action',
        title: 'Tap "Allow USB Debugging" on your device screen',
        summary:
          'Your device is asking you to confirm it trusts this computer before WebModder can read your backup.',
        steps: [
          'Look at your device screen (your car screen, phone, or tablet).',
          'Tap "Allow" or "Allow USB Debugging" on the popup window.',
          'Check "Always allow from this computer" if shown, then click "Try Again" below.'
        ],
        secondaryTip:
          'If you do not see the popup, unplug the USB cable, plug it back in, and unlock your device screen.',
        actions: [
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Try Again',
            primary: true
          }
        ]
      };

    case 'advisory-only-device': {
      const advisory = describeAdvisoryDeviceMode(context);
      const namePart = context.deviceLabel ? `"${context.deviceLabel}"` : 'your device';
      return {
        scenarioId,
        severity: 'warning',
        title: `${namePart} needs to switch USB modes before backup`,
        summary: `${advisory.modeDescription} For your safety, WebModder never guesses or fakes backups in this mode.`,
        steps: advisory.switchSteps,
        secondaryTip:
          'Want to practice first without changing modes on your real hardware? Switch to Practice Mode anytime.',
        actions: [
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Scan Again',
            primary: true
          },
          {
            id: 'use-bridge',
            kind: 'switch-to-bridge',
            label: 'Try Companion Helper'
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode'
          }
        ]
      };
    }

    case 'no-readable-partitions':
      return {
        scenarioId,
        severity: 'info',
        title: 'This connection can read device info only (no firmware backup)',
        summary:
          'Your device answered with its screen, memory, and hardware details, but this USB mode does not allow copying full software areas off the device.',
        steps: [
          'Click "Continue to Step 4: Save Hardware Report" to download your device info report.',
          'Installing updates in Step 5 stays safely locked until a full safety backup can be saved.',
          'To save a full firmware backup, restart your device in Fastboot or Update (DFU) mode, or connect using the Companion Helper.'
        ],
        secondaryTip:
          'Keeping flashing locked when a backup is missing protects your device from getting stuck.',
        actions: [
          {
            id: 'export-report',
            kind: 'export-report',
            label: 'Continue & Save Hardware Report',
            primary: true
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Full Flow in Practice Mode'
          }
        ]
      };

    case 'readback-unsupported':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Your device blocked copying files over this mode',
        summary:
          'Some devices lock reading files back from their startup menu. We stopped cleanly without changing anything on your device.',
        steps: [
          'Try connecting through the WebModder Companion Helper instead.',
          'Or restart your device into a recovery/update mode that allows backups.',
          'You can also try Practice Mode to see how full backups and mods work.'
        ],
        actions: [
          {
            id: 'use-bridge',
            kind: 'switch-to-bridge',
            label: 'Try Companion Helper',
            primary: true
          },
          {
            id: 'retry-op',
            kind: 'retry-operation',
            label: 'Try Reading Again'
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode'
          }
        ]
      };

    case 'no-device-found':
      return {
        scenarioId,
        severity: 'info',
        title: 'No matching USB device was found yet',
        summary:
          'Let’s quickly check your USB cable and device power so your computer can spot it.',
        steps: [
          'Make sure you are using a USB data cable — many charging cables only carry power and cannot send data.',
          'Check that your device is turned on (or booted into Fastboot / Update mode) and plugged firmly into your computer.',
          'Try a different USB port directly on your computer (avoid loose USB hubs), then click "Scan Again".'
        ],
        secondaryTip:
          'Just testing WebModder? Click "Try Practice Mode" to use built-in virtual devices with no cable needed.',
        actions: [
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Scan Again',
            primary: true
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode (No Cable Needed)'
          }
        ]
      };

    case 'disconnected-mid-write':
      return {
        scenarioId,
        severity: 'error',
        title: 'USB cable disconnected — do not turn off device power!',
        summary:
          'The USB connection dropped while installing your update. Keep your device powered on so we can safely finish or restore your original backup.',
        steps: [
          'Do NOT turn off or unplug power from your device.',
          'Plug the USB data cable firmly back into both your device and your computer.',
          'Reconnect your device and click "Restore Original Backup" to put everything back safely.'
        ],
        secondaryTip:
          'Your original backup saved in Step 2 is safe and ready to restore.',
        actions: [
          {
            id: 'restore-backup',
            kind: 'restore-backup',
            label: 'Restore Original Backup',
            primary: true
          },
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Reconnect Device'
          }
        ]
      };

    case 'checksum-mismatch':
      return {
        scenarioId,
        severity: 'error',
        title: 'Safety fingerprint check caught a mismatch',
        summary:
          'After writing, the safety check saw that the data on the device did not match your file. This usually happens with a loose or overly long USB cable.',
        steps: [
          'Keep your device turned on and check that the USB cable is plugged in tightly.',
          'Switch to a shorter, high-quality USB data cable plugged directly into your computer.',
          'Click "Restore Original Backup" to return your device to its original working state, or try installing again.'
        ],
        actions: [
          {
            id: 'restore-backup',
            kind: 'restore-backup',
            label: 'Restore Original Backup',
            primary: true
          },
          {
            id: 'retry-op',
            kind: 'retry-operation',
            label: 'Try Safety Install Again'
          }
        ]
      };

    case 'operation-timeout':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Your device took too long to answer',
        summary:
          'The device did not respond in time, so WebModder stopped safely to prevent a stuck screen.',
        steps: [
          'Check that your device screen is awake and powered on.',
          'Unplug the USB cable, plug it firmly back in, and wait 3 seconds.',
          'Click "Try Again" below.'
        ],
        actions: [
          {
            id: 'retry-op',
            kind: 'retry-operation',
            label: 'Try Again',
            primary: true
          },
          {
            id: 'retry-scan',
            kind: 'retry-scan',
            label: 'Scan for Device'
          }
        ]
      };

    case 'operation-cancelled':
      return {
        scenarioId,
        severity: 'info',
        title: 'Stopped safely at your request',
        summary:
          'You cancelled the current step, and WebModder closed the transfer cleanly.',
        steps: [
          'Nothing else is running in the background.',
          'When you are ready, click "Try Again" to start this step over.'
        ],
        actions: [
          {
            id: 'retry-op',
            kind: 'retry-operation',
            label: 'Try Again',
            primary: true
          }
        ]
      };

    case 'unknown-error':
      return {
        scenarioId,
        severity: 'warning',
        title: 'Something unexpected interrupted this step',
        summary:
          'Your device connection ran into an unexpected hiccup. No worries — check your cable and try again.',
        steps: [
          'Check that your USB cable is plugged in securely at both ends.',
          'Make sure your device is turned on and not locked or asleep.',
          'Click "Try Again", or switch to Practice Mode if you just want to explore.'
        ],
        ...(context.errorDetail ? { secondaryTip: `More info: ${context.errorDetail}` } : {}),
        actions: [
          {
            id: 'retry-op',
            kind: 'retry-operation',
            label: 'Try Again',
            primary: true
          },
          {
            id: 'practice-mode',
            kind: 'try-practice-mode',
            label: 'Try Practice Mode'
          }
        ]
      };
  }
}
