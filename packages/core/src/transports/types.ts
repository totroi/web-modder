import type { ChipsetMatch, UsbDeviceDescriptorInput } from '../chipsets/index.js';
import type { CapturedArtifactMeta, HardwareConstraints } from '../types/index.js';

export type TransportKind = 'webusb' | 'webserial' | 'bridge' | 'simulated' | 'offline-file';

export type TransportErrorCode =
  | 'NOT_CONNECTED'
  | 'DISCONNECTED'
  | 'PERMISSION_DENIED'
  | 'UNSUPPORTED_PROTOCOL'
  | 'TIMEOUT'
  | 'BUSY'
  | 'ABORTED'
  | 'PROTOCOL_ERROR'
  | 'VALIDATION_FAILED'
  | 'DEVICE_NOT_FOUND';

export class TransportError extends Error {
  public readonly code: TransportErrorCode;
  public readonly recoverable: boolean;
  public readonly hint?: string;

  constructor(
    code: TransportErrorCode,
    message: string,
    recoverable = true,
    hint?: string
  ) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.recoverable = recoverable;
    this.hint = hint;
  }
}

export interface ProgressEvent {
  stage: 'connect' | 'identify' | 'read' | 'verify' | 'validate' | 'backup' | 'write' | 'export';
  artifactName?: string;
  bytesProcessed: number;
  totalBytes: number;
  percent: number;
  message: string;
}

export interface TransportLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
}

export interface DiscoveredDevice {
  id: string;
  transportKind: TransportKind;
  usb: UsbDeviceDescriptorInput;
  chipset: ChipsetMatch;
  firmwareVersion?: string;
  osVersion?: string;
  connected: boolean;
}

export interface DeviceTransport {
  readonly kind: TransportKind;
  listDevices(): Promise<DiscoveredDevice[]>;
  connect(deviceId: string): Promise<DiscoveredDevice>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  getConnectedDevice(): DiscoveredDevice | null;
  readHardwareConstraints(): Promise<HardwareConstraints>;
  readArtifact(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }>;
  writeArtifact(
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }>;
  verifyPartition(partitionName: string, expectedSha256: string): Promise<boolean>;
  getLog(): TransportLogEntry[];
}

export class TransportOperationLock {
  private activeOperation: string | null = null;

  public isBusy(): boolean {
    return this.activeOperation !== null;
  }

  public async runExclusive<T>(operationName: string, fn: () => Promise<T>): Promise<T> {
    if (this.activeOperation !== null) {
      throw new TransportError(
        'BUSY',
        `Transport is busy running "${this.activeOperation}"; cannot start "${operationName}" concurrently.`,
        true,
        'Wait for the active USB operation to finish before starting another.'
      );
    }
    this.activeOperation = operationName;
    try {
      return await fn();
    } finally {
      this.activeOperation = null;
    }
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new TransportError('ABORTED', 'USB operation was aborted by caller.', true);
  }
}
