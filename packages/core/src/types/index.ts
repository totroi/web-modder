import type { ChipsetMatch, ProtocolKind, UsbDeviceDescriptorInput } from '../chipsets/index.js';

export const SCHEMA_VERSION = '1.0.0' as const;

export type ArtifactKind =
  | 'bootloader'
  | 'kernel'
  | 'rootfs'
  | 'firmware'
  | 'software'
  | 'config'
  | 'nvram'
  | 'full-flash';

export interface PartitionConstraint {
  name: string;
  kind: ArtifactKind;
  offsetBytes: number;
  maxBytes: number;
  eraseBlockBytes: number;
  pageSizeBytes: number;
  filesystem?:
    | 'raw'
    | 'squashfs'
    | 'ext4'
    | 'ubifs'
    | 'fat32'
    | 'android-boot'
    | 'zip'
    | 'apk'
    | 'ispbooot'
    | 'melis'
    | 'rkfw'
    | 'unknown';
  expectedMagicHex?: string;
  protected: boolean;
  immutable: boolean;
  readable: boolean;
  writable: boolean;
}

export interface HardwareConstraints {
  schemaVersion: '1.0.0';
  deviceId: string;
  capturedAt: string;
  identity: {
    vendorId: number;
    productId: number;
    manufacturer: string;
    product: string;
    serialNumber: string;
    socFamily: string;
    boardName: string;
    architecture: string;
    abi: string;
  };
  memory: {
    ramBytes: number;
    usableRamBytes: number;
  };
  storage: {
    type: 'spi-nor' | 'spi-nand' | 'emmc' | 'ufs' | 'sd' | 'unknown';
    totalBytes: number;
    pageSizeBytes: number;
    eraseBlockBytes: number;
    requireEraseBlockAlignment: boolean;
  };
  display?: {
    widthPx: number;
    heightPx: number;
    dpi: number;
    colorFormat: string;
  };
  bootloader: {
    type: string;
    protocol: ProtocolKind;
    locked: boolean;
  };
  osVersion?: string;
  usbUpdateFileName?: string;
  /**
   * Where this data came from. WebModder uses this to avoid presenting example,
   * simulated, or vendor images as if they were a live capture of the user's unit.
   */
  provenance?: {
    source: 'user-export' | 'stock-image' | 'live-capture' | 'simulated';
    description: string;
  };
  softwareInventory?: Array<{
    packageName: string;
    apkPath: string;
    label?: string;
    systemApp?: boolean;
  }>;
  partitions: PartitionConstraint[];
  notes: string[];
}

export interface DeviceProfile {
  schemaVersion: '1.0.0';
  deviceId: string;
  transportKind: 'webusb' | 'webserial' | 'bridge' | 'simulated' | 'offline-file';
  usb: UsbDeviceDescriptorInput;
  chipset: ChipsetMatch;
  firmwareVersion?: string;
  osVersion?: string;
  capturedAt: string;
}

export interface CapturedArtifactMeta {
  id: string;
  partitionName: string;
  fileName: string;
  kind: ArtifactKind;
  offsetBytes: number;
  sizeBytes: number;
  sha256: string;
  capturedAt: string;
  verifiedReadback: boolean;
}

export interface CaptureManifest {
  schemaVersion: '1.0.0';
  captureId: string;
  createdAt: string;
  deviceId: string;
  transportKind: 'webusb' | 'webserial' | 'bridge' | 'simulated' | 'offline-file';
  hardwareConstraintsFile: 'hardware-constraints.json';
  deviceProfileFile: 'device-profile.json';
  artifacts: CapturedArtifactMeta[];
  totalBytes: number;
  bundleSha256?: string;
}
