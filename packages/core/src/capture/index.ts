import type { DeviceTransport, ProgressEvent } from '../transports/types.js';
import { TransportError, throwIfAborted } from '../transports/types.js';
import {
  SCHEMA_VERSION,
  type CaptureManifest,
  type CapturedArtifactMeta,
  type DeviceProfile,
  type HardwareConstraints
} from '../types/index.js';
import { sha256Hex } from './sha256.js';

export { sha256Hex } from './sha256.js';

export interface CaptureBundleOptions {
  partitionNames?: string[];
  onProgress?: (ev: ProgressEvent) => void;
  signal?: AbortSignal;
}

export interface CapturedBundle {
  manifest: CaptureManifest;
  profile: DeviceProfile;
  constraints: HardwareConstraints;
  artifacts: Map<string, Uint8Array>;
}

function sanitizeSafeBasename(rawName: string): string {
  if (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\') || rawName.includes('\0')) {
    throw new TransportError(
      'VALIDATION_FAILED',
      `Unsafe artifact filename "${rawName}" returned by transport.`
    );
  }
  return rawName;
}

export async function captureDeviceBundle(
  transport: DeviceTransport,
  options: CaptureBundleOptions = {}
): Promise<CapturedBundle> {
  const connected = transport.getConnectedDevice();
  if (!transport.isConnected() || !connected) {
    throw new TransportError('NOT_CONNECTED', 'Connect to a USB device before capturing a bundle.');
  }

  throwIfAborted(options.signal);

  options.onProgress?.({
    stage: 'identify',
    bytesProcessed: 0,
    totalBytes: 1,
    percent: 0,
    message: `Reading hardware constraints from ${connected.id}...`
  });

  const constraints = await transport.readHardwareConstraints();
  throwIfAborted(options.signal);

  const nowIso = new Date().toISOString();
  const profile: DeviceProfile = {
    schemaVersion: SCHEMA_VERSION,
    deviceId: constraints.deviceId,
    transportKind: transport.kind,
    usb: connected.usb,
    chipset: connected.chipset,
    firmwareVersion: connected.firmwareVersion,
    osVersion: connected.osVersion,
    capturedAt: nowIso
  };

  const targetPartitions =
    options.partitionNames && options.partitionNames.length > 0
      ? options.partitionNames
      : constraints.partitions.filter((p) => p.readable).map((p) => p.name);

  const artifacts = new Map<string, Uint8Array>();
  const capturedMetas: CapturedArtifactMeta[] = [];
  let totalBytes = 0;

  for (const partName of targetPartitions) {
    throwIfAborted(options.signal);

    const { meta, data } = await transport.readArtifact(
      partName,
      options.onProgress,
      options.signal
    );

    throwIfAborted(options.signal);

    const safeFileName = sanitizeSafeBasename(meta.fileName);
    const verifiedSha = await sha256Hex(data);
    if (verifiedSha !== meta.sha256.toLowerCase()) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `SHA-256 verification failed for captured partition "${partName}" (expected ${meta.sha256}, computed ${verifiedSha}).`,
        true,
        'Retry the USB capture over a shorter or shielded USB data cable.'
      );
    }

    const normalizedMeta: CapturedArtifactMeta = {
      ...meta,
      fileName: safeFileName,
      sizeBytes: data.byteLength,
      sha256: verifiedSha,
      verifiedReadback: true
    };

    artifacts.set(safeFileName, data);
    capturedMetas.push(normalizedMeta);
    totalBytes += data.byteLength;
  }

  const captureId = `cap-${constraints.deviceId}-${Date.now()}`;
  const canonicalFingerprint = capturedMetas
    .map((m) => `${m.partitionName}:${m.fileName}:${m.sizeBytes}:${m.sha256}`)
    .sort()
    .join('|');
  const bundleSha256 = await sha256Hex(new TextEncoder().encode(`${constraints.deviceId}|${canonicalFingerprint}`));

  const manifest: CaptureManifest = {
    schemaVersion: SCHEMA_VERSION,
    captureId,
    createdAt: new Date().toISOString(),
    deviceId: constraints.deviceId,
    transportKind: transport.kind,
    hardwareConstraintsFile: 'hardware-constraints.json',
    deviceProfileFile: 'device-profile.json',
    artifacts: capturedMetas,
    totalBytes,
    bundleSha256
  };

  return {
    manifest,
    profile,
    constraints,
    artifacts
  };
}
