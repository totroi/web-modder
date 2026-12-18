import { unzipSync, zipSync, type Zippable } from 'fflate';
import { sha256Hex } from '../capture/sha256.js';
import { buildBundleReadme, sanitizeArchiveFileName, type BundleExportInput } from '../export/archive.js';
import { TransportError } from '../transports/types.js';
import {
  SCHEMA_VERSION,
  type CaptureManifest,
  type DeviceProfile,
  type HardwareConstraints,
  type PartitionConstraint
} from '../types/index.js';
import { validateDeploymentPackage, type ValidationReport } from '../validation/index.js';
import type { CapturedBundle } from '../capture/index.js';

export type RepackStrategy = 'zip-repack' | 'config-pad' | 'offset-patch' | 'raw-replace';

export interface EmbeddedAssetSlot {
  path: string;
  kind: 'png' | 'bmp' | 'json' | 'ini' | 'text' | 'zip';
  offsetBytes: number;
  lengthBytes: number;
  maxSlotBytes: number;
  originalSha256: string;
}

export interface EditableIniHint {
  path: string;
  sections: Array<{ name: string; keys: string[] }>;
}

function collectIniHints(files: Record<string, Uint8Array>): EditableIniHint[] {
  const hints: EditableIniHint[] = [];
  for (const [path, bytes] of Object.entries(files)) {
    if (!/\.(ini|cfg)$/i.test(path)) continue;
    const text = textDecoder.decode(bytes);
    const sections: Array<{ name: string; keys: string[] }> = [];
    let current: { name: string; keys: string[] } | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) continue;
      const section = /^\[([^\]]+)\]$/.exec(line);
      if (section) {
        const name = section[1]?.trim();
        if (!name) continue;
        current = { name, keys: [] };
        sections.push(current);
        continue;
      }
      const eq = line.indexOf('=');
      if (eq > 0 && current) {
        current.keys.push(line.slice(0, eq).trim());
      }
    }
    if (sections.length > 0) hints.push({ path, sections });
  }
  return hints;
}

export interface PartitionRepackRecipe {
  partitionName: string;
  fileName: string;
  strategy: RepackStrategy;
  editableDir: string;
  maxBytes: number;
  eraseBlockBytes: number;
  pageSizeBytes: number;
  expectedMagicHex?: string;
  originalArtifactSha256: string;
  slots?: EmbeddedAssetSlot[];
  originalEditableHashes: Record<string, string>;
  originalEditableSizes: Record<string, number>;
}

export interface RepackManifest {
  schemaVersion: '1.0.0';
  deviceId: string;
  captureId: string;
  createdAt: string;
  recipes: PartitionRepackRecipe[];
}

export interface WorkspaceFileDiff {
  partitionName: string;
  path: string;
  status: 'added' | 'modified' | 'removed';
  originalBytes: number;
  modifiedBytes: number;
}

export interface PreparedWorkspaceMod {
  partitionName: string;
  fileName: string;
  payload: Uint8Array;
  sha256: string;
  strategy: RepackStrategy;
  summary: string;
}

export interface RepackedWorkspaceResult {
  deviceId: string;
  changedPartitions: string[];
  diffs: WorkspaceFileDiff[];
  preparedMods: PreparedWorkspaceMod[];
  validationReports: Record<string, ValidationReport>;
  warnings: string[];
  blockingErrors: string[];
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });
const textDecoderFatal = new TextDecoder('utf-8', { fatal: true });
const FIXED_ZIP_MTIME = new Date('2025-01-01T00:00:00.000Z');
const ALIGN_PAD_ENTRY = '.webmodder-align.pad';
const MAX_EMBEDDED_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_EMBEDDED_ASSET_BYTES = 8 * 1024 * 1024;

function assertSafeEntryPath(entryPath: string): void {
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
    throw new TransportError('VALIDATION_FAILED', `Path traversal segment rejected: "${entryPath}".`);
  }
}

function safeUnzip(bytes: Uint8Array, maxTotalUncompressedBytes = 512 * 1024 * 1024): Record<string, Uint8Array> {
  let declaredTotal = 0;
  const entries = unzipSync(bytes, {
    filter(file) {
      assertSafeEntryPath(file.name);
      if (file.originalSize > maxTotalUncompressedBytes) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Zip entry "${file.name}" exceeds maximum allowed uncompressed size (${maxTotalUncompressedBytes} bytes).`
        );
      }
      declaredTotal += file.originalSize;
      if (declaredTotal > maxTotalUncompressedBytes) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Zip archive exceeds maximum allowed uncompressed size (${maxTotalUncompressedBytes} bytes).`
        );
      }
      return true;
    }
  });

  let actualTotal = 0;
  for (const [name, data] of Object.entries(entries)) {
    assertSafeEntryPath(name);
    actualTotal += data.byteLength;
    if (actualTotal > maxTotalUncompressedBytes) {
      throw new TransportError('VALIDATION_FAILED', 'Decompressed zip exceeded safety limit.');
    }
  }
  return entries;
}

function startsWithBytes(bytes: Uint8Array, prefix: number[], offset = 0): boolean {
  if (offset + prefix.length > bytes.byteLength) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function countTrailingPadding(bytes: Uint8Array, endOffset: number, maxLookahead = 65536): number {
  const limit = Math.min(bytes.byteLength, endOffset + maxLookahead);
  let pad = 0;
  for (let i = endOffset; i < limit; i++) {
    const b = bytes[i];
    if (b === 0x00 || b === 0xff) {
      pad++;
    } else {
      break;
    }
  }
  return pad;
}

function tryFindPngEnd(bytes: Uint8Array, startOffset: number): number | null {
  // PNG signature is 8 bytes; chunks have 4-byte length + 4-byte type + payload + 4-byte CRC
  let pos = startOffset + 8;
  const maxPos = Math.min(bytes.byteLength, startOffset + MAX_SINGLE_EMBEDDED_ASSET_BYTES);
  while (pos + 12 <= maxPos) {
    const chunkLen = readUint32BE(bytes, pos);
    if (chunkLen > MAX_SINGLE_EMBEDDED_ASSET_BYTES || pos + 12 + chunkLen > maxPos) {
      return null;
    }
    const isIend =
      bytes[pos + 4] === 0x49 &&
      bytes[pos + 5] === 0x45 &&
      bytes[pos + 6] === 0x4e &&
      bytes[pos + 7] === 0x44;
    pos += 12 + chunkLen;
    if (isIend) {
      return pos;
    }
  }
  return null;
}

function tryFindZipEnd(bytes: Uint8Array, startOffset: number): number | null {
  const searchEnd = Math.min(bytes.byteLength - 22, startOffset + MAX_SINGLE_EMBEDDED_ASSET_BYTES);
  for (let i = startOffset + 22; i <= searchEnd; i++) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      const commentLen = readUint16LE(bytes, i + 20);
      const end = i + 22 + commentLen;
      if (end <= bytes.byteLength) {
        return end;
      }
    }
  }
  return null;
}

function tryExtractPrintableConfigAt(
  bytes: Uint8Array,
  startOffset: number
): { endOffset: number; kind: 'json' | 'ini' | 'text' } | null {
  const maxLen = Math.min(bytes.byteLength - startOffset, 128 * 1024);
  if (maxLen < 24) return null;

  let end = startOffset;
  while (end < startOffset + maxLen) {
    const b = bytes[end] ?? 0;
    if (b === 0x00 || b === 0xff) break;
    const isAllowedControl = b === 0x09 || b === 0x0a || b === 0x0d;
    if ((b < 0x20 && !isAllowedControl) || b === 0x7f) {
      return null;
    }
    end++;
  }

  const len = end - startOffset;
  if (len < 24) return null;

  // Require an explicit trailing null or 0xFF delimiter unless reaching EOF
  if (end < bytes.byteLength && bytes[end] !== 0x00 && bytes[end] !== 0xff) {
    return null;
  }

  let decoded: string;
  try {
    decoded = textDecoderFatal.decode(bytes.subarray(startOffset, end)).trim();
  } catch {
    return null;
  }
  if (decoded.length < 24) return null;

  if ((decoded.startsWith('{') && decoded.endsWith('}')) || (decoded.startsWith('[') && decoded.endsWith(']'))) {
    try {
      JSON.parse(decoded);
      return { endOffset: end, kind: 'json' };
    } catch {
      // Not valid JSON; check INI below
    }
  }

  if (/^\[[A-Za-z0-9_.-]+\]/m.test(decoded) && /=/.test(decoded)) {
    return { endOffset: end, kind: 'ini' };
  }

  return null;
}

function scanEmbeddedAssets(bytes: Uint8Array): Array<{
  kind: EmbeddedAssetSlot['kind'];
  offsetBytes: number;
  lengthBytes: number;
  maxSlotBytes: number;
  data: Uint8Array;
}> {
  const limit = Math.min(bytes.byteLength, MAX_EMBEDDED_SCAN_BYTES);
  const found: Array<{
    kind: EmbeddedAssetSlot['kind'];
    offsetBytes: number;
    lengthBytes: number;
    maxSlotBytes: number;
    data: Uint8Array;
  }> = [];

  let i = 0;
  while (i < limit && found.length < 64) {
    // 1. PNG header
    if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], i)) {
      const end = tryFindPngEnd(bytes, i);
      if (end !== null && end > i) {
        const lengthBytes = end - i;
        const pad = countTrailingPadding(bytes, end);
        found.push({
          kind: 'png',
          offsetBytes: i,
          lengthBytes,
          maxSlotBytes: lengthBytes + pad,
          data: bytes.subarray(i, end)
        });
        i = end;
        continue;
      }
    }

    // 2. Embedded ZIP
    if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04], i)) {
      const end = tryFindZipEnd(bytes, i);
      if (end !== null && end > i) {
        const slice = bytes.subarray(i, end);
        try {
          safeUnzip(slice, 64 * 1024 * 1024);
          const lengthBytes = end - i;
          const pad = countTrailingPadding(bytes, end);
          found.push({
            kind: 'zip',
            offsetBytes: i,
            lengthBytes,
            maxSlotBytes: lengthBytes + pad,
            data: slice
          });
          i = end;
          continue;
        } catch {
          // False PK\x03\x04 inside compressed stream
        }
      }
    }

    // 3. Embedded JSON or INI config block (preceded by start, 0x00, or 0xFF)
    const b = bytes[i];
    const prev = i === 0 ? 0x00 : bytes[i - 1];
    if ((b === 0x7b /* { */ || b === 0x5b /* [ */) && (prev === 0x00 || prev === 0xff || prev === 0x0a)) {
      const cfg = tryExtractPrintableConfigAt(bytes, i);
      if (cfg) {
        const lengthBytes = cfg.endOffset - i;
        const pad = countTrailingPadding(bytes, cfg.endOffset);
        found.push({
          kind: cfg.kind,
          offsetBytes: i,
          lengthBytes,
          maxSlotBytes: lengthBytes + pad,
          data: bytes.subarray(i, cfg.endOffset)
        });
        i = cfg.endOffset;
        continue;
      }
    }

    i++;
  }

  return found;
}

function tryExtractConfigText(
  bytes: Uint8Array
): { text: string; rawText: string; isJson: boolean } | null {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0x00) {
    end--;
  }
  if (end === 0) return null;
  try {
    const rawText = textDecoderFatal.decode(bytes.subarray(0, end));
    for (let i = 0; i < rawText.length; i++) {
      const c = rawText.charCodeAt(i);
      if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) {
        return null;
      }
    }
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    let isJson = false;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed);
        isJson = true;
      } catch {
        isJson = false;
      }
    }
    return { text: trimmed, rawText, isJson };
  } catch {
    return null;
  }
}

export async function unpackArtifactToEditableFiles(
  partition: PartitionConstraint,
  fileName: string,
  bytes: Uint8Array
): Promise<{
  editableFiles: Record<string, Uint8Array>;
  recipe: PartitionRepackRecipe;
}> {
  const safePartDir = sanitizeArchiveFileName(partition.name.replace(/[^a-zA-Z0-9._-]/g, '_'));
  const editableDir = `editable/${safePartDir}`;
  const originalArtifactSha256 = await sha256Hex(bytes);
  const editableFiles: Record<string, Uint8Array> = {};
  const originalEditableHashes: Record<string, string> = {};
  const originalEditableSizes: Record<string, number> = {};

  const recordEditableFile = async (relPath: string, data: Uint8Array): Promise<void> => {
    const fullPath = `${editableDir}/${relPath}`;
    assertSafeEntryPath(fullPath);
    editableFiles[fullPath] = data;
    originalEditableHashes[fullPath] = await sha256Hex(data);
    originalEditableSizes[fullPath] = data.byteLength;
  };

  const looksLikeZip =
    (partition.filesystem === 'zip' ||
      partition.filesystem === 'apk' ||
      startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])) &&
    bytes.byteLength >= 22;

  if (looksLikeZip && (partition.filesystem === 'zip' || partition.filesystem === 'apk')) {
    try {
      const entries = safeUnzip(bytes, Math.max(partition.maxBytes * 16, 64 * 1024 * 1024));
      let extractedCount = 0;
      for (const [entryPath, entryData] of Object.entries(entries)) {
        if (entryPath.endsWith('/') || entryPath === ALIGN_PAD_ENTRY) continue;
        await recordEditableFile(entryPath, entryData);
        extractedCount++;
      }
      if (extractedCount > 0) {
        return {
          editableFiles,
          recipe: {
            partitionName: partition.name,
            fileName,
            strategy: 'zip-repack',
            editableDir,
            maxBytes: partition.maxBytes,
            eraseBlockBytes: partition.eraseBlockBytes,
            pageSizeBytes: partition.pageSizeBytes,
            ...(partition.expectedMagicHex ? { expectedMagicHex: partition.expectedMagicHex } : {}),
            originalArtifactSha256,
            originalEditableHashes,
            originalEditableSizes
          }
        };
      }
    } catch {
      // Simulated pattern buffers with PK header lack a central directory: provide a clean starter ZIP workspace
      if (partition.filesystem === 'zip') {
        await recordEditableFile(
          'ui-config.json',
          textEncoder.encode(
            JSON.stringify(
              {
                partition: partition.name,
                theme: 'car-dark',
                largeTouchTargets: true,
                note: 'Edit this file or add UI assets; WebModder will repack into a valid aligned .zip.'
              },
              null,
              2
            )
          )
        );
        return {
          editableFiles,
          recipe: {
            partitionName: partition.name,
            fileName,
            strategy: 'zip-repack',
            editableDir,
            maxBytes: partition.maxBytes,
            eraseBlockBytes: partition.eraseBlockBytes,
            pageSizeBytes: partition.pageSizeBytes,
            ...(partition.expectedMagicHex ? { expectedMagicHex: partition.expectedMagicHex } : {}),
            originalArtifactSha256,
            originalEditableHashes,
            originalEditableSizes
          }
        };
      }
    }
  }

  if (partition.kind === 'config' && !partition.expectedMagicHex) {
    const cfg = tryExtractConfigText(bytes);
    if (cfg) {
      const lowerFile = fileName.toLowerCase();
      const preserveFileName =
        lowerFile.endsWith('.ini') ||
        lowerFile.endsWith('.cfg') ||
        lowerFile.endsWith('.fex') ||
        lowerFile.endsWith('.json') ||
        lowerFile.endsWith('.txt');
      const rel = preserveFileName
        ? sanitizeArchiveFileName(fileName)
        : cfg.isJson
          ? 'config.json'
          : 'config.txt';
      const contentText = partition.pageSizeBytes === 1 || preserveFileName ? cfg.rawText : cfg.text;
      await recordEditableFile(rel, textEncoder.encode(contentText));
      return {
        editableFiles,
        recipe: {
          partitionName: partition.name,
          fileName,
          strategy: 'config-pad',
          editableDir,
          maxBytes: partition.maxBytes,
          eraseBlockBytes: partition.eraseBlockBytes,
          pageSizeBytes: partition.pageSizeBytes,
          originalArtifactSha256,
          originalEditableHashes,
          originalEditableSizes
        }
      };
    }
  }

  const embedded = scanEmbeddedAssets(bytes);
  if (embedded.length > 0) {
    const slots: EmbeddedAssetSlot[] = [];
    for (let idx = 0; idx < embedded.length; idx++) {
      const asset = embedded[idx]!;
      const relPath = `assets/${String(idx + 1).padStart(2, '0')}_${asset.kind}_at_0x${asset.offsetBytes.toString(16)}.${asset.kind}`;
      const fullPath = `${editableDir}/${relPath}`;
      await recordEditableFile(relPath, asset.data);
      slots.push({
        path: fullPath,
        kind: asset.kind,
        offsetBytes: asset.offsetBytes,
        lengthBytes: asset.lengthBytes,
        maxSlotBytes: asset.maxSlotBytes,
        originalSha256: originalEditableHashes[fullPath]!
      });
    }

    const slotReadme = [
      `Embedded Asset Slots Extracted from ${fileName} (${partition.name})`,
      '',
      'Rules for AI / Modder:',
      '- You may edit any file under assets/ below, as long as your modified file stays <= maxSlotBytes.',
      '- WebModder will splice your modified files back at their exact firmware offsets automatically.',
      '',
      ...slots.map(
        (s) =>
          `  - ${s.path}: offset=0x${s.offsetBytes.toString(16)}, original=${s.lengthBytes} B, maxSlotBytes=${s.maxSlotBytes} B`
      )
    ].join('\n');
    await recordEditableFile('SLOTS_README.txt', textEncoder.encode(slotReadme));

    return {
      editableFiles,
      recipe: {
        partitionName: partition.name,
        fileName,
        strategy: 'offset-patch',
        editableDir,
        maxBytes: partition.maxBytes,
        eraseBlockBytes: partition.eraseBlockBytes,
        pageSizeBytes: partition.pageSizeBytes,
        ...(partition.expectedMagicHex ? { expectedMagicHex: partition.expectedMagicHex } : {}),
        originalArtifactSha256,
        slots,
        originalEditableHashes,
        originalEditableSizes
      }
    };
  }

  const binaryReadme = [
    `Binary Partition: ${partition.name} (${fileName})`,
    `Original Size: ${bytes.byteLength} bytes`,
    `Max Size Limit: ${partition.maxBytes} bytes`,
    `Erase Block Alignment: ${partition.eraseBlockBytes} bytes`,
    `Page Alignment: ${partition.pageSizeBytes} bytes`,
    `Expected Magic Hex: ${partition.expectedMagicHex ?? 'none'}`,
    '',
    'This partition is a compiled binary image with no plain embedded PNG/JSON/ZIP regions detected.',
    `To replace it cleanly, rebuild artifacts/${fileName} respecting the limits above and keep the rest of the zip intact.`
  ].join('\n');
  await recordEditableFile('README_BINARY.txt', textEncoder.encode(binaryReadme));

  return {
    editableFiles,
    recipe: {
      partitionName: partition.name,
      fileName,
      strategy: 'raw-replace',
      editableDir,
      maxBytes: partition.maxBytes,
      eraseBlockBytes: partition.eraseBlockBytes,
      pageSizeBytes: partition.pageSizeBytes,
      ...(partition.expectedMagicHex ? { expectedMagicHex: partition.expectedMagicHex } : {}),
      originalArtifactSha256,
      originalEditableHashes,
      originalEditableSizes
    }
  };
}

function formatByteLabel(bytes: number): string {
  if (bytes <= 0) return 'Not reported';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB (${bytes} bytes)`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes} bytes)`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB (${bytes} bytes)`;
  return `${bytes} bytes`;
}

export function buildAiBriefMarkdown(input: {
  manifest: CaptureManifest;
  profile: DeviceProfile;
  constraints: HardwareConstraints;
  recipes: PartitionRepackRecipe[];
  editableIni?: EditableIniHint[];
}): string {
  const { manifest, profile, constraints, recipes } = input;
  const protectedParts = constraints.partitions.filter((p) => p.immutable || p.protected || !p.writable);
  const editableParts = constraints.partitions.filter((p) => !p.immutable && !p.protected && p.writable);
  const firmwareNoteNames = constraints.notes
    .map((n) => /update filename:\s*(.+)$/i.exec(n)?.[1]?.trim())
    .filter((n): n is string => Boolean(n));
  const reportedFirmwareNames =
    firmwareNoteNames.length > 0
      ? firmwareNoteNames.map((n) => `\`${n}\``).join(', ')
      : constraints.usbUpdateFileName && !constraints.usbUpdateFileName.toLowerCase().endsWith('.ini')
        ? `\`${constraints.usbUpdateFileName}\``
        : 'not reported';

  const lines: string[] = [
    `# WebModder AI Workspace Brief — ${constraints.identity.product || constraints.deviceId}`,
    '',
    'You are modifying software or firmware captured from a real, user-owned hardware device.',
    '**Every hardware ceiling below is a strict physical limit.** Exceeding partition sizes, breaking block alignment, or modifying protected startup partitions can break the device.',
    ...(constraints.provenance
      ? [
          '',
          `> **Data source:** ${constraints.provenance.description}`,
          ...(constraints.provenance.source === 'user-export'
            ? ['> This is a real export from the owner’s unit. Treat its values as authoritative.']
            : constraints.provenance.source === 'stock-image'
              ? ['> This is a vendor/stock image, not a dump of this specific unit. Verify it matches the board before flashing.']
              : constraints.provenance.source === 'simulated'
                ? ['> This is simulated practice data. Never flash it to real hardware.']
                : [])
        ]
      : []),
    '',
    '---',
    '',
    '## 1. Hardware Reality & Limits (DO NOT IGNORE)',
    '',
    `- **Device ID:** \`${constraints.deviceId}\``,
    `- **SoC / Chipset:** ${constraints.identity.socFamily} (${profile.chipset.chipsetCandidates.join(', ') || constraints.identity.boardName})`,
    `- **CPU / ABI:** \`${constraints.identity.architecture}\` (\`${constraints.identity.abi}\`)`,
    `- **RAM:** ${formatByteLabel(constraints.memory.ramBytes)} (Usable: ${formatByteLabel(constraints.memory.usableRamBytes)})`,
    constraints.display
      ? `- **Display Screen:** ${constraints.display.widthPx} × ${constraints.display.heightPx} px @ ${constraints.display.dpi} dpi (${constraints.display.colorFormat})`
      : '- **Display Screen:** Not reported automatically by bootloader/host (design responsive layouts or inspect unpacked assets for resolution clues)',
    `- **Flash Storage:** ${constraints.storage.type.toUpperCase()} — Total ${formatByteLabel(constraints.storage.totalBytes)}, Page ${constraints.storage.pageSizeBytes} B, Erase Block ${constraints.storage.eraseBlockBytes} B, Alignment Required: ${constraints.storage.requireEraseBlockAlignment ? 'YES' : 'Optional'}`,
    constraints.osVersion ? `- **OS / Firmware:** ${constraints.osVersion}` : `- **Bootloader:** ${constraints.bootloader.type} (${constraints.bootloader.protocol})`,
    constraints.usbUpdateFileName ? `- **USB Flash Drive Target Filename:** \`${constraints.usbUpdateFileName}\`` : '',
    ...(constraints.notes && constraints.notes.length > 0
      ? ['', '### Detected Hardware / Firmware Notes', ...constraints.notes.map((n) => `- ${n}`)]
      : []),
    '',
    '### Low-Resource Optimization Rules',
    '- Optimize images/PNGs/icons and eliminate unused bloated assets so RAM usage and flash footprint shrink rather than grow.',
    '- Respect exact screen aspect ratio (e.g. wide 1-DIN screens like 1024×600 or 1280×480 need large, glare-resistant touch targets and concise text).',
    '- For `offset-patch` slots, modified files **must stay `<= maxSlotBytes`** so adjacent machine code is never overwritten.',
    '',
    '---',
    '',
    '## 2. Editable Areas (`editable/`) & Repack Strategies',
    '',
    ...recipes.map((r) => {
      const slotInfo =
        r.slots && r.slots.length > 0
          ? ` (${r.slots.length} embedded asset slot(s) in \`${r.editableDir}/assets/\`)`
          : '';
      return `- **\`${r.partitionName}\`** -> \`${r.editableDir}/\` | Strategy: \`${r.strategy}\`${slotInfo} | Max Size: ${formatByteLabel(r.maxBytes)} | Align: ${r.eraseBlockBytes} B${r.expectedMagicHex ? ` | Required Magic: \`0x${r.expectedMagicHex}\`` : ''}`;
    }),
    '',
    ...(input.editableIni && input.editableIni.length > 0
      ? [
          '',
          '### Editable Config.ini Keys',
          'Change values in place; keep every section header and key name intact so the device still recognizes the file.',
          ...input.editableIni.flatMap((hint) => [
            `- \`${hint.path}\`:`,
            ...hint.sections.map((s) => `  - \`[${s.name}]\`: ${s.keys.join(', ')}`)
          ])
        ]
      : []),
    editableParts.length === 0
      ? '> Note: No writable partitions are unlocked in this capture; treat this workspace as read-only inspection.'
      : '',
    '',
    '## 3. Protected & Immutable Areas (DO NOT TOUCH)',
    '',
    ...(protectedParts.length > 0
      ? [
          ...protectedParts.map(
            (p) =>
              `- **\`${p.name}\`** (${p.immutable ? 'HARDWARE-IMMUTABLE' : p.protected ? 'PROTECTED BOOTLOADER' : 'READ-ONLY'}) — Leave untouched.`
          ),
          '- **Bootloader, OTP/eFuse, MCU firmware, and flash programmer settings** — Never modify; a bad write bricks the unit.',
          '- **Safety-critical vehicle signals** (`carType`, brake/handbrake detection, reverse trigger, CAN/GPIO pin assignments, steering-wheel key mappings) — Never change unless the owner explicitly asks and has bench-tested the wiring.',
          '- **Capacitive touch / screen timing / power-rail calibration** — Leave alone unless the exact display and board are verified; wrong values blank the panel.'
        ]
      : ['- None listed.']),
    '',
    '---',
    '',
    '## 4. What the Owner Wants (fill this in)',
    '',
    '> **Owner’s goal:** _Describe in one sentence what you want changed (for example: “make the UI larger and more modern”, “fix Bluetooth reconnects”, or “rename the CarPlay label”)._',
    '',
    'Everything else in this workspace is context for that single goal. If the goal is ambiguous, ask the owner one short question before editing.',
    '',
    ...(constraints.identity.socFamily === 'Allwinner' ||
    /melis|f133|d1s/i.test(`${constraints.identity.boardName} ${constraints.identity.product}`)
      ? [
          '### Firmware sourcing & verification (Allwinner F133 / Melis)',
          `- Reported update filenames: ${reportedFirmwareNames}.`,
          '- If the goal needs firmware (not just config), source the exact stock image for this board: Allwinner F133 / D1s running Melis. Never use an image built for a different screen size, board revision, or MCU.',
          '- Before using any downloaded image, verify its magic/header, reported screen size, update filename, and 4 KiB erase-block alignment.',
          '- If no verified matching image can be found, stop and tell the owner instead of guessing or substituting another board’s firmware.'
        ]
      : []),
    '',
    '---',
    '',
    '## 5. How to Return Your Changes to WebModder',
    '',
    '1. Edit files inside `editable/<partitionName>/` (keep `repack-manifest.json`, `capture-manifest.json`, `hardware-constraints.json`, `device-profile.json`, and `artifacts/` intact).',
    '2. If rebuilding a compiled `raw-replace` firmware binary externally, place the rebuilt binary at `artifacts/<originalFileName>` respecting `maxBytes`, `eraseBlockBytes`, and `expectedMagicHex`.',
    '3. Zip the workspace folder and drop it into **WebModder Step 3 -> Drop Your AI\'s Modded Project (.zip)**.',
    `4. WebModder will verify every change against \`${manifest.deviceId}\`, show a Before/After file diff, and safely install it or prepare your USB update stick.`
  ];

  return lines.filter((l) => l !== undefined).join('\n');
}

export function buildStarterPromptForAi(
  constraints: HardwareConstraints,
  profile: DeviceProfile,
  recipes: PartitionRepackRecipe[],
  userGoal?: string
): string {
  const displayStr = constraints.display
    ? `${constraints.display.widthPx}x${constraints.display.heightPx} (${constraints.display.dpi} dpi)`
    : 'unknown screen size (check unpacked assets)';
  const ramStr = constraints.memory.ramBytes > 0 ? formatByteLabel(constraints.memory.ramBytes) : 'limited/unreported RAM';
  const editableList = recipes.map((r) => `${r.partitionName} (${r.strategy} in ${r.editableDir}/, max ${formatByteLabel(r.maxBytes)})`).join('; ');
  const goal = userGoal?.trim();

  return [
    `I captured the software/firmware and hardware constraints from my ${constraints.identity.product || constraints.identity.socFamily} (${profile.chipset.socFamily}, ${constraints.identity.architecture}, ${ramStr}, screen ${displayStr}).`,
    `Data source: ${constraints.provenance?.description ?? 'workspace loaded from disk'}.`,
    '',
    goal
      ? `My goal: ${goal}`
      : 'My goal: (tell me in one sentence what you want changed — for example “make the UI larger and more modern” or “rename the CarPlay label”).',
    '',
    'Please read `AI_BRIEF.md` and `hardware-constraints.json` in this unzipped WebModder workspace first, then:',
    '1. Inspect the unpacked files inside `editable/` to identify bugs, sluggish UI patterns, and layout/UX issues.',
    '2. Fix the bugs and redesign/improve the UI/UX cleanly while strictly obeying every size limit (`maxBytes`, `maxSlotBytes`), memory budget, and screen aspect ratio.',
    `3. Editable areas available: ${editableList || 'see repack-manifest.json'}.`,
    '4. Do NOT touch `repack-manifest.json`, `capture-manifest.json`, `hardware-constraints.json`, or protected/immutable partitions.',
    '5. When done, tell me which files you changed and summarize how to re-zip the workspace so I can drop it back into WebModder to verify and install.'
  ].join('\n');
}

export interface UsbPendrivePackageInput {
  fileName: string;
  payload: Uint8Array;
  constraints: HardwareConstraints;
  sha256?: string;
  kind?: 'config' | 'firmware';
}

/**
 * Builds a ready-to-copy FAT32 USB pendrive package: the update/config file at the
 * archive root (exactly how these car units expect it), a plain-language install
 * guide, and a hash manifest. The user copies the files inside the archive onto the
 * stick; the archive itself is not the update payload.
 */
export function buildUsbPendrivePackage(input: UsbPendrivePackageInput): Uint8Array {
  const safeName = sanitizeArchiveFileName(input.fileName);
  const kind = input.kind ?? (safeName.toLowerCase().endsWith('.ini') ? 'config' : 'firmware');
  const product = input.constraints.identity.product || input.constraints.deviceId;
  const goalLine =
    kind === 'config'
      ? 'This is a settings file. Import it from the factory menu (code 113266) and save/restart.'
      : 'This is a firmware/update image. Keep power steady and never unplug the stick mid-update.';

  const guide = [
    'WebModder — FAT32 USB Pendrive Package',
    '======================================',
    `Device:          ${product}`,
    `Data source:     ${input.constraints.provenance?.description ?? 'workspace loaded from disk'}`,
    `File to copy:    ${safeName}`,
    `Payload SHA-256: ${input.sha256 ?? '(see INSTALL_MANIFEST.json)'}`,
    '',
    'What to do:',
    '1. Format an empty USB flash drive as FAT32 (8 GB–32 GB is ideal).',
    `2. Copy "${safeName}" to the TOP (root) folder of the stick — not inside a folder.`,
    '3. Keep your original backup .zip safe on your computer.',
    '4. Turn the car accessory power ON and keep it steady.',
    kind === 'config'
      ? '5. Open Settings -> Factory Settings (code 113266) -> Import config file, then save/restart.'
      : "5. Plug the stick into the car's USB port and follow the on-screen update prompt (or Settings -> System Update).",
    '6. After it reboots, confirm the change. If anything looks wrong, re-import your backup.',
    '',
    goalLine
  ].join('\n');

  const manifest = {
    schemaVersion: '1.0.0',
    packageType: 'webmodder-usb-pendrive',
    createdAt: new Date().toISOString(),
    deviceId: input.constraints.deviceId,
    product,
    fileName: safeName,
    kind,
    sizeBytes: input.payload.byteLength,
    sha256: input.sha256 ?? null,
    dataSource: input.constraints.provenance ?? null
  };

  const files: Zippable = {};
  files[safeName] = [input.payload, { mtime: FIXED_ZIP_MTIME }];
  files['HOW_TO_INSTALL_IN_CAR.txt'] = [textEncoder.encode(guide), { mtime: FIXED_ZIP_MTIME }];
  files['INSTALL_MANIFEST.json'] = [
    textEncoder.encode(JSON.stringify(manifest, null, 2)),
    { mtime: FIXED_ZIP_MTIME }
  ];
  return zipSync(files, { level: 6 });
}

export async function exportAiWorkspaceToZip(input: BundleExportInput): Promise<Uint8Array> {
  const mtime = new Date(input.manifest.createdAt);
  const validDate = Number.isNaN(mtime.getTime()) ? FIXED_ZIP_MTIME : mtime;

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

  const recipes: PartitionRepackRecipe[] = [];
  const editableIniHints: EditableIniHint[] = [];

  for (const meta of input.manifest.artifacts) {
    const safeName = sanitizeArchiveFileName(meta.fileName);
    const bytes = input.artifacts.get(safeName);
    if (!bytes) continue;

    files[`artifacts/${safeName}`] = [bytes, { mtime: validDate }];

    const partition = input.constraints.partitions.find((p) => p.name === meta.partitionName);
    if (partition && partition.writable && !partition.immutable && !partition.protected) {
      const unpacked = await unpackArtifactToEditableFiles(partition, safeName, bytes);
      recipes.push(unpacked.recipe);
      editableIniHints.push(...collectIniHints(unpacked.editableFiles));
      for (const [relPath, content] of Object.entries(unpacked.editableFiles)) {
        files[relPath] = [content, { mtime: validDate }];
      }
    }
  }

  const repackManifest: RepackManifest = {
    schemaVersion: SCHEMA_VERSION,
    deviceId: input.constraints.deviceId,
    captureId: input.manifest.captureId,
    createdAt: new Date().toISOString(),
    recipes
  };
  files['repack-manifest.json'] = [
    textEncoder.encode(JSON.stringify(repackManifest, null, 2)),
    { mtime: validDate }
  ];

  const aiBrief = buildAiBriefMarkdown({
    manifest: input.manifest,
    profile: input.profile,
    constraints: input.constraints,
    recipes,
    editableIni: editableIniHints
  });
  const aiBriefBytes = textEncoder.encode(aiBrief);
  files['AI_BRIEF.md'] = [aiBriefBytes, { mtime: validDate }];
  files['AGENTS.md'] = [aiBriefBytes, { mtime: validDate }];

  return zipSync(files, { level: 6 });
}

function alignZipPayload(files: Zippable, alignUnit: number): Uint8Array {
  if (alignUnit <= 1) {
    return zipSync(files, { level: 6 });
  }
  const baseZip = zipSync(files, { level: 6 });
  if (baseZip.byteLength % alignUnit === 0) {
    return baseZip;
  }
  files[ALIGN_PAD_ENTRY] = [new Uint8Array(0), { level: 0, mtime: FIXED_ZIP_MTIME }];
  const probeZip = zipSync(files, { level: 6 });
  const remainder = probeZip.byteLength % alignUnit;
  const padBytes = remainder === 0 ? 0 : alignUnit - remainder;
  if (padBytes > 0) {
    files[ALIGN_PAD_ENTRY] = [new Uint8Array(padBytes), { level: 0, mtime: FIXED_ZIP_MTIME }];
    return zipSync(files, { level: 6 });
  }
  return probeZip;
}

export async function repackAiWorkspaceZip(
  modifiedZipBytes: Uint8Array,
  constraints: HardwareConstraints,
  baselineBundle: CapturedBundle | null
): Promise<RepackedWorkspaceResult> {
  const entries = safeUnzip(modifiedZipBytes);
  const repackRaw = entries['repack-manifest.json'];
  if (!repackRaw) {
    throw new TransportError(
      'VALIDATION_FAILED',
      'This zip does not contain repack-manifest.json. Download an AI-Ready Project (.zip) from WebModder first.'
    );
  }

  const repackManifest = JSON.parse(textDecoder.decode(repackRaw)) as RepackManifest;
  if (repackManifest.schemaVersion !== SCHEMA_VERSION) {
    throw new TransportError('VALIDATION_FAILED', 'Unsupported repack-manifest.json schemaVersion.');
  }
  if (repackManifest.deviceId !== constraints.deviceId) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `This AI workspace belongs to device "${repackManifest.deviceId}", which does not match your connected device "${constraints.deviceId}".`
    );
  }

  // Detect optional top-level folder prefix if user re-zipped a parent folder
  const sampleEditableKey = Object.keys(entries).find((k) => k.includes('editable/'));
  const rootPrefix =
    sampleEditableKey && !sampleEditableKey.startsWith('editable/')
      ? sampleEditableKey.slice(0, sampleEditableKey.indexOf('editable/'))
      : '';

  const getEntry = (relPath: string): Uint8Array | undefined =>
    entries[relPath] ?? (rootPrefix ? entries[`${rootPrefix}${relPath}`] : undefined);

  const diffs: WorkspaceFileDiff[] = [];
  const changedPartitions: string[] = [];
  const preparedMods: PreparedWorkspaceMod[] = [];
  const validationReports: Record<string, ValidationReport> = {};
  const warnings: string[] = [];
  const blockingErrors: string[] = [];

  for (const recipe of repackManifest.recipes) {
    const partition = constraints.partitions.find((p) => p.name === recipe.partitionName);
    if (!partition) {
      blockingErrors.push(`Partition "${recipe.partitionName}" does not exist on target device.`);
      continue;
    }

    const prefix = `${recipe.editableDir}/`;
    const currentFiles = new Map<string, Uint8Array>();
    for (const [rawKey, data] of Object.entries(entries)) {
      const normalizedKey =
        rootPrefix && rawKey.startsWith(rootPrefix) ? rawKey.slice(rootPrefix.length) : rawKey;
      if (normalizedKey.startsWith(prefix) && !normalizedKey.endsWith('/')) {
        currentFiles.set(normalizedKey, data);
      }
    }

    const partDiffs: WorkspaceFileDiff[] = [];
    for (const [origPath, origSha] of Object.entries(recipe.originalEditableHashes)) {
      const origSize = recipe.originalEditableSizes?.[origPath] ?? 0;
      const cur = currentFiles.get(origPath);
      if (!cur) {
        partDiffs.push({
          partitionName: recipe.partitionName,
          path: origPath,
          status: 'removed',
          originalBytes: origSize,
          modifiedBytes: 0
        });
      } else {
        const curSha = await sha256Hex(cur);
        if (curSha !== origSha) {
          partDiffs.push({
            partitionName: recipe.partitionName,
            path: origPath,
            status: 'modified',
            originalBytes: origSize,
            modifiedBytes: cur.byteLength
          });
        }
      }
    }
    for (const [curPath, curData] of currentFiles.entries()) {
      if (!(curPath in recipe.originalEditableHashes)) {
        partDiffs.push({
          partitionName: recipe.partitionName,
          path: curPath,
          status: 'added',
          originalBytes: 0,
          modifiedBytes: curData.byteLength
        });
      }
    }

    // Also check direct replacement of artifacts/<fileName> for raw-replace
    const artEntry = getEntry(`artifacts/${recipe.fileName}`);
    let rawArtifactReplaced = false;
    if (artEntry) {
      const artSha = await sha256Hex(artEntry);
      if (artSha !== recipe.originalArtifactSha256) {
        rawArtifactReplaced = true;
        if (partDiffs.length === 0) {
          partDiffs.push({
            partitionName: recipe.partitionName,
            path: `artifacts/${recipe.fileName}`,
            status: 'modified',
            originalBytes: baselineBundle?.artifacts.get(recipe.fileName)?.byteLength ?? 0,
            modifiedBytes: artEntry.byteLength
          });
        }
      }
    }

    if (partDiffs.length === 0) {
      continue;
    }

    diffs.push(...partDiffs);
    changedPartitions.push(recipe.partitionName);

    let repackedPayload: Uint8Array | null = null;
    const alignUnit = constraints.storage.requireEraseBlockAlignment
      ? Math.max(1, partition.eraseBlockBytes)
      : Math.max(1, partition.pageSizeBytes);

    if (recipe.strategy === 'zip-repack') {
      const zipInput: Zippable = {};
      for (const [fullPath, bytes] of currentFiles.entries()) {
        const innerPath = fullPath.slice(prefix.length);
        if (!innerPath || innerPath === ALIGN_PAD_ENTRY) continue;
        zipInput[innerPath] = [bytes, { mtime: FIXED_ZIP_MTIME }];
      }
      repackedPayload = alignZipPayload(zipInput, alignUnit);
    } else if (recipe.strategy === 'config-pad') {
      const preferredNamedPath = `${prefix}${sanitizeArchiveFileName(recipe.fileName)}`;
      const configPath = currentFiles.has(preferredNamedPath)
        ? preferredNamedPath
        : currentFiles.has(`${prefix}config.json`)
          ? `${prefix}config.json`
          : `${prefix}config.txt`;
      const rawCfg = currentFiles.get(configPath);
      if (!rawCfg) {
        blockingErrors.push(`Missing config file inside ${recipe.editableDir}/.`);
        continue;
      }
      if (configPath.endsWith('.json')) {
        try {
          JSON.parse(textDecoderFatal.decode(rawCfg));
        } catch (err) {
          blockingErrors.push(
            `Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`
          );
          continue;
        }
      }
      if (alignUnit <= 1) {
        repackedPayload = new Uint8Array(rawCfg);
      } else {
        const targetSize = Math.ceil(Math.max(1, rawCfg.byteLength) / alignUnit) * alignUnit;
        const padded = new Uint8Array(targetSize);
        padded.set(rawCfg, 0);
        if (targetSize > rawCfg.byteLength) {
          padded.fill(0x20, rawCfg.byteLength, targetSize - 1);
          padded[targetSize - 1] = 0x0a;
        }
        repackedPayload = padded;
      }
    } else if (recipe.strategy === 'offset-patch') {
      const baseBytes =
        baselineBundle?.artifacts.get(recipe.fileName) ?? artEntry;
      if (!baseBytes) {
        blockingErrors.push(
          `Original firmware binary "${recipe.fileName}" is missing to patch ${recipe.partitionName}.`
        );
        continue;
      }
      const patched = new Uint8Array(baseBytes);
      let slotFailed = false;
      for (const slot of recipe.slots ?? []) {
        const updatedSlot = currentFiles.get(slot.path);
        if (!updatedSlot) {
          blockingErrors.push(
            `Embedded asset "${slot.path}" was deleted, which is not allowed in offset-patch firmware.`
          );
          slotFailed = true;
          break;
        }
        if (updatedSlot.byteLength > slot.maxSlotBytes) {
          blockingErrors.push(
            `Modified asset "${slot.path}" (${updatedSlot.byteLength} bytes) exceeds its hardware slot ceiling (${slot.maxSlotBytes} bytes). Shrink or optimize the asset.`
          );
          slotFailed = true;
          break;
        }
        const sha = await sha256Hex(updatedSlot);
        if (sha !== slot.originalSha256) {
          patched.fill(0x00, slot.offsetBytes, slot.offsetBytes + slot.maxSlotBytes);
          patched.set(updatedSlot, slot.offsetBytes);
        }
      }
      if (slotFailed) {
        continue;
      }
      repackedPayload = patched;
    } else {
      // raw-replace
      if (!rawArtifactReplaced || !artEntry) {
        warnings.push(
          `Changes in ${recipe.editableDir}/README_BINARY.txt do not modify the binary image; update artifacts/${recipe.fileName} to flash a rebuilt binary.`
        );
        continue;
      }
      repackedPayload = new Uint8Array(artEntry);
    }

    if (!repackedPayload) continue;

    const sha = await sha256Hex(repackedPayload);
    const verifiedBackupArt = baselineBundle?.manifest.artifacts.find(
      (a) => a.partitionName === recipe.partitionName && a.verifiedReadback
    );
    const report = await validateDeploymentPackage(
      {
        partitionName: recipe.partitionName,
        fileName: recipe.fileName,
        payload: repackedPayload,
        expectedSha256: sha
      },
      constraints,
      baselineBundle?.manifest ?? null,
      {
        allowProtectedPartitionWrite: false,
        requireVerifiedBackup: true,
        verifiedBackupPartitionSha256: verifiedBackupArt?.sha256
      }
    );

    validationReports[recipe.partitionName] = report;
    if (!report.canProceed) {
      blockingErrors.push(...report.blockingReasons);
    }
    warnings.push(...report.warnings);

    preparedMods.push({
      partitionName: recipe.partitionName,
      fileName: recipe.fileName,
      payload: repackedPayload,
      sha256: sha,
      strategy: recipe.strategy,
      summary: `Repacked ${recipe.partitionName} (${partDiffs.length} file change${partDiffs.length === 1 ? '' : 's'}, ${repackedPayload.byteLength} bytes)`
    });
  }

  return {
    deviceId: constraints.deviceId,
    changedPartitions,
    diffs,
    preparedMods,
    validationReports,
    warnings,
    blockingErrors
  };
}
