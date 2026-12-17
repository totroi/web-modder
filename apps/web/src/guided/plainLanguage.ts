import type {
  ArtifactKind,
  ArtifactSafetyClass,
  BrowserBrand,
  ChipsetMatch,
  DiscoveredDevice,
  HardwareConstraints,
  OsBrand,
  PartitionConstraint,
  ValidationCheck,
  ValidationReport
} from '@web-modder/core';
import { formatBytes } from '../utils/format';
import type {
  FriendlyDeviceSpecs,
  FriendlyDeviceSummary,
  FriendlyPartitionSummary,
  FriendlySafetyBadge,
  GuidedDeviceBuckets,
  PartitionGroup,
  PlainSafetyCheck
} from './types';

export function formatBrowserLabel(brand: BrowserBrand): string {
  switch (brand) {
    case 'chrome':
      return 'Google Chrome';
    case 'edge':
      return 'Microsoft Edge';
    case 'brave':
      return 'Brave Browser';
    case 'opera':
      return 'Opera Browser';
    case 'chromium':
      return 'Chromium Browser';
    case 'firefox':
      return 'Mozilla Firefox';
    case 'safari':
      return 'Safari';
    case 'webkit-ios':
      return 'iPhone / iPad Safari';
    case 'unknown':
      return 'Your Web Browser';
  }
}

export function formatOsLabel(brand: OsBrand): string {
  switch (brand) {
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'Mac (macOS)';
    case 'linux':
      return 'Linux';
    case 'chromeos':
      return 'Chromebook (ChromeOS)';
    case 'android':
      return 'Android';
    case 'ios':
      return 'iPhone / iPad (iOS)';
    case 'unknown':
      return 'Your Computer';
  }
}

export function formatFriendlyDeviceCategory(
  category: ChipsetMatch['deviceCategory']
): string {
  switch (category) {
    case 'car-head-unit':
      return 'Car Media Screen';
    case 'carplay-dongle':
      return 'CarPlay Adapter Dongle';
    case 'android-device':
      return 'Android Device';
    case 'embedded-mcu':
      return 'Smart Device Controller';
    case 'generic-usb':
      return 'USB Device';
    case 'unknown':
      return 'Other USB Item';
  }
}

function stripRawHexJargon(text: string): string {
  return text
    .replace(/\(\s*VID[^)]*\)/gi, '')
    .replace(/\b0x[0-9a-f]+\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function formatFriendlyDeviceTitle(device: DiscoveredDevice): string {
  const productName = device.usb.productName?.trim();
  if (productName && !/^unknown/i.test(productName)) {
    const cleaned = stripRawHexJargon(productName);
    if (cleaned) {
      return cleaned;
    }
  }

  const categoryLabel = formatFriendlyDeviceCategory(device.chipset.deviceCategory);
  if (
    device.chipset.socFamily &&
    device.chipset.socFamily !== 'Unknown' &&
    !/^generic/i.test(device.chipset.socFamily)
  ) {
    const family = stripRawHexJargon(device.chipset.socFamily);
    if (family) {
      return `${categoryLabel} (${family})`;
    }
  }

  return categoryLabel;
}

export function formatFriendlyDeviceDescription(device: DiscoveredDevice): string {
  if (device.transportKind === 'simulated') {
    if (device.id.includes('sunplus') || device.chipset.protocol === 'cdc-acm') {
      return 'Virtual dongle for practicing device info checks (read-only settings).';
    }
    return 'Virtual practice device for safely testing backups, mods, and USB updates.';
  }

  if (device.chipset.supportLevel === 'advisory-only') {
    return 'Currently in a special recovery or file mode — follow the steps above to switch modes before backing up.';
  }

  return 'Ready to read device info, save a safety backup, and install verified updates.';
}

const FRIENDLY_PARTITION_MAP: Record<string, string> = {
  app_carplay: 'CarPlay App',
  oem_car_apk: 'Car Screen Apps',
  config: 'Saved Settings',
  carplay_ui: 'Screen Interface',
  rootfs: 'Device System',
  system: 'Main System Software',
  kernel: 'Startup Kernel',
  boot: 'Startup Kernel',
  boot0: 'Startup Loader (Protected)',
  uboot: 'Startup Loader (Protected)',
  spl: 'Startup Loader (Protected)',
  brom: 'Permanent Chip Memory (Locked)',
  firmware: 'Device Firmware',
  nvram: 'Device Calibration Memory'
};

export function formatFriendlyPartitionName(
  name: string,
  kind?: ArtifactKind
): string {
  const key = name.trim().toLowerCase();
  const direct = FRIENDLY_PARTITION_MAP[key];
  if (direct) {
    return direct;
  }

  if (kind) {
    switch (kind) {
      case 'software':
        return `App Area (${name})`;
      case 'config':
        return `Saved Settings (${name})`;
      case 'rootfs':
        return `Device System (${name})`;
      case 'kernel':
        return `Startup Kernel (${name})`;
      case 'bootloader':
        return `Startup Loader (${name})`;
      case 'firmware':
        return `Device Firmware (${name})`;
      case 'nvram':
        return `Calibration Memory (${name})`;
      case 'full-flash':
        return 'Full Device Memory';
    }
  }

  return name
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function getPartitionSafetyClass(partition: PartitionConstraint): ArtifactSafetyClass {
  if (partition.immutable) return 'immutable';
  if (partition.protected) return 'protected';
  if (!partition.writable) return 'read-only';
  return 'safe-to-mod';
}

export function formatFriendlySafetyBadge(
  safetyClass: ArtifactSafetyClass
): FriendlySafetyBadge {
  switch (safetyClass) {
    case 'safe-to-mod':
      return {
        safetyClass,
        label: 'Safe to customize',
        tone: 'ok',
        description: 'You can safely back up and customize this area.'
      };
    case 'protected':
      return {
        safetyClass,
        label: 'Locked for safety',
        tone: 'warn',
        description: 'Protected startup area so your device always turns on properly.'
      };
    case 'immutable':
      return {
        safetyClass,
        label: 'Cannot be changed',
        tone: 'muted',
        description: 'Built permanently into the chip at the factory. Backup only.'
      };
    case 'read-only':
      return {
        safetyClass,
        label: 'Backup only',
        tone: 'muted',
        description: 'You can save a backup copy, but updates cannot be installed here.'
      };
  }
}

export function summarizeFriendlyPartition(
  partition: PartitionConstraint
): FriendlyPartitionSummary {
  const safetyClass = getPartitionSafetyClass(partition);
  return {
    name: partition.name,
    friendlyName: formatFriendlyPartitionName(partition.name, partition.kind),
    kind: partition.kind,
    safetyClass,
    safetyBadge: formatFriendlySafetyBadge(safetyClass),
    readable: partition.readable,
    writable: partition.writable,
    maxBytes: partition.maxBytes
  };
}

export function groupPartitionsBySafety(
  partitions: PartitionConstraint[]
): PartitionGroup[] {
  const customizable: PartitionConstraint[] = [];
  const readOnly: PartitionConstraint[] = [];
  const protectedList: PartitionConstraint[] = [];

  for (const part of partitions) {
    const safety = getPartitionSafetyClass(part);
    if (safety === 'safe-to-mod') {
      customizable.push(part);
    } else if (safety === 'read-only') {
      readOnly.push(part);
    } else {
      protectedList.push(part);
    }
  }

  const groups: PartitionGroup[] = [];
  if (customizable.length > 0) {
    groups.push({
      id: 'customizable',
      title: 'Safe to Customize',
      description: 'Apps, settings, and customizable areas on your device.',
      partitions: customizable
    });
  }
  if (readOnly.length > 0) {
    groups.push({
      id: 'read-only',
      title: 'Backup Only',
      description: 'Areas you can save safely but cannot edit.',
      partitions: readOnly
    });
  }
  if (protectedList.length > 0) {
    groups.push({
      id: 'protected',
      title: 'Locked for Safety',
      description: 'Essential startup areas protected so your device never gets stuck.',
      partitions: protectedList
    });
  }
  return groups;
}

export function formatFriendlyDeviceSpecs(
  constraints: HardwareConstraints
): FriendlyDeviceSpecs {
  const rawTitle = constraints.identity.product?.trim();
  const deviceTitle =
    rawTitle && !/^unknown/i.test(rawTitle)
      ? stripRawHexJargon(rawTitle)
      : `${constraints.identity.socFamily || 'Connected'} Device`;

  const deviceTypeLabel =
    constraints.identity.socFamily && constraints.identity.socFamily !== 'Unknown'
      ? `${constraints.identity.socFamily} Device`
      : 'Connected USB Device';

  const screenSize = constraints.display
    ? `${constraints.display.widthPx} × ${constraints.display.heightPx}`
    : 'Not reported (no screen info)';

  const storageSpace =
    constraints.storage.totalBytes > 0
      ? formatBytes(constraints.storage.totalBytes)
      : 'Not reported';

  const memorySize =
    constraints.memory.ramBytes > 0
      ? formatBytes(constraints.memory.ramBytes)
      : 'Not reported';

  const customizableCount = constraints.partitions.filter(
    (p) => getPartitionSafetyClass(p) === 'safe-to-mod'
  ).length;
  const readableCount = constraints.partitions.filter((p) => p.readable).length;

  let safetyStatus: string;
  if (readableCount === 0) {
    safetyStatus = 'Info-only connection (backup & customization disabled)';
  } else if (customizableCount > 0) {
    safetyStatus = `Ready (${customizableCount} customizable area${customizableCount === 1 ? '' : 's'} with safety checks)`;
  } else {
    safetyStatus = 'Backup-only (all areas are locked for safety)';
  }

  const bootloaderStatus = constraints.bootloader.locked
    ? 'Locked by manufacturer'
    : 'Unlocked & ready for safe updates';

  return {
    deviceTitle,
    deviceTypeLabel,
    screenSize,
    storageSpace,
    memorySize,
    safetyStatus,
    bootloaderStatus
  };
}

function translateSingleCheck(
  check: ValidationCheck,
  partitionName: string,
  constraints: HardwareConstraints
): PlainSafetyCheck {
  const friendlyArea = formatFriendlyPartitionName(partitionName);
  const partition = constraints.partitions.find((p) => p.name === partitionName);

  switch (check.id) {
    case 'target-identity-match':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Right Device Match',
        explanation: check.passed
          ? 'This update matches your connected device.'
          : 'This file is meant for a different device model.',
        fixAction: check.passed
          ? undefined
          : 'Choose a file made for your exact connected device, or create a new customization in Step 3.'
      };

    case 'partition-exists':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Device Area Found',
        explanation: check.passed
          ? `Found "${friendlyArea}" on your device.`
          : `Your device does not have an area called "${friendlyArea}".`,
        fixAction: check.passed
          ? undefined
          : 'Go back to Step 3 and pick one of the available areas listed for your device.'
      };

    case 'partition-writable':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Area Allows Updates',
        explanation: check.passed
          ? `"${friendlyArea}" allows safe updates.`
          : partition?.immutable
            ? `"${friendlyArea}" is permanently locked by the chip maker and can never be changed.`
            : `"${friendlyArea}" is read-only and cannot be modified.`,
        fixAction: check.passed
          ? undefined
          : 'Go back to Step 3 and select a green "Safe to customize" area instead.'
      };

    case 'protected-partition-guard':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Startup Protection Check',
        explanation: check.passed
          ? `"${friendlyArea}" is not a protected startup area.`
          : `"${friendlyArea}" controls how your device starts up, so Guided Mode keeps it locked for safety.`,
        fixAction: check.passed
          ? undefined
          : 'Pick a safe app or settings area in Step 3 (like CarPlay App or Saved Settings).'
      };

    case 'size-within-limit': {
      const isEmptyPayload = !check.passed && (/\bempty\b/i.test(check.message) || /\b0\s*bytes\b/i.test(check.message));
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'File Size Fits Safely',
        explanation: check.passed
          ? partition
            ? `Your update fits comfortably inside the ${formatBytes(partition.maxBytes)} limit.`
            : 'Your update fits comfortably inside the space limit.'
          : isEmptyPayload
            ? 'This file is empty (0 bytes). Choose a non-empty update file to install.'
            : partition
              ? `This file is too big for "${friendlyArea}" (maximum allowed is ${formatBytes(partition.maxBytes)}).`
              : `This file does not fit inside "${friendlyArea}".`,
        fixAction: check.passed
          ? undefined
          : isEmptyPayload
            ? 'Choose a non-empty update file, or build a safe customization in Step 3.'
            : 'Use a smaller file, remove extra files from your .zip, or build a safe customization in Step 3.'
      };
    }

    case 'alignment-check':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Fits Device Memory Blocks Cleanly',
        explanation: check.passed
          ? "Your file lines up cleanly with your device's memory blocks."
          : "This file size does not line up cleanly with your device's memory blocks.",
        fixAction: check.passed
          ? undefined
          : 'Go back to Step 3 and use the built-in Safe Customization helper, which automatically lines up memory blocks for you.'
      };

    case 'checksum-integrity':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Safety Fingerprint Check',
        explanation: check.passed
          ? 'File safety fingerprint verified — no damaged or altered bytes.'
          : 'The file safety fingerprint did not match what was expected.',
        fixAction: check.passed
          ? undefined
          : 'Download or build the customization again in Step 3 before installing.'
      };

    case 'backup-present-guard':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Original Safety Backup Ready',
        explanation: check.passed
          ? `Verified original backup for "${friendlyArea}" is safely saved.`
          : `No verified safety backup was found for "${friendlyArea}" on this device yet.`,
        fixAction: check.passed
          ? undefined
          : 'Go to Step 2 to save a safety backup first, or load a matching .zip backup file from your computer.'
      };

    case 'format-magic-check':
      return {
        id: check.id,
        passed: check.passed,
        severity: check.severity,
        label: 'Correct File Format',
        explanation: check.passed
          ? `The file format is right for "${friendlyArea}".`
          : `This file does not have the right file header for "${friendlyArea}".`,
        fixAction: check.passed
          ? undefined
          : 'Pick a file built specifically for this area, or use Step 3 to create a valid customization.'
      };
  }
}

export function translateValidationChecks(
  report: ValidationReport,
  constraints: HardwareConstraints,
  partitionName?: string
): PlainSafetyCheck[] {
  const inferredPartition =
    partitionName ??
    (() => {
      const prefix = 'FLASH ';
      const phrase = report.expectedConfirmationPhrase;
      const onIdx = phrase.lastIndexOf(' ON ');
      if (phrase.startsWith(prefix) && onIdx > prefix.length) {
        return phrase.slice(prefix.length, onIdx);
      }
      return constraints.partitions[0]?.name ?? 'partition';
    })();

  return report.checks.map((check) =>
    translateSingleCheck(check, inferredPartition, constraints)
  );
}

export function partitionDiscoveredDevices(
  devices: DiscoveredDevice[]
): GuidedDeviceBuckets {
  const targetDevices: DiscoveredDevice[] = [];
  const otherUsbItems: DiscoveredDevice[] = [];
  const summaries: Record<string, FriendlyDeviceSummary> = {};

  for (const device of devices) {
    const isPracticeDevice = device.transportKind === 'simulated';
    const isHostPeripheral =
      device.transportKind !== 'simulated' &&
      device.chipset.supportLevel === 'advisory-only' &&
      device.chipset.deviceCategory === 'unknown';

    let supportTone: FriendlyDeviceSummary['supportTone'];
    let supportLabel: string;

    if (isPracticeDevice) {
      supportTone = 'ok';
      supportLabel = 'Practice Device (Safe Sandbox)';
    } else if (device.chipset.supportLevel === 'direct-supported') {
      supportTone = 'ok';
      supportLabel = 'Ready over USB';
    } else if (device.chipset.supportLevel === 'bridge-supported') {
      supportTone = 'info';
      supportLabel = 'Ready via Companion Helper';
    } else {
      supportTone = 'warn';
      supportLabel = isHostPeripheral
        ? 'Not a flashable device'
        : 'Needs mode switch';
    }

    summaries[device.id] = {
      deviceId: device.id,
      title: formatFriendlyDeviceTitle(device),
      categoryLabel: formatFriendlyDeviceCategory(device.chipset.deviceCategory),
      description: formatFriendlyDeviceDescription(device),
      supportTone,
      supportLabel,
      isPracticeDevice,
      isHostPeripheral,
      chipset: device.chipset
    };

    if (isHostPeripheral) {
      otherUsbItems.push(device);
    } else {
      targetDevices.push(device);
    }
  }

  return {
    targetDevices,
    otherUsbItems,
    summaries
  };
}
