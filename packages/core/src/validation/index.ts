import { sha256Hex } from '../capture/sha256.js';
import { TransportError, throwIfAborted, type DeviceTransport, type ProgressEvent } from '../transports/types.js';
import type { CaptureManifest, HardwareConstraints } from '../types/index.js';

export interface DeploymentTargetPackage {
  partitionName: string;
  fileName: string;
  payload: Uint8Array;
  expectedSha256?: string;
  targetDeviceMetadata?: {
    vendorId?: number;
    productId?: number;
    socFamily?: string;
    architecture?: string;
    boardName?: string;
  };
}

export interface DeploymentValidationOptions {
  allowProtectedPartitionWrite?: boolean;
  requireEraseBlockAlignment?: boolean;
  requireVerifiedBackup?: boolean;
  verifiedBackupPartitionSha256?: string;
  enforceMagicHeader?: boolean;
}

export interface ValidationCheck {
  id:
    | 'target-identity-match'
    | 'partition-exists'
    | 'partition-writable'
    | 'protected-partition-guard'
    | 'size-within-limit'
    | 'alignment-check'
    | 'checksum-integrity'
    | 'backup-present-guard'
    | 'format-magic-check';
  label: string;
  passed: boolean;
  severity: 'error' | 'warning' | 'info';
  message: string;
  actual?: string;
  expected?: string;
}

export interface ValidationReport {
  valid: boolean;
  canProceed: boolean;
  checks: ValidationCheck[];
  blockingReasons: string[];
  warnings: string[];
  computedPayloadSha256: string;
  expectedConfirmationPhrase: string;
}

export interface DeployWithSafetyGateResult {
  report: ValidationReport;
  bytesWritten: number;
  readbackSha256?: string;
}

function normalizeStr(val?: string): string {
  return (val ?? '').trim().toLowerCase();
}

function bytesToHexPrefix(bytes: Uint8Array, byteCount: number): string {
  const len = Math.min(bytes.byteLength, byteCount);
  let hex = '';
  for (let i = 0; i < len; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

export async function validateDeploymentPackage(
  pkg: DeploymentTargetPackage,
  constraints: HardwareConstraints,
  manifest: CaptureManifest | null,
  options: DeploymentValidationOptions = {}
): Promise<ValidationReport> {
  const checks: ValidationCheck[] = [];
  const computedPayloadSha256 = await sha256Hex(pkg.payload);
  const expectedConfirmationPhrase = `FLASH ${pkg.partitionName} ON ${constraints.deviceId}`;

  // 1. Target identity match
  const meta = pkg.targetDeviceMetadata;
  if (meta) {
    const mismatches: string[] = [];
    if (meta.vendorId !== undefined && meta.vendorId !== constraints.identity.vendorId) {
      mismatches.push(`vendorId 0x${meta.vendorId.toString(16)} !== 0x${constraints.identity.vendorId.toString(16)}`);
    }
    if (meta.productId !== undefined && meta.productId !== constraints.identity.productId) {
      mismatches.push(`productId 0x${meta.productId.toString(16)} !== 0x${constraints.identity.productId.toString(16)}`);
    }
    if (meta.socFamily !== undefined && normalizeStr(meta.socFamily) !== normalizeStr(constraints.identity.socFamily)) {
      mismatches.push(`socFamily "${meta.socFamily}" !== "${constraints.identity.socFamily}"`);
    }
    if (meta.architecture !== undefined && normalizeStr(meta.architecture) !== normalizeStr(constraints.identity.architecture)) {
      mismatches.push(`architecture "${meta.architecture}" !== "${constraints.identity.architecture}"`);
    }
    if (meta.boardName !== undefined && normalizeStr(meta.boardName) !== normalizeStr(constraints.identity.boardName)) {
      mismatches.push(`boardName "${meta.boardName}" !== "${constraints.identity.boardName}"`);
    }

    checks.push({
      id: 'target-identity-match',
      label: 'Target Device Identity Match',
      passed: mismatches.length === 0,
      severity: mismatches.length === 0 ? 'info' : 'error',
      message:
        mismatches.length === 0
          ? 'Package target metadata matches connected device hardware identity.'
          : `Target hardware mismatch: ${mismatches.join('; ')}`,
      actual: mismatches.length === 0 ? constraints.identity.boardName : mismatches.join('; '),
      expected: `${constraints.identity.socFamily} / ${constraints.identity.boardName} (${constraints.identity.architecture})`
    });
  } else {
    checks.push({
      id: 'target-identity-match',
      label: 'Target Device Identity Match',
      passed: true,
      severity: 'info',
      message: 'No external target metadata override supplied; using captured device constraints.'
    });
  }

  // 2. Partition exists
  const partition = constraints.partitions.find((p) => p.name === pkg.partitionName);
  if (!partition) {
    checks.push({
      id: 'partition-exists',
      label: 'Partition Exists in Layout',
      passed: false,
      severity: 'error',
      message: `Target partition "${pkg.partitionName}" does not exist in device hardware constraints.`,
      actual: pkg.partitionName,
      expected: constraints.partitions.map((p) => p.name).join(', ')
    });

    const blockingReasons = checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.message);
    return {
      valid: false,
      canProceed: false,
      checks,
      blockingReasons,
      warnings: [],
      computedPayloadSha256,
      expectedConfirmationPhrase
    };
  }

  checks.push({
    id: 'partition-exists',
    label: 'Partition Exists in Layout',
    passed: true,
    severity: 'info',
    message: `Found partition "${partition.name}" (max ${partition.maxBytes} bytes).`
  });

  // 3. Partition writable / immutable check
  if (partition.immutable) {
    checks.push({
      id: 'partition-writable',
      label: 'Partition Writability & Immutability',
      passed: false,
      severity: 'error',
      message: `Partition "${partition.name}" is hardware-immutable (OTP/BROM/eFuse) and can never be flashed.`
    });
  } else if (!partition.writable) {
    checks.push({
      id: 'partition-writable',
      label: 'Partition Writability & Immutability',
      passed: false,
      severity: 'error',
      message: `Partition "${partition.name}" is marked non-writable in hardware constraints.`
    });
  } else {
    checks.push({
      id: 'partition-writable',
      label: 'Partition Writability & Immutability',
      passed: true,
      severity: 'info',
      message: `Partition "${partition.name}" is writable.`
    });
  }

  // 4. Protected partition guard
  if (partition.protected) {
    if (options.allowProtectedPartitionWrite === true) {
      checks.push({
        id: 'protected-partition-guard',
        label: 'Protected Bootloader / Critical Guard',
        passed: true,
        severity: 'warning',
        message: `Protected partition "${partition.name}" overwrite explicitly enabled. Ensure recovery/FEL/maskrom access is available.`
      });
    } else {
      checks.push({
        id: 'protected-partition-guard',
        label: 'Protected Bootloader / Critical Guard',
        passed: false,
        severity: 'error',
        message: `Partition "${partition.name}" is protected (bootloader/SPL). Enable explicit override only if you have hardware recovery.`
      });
    }
  } else {
    checks.push({
      id: 'protected-partition-guard',
      label: 'Protected Bootloader / Critical Guard',
      passed: true,
      severity: 'info',
      message: `Partition "${partition.name}" is a standard modifiable partition.`
    });
  }

  // 5. Size within limit
  const sizeValid =
    partition.maxBytes > 0 &&
    pkg.payload.byteLength > 0 &&
    pkg.payload.byteLength <= partition.maxBytes;
  checks.push({
    id: 'size-within-limit',
    label: 'Payload Size Within Partition Limit',
    passed: sizeValid,
    severity: sizeValid ? 'info' : 'error',
    message: sizeValid
      ? `Payload size (${pkg.payload.byteLength} bytes) fits within maxBytes (${partition.maxBytes} bytes).`
      : partition.maxBytes <= 0
        ? `Partition "${partition.name}" has invalid maxBytes (${partition.maxBytes}).`
        : pkg.payload.byteLength === 0
          ? 'Payload cannot be empty (0 bytes).'
          : `Payload size (${pkg.payload.byteLength} bytes) exceeds partition maxBytes (${partition.maxBytes} bytes).`,
    actual: `${pkg.payload.byteLength} bytes`,
    expected: `1..${partition.maxBytes} bytes`
  });

  // 6. Alignment check (fail closed on non-positive divisors)
  const requireEraseAlignment =
    options.requireEraseBlockAlignment ?? constraints.storage.requireEraseBlockAlignment;
  const divisorsValid =
    partition.eraseBlockBytes > 0 &&
    partition.pageSizeBytes > 0 &&
    constraints.storage.eraseBlockBytes > 0 &&
    constraints.storage.pageSizeBytes > 0;

  if (!divisorsValid) {
    checks.push({
      id: 'alignment-check',
      label: 'Flash Page / Erase Block Alignment',
      passed: false,
      severity: 'error',
      message:
        'Invalid non-positive flash geometry (eraseBlockBytes or pageSizeBytes <= 0); failing closed.',
      actual: `erase=${partition.eraseBlockBytes}, page=${partition.pageSizeBytes}`,
      expected: 'Positive pageSizeBytes and eraseBlockBytes'
    });
  } else {
    const alignUnit = requireEraseAlignment ? partition.eraseBlockBytes : partition.pageSizeBytes;
    const alignLabel = requireEraseAlignment ? 'erase block' : 'page';
    const aligned = pkg.payload.byteLength > 0 && pkg.payload.byteLength % alignUnit === 0;
    checks.push({
      id: 'alignment-check',
      label: 'Flash Page / Erase Block Alignment',
      passed: aligned,
      severity: aligned ? 'info' : 'error',
      message: aligned
        ? `Payload (${pkg.payload.byteLength} bytes) is aligned to ${alignUnit}-byte ${alignLabel} boundary.`
        : `Payload (${pkg.payload.byteLength} bytes) is not a multiple of ${alignUnit}-byte ${alignLabel} size.`,
      actual: `${pkg.payload.byteLength} % ${alignUnit} = ${pkg.payload.byteLength % alignUnit}`,
      expected: `Multiple of ${alignUnit} bytes`
    });
  }

  // 7. Checksum integrity
  if (pkg.expectedSha256 !== undefined && pkg.expectedSha256.trim() !== '') {
    const expectedHash = pkg.expectedSha256.trim().toLowerCase();
    const matches = computedPayloadSha256 === expectedHash;
    checks.push({
      id: 'checksum-integrity',
      label: 'Modified Payload SHA-256 Integrity',
      passed: matches,
      severity: matches ? 'info' : 'error',
      message: matches
        ? `Payload SHA-256 matches expected checksum (${computedPayloadSha256.slice(0, 12)}...).`
        : 'Payload SHA-256 does not match supplied expectedSha256.',
      actual: computedPayloadSha256,
      expected: expectedHash
    });
  } else {
    checks.push({
      id: 'checksum-integrity',
      label: 'Modified Payload SHA-256 Integrity',
      passed: true,
      severity: 'info',
      message: `Computed payload SHA-256: ${computedPayloadSha256.slice(0, 16)}...`
    });
  }

  // 8. Verified backup present guard
  const requireVerifiedBackup = options.requireVerifiedBackup ?? true;
  if (requireVerifiedBackup) {
    const manifestMatchesDevice = manifest !== null && manifest.deviceId === constraints.deviceId;
    const verifiedArtifact = manifestMatchesDevice
      ? manifest.artifacts.find(
          (a) =>
            a.partitionName === pkg.partitionName &&
            a.verifiedReadback === true &&
            /^[0-9a-f]{64}$/i.test(a.sha256)
        )
      : undefined;
    const suppliedBackupSha = options.verifiedBackupPartitionSha256?.trim().toLowerCase();
    const hasValidSuppliedSha =
      suppliedBackupSha === undefined ||
      (suppliedBackupSha.length === 64 &&
        verifiedArtifact !== undefined &&
        suppliedBackupSha === verifiedArtifact.sha256.toLowerCase());
    const backupOk = manifestMatchesDevice && Boolean(verifiedArtifact) && hasValidSuppliedSha;

    const failureMessage =
      manifest !== null && manifest.deviceId !== constraints.deviceId
        ? `Backup manifest belongs to device "${manifest.deviceId}", which does not match target device "${constraints.deviceId}".`
        : `No verified pre-flash backup found for "${pkg.partitionName}". Capture and verify a backup bundle before flashing.`;

    checks.push({
      id: 'backup-present-guard',
      label: 'Verified Pre-Flash Backup Present',
      passed: backupOk,
      severity: backupOk ? 'info' : 'error',
      message: backupOk
        ? `Verified pre-flash backup found for "${pkg.partitionName}" (${verifiedArtifact!.sha256.slice(0, 12)}...).`
        : failureMessage,
      actual:
        manifest !== null && manifest.deviceId !== constraints.deviceId
          ? manifest.deviceId
          : (verifiedArtifact?.sha256 ?? suppliedBackupSha ?? 'none'),
      expected:
        manifest !== null && manifest.deviceId !== constraints.deviceId
          ? constraints.deviceId
          : 'Verified CaptureManifest artifact SHA-256'
    });
  } else {
    checks.push({
      id: 'backup-present-guard',
      label: 'Verified Pre-Flash Backup Present',
      passed: true,
      severity: 'warning',
      message: 'Verified backup requirement was explicitly bypassed.'
    });
  }

  // 9. Format magic header check
  const enforceMagic = options.enforceMagicHeader ?? Boolean(partition.expectedMagicHex);
  if (enforceMagic && partition.expectedMagicHex) {
    const expectedMagic = partition.expectedMagicHex.replace(/\s+/g, '').toLowerCase();
    const magicBytes = Math.ceil(expectedMagic.length / 2);
    const actualMagic = bytesToHexPrefix(pkg.payload, magicBytes);
    const magicOk = pkg.payload.byteLength >= magicBytes && actualMagic === expectedMagic;

    checks.push({
      id: 'format-magic-check',
      label: 'Partition Format Magic Header',
      passed: magicOk,
      severity: magicOk ? 'info' : 'error',
      message: magicOk
        ? `Payload header matches expected magic 0x${expectedMagic}.`
        : `Payload header magic mismatch for "${partition.name}" (expected 0x${expectedMagic}, got 0x${actualMagic || 'empty'}).`,
      actual: actualMagic,
      expected: expectedMagic
    });
  } else {
    checks.push({
      id: 'format-magic-check',
      label: 'Partition Format Magic Header',
      passed: true,
      severity: 'info',
      message: 'No magic header constraint required for this partition.'
    });
  }

  const blockingReasons = checks
    .filter((c) => !c.passed && c.severity === 'error')
    .map((c) => c.message);
  const warnings = checks
    .filter((c) => c.severity === 'warning')
    .map((c) => c.message);
  const valid = blockingReasons.length === 0;

  return {
    valid,
    canProceed: valid,
    checks,
    blockingReasons,
    warnings,
    computedPayloadSha256,
    expectedConfirmationPhrase
  };
}

export async function deployWithSafetyGate(
  transport: DeviceTransport,
  pkg: DeploymentTargetPackage,
  constraints: HardwareConstraints,
  manifest: CaptureManifest | null,
  options: DeploymentValidationOptions = {},
  confirmationPhrase: string,
  onProgress?: (ev: ProgressEvent) => void,
  signal?: AbortSignal
): Promise<DeployWithSafetyGateResult> {
  throwIfAborted(signal);

  const connected = transport.getConnectedDevice();
  if (!transport.isConnected() || !connected) {
    throw new TransportError('NOT_CONNECTED', 'Connect to a target USB device before deploying.');
  }

  if (
    connected.id !== constraints.deviceId ||
    connected.usb.vendorId !== constraints.identity.vendorId ||
    connected.usb.productId !== constraints.identity.productId
  ) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Connected device (${connected.id}, VID 0x${connected.usb.vendorId.toString(16)} PID 0x${connected.usb.productId.toString(16)}) does not match captured constraints (${constraints.deviceId}, VID 0x${constraints.identity.vendorId.toString(16)} PID 0x${constraints.identity.productId.toString(16)}).`,
      false
    );
  }

  onProgress?.({
    stage: 'validate',
    artifactName: pkg.partitionName,
    bytesProcessed: 0,
    totalBytes: pkg.payload.byteLength,
    percent: 0,
    message: `Validating ${pkg.fileName} against ${constraints.deviceId} hardware constraints...`
  });

  const report = await validateDeploymentPackage(pkg, constraints, manifest, options);
  if (!report.canProceed) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Pre-deployment safety gate blocked write: ${report.blockingReasons.join(' | ')}`,
      true,
      'Resolve all validation errors before retrying USB deployment.'
    );
  }

  if (confirmationPhrase !== report.expectedConfirmationPhrase) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Confirmation phrase mismatch. Type "${report.expectedConfirmationPhrase}" exactly to authorize USB write.`,
      true
    );
  }

  throwIfAborted(signal);

  const writeRes = await transport.writeArtifact(
    pkg.partitionName,
    pkg.payload,
    onProgress,
    signal
  );

  if (writeRes.readbackSha256) {
    if (writeRes.readbackSha256.toLowerCase() !== report.computedPayloadSha256) {
      throw new TransportError(
        'VALIDATION_FAILED',
        `Post-write readback SHA-256 mismatch for "${pkg.partitionName}" (expected ${report.computedPayloadSha256}, read back ${writeRes.readbackSha256}).`,
        true,
        'Do not power off the device; re-flash or restore from your verified backup bundle.'
      );
    }
  }

  return {
    report,
    bytesWritten: writeRes.bytesWritten,
    readbackSha256: writeRes.readbackSha256
  };
}
