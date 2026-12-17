import { identifyChipset, type ChipsetMatch, type UsbDeviceDescriptorInput } from '../chipsets/index.js';
import { sha256Hex } from '../capture/sha256.js';
import {
  SCHEMA_VERSION,
  type CapturedArtifactMeta,
  type HardwareConstraints,
  type PartitionConstraint
} from '../types/index.js';
import {
  TransportError,
  TransportOperationLock,
  throwIfAborted,
  type DeviceTransport,
  type DiscoveredDevice,
  type ProgressEvent,
  type TransportLogEntry
} from './types.js';

export interface SimulatedPartitionSpec {
  constraint: PartitionConstraint;
  fileName: string;
  initialData?: Uint8Array;
}

export interface SimulatedDeviceSpec {
  id: string;
  usb: UsbDeviceDescriptorInput;
  chipset?: ChipsetMatch;
  firmwareVersion?: string;
  osVersion?: string;
  constraints: Omit<HardwareConstraints, 'schemaVersion' | 'deviceId' | 'capturedAt' | 'partitions'>;
  partitions: SimulatedPartitionSpec[];
}

export interface SimulatedTransportOptions {
  simulateDisconnectOnWrite?: boolean;
  simulateChecksumMismatchOnVerify?: boolean;
  customDevices?: SimulatedDeviceSpec[];
  chunkSizeBytes?: number;
  stepDelayMs?: number;
}

function makePatternBuffer(sizeBytes: number, seed: number, magicHex?: string, label?: string): Uint8Array {
  const buf = new Uint8Array(sizeBytes);
  for (let i = 0; i < sizeBytes; i++) {
    buf[i] = (seed + i * 31 + (i >> 8) * 17) & 0xff;
  }
  if (label) {
    const encoded = new TextEncoder().encode(label);
    const start = Math.min(32, Math.max(0, sizeBytes - encoded.length));
    buf.set(encoded.subarray(0, Math.max(0, sizeBytes - start)), start);
  }
  if (magicHex) {
    const clean = magicHex.replace(/\s+/g, '');
    for (let i = 0; i + 1 < clean.length && i / 2 < sizeBytes; i += 2) {
      buf[i / 2] = Number.parseInt(clean.slice(i, i + 2), 16) & 0xff;
    }
  }
  return buf;
}

export function createBuiltinSimulatedDevices(): SimulatedDeviceSpec[] {
  const allwinnerUsb: UsbDeviceDescriptorInput = {
    vendorId: 0x1f3a,
    productId: 0x1007,
    manufacturerName: 'Allwinner Technology',
    productName: 'F133/T113 CarPlay Media Unit',
    serialNumber: 'AW-CARPLAY-0001',
    interfaces: [{ interfaceNumber: 0, interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: 0x03 }]
  };

  const rockchipUsb: UsbDeviceDescriptorInput = {
    vendorId: 0x2207,
    productId: 0x330c,
    manufacturerName: 'Rockchip Electronics',
    productName: 'PX5 Android Auto Head-Unit',
    serialNumber: 'RK-PX5-0042',
    interfaces: [{ interfaceNumber: 0, interfaceClass: 0xff, interfaceSubclass: 0x00, interfaceProtocol: 0x00 }]
  };

  const sunplusUsb: UsbDeviceDescriptorInput = {
    vendorId: 0x04fc,
    productId: 0x8368,
    manufacturerName: 'Sunplus Technology',
    productName: 'SPHE8368 Wireless CarPlay Dongle',
    serialNumber: 'SP-8368-0199',
    interfaces: [{ interfaceNumber: 0, interfaceClass: 0x02, interfaceSubclass: 0x02, interfaceProtocol: 0x01 }]
  };

  return [
    {
      id: 'sim-allwinner-carplay',
      usb: allwinnerUsb,
      chipset: identifyChipset(allwinnerUsb),
      firmwareVersion: 'AW-T113-CarPlay-v2.4.1',
      osVersion: 'Tina Linux 5.4 (ARMv7)',
      constraints: {
        identity: {
          vendorId: 0x1f3a,
          productId: 0x1007,
          manufacturer: 'Allwinner Technology',
          product: 'F133/T113 CarPlay Media Unit',
          serialNumber: 'AW-CARPLAY-0001',
          socFamily: 'Allwinner',
          boardName: 't113-carplay-evb',
          architecture: 'armv7l',
          abi: 'armeabi-v7a'
        },
        memory: {
          ramBytes: 256 * 1024 * 1024,
          usableRamBytes: 238 * 1024 * 1024
        },
        storage: {
          type: 'spi-nand',
          totalBytes: 128 * 1024 * 1024,
          pageSizeBytes: 2048,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: true
        },
        display: {
          widthPx: 1024,
          heightPx: 600,
          dpi: 160,
          colorFormat: 'ARGB8888'
        },
        bootloader: {
          type: 'U-Boot 2021.07 (Allwinner Fastboot/FEL)',
          protocol: 'fastboot',
          locked: false
        },
        notes: [
          'Simulated Allwinner F133/T113 CarPlay head-unit with 4 KiB erase block alignment.',
          'brom is hardware-immutable; boot0 and uboot are protected bootloader partitions.'
        ]
      },
      partitions: [
        {
          fileName: 'brom.bin',
          constraint: {
            name: 'brom',
            kind: 'bootloader',
            offsetBytes: 0,
            maxBytes: 16 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'raw',
            protected: true,
            immutable: true,
            readable: true,
            writable: false
          }
        },
        {
          fileName: 'boot0.bin',
          constraint: {
            name: 'boot0',
            kind: 'bootloader',
            offsetBytes: 16 * 1024,
            maxBytes: 32 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'raw',
            protected: true,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'uboot.bin',
          constraint: {
            name: 'uboot',
            kind: 'bootloader',
            offsetBytes: 48 * 1024,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'raw',
            protected: true,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'kernel.img',
          constraint: {
            name: 'kernel',
            kind: 'kernel',
            offsetBytes: 112 * 1024,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'android-boot',
            expectedMagicHex: '414e44524f494421', // ANDROID!
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'rootfs.squashfs',
          constraint: {
            name: 'rootfs',
            kind: 'rootfs',
            offsetBytes: 176 * 1024,
            maxBytes: 128 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'squashfs',
            expectedMagicHex: '68737173', // hsqs
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'app_carplay.zip',
          constraint: {
            name: 'app_carplay',
            kind: 'software',
            offsetBytes: 304 * 1024,
            maxBytes: 128 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'zip',
            expectedMagicHex: '504b0304', // PK..
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'config.bin',
          constraint: {
            name: 'config',
            kind: 'config',
            offsetBytes: 432 * 1024,
            maxBytes: 16 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'fat32',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        }
      ]
    },
    {
      id: 'sim-rockchip-px5',
      usb: rockchipUsb,
      chipset: identifyChipset(rockchipUsb, { availableBridgeTools: ['rkdeveloptool'] }),
      firmwareVersion: 'PX5-HCT-Android10-v3.8',
      osVersion: 'Android 10 (AArch64)',
      constraints: {
        identity: {
          vendorId: 0x2207,
          productId: 0x330c,
          manufacturer: 'Rockchip Electronics',
          product: 'PX5 Android Auto Head-Unit',
          serialNumber: 'RK-PX5-0042',
          socFamily: 'Rockchip',
          boardName: 'rk3368-px5-hct',
          architecture: 'aarch64',
          abi: 'arm64-v8a'
        },
        memory: {
          ramBytes: 4 * 1024 * 1024 * 1024,
          usableRamBytes: 3840 * 1024 * 1024
        },
        storage: {
          type: 'emmc',
          totalBytes: 32 * 1024 * 1024 * 1024,
          pageSizeBytes: 512,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: true
        },
        display: {
          widthPx: 1280,
          heightPx: 720,
          dpi: 240,
          colorFormat: 'ARGB8888'
        },
        bootloader: {
          type: 'Rockchip Miniloader / U-Boot',
          protocol: 'rockchip-rockusb',
          locked: false
        },
        notes: [
          'Simulated Rockchip PX5 (RK3368) Android Auto Head-Unit.',
          'uboot partition is protected.'
        ]
      },
      partitions: [
        {
          fileName: 'uboot.img',
          constraint: {
            name: 'uboot',
            kind: 'bootloader',
            offsetBytes: 0,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 512,
            filesystem: 'raw',
            protected: true,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'boot.img',
          constraint: {
            name: 'boot',
            kind: 'kernel',
            offsetBytes: 64 * 1024,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 512,
            filesystem: 'android-boot',
            expectedMagicHex: '414e44524f494421',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'system.img',
          constraint: {
            name: 'system',
            kind: 'rootfs',
            offsetBytes: 128 * 1024,
            maxBytes: 128 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 512,
            filesystem: 'ext4',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'oem_car_apk.zip',
          constraint: {
            name: 'oem_car_apk',
            kind: 'software',
            offsetBytes: 256 * 1024,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 512,
            filesystem: 'zip',
            expectedMagicHex: '504b0304',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        }
      ]
    },
    {
      id: 'sim-sunplus-dongle',
      usb: sunplusUsb,
      chipset: identifyChipset(sunplusUsb),
      firmwareVersion: 'SPHE8368-2025.09.12',
      osVersion: 'Embedded RTOS / Linux 4.9',
      constraints: {
        identity: {
          vendorId: 0x04fc,
          productId: 0x8368,
          manufacturer: 'Sunplus Technology',
          product: 'SPHE8368 Wireless CarPlay Dongle',
          serialNumber: 'SP-8368-0199',
          socFamily: 'Sunplus',
          boardName: 'sphe8368-dongle-v3',
          architecture: 'arm926ej-s',
          abi: 'armeabi'
        },
        memory: {
          ramBytes: 64 * 1024 * 1024,
          usableRamBytes: 56 * 1024 * 1024
        },
        storage: {
          type: 'spi-nor',
          totalBytes: 16 * 1024 * 1024,
          pageSizeBytes: 256,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: true
        },
        display: {
          widthPx: 800,
          heightPx: 480,
          dpi: 160,
          colorFormat: 'RGB565'
        },
        bootloader: {
          type: 'Sunplus Vendor ISP / CDC',
          protocol: 'cdc-acm',
          locked: false
        },
        notes: [
          'Simulated Sunplus SPHE8368 CarPlay dongle (16 MiB SPI-NOR, 4 KiB sectors).'
        ]
      },
      partitions: [
        {
          fileName: 'spl.bin',
          constraint: {
            name: 'spl',
            kind: 'bootloader',
            offsetBytes: 0,
            maxBytes: 16 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 256,
            filesystem: 'raw',
            protected: true,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'firmware.bin',
          constraint: {
            name: 'firmware',
            kind: 'firmware',
            offsetBytes: 16 * 1024,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 256,
            filesystem: 'raw',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        },
        {
          fileName: 'carplay_ui.bin',
          constraint: {
            name: 'carplay_ui',
            kind: 'software',
            offsetBytes: 80 * 1024,
            maxBytes: 64 * 1024,
            eraseBlockBytes: 4096,
            pageSizeBytes: 256,
            filesystem: 'squashfs',
            expectedMagicHex: '68737173',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        }
      ]
    }
  ];
}

export class SimulatedTransport implements DeviceTransport {
  public readonly kind = 'simulated' as const;

  private readonly lock = new TransportOperationLock();
  private readonly devices: Map<string, SimulatedDeviceSpec> = new Map();
  private readonly partitionBuffers: Map<string, Map<string, Uint8Array>> = new Map();
  private readonly logs: TransportLogEntry[] = [];
  private connectedDeviceId: string | null = null;
  private options: SimulatedTransportOptions;

  constructor(options: SimulatedTransportOptions = {}) {
    this.options = options;
    const specs =
      options.customDevices && options.customDevices.length > 0
        ? options.customDevices
        : createBuiltinSimulatedDevices();

    for (const spec of specs) {
      this.devices.set(spec.id, spec);
      const bufMap = new Map<string, Uint8Array>();
      spec.partitions.forEach((p, idx) => {
        const data = p.initialData
          ? new Uint8Array(p.initialData)
          : makePatternBuffer(
              p.constraint.maxBytes,
              0x23 + idx * 19,
              p.constraint.expectedMagicHex,
              `${spec.id}:${p.constraint.name}`
            );
        bufMap.set(p.constraint.name, data);
      });
      this.partitionBuffers.set(spec.id, bufMap);
    }
  }

  public setFaultOptions(partial: Partial<SimulatedTransportOptions>): void {
    this.options = { ...this.options, ...partial };
  }

  private addLog(level: TransportLogEntry['level'], stage: string, message: string): void {
    this.logs.push({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    });
  }

  private async maybeDelay(): Promise<void> {
    const delay = this.options.stepDelayMs ?? 0;
    if (delay > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }

  private toDiscoveredDevice(spec: SimulatedDeviceSpec): DiscoveredDevice {
    return {
      id: spec.id,
      transportKind: 'simulated',
      usb: spec.usb,
      chipset: spec.chipset ?? identifyChipset(spec.usb),
      firmwareVersion: spec.firmwareVersion,
      osVersion: spec.osVersion,
      connected: this.connectedDeviceId === spec.id
    };
  }

  public async listDevices(): Promise<DiscoveredDevice[]> {
    const list: DiscoveredDevice[] = [];
    for (const spec of this.devices.values()) {
      list.push(this.toDiscoveredDevice(spec));
    }
    this.addLog('info', 'discover', `Listed ${list.length} simulated USB device(s).`);
    return list;
  }

  public async connect(deviceId: string): Promise<DiscoveredDevice> {
    const spec = this.devices.get(deviceId);
    if (!spec) {
      this.addLog('error', 'connect', `Simulated device "${deviceId}" not found.`);
      throw new TransportError('DEVICE_NOT_FOUND', `Simulated device "${deviceId}" not found.`);
    }
    this.connectedDeviceId = deviceId;
    this.addLog('info', 'connect', `Connected to simulated device ${deviceId}.`);
    return this.toDiscoveredDevice(spec);
  }

  public async disconnect(): Promise<void> {
    if (this.connectedDeviceId) {
      this.addLog('info', 'disconnect', `Disconnected from ${this.connectedDeviceId}.`);
      this.connectedDeviceId = null;
    }
  }

  public isConnected(): boolean {
    return this.connectedDeviceId !== null;
  }

  public getConnectedDevice(): DiscoveredDevice | null {
    if (!this.connectedDeviceId) return null;
    const spec = this.devices.get(this.connectedDeviceId);
    return spec ? this.toDiscoveredDevice(spec) : null;
  }

  private requireConnectedSpec(): SimulatedDeviceSpec {
    if (!this.connectedDeviceId) {
      throw new TransportError('NOT_CONNECTED', 'No simulated USB device is connected.');
    }
    const spec = this.devices.get(this.connectedDeviceId);
    if (!spec) {
      this.connectedDeviceId = null;
      throw new TransportError('DISCONNECTED', 'Connected simulated device is no longer available.');
    }
    return spec;
  }

  public async readHardwareConstraints(): Promise<HardwareConstraints> {
    return this.lock.runExclusive('readHardwareConstraints', async () => {
      const spec = this.requireConnectedSpec();
      await this.maybeDelay();
      this.addLog('info', 'identify', `Read hardware constraints for ${spec.id}.`);
      return {
        schemaVersion: SCHEMA_VERSION,
        deviceId: spec.id,
        capturedAt: new Date().toISOString(),
        identity: { ...spec.constraints.identity },
        memory: { ...spec.constraints.memory },
        storage: { ...spec.constraints.storage },
        display: spec.constraints.display ? { ...spec.constraints.display } : undefined,
        bootloader: { ...spec.constraints.bootloader },
        partitions: spec.partitions.map((p) => ({ ...p.constraint })),
        notes: [...spec.constraints.notes]
      };
    });
  }

  public async readArtifact(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    return this.lock.runExclusive(`readArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const spec = this.requireConnectedSpec();
      const partSpec = spec.partitions.find((p) => p.constraint.name === partitionName);
      if (!partSpec) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Partition "${partitionName}" does not exist on ${spec.id}.`
        );
      }
      if (!partSpec.constraint.readable) {
        throw new TransportError(
          'UNSUPPORTED_PROTOCOL',
          `Partition "${partitionName}" is marked non-readable on ${spec.id}.`
        );
      }

      const bufMap = this.partitionBuffers.get(spec.id);
      const raw = bufMap?.get(partitionName);
      if (!raw) {
        throw new TransportError('PROTOCOL_ERROR', `Missing buffer for partition "${partitionName}".`);
      }

      const chunkSize = Math.max(1024, this.options.chunkSizeBytes ?? 16384);
      const total = raw.byteLength;
      const out = new Uint8Array(total);

      for (let offset = 0; offset < total; offset += chunkSize) {
        throwIfAborted(signal);
        await this.maybeDelay();
        const end = Math.min(total, offset + chunkSize);
        out.set(raw.subarray(offset, end), offset);
        onProgress?.({
          stage: 'read',
          artifactName: partitionName,
          bytesProcessed: end,
          totalBytes: total,
          percent: Math.round((end / Math.max(1, total)) * 100),
          message: `Reading ${partitionName} (${end}/${total} bytes)`
        });
      }

      const sha256 = await sha256Hex(out);
      const meta: CapturedArtifactMeta = {
        id: `${spec.id}-${partitionName}`,
        partitionName,
        fileName: partSpec.fileName,
        kind: partSpec.constraint.kind,
        offsetBytes: partSpec.constraint.offsetBytes,
        sizeBytes: out.byteLength,
        sha256,
        capturedAt: new Date().toISOString(),
        verifiedReadback: true
      };

      this.addLog('info', 'read', `Captured ${partitionName} (${out.byteLength} bytes, sha256=${sha256.slice(0, 12)}...).`);
      return { meta, data: out };
    });
  }

  public async writeArtifact(
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }> {
    return this.lock.runExclusive(`writeArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const spec = this.requireConnectedSpec();
      const partSpec = spec.partitions.find((p) => p.constraint.name === partitionName);
      if (!partSpec) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Partition "${partitionName}" does not exist on ${spec.id}.`
        );
      }
      if (partSpec.constraint.immutable || !partSpec.constraint.writable) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Partition "${partitionName}" is immutable or read-only on ${spec.id}.`,
          false
        );
      }
      if (data.byteLength === 0 || data.byteLength > partSpec.constraint.maxBytes) {
        throw new TransportError(
          'VALIDATION_FAILED',
          `Payload size ${data.byteLength} violates partition "${partitionName}" limit (1..${partSpec.constraint.maxBytes}).`
        );
      }

      const chunkSize = Math.max(1024, this.options.chunkSizeBytes ?? 16384);
      const total = data.byteLength;
      const nextBuf = new Uint8Array(total);

      for (let offset = 0; offset < total; offset += chunkSize) {
        throwIfAborted(signal);
        await this.maybeDelay();
        if (this.options.simulateDisconnectOnWrite && offset >= Math.min(chunkSize, total)) {
          this.connectedDeviceId = null;
          this.addLog('error', 'write', `Simulated USB disconnect during write to ${partitionName}.`);
          throw new TransportError(
            'DISCONNECTED',
            `USB connection lost mid-write while flashing "${partitionName}".`,
            true,
            'Reconnect USB cable and restore from your verified backup.'
          );
        }
        const end = Math.min(total, offset + chunkSize);
        nextBuf.set(data.subarray(offset, end), offset);
        onProgress?.({
          stage: 'write',
          artifactName: partitionName,
          bytesProcessed: end,
          totalBytes: total,
          percent: Math.round((end / Math.max(1, total)) * 100),
          message: `Writing ${partitionName} (${end}/${total} bytes)`
        });
      }

      if (this.options.simulateDisconnectOnWrite && total <= chunkSize) {
        this.connectedDeviceId = null;
        this.addLog('error', 'write', `Simulated USB disconnect during write to ${partitionName}.`);
        throw new TransportError(
          'DISCONNECTED',
          `USB connection lost mid-write while flashing "${partitionName}".`,
          true,
          'Reconnect USB cable and restore from your verified backup.'
        );
      }

      const bufMap = this.partitionBuffers.get(spec.id);
      if (bufMap) {
        bufMap.set(partitionName, nextBuf);
      }

      let readbackSha256 = await sha256Hex(nextBuf);
      if (this.options.simulateChecksumMismatchOnVerify) {
        readbackSha256 = '0'.repeat(64);
      }

      this.addLog('info', 'write', `Flashed ${partitionName} (${total} bytes, readback=${readbackSha256.slice(0, 12)}...).`);
      return {
        bytesWritten: total,
        readbackSha256
      };
    });
  }

  public async verifyPartition(partitionName: string, expectedSha256: string): Promise<boolean> {
    return this.lock.runExclusive(`verifyPartition:${partitionName}`, async () => {
      const spec = this.requireConnectedSpec();
      if (this.options.simulateChecksumMismatchOnVerify) {
        this.addLog('warn', 'verify', `Simulated checksum mismatch verifying ${partitionName}.`);
        return false;
      }
      const bufMap = this.partitionBuffers.get(spec.id);
      const buf = bufMap?.get(partitionName);
      if (!buf) {
        throw new TransportError('VALIDATION_FAILED', `Partition "${partitionName}" not found.`);
      }
      const actual = await sha256Hex(buf);
      const matches = actual.toLowerCase() === expectedSha256.toLowerCase();
      this.addLog(
        matches ? 'info' : 'warn',
        'verify',
        `Verify ${partitionName}: ${matches ? 'MATCH' : 'MISMATCH'}.`
      );
      return matches;
    });
  }

  public getLog(): TransportLogEntry[] {
    return [...this.logs];
  }
}
