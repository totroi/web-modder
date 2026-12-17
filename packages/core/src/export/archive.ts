import { unzipSync, zipSync, type Zippable } from 'fflate';
import { sha256Hex } from '../capture/sha256.js';
import {
  SCHEMA_VERSION,
  type CaptureManifest,
  type DeviceProfile,
  type HardwareConstraints
} from '../types/index.js';

export interface BundleExportInput {
  manifest: CaptureManifest;
  profile: DeviceProfile;
  constraints: HardwareConstraints;
  artifacts: Map<string, Uint8Array>;
}

export interface InspectedBundle {
  manifest: CaptureManifest;
  profile: DeviceProfile;
  constraints: HardwareConstraints;
  artifacts: Map<string, Uint8Array>;
  readmeText: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function sanitizeArchiveFileName(fileName: string): string {
  if (
    !fileName ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0') ||
    /[\x00-\x1f]/.test(fileName)
  ) {
    throw new Error(`Unsafe archive filename "${fileName}".`);
  }
  return fileName;
}

function assertSafeZipEntryPath(entryPath: string): void {
  if (
    !entryPath ||
    entryPath.startsWith('/') ||
    entryPath.startsWith('\\') ||
    entryPath.includes('\0') ||
    entryPath.includes('\\') ||
    /^[A-Za-z]:/.test(entryPath)
  ) {
    throw new Error(`Unsafe zip entry path rejected (zip-slip protection): "${entryPath}".`);
  }
  const segments = entryPath.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Path traversal segment rejected in zip entry: "${entryPath}".`);
  }
}

export function buildBundleReadme(input: BundleExportInput): string {
  const { manifest, profile, constraints } = input;
  const lines: string[] = [
    '====================================================================',
    'WebModder Device Capture & Hardware Constraints Bundle',
    '====================================================================',
    `Capture ID:      ${manifest.captureId}`,
    `Captured At:     ${manifest.createdAt}`,
    `Transport:       ${manifest.transportKind}`,
    `Device ID:       ${constraints.deviceId}`,
    `SoC Family:      ${constraints.identity.socFamily}`,
    `Board / Model:   ${constraints.identity.boardName} (${constraints.identity.product})`,
    `USB VID:PID:     0x${constraints.identity.vendorId.toString(16).padStart(4, '0')}:0x${constraints.identity.productId.toString(16).padStart(4, '0')}`,
    `Architecture:    ${constraints.identity.architecture} (${constraints.identity.abi})`,
    `RAM:             ${constraints.memory.ramBytes} bytes (usable ${constraints.memory.usableRamBytes} bytes)`,
    `Storage:         ${constraints.storage.type}, total ${constraints.storage.totalBytes} bytes, page ${constraints.storage.pageSizeBytes} B, erase block ${constraints.storage.eraseBlockBytes} B`,
    `Bootloader:      ${constraints.bootloader.type} (${constraints.bootloader.protocol}, locked=${String(constraints.bootloader.locked)})`,
    constraints.display
      ? `Display:         ${constraints.display.widthPx}x${constraints.display.heightPx} @ ${constraints.display.dpi} dpi (${constraints.display.colorFormat})`
      : 'Display:         not reported',
    '',
    'Chipset Match:',
    `  Protocol:      ${profile.chipset.protocol} (${profile.chipset.supportLevel})`,
    `  Candidates:    ${profile.chipset.chipsetCandidates.join(', ') || 'none'}`,
    '',
    'Partition Table & Hardware Limits:',
    ...constraints.partitions.map(
      (p) =>
        `  - ${p.name}: kind=${p.kind}, maxBytes=${p.maxBytes}, eraseBlock=${p.eraseBlockBytes}, page=${p.pageSizeBytes}, fs=${p.filesystem ?? 'unknown'}, magic=${p.expectedMagicHex ?? 'none'}, protected=${p.protected}, immutable=${p.immutable}`
    ),
    '',
    'Captured Artifacts (SHA-256):',
    ...manifest.artifacts.map(
      (a) =>
        `  - artifacts/${a.fileName} (${a.sizeBytes} bytes) sha256=${a.sha256}`
    ),
    '',
    'Modification Safety Guide:',
    '  1. Keep this original .zip bundle untouched as your verified pre-flash backup.',
    '  2. Respect each partition maxBytes, eraseBlockBytes alignment, and expectedMagicHex.',
    '  3. Never attempt to flash hardware-immutable partitions (e.g. brom).',
    '  4. Import this backup bundle in WebModder Deploy Studio when flashing a modified build.'
  ];
  return lines.join('\n');
}

const FIXED_ARCHIVE_DATE = new Date('2025-01-01T00:00:00.000Z');

export function createSimpleZipBuffer(
  entries: Record<string, Uint8Array | string>,
  mtime: Date = FIXED_ARCHIVE_DATE
): Uint8Array {
  const files: Zippable = {};
  for (const [rawPath, content] of Object.entries(entries)) {
    assertSafeZipEntryPath(rawPath);
    const bytes = typeof content === 'string' ? textEncoder.encode(content) : content;
    files[rawPath] = [bytes, { mtime }];
  }
  return zipSync(files, { level: 6 });
}

export function exportBundleToZip(input: BundleExportInput): Uint8Array {
  const mtime = new Date(input.manifest.createdAt);
  const validDate = Number.isNaN(mtime.getTime()) ? new Date(0) : mtime;

  const files: Zippable = {};
  files['capture-manifest.json'] = [
    textEncoder.encode(JSON.stringify(input.manifest, null, 2)),
    { mtime: validDate }
  ];
  files['device-profile.json'] = [
    textEncoder.encode(JSON.stringify(input.profile, null, 2)),
    { mtime: validDate }
  ];
  files['hardware-constraints.json'] = [
    textEncoder.encode(JSON.stringify(input.constraints, null, 2)),
    { mtime: validDate }
  ];
  files['README.txt'] = [
    textEncoder.encode(buildBundleReadme(input)),
    { mtime: validDate }
  ];

  for (const [rawName, bytes] of input.artifacts.entries()) {
    const safeName = sanitizeArchiveFileName(rawName);
    files[`artifacts/${safeName}`] = [bytes, { mtime: validDate }];
  }

  return zipSync(files, { level: 6 });
}

export async function inspectBundleZip(
  zipBytes: Uint8Array,
  maxTotalUncompressedBytes = 512 * 1024 * 1024
): Promise<InspectedBundle> {
  let declaredTotalBytes = 0;

  const entries = unzipSync(zipBytes, {
    filter(file) {
      assertSafeZipEntryPath(file.name);
      if (file.originalSize > maxTotalUncompressedBytes) {
        throw new Error(
          `Zip entry "${file.name}" exceeds maximum allowed uncompressed size (${maxTotalUncompressedBytes} bytes).`
        );
      }
      declaredTotalBytes += file.originalSize;
      if (declaredTotalBytes > maxTotalUncompressedBytes) {
        throw new Error(
          `Zip archive exceeds maximum allowed total uncompressed size (${maxTotalUncompressedBytes} bytes).`
        );
      }
      return true;
    }
  });

  let actualTotalBytes = 0;
  for (const [entryName, bytes] of Object.entries(entries)) {
    assertSafeZipEntryPath(entryName);
    actualTotalBytes += bytes.byteLength;
    if (actualTotalBytes > maxTotalUncompressedBytes) {
      throw new Error(
        `Decompressed archive exceeded maximum allowed size (${maxTotalUncompressedBytes} bytes).`
      );
    }
  }

  const manifestBytes = entries['capture-manifest.json'];
  const profileBytes = entries['device-profile.json'];
  const constraintsBytes = entries['hardware-constraints.json'];
  if (!manifestBytes || !profileBytes || !constraintsBytes) {
    throw new Error(
      'Invalid WebModder bundle: missing capture-manifest.json, device-profile.json, or hardware-constraints.json.'
    );
  }

  const manifest = JSON.parse(textDecoder.decode(manifestBytes)) as CaptureManifest;
  const profile = JSON.parse(textDecoder.decode(profileBytes)) as DeviceProfile;
  const constraints = JSON.parse(textDecoder.decode(constraintsBytes)) as HardwareConstraints;

  if (
    manifest.schemaVersion !== SCHEMA_VERSION ||
    profile.schemaVersion !== SCHEMA_VERSION ||
    constraints.schemaVersion !== SCHEMA_VERSION
  ) {
    throw new Error('Unsupported bundle schemaVersion.');
  }

  const artifacts = new Map<string, Uint8Array>();
  for (const meta of manifest.artifacts) {
    const safeName = sanitizeArchiveFileName(meta.fileName);
    const entryPath = `artifacts/${safeName}`;
    const bytes = entries[entryPath];
    if (!bytes) {
      throw new Error(`Missing artifact "${entryPath}" listed in capture-manifest.json.`);
    }
    if (bytes.byteLength !== meta.sizeBytes) {
      throw new Error(
        `Artifact "${entryPath}" size mismatch (expected ${meta.sizeBytes}, got ${bytes.byteLength}).`
      );
    }
    const actualSha = await sha256Hex(bytes);
    if (actualSha !== meta.sha256.toLowerCase()) {
      throw new Error(
        `Artifact "${entryPath}" SHA-256 verification failed (expected ${meta.sha256}, got ${actualSha}).`
      );
    }
    artifacts.set(safeName, bytes);
  }

  const readmeText = entries['README.txt'] ? textDecoder.decode(entries['README.txt']) : '';

  return {
    manifest,
    profile,
    constraints,
    artifacts,
    readmeText
  };
}
