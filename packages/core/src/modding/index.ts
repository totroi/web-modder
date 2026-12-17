import { unzipSync, zipSync, type Zippable } from 'fflate';
import type { OsBrand } from '../capabilities/index.js';
import { sha256Hex } from '../capture/sha256.js';
import type { ProtocolKind, ProtocolSupportLevel } from '../chipsets/index.js';
import { TransportError, type TransportKind } from '../transports/types.js';
import type { ArtifactKind, PartitionConstraint } from '../types/index.js';

export type ArtifactSafetyClass = 'safe-to-mod' | 'protected' | 'immutable' | 'read-only';

export interface ArtifactInspectionSummary {
  name: string;
  kind: ArtifactKind;
  safetyClass: ArtifactSafetyClass;
  sizeBytes: number;
  maxBytes: number;
  eraseBlockBytes: number;
  filesystem: NonNullable<PartitionConstraint['filesystem']> | 'unknown';
  magicDetected: string;
  zipEntries?: string[];
  textPreview?: string;
  supportsInAppBuild: boolean;
  summary: string;
}

export interface InspectArtifactOptions {
  fileName?: string;
  isSimulatedDevice?: boolean;
}

export interface BuildSafeModOptions {
  partition: PartitionConstraint;
  originalBytes?: Uint8Array;
  isSimulatedDevice?: boolean;
  deviceId?: string;
  fileName?: string;
  modName?: string;
  note?: string;
  customConfig?: Record<string, unknown>;
  configText?: string;
  alignToEraseBlock?: boolean;
}

export interface PreparedModPackage {
  partitionName: string;
  fileName: string;
  payload: Uint8Array;
  sha256: string;
  expectedSha256: string;
  modType: 'zip-repack' | 'config-update' | 'simulated-pattern';
  alignedBytes: number;
  zipEntries?: string[];
  summary: string;
}

export type FailureScenarioId =
  | 'permission-cancelled'
  | 'windows-driver-locked'
  | 'linux-udev-permission'
  | 'macos-driver-locked'
  | 'chromeos-usb-blocked'
  | 'bridge-auth-invalid'
  | 'adb-unauthorized'
  | 'advisory-only-device'
  | 'readback-unsupported'
  | 'disconnected-mid-write'
  | 'checksum-mismatch'
  | 'operation-timeout'
  | 'operation-cancelled'
  | 'unknown-error';

export interface FailureClassification {
  scenarioId: FailureScenarioId;
  title: string;
  plainSummary: string;
  retryable: boolean;
}

export interface ClassifyFailureContext {
  osBrand?: OsBrand;
  transportKind?: TransportKind;
  stage?: 'connect' | 'identify' | 'read' | 'write' | 'verify' | 'bridge-auth' | string;
  supportLevel?: ProtocolSupportLevel;
  protocol?: ProtocolKind;
}

const textEncoder = new TextEncoder();
const textDecoderFatal = new TextDecoder('utf-8', { fatal: true });

const FIXED_ZIP_MTIME = new Date('2025-01-01T00:00:00.000Z');
const ALIGN_PAD_ENTRY = '.webmodder-align.pad';

function startsWithBytes(data: Uint8Array, prefix: number[]): boolean {
  if (data.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (data[i] !== prefix[i]) return false;
  }
  return true;
}

function detectMagicLabel(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return 'empty';
  if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    return 'zip-header';
  }
  if (startsWithBytes(bytes, [0x41, 0x4e, 0x44, 0x52, 0x4f, 0x49, 0x44, 0x21])) {
    return 'android-boot';
  }
  if (startsWithBytes(bytes, [0x68, 0x73, 0x71, 0x73])) {
    return 'squashfs';
  }
  if (startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
    return 'elf';
  }
  if (startsWithBytes(bytes, [0x27, 0x05, 0x19, 0x56])) {
    return 'uimage';
  }
  if (startsWithBytes(bytes, [0xd0, 0x0d, 0xfe, 0xed])) {
    return 'fdt';
  }
  if (startsWithBytes(bytes, [0xeb, 0x3c, 0x90]) || startsWithBytes(bytes, [0xeb, 0x58, 0x90])) {
    return 'fat32';
  }
  return 'binary';
}

function trimTrailingNulls(bytes: Uint8Array): Uint8Array {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0) {
    end--;
  }
  return bytes.subarray(0, end);
}

function extractPrintableTextPreview(bytes: Uint8Array, maxChars = 240): {
  preview?: string;
  isJson: boolean;
} {
  if (bytes.byteLength === 0) {
    return { preview: undefined, isJson: false };
  }
  const trimmedBytes = trimTrailingNulls(bytes);
  if (trimmedBytes.byteLength === 0) {
    return { preview: undefined, isJson: false };
  }

  const sample = trimmedBytes.subarray(0, Math.min(trimmedBytes.byteLength, 4096));
  let decodedSample: string;
  try {
    decodedSample = textDecoderFatal.decode(sample);
  } catch {
    return { preview: undefined, isJson: false };
  }

  for (let i = 0; i < decodedSample.length; i++) {
    const code = decodedSample.charCodeAt(i);
    const allowedControl = code === 9 || code === 10 || code === 13;
    if (code < 32 && !allowedControl) {
      return { preview: undefined, isJson: false };
    }
    if (code === 127) {
      return { preview: undefined, isJson: false };
    }
  }

  const cleaned = decodedSample.trim();
  if (!cleaned) {
    return { preview: undefined, isJson: false };
  }

  let isJson = false;
  if (trimmedBytes.byteLength <= 1024 * 1024 && (cleaned.startsWith('{') || cleaned.startsWith('['))) {
    try {
      const fullDecoded = textDecoderFatal.decode(trimmedBytes).trim();
      JSON.parse(fullDecoded);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  const preview = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 3)}...` : cleaned;
  return { preview, isJson };
}

function assertSafeZipEntryName(entryPath: string): void {
  if (
    !entryPath ||
    entryPath.startsWith('/') ||
    entryPath.startsWith('\\') ||
    entryPath.includes('\0') ||
    entryPath.includes('\\') ||
    /^[A-Za-z]:/.test(entryPath)
  ) {
    throw new TransportError('VALIDATION_FAILED', `Unsafe zip entry path rejected: "${entryPath}".`);
  }
  const segments = entryPath.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new TransportError('VALIDATION_FAILED', `Path traversal segment rejected in zip entry: "${entryPath}".`);
  }
}

function tryUnzipEntries(
  bytes: Uint8Array,
  maxTotalUncompressedBytes: number
): Record<string, Uint8Array> {
  let declaredTotal = 0;
  return unzipSync(bytes, {
    filter(file) {
      assertSafeZipEntryName(file.name);
      if (file.originalSize > maxTotalUncompressedBytes) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Zip entry "${file.name}" exceeds allowed inspection limit.`
        );
      }
      declaredTotal += file.originalSize;
      if (declaredTotal > maxTotalUncompressedBytes) {
        throw new TransportError('VALIDATION_FAILED', 'Zip archive exceeds allowed inspection limit.');
      }
      return true;
    }
  });
}

function computeSafetyClass(partition: PartitionConstraint): ArtifactSafetyClass {
  if (partition.immutable) return 'immutable';
  if (partition.protected) return 'protected';
  if (!partition.writable) return 'read-only';
  return 'safe-to-mod';
}

function defaultFileNameForPartition(partition: PartitionConstraint, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const safeBase = partition.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (partition.filesystem === 'zip') return `${safeBase}.zip`;
  return `${safeBase}.bin`;
}

function parseMagicHexBytes(magicHex: string): Uint8Array {
  const clean = magicHex.replace(/\s+/g, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) & 0xff;
  }
  return out;
}

export function inspectCapturedArtifact(
  artifactBytes: Uint8Array,
  partition: PartitionConstraint,
  options: InspectArtifactOptions = {}
): ArtifactInspectionSummary {
  const safetyClass = computeSafetyClass(partition);
  const filesystem = partition.filesystem ?? 'unknown';
  let magicDetected = detectMagicLabel(artifactBytes);
  let zipEntries: string[] | undefined;
  let textPreview: string | undefined;

  const looksLikeZip =
    magicDetected === 'zip-header' ||
    (partition.filesystem === 'zip' && artifactBytes.byteLength >= 22);

  if (looksLikeZip) {
    try {
      const limit = Math.max(partition.maxBytes * 16, 16 * 1024 * 1024);
      const entries = tryUnzipEntries(artifactBytes, limit);
      zipEntries = Object.keys(entries).filter((name) => !name.endsWith('/'));
      magicDetected = 'zip';
    } catch {
      // Artifact may be a simulated pattern buffer with PK header or truncated data
    }
  }

  if (!zipEntries) {
    const textInfo = extractPrintableTextPreview(artifactBytes);
    if (textInfo.preview !== undefined) {
      textPreview = textInfo.preview;
      if (magicDetected === 'binary') {
        magicDetected = textInfo.isJson ? 'json' : 'utf8-text';
      }
    }
  }

  const supportsInAppBuild =
    safetyClass === 'safe-to-mod' &&
    (partition.filesystem === 'zip' ||
      (partition.kind === 'config' && !partition.expectedMagicHex) ||
      Boolean(options.isSimulatedDevice));

  let summary: string;
  if (safetyClass === 'immutable') {
    summary = 'Permanent chip memory (locked by hardware). It can be backed up but can never be changed.';
  } else if (safetyClass === 'protected') {
    summary = 'Protected startup area. Locked in Guided Mode so your device always boots safely.';
  } else if (safetyClass === 'read-only') {
    summary = 'Read-only area. You can save a backup copy, but changes cannot be installed here.';
  } else if (zipEntries) {
    summary = `App package archive with ${zipEntries.length} file(s). Safe to customize right inside WebModder.`;
  } else if (partition.filesystem === 'zip') {
    summary = 'App package area. Safe to customize in WebModder or replace with a verified .zip file.';
  } else if (partition.kind === 'config' && !partition.expectedMagicHex) {
    summary = textPreview
      ? 'Readable device settings file. Safe to customize directly in WebModder.'
      : 'Device settings area. Safe to customize in WebModder.';
  } else if (options.isSimulatedDevice) {
    summary = 'Practice Mode area. Safe to test customizations before trying a real device.';
  } else {
    summary =
      'System/firmware binary area. To change this safely on real hardware, load a verified image file built for your device.';
  }

  return {
    name: partition.name,
    kind: partition.kind,
    safetyClass,
    sizeBytes: artifactBytes.byteLength,
    maxBytes: partition.maxBytes,
    eraseBlockBytes: partition.eraseBlockBytes,
    filesystem,
    magicDetected,
    ...(zipEntries !== undefined ? { zipEntries } : {}),
    ...(textPreview !== undefined ? { textPreview } : {}),
    supportsInAppBuild,
    summary
  };
}

export async function buildSafeModPayload(options: BuildSafeModOptions): Promise<PreparedModPackage> {
  const { partition } = options;
  const isSimulated = Boolean(options.isSimulatedDevice);
  const fileName = defaultFileNameForPartition(partition, options.fileName);

  if (partition.immutable) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Partition "${partition.name}" is hardware-immutable and cannot be modified.`,
      false
    );
  }
  if (partition.protected) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Partition "${partition.name}" is protected for safety and cannot be modified by the guided mod helper.`,
      false
    );
  }
  if (!partition.writable) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Partition "${partition.name}" is read-only and cannot be modified.`,
      false
    );
  }

  const isZipPartition = partition.filesystem === 'zip';
  const isConfigPartition = partition.kind === 'config';

  if (!isZipPartition && !isConfigPartition && !isSimulated) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Cannot build an in-app mod for real-hardware "${partition.name}" (${partition.kind}). Load a verified image file created for this device instead.`,
      true,
      'In-app mod building is restricted to .zip app packages and device config partitions on real hardware.'
    );
  }

  const alignUnit =
    options.alignToEraseBlock === false
      ? Math.max(1, partition.pageSizeBytes)
      : Math.max(1, partition.eraseBlockBytes > 0 ? partition.eraseBlockBytes : partition.pageSizeBytes);

  if (isZipPartition) {
    const files: Zippable = {};
    let repackedExisting = false;

    if (options.originalBytes && options.originalBytes.byteLength > 0) {
      try {
        const limit = Math.max(partition.maxBytes * 16, 16 * 1024 * 1024);
        const existing = tryUnzipEntries(options.originalBytes, limit);
        for (const [entryName, entryBytes] of Object.entries(existing)) {
          if (entryName.endsWith('/') || entryName === ALIGN_PAD_ENTRY) {
            continue;
          }
          files[entryName] = [entryBytes, { mtime: FIXED_ZIP_MTIME }];
        }
        repackedExisting = true;
      } catch (err) {
        if (!isSimulated) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new TransportError(
            'VALIDATION_FAILED',
            `Original "${partition.name}" artifact is not a valid ZIP archive (${msg}).`,
            true,
            'Load a valid .zip file instead of repacking corrupted bytes.'
          );
        }
      }
    }

    if (!repackedExisting) {
      files['package-info.json'] = [
        textEncoder.encode(
          JSON.stringify(
            {
              partition: partition.name,
              kind: partition.kind,
              simulated: isSimulated
            },
            null,
            2
          )
        ),
        { mtime: FIXED_ZIP_MTIME }
      ];
    }

    const modMetadata = {
      webmodder: true,
      schemaVersion: '1.0.0',
      partition: partition.name,
      deviceId: options.deviceId ?? null,
      modName: options.modName?.trim() || 'WebModder Customization',
      note: options.note?.trim() || 'Safely packaged by WebModder',
      ...(options.customConfig ? { customConfig: options.customConfig } : {}),
      createdAt: new Date().toISOString()
    };
    files['webmodder-mod.json'] = [
      textEncoder.encode(JSON.stringify(modMetadata, null, 2)),
      { mtime: FIXED_ZIP_MTIME }
    ];

    let finalZip: Uint8Array;
    if (alignUnit > 1) {
      const baseWithoutPad = zipSync(files, { level: 6 });
      if (baseWithoutPad.byteLength % alignUnit === 0) {
        finalZip = baseWithoutPad;
      } else {
        files[ALIGN_PAD_ENTRY] = [new Uint8Array(0), { level: 0, mtime: FIXED_ZIP_MTIME }];
        const probeZip = zipSync(files, { level: 6 });
        const remainder = probeZip.byteLength % alignUnit;
        const padBytes = remainder === 0 ? 0 : alignUnit - remainder;
        if (padBytes > 0) {
          files[ALIGN_PAD_ENTRY] = [new Uint8Array(padBytes), { level: 0, mtime: FIXED_ZIP_MTIME }];
          finalZip = zipSync(files, { level: 6 });
        } else {
          finalZip = probeZip;
        }
      }
    } else {
      finalZip = zipSync(files, { level: 6 });
    }

    if (finalZip.byteLength > partition.maxBytes) {
      throw new TransportError(
        'VALIDATION_FAILED',
        `Repacked ZIP for "${partition.name}" (${finalZip.byteLength} bytes) exceeds partition limit (${partition.maxBytes} bytes).`,
        true
      );
    }

    const sha256 = await sha256Hex(finalZip);
    const zipEntries = Object.keys(files);

    return {
      partitionName: partition.name,
      fileName,
      payload: finalZip,
      sha256,
      expectedSha256: sha256,
      modType: 'zip-repack',
      alignedBytes: finalZip.byteLength,
      zipEntries,
      summary: `Prepared valid .zip customization for "${partition.name}" (${finalZip.byteLength} bytes, ${zipEntries.length} entries).`
    };
  }

  if (isConfigPartition) {
    if (partition.expectedMagicHex && !isSimulated) {
      throw new TransportError(
        'VALIDATION_FAILED',
        `Settings area "${partition.name}" uses a specialized device format rather than plain text. Please load a verified settings file created for your device instead.`,
        true
      );
    }

    const rawText =
      options.configText !== undefined
        ? options.configText
        : JSON.stringify(
            {
              webmodder: true,
              partition: partition.name,
              deviceId: options.deviceId ?? null,
              modName: options.modName?.trim() || 'Custom Settings',
              note: options.note?.trim() || 'Updated via WebModder',
              settings: options.customConfig ?? { theme: 'dark', autoConnect: true },
              updatedAt: new Date().toISOString()
            },
            null,
            2
          );

    const rawBytes = textEncoder.encode(rawText);
    const targetSize =
      rawBytes.byteLength === 0
        ? alignUnit
        : Math.ceil(rawBytes.byteLength / alignUnit) * alignUnit;

    if (targetSize > partition.maxBytes) {
      throw new TransportError(
        'VALIDATION_FAILED',
        `Config payload (${targetSize} bytes aligned) exceeds "${partition.name}" limit (${partition.maxBytes} bytes).`,
        true
      );
    }

    const padded = new Uint8Array(targetSize);
    padded.set(rawBytes, 0);
    if (targetSize > rawBytes.byteLength) {
      // Pad with ASCII spaces and trailing newline so JSON remains parseable UTF-8 text
      padded.fill(0x20, rawBytes.byteLength, targetSize - 1);
      padded[targetSize - 1] = 0x0a;
    }

    const sha256 = await sha256Hex(padded);
    return {
      partitionName: partition.name,
      fileName,
      payload: padded,
      sha256,
      expectedSha256: sha256,
      modType: 'config-update',
      alignedBytes: padded.byteLength,
      summary: `Prepared updated settings for "${partition.name}" (${padded.byteLength} bytes, aligned to ${alignUnit} bytes).`
    };
  }

  // Practice Mode (isSimulatedDevice === true) for non-zip, non-config writable partitions
  const baseSize =
    options.originalBytes && options.originalBytes.byteLength > 0 && options.originalBytes.byteLength <= partition.maxBytes
      ? options.originalBytes.byteLength
      : Math.min(partition.maxBytes, Math.max(alignUnit, 4096));
  const alignedSize = Math.min(
    partition.maxBytes,
    Math.max(alignUnit, Math.ceil(baseSize / alignUnit) * alignUnit)
  );
  if (alignedSize <= 0 || alignedSize % alignUnit !== 0) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Partition "${partition.name}" maxBytes (${partition.maxBytes}) cannot fit an aligned payload.`,
      false
    );
  }

  const out = new Uint8Array(alignedSize);
  if (options.originalBytes && options.originalBytes.byteLength > 0) {
    out.set(options.originalBytes.subarray(0, Math.min(options.originalBytes.byteLength, alignedSize)), 0);
  } else {
    for (let i = 0; i < alignedSize; i++) {
      out[i] = (0x41 + i * 17) & 0xff;
    }
  }

  if (partition.expectedMagicHex) {
    const magic = parseMagicHexBytes(partition.expectedMagicHex);
    if (magic.byteLength <= out.byteLength) {
      out.set(magic, 0);
    }
  }

  const marker = textEncoder.encode(
    `webmodder-practice-mod:${options.modName?.trim() || 'custom'}`
  );
  const markerOffset = Math.min(64, Math.max(0, out.byteLength - marker.byteLength));
  if (markerOffset + marker.byteLength <= out.byteLength && markerOffset >= 16) {
    out.set(marker, markerOffset);
  }

  const sha256 = await sha256Hex(out);
  return {
    partitionName: partition.name,
    fileName,
    payload: out,
    sha256,
    expectedSha256: sha256,
    modType: 'simulated-pattern',
    alignedBytes: out.byteLength,
    summary: `Prepared Practice Mode customization for "${partition.name}" (${out.byteLength} bytes).`
  };
}

function getErrorDetails(error: unknown): {
  name: string;
  code?: string;
  message: string;
  lower: string;
} {
  if (error instanceof TransportError) {
    return {
      name: error.name,
      code: error.code,
      message: error.message,
      lower: `${error.message} ${error.hint ?? ''}`.toLowerCase()
    };
  }
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const name = typeof rec['name'] === 'string' ? rec['name'] : 'Error';
    const code = typeof rec['code'] === 'string' ? rec['code'] : undefined;
    const message = typeof rec['message'] === 'string' ? rec['message'] : String(error);
    return { name, code, message, lower: message.toLowerCase() };
  }
  const message = String(error ?? 'Unknown error');
  return { name: 'Error', message, lower: message.toLowerCase() };
}

function mapDriverLockByOs(osBrand?: OsBrand): FailureClassification {
  if (osBrand === 'windows') {
    return {
      scenarioId: 'windows-driver-locked',
      title: 'Windows is holding the USB port',
      plainSummary:
        'Windows is using its built-in driver for this USB device, so your browser cannot talk to it directly yet.',
      retryable: true
    };
  }
  if (osBrand === 'linux') {
    return {
      scenarioId: 'linux-udev-permission',
      title: 'Linux needs USB permission for this device',
      plainSummary:
        'Your Linux user account does not yet have permission to open this USB device directly.',
      retryable: true
    };
  }
  if (osBrand === 'macos') {
    return {
      scenarioId: 'macos-driver-locked',
      title: 'macOS is using this USB connection',
      plainSummary:
        'macOS claimed the USB port for a system driver. Use the Companion Helper so it can connect cleanly.',
      retryable: true
    };
  }
  if (osBrand === 'chromeos') {
    return {
      scenarioId: 'chromeos-usb-blocked',
      title: 'Chromebook USB access was blocked',
      plainSummary:
        'ChromeOS or Linux (Crostini) is holding the USB port. Unplug, replug, and check Chromebook USB sharing.',
      retryable: true
    };
  }
  return {
    scenarioId: 'permission-cancelled',
    title: 'USB permission was not granted',
    plainSummary: 'Your browser could not open the USB device. Select your device in the popup and try again.',
    retryable: true
  };
}

export function classifyTransportFailure(
  error: unknown,
  context: ClassifyFailureContext = {}
): FailureClassification {
  const { name, code, lower } = getErrorDetails(error);

  // 1. Real hardware advisory-only mode must always be honest and never fake support
  if (
    context.transportKind !== 'simulated' &&
    (context.supportLevel === 'advisory-only' ||
      (code === 'UNSUPPORTED_PROTOCOL' &&
        (lower.includes('advisory-only') ||
          lower.includes('qualcomm-edl') ||
          lower.includes('mediatek-brom') ||
          lower.includes('rockchip-rockusb') ||
          lower.includes('mass-storage') ||
          lower.includes('sunplus-isp') ||
          /\bmtp\b/.test(lower))))
  ) {
    return {
      scenarioId: 'advisory-only-device',
      title: 'Device is in a mode WebModder cannot read directly',
      plainSummary:
        'This device is currently in a locked or file-transfer mode. Switch it to Fastboot, DFU, or USB Debugging (ADB) to continue safely.',
      retryable: false
    };
  }

  // 2. ADB unauthorized (RSA prompt on device screen)
  if (
    lower.includes('unauthorized') ||
    lower.includes('allow usb debugging') ||
    /\brsa\b/.test(lower) ||
    (context.protocol === 'adb' && code === 'PERMISSION_DENIED' && !lower.includes('4001') && !lower.includes('pairing token'))
  ) {
    return {
      scenarioId: 'adb-unauthorized',
      title: 'Approve the permission popup on your device screen',
      plainSummary:
        'Look at your device screen and tap "Allow USB Debugging" so WebModder can connect.',
      retryable: true
    };
  }

  // 3. Companion Bridge pairing token mismatch
  if (
    (context.stage === 'bridge-auth' &&
      (code === 'PERMISSION_DENIED' ||
        lower.includes('token') ||
        lower.includes('auth failed') ||
        lower.includes('auth_error') ||
        lower.includes('4001'))) ||
    (context.transportKind === 'bridge' &&
      code === 'PERMISSION_DENIED' &&
      (lower.includes('pairing token') ||
        lower.includes('invalid token') ||
        lower.includes('bad token') ||
        lower.includes('auth failed') ||
        lower.includes('auth_error') ||
        lower.includes('4001')))
  ) {
    return {
      scenarioId: 'bridge-auth-invalid',
      title: 'Companion Helper pairing code did not match',
      plainSummary:
        'Check the pairing code shown in your Companion Helper window and paste it again.',
      retryable: true
    };
  }

  // 4. Operation cancelled / aborted
  if (code === 'ABORTED' || name === 'AbortError') {
    return {
      scenarioId: 'operation-cancelled',
      title: 'Stopped safely at your request',
      plainSummary: 'The USB step was cancelled cleanly. You can try again whenever you are ready.',
      retryable: true
    };
  }

  // 5. Operation timeout
  if (code === 'TIMEOUT' || name === 'TimeoutError' || lower.includes('timed out') || lower.includes('timeout')) {
    return {
      scenarioId: 'operation-timeout',
      title: 'Your device took too long to respond',
      plainSummary:
        'Check that your USB cable is plugged in firmly and your device is powered on, then try again.',
      retryable: true
    };
  }

  // 6. Disconnected mid-write / dropped USB link / not connected
  if (code === 'NOT_CONNECTED') {
    if (context.stage === 'write' || context.stage === 'verify') {
      return {
        scenarioId: 'disconnected-mid-write',
        title: 'The USB device disconnected',
        plainSummary:
          'Do not turn off device power! Plug the USB cable firmly back in, reconnect, and retry or use Restore Original Backup.',
        retryable: true
      };
    }
    return {
      scenarioId: 'unknown-error',
      title: 'Device Not Connected',
      plainSummary: 'Please plug in your USB cable and connect your device in Step 1 first.',
      retryable: true
    };
  }

  if (
    code === 'DISCONNECTED' ||
    lower.includes('mid-write') ||
    lower.includes('connection lost') ||
    lower.includes('disconnected')
  ) {
    return {
      scenarioId: 'disconnected-mid-write',
      title: 'The USB cable disconnected',
      plainSummary:
        'Do not turn off device power! Plug the USB cable firmly back in and use Restore Original Backup if needed.',
      retryable: true
    };
  }

  // 7. Readback / SHA-256 verification mismatch
  if (
    lower.includes('checksum') ||
    lower.includes('sha-256 mismatch') ||
    lower.includes('sha256 mismatch') ||
    lower.includes('readback sha-256 mismatch') ||
    lower.includes('verification failed')
  ) {
    return {
      scenarioId: 'checksum-mismatch',
      title: 'Safety check spotted a mismatch',
      plainSummary:
        'The written data did not match the safety fingerprint. Try a shorter USB data cable or restore your original backup.',
      retryable: true
    };
  }

  // 8. Readback unsupported (e.g. Fastboot fetch disabled, CDC-ACM read-only)
  if (
    code === 'UNSUPPORTED_PROTOCOL' &&
    (context.stage === 'read' ||
      lower.includes('fetch') ||
      lower.includes('readback') ||
      lower.includes('non-readable') ||
      lower.includes('cdc-acm') ||
      lower.includes('read'))
  ) {
    return {
      scenarioId: 'readback-unsupported',
      title: 'This mode cannot copy files off the device',
      plainSummary:
        'Your device bootloader blocked copying this area over the current connection. Try the Companion Helper or another recovery mode.',
      retryable: false
    };
  }

  // 9. Browser chooser cancelled / no device selected
  if (
    name === 'NotFoundError' ||
    lower.includes('selection cancelled') ||
    lower.includes('no device selected') ||
    lower.includes('user cancelled')
  ) {
    return {
      scenarioId: 'permission-cancelled',
      title: 'No device was picked in the browser popup',
      plainSummary:
        'Click the connect button again, pick your device from the browser popup list, and press Connect.',
      retryable: true
    };
  }

  // 10. Driver lock / OS USB permission error (SecurityError, NetworkError, claimInterface/open failures)
  if (
    name === 'SecurityError' ||
    name === 'NetworkError' ||
    lower.includes('open/claim') ||
    lower.includes('claiminterface') ||
    lower.includes('unable to claim') ||
    lower.includes('access denied') ||
    (context.stage === 'connect' && code === 'PERMISSION_DENIED')
  ) {
    return mapDriverLockByOs(context.osBrand);
  }

  // 11. Generic permission denial (e.g. NotAllowedError)
  if (name === 'NotAllowedError' || code === 'PERMISSION_DENIED') {
    return {
      scenarioId: 'permission-cancelled',
      title: 'Browser USB permission was denied',
      plainSummary:
        'Allow USB access in the browser popup when asked, or try the WebModder Companion Helper.',
      retryable: true
    };
  }

  return {
    scenarioId: 'unknown-error',
    title: 'Something unexpected interrupted the step',
    plainSummary: 'Check your USB cable and device power, then try again.',
    retryable: true
  };
}
