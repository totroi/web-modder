import { identifyChipset, type UsbDeviceDescriptorInput } from '../chipsets/index.js';
import {
  parseCpuInfo,
  parseMemInfo,
  parseProcMtd,
  parseUname
} from '../protocol/serialProbe.js';
import {
  SCHEMA_VERSION,
  type CapturedArtifactMeta,
  type HardwareConstraints,
  type PartitionConstraint
} from '../types/index.js';
import {
  TransportError,
  TransportOperationLock,
  type DeviceTransport,
  type DiscoveredDevice,
  type ProgressEvent,
  type TransportLogEntry
} from './types.js';

export interface WebSerialPortInfo {
  usbVendorId?: number;
  usbProductId?: number;
}

export interface WebSerialReaderLike {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
}

export interface WebSerialWriterLike {
  write(chunk: Uint8Array): Promise<void>;
  releaseLock(): void;
}

export interface WebSerialPortLike {
  getInfo(): WebSerialPortInfo;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable?: { getReader(): WebSerialReaderLike } | null;
  writable?: { getWriter(): WebSerialWriterLike } | null;
}

export interface WebSerialLike {
  getPorts(): Promise<WebSerialPortLike[]>;
  requestPort(options?: { filters?: Array<{ usbVendorId?: number; usbProductId?: number }> }): Promise<WebSerialPortLike>;
}

export interface WebSerialTransportOptions {
  serial?: WebSerialLike;
  baudRate?: number;
  commandTimeoutMs?: number;
}

export class WebSerialTransport implements DeviceTransport {
  public readonly kind = 'webserial' as const;

  private readonly lock = new TransportOperationLock();
  private readonly serialOverride?: WebSerialLike;
  private readonly baudRate: number;
  private readonly commandTimeoutMs: number;
  private readonly logs: TransportLogEntry[] = [];
  private portMap: Map<string, WebSerialPortLike> = new Map();
  private connectedDevice: DiscoveredDevice | null = null;
  private connectedPort: WebSerialPortLike | null = null;

  constructor(options: WebSerialTransportOptions = {}) {
    this.serialOverride = options.serial;
    this.baudRate = options.baudRate ?? 115200;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 2500;
  }

  private getSerialApi(): WebSerialLike {
    const api =
      this.serialOverride ??
      ((globalThis as { navigator?: { serial?: WebSerialLike } }).navigator?.serial);
    if (!api) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        'WebSerial API is unavailable in this browser/runtime.',
        true,
        'Use desktop Chrome/Edge on HTTPS/localhost or connect via the Local Companion Bridge.'
      );
    }
    return api;
  }

  private addLog(level: TransportLogEntry['level'], stage: string, message: string): void {
    this.logs.push({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    });
  }

  private toDescriptor(port: WebSerialPortLike): UsbDeviceDescriptorInput {
    const info = port.getInfo();
    return {
      vendorId: info.usbVendorId ?? 0,
      productId: info.usbProductId ?? 0,
      interfaces: [{ interfaceNumber: 0, interfaceClass: 0x02, interfaceSubclass: 0x02, interfaceProtocol: 0x01 }]
    };
  }

  public async requestPort(
    filters?: Array<{ usbVendorId?: number; usbProductId?: number }>
  ): Promise<DiscoveredDevice> {
    const api = this.getSerialApi();
    try {
      const port = await api.requestPort(filters ? { filters } : undefined);
      const id = `webserial-${this.portMap.size}`;
      this.portMap.set(id, port);
      const usb = this.toDescriptor(port);
      return {
        id,
        transportKind: 'webserial',
        usb,
        chipset: identifyChipset(usb),
        connected: false
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransportError('PERMISSION_DENIED', `WebSerial port selection failed: ${msg}`, true);
    }
  }

  public async listDevices(): Promise<DiscoveredDevice[]> {
    const api = this.getSerialApi();
    const ports = await api.getPorts();
    this.portMap.clear();
    const devices: DiscoveredDevice[] = [];
    ports.forEach((port, idx) => {
      const info = port.getInfo();
      const vid = (info.usbVendorId ?? 0).toString(16).padStart(4, '0');
      const pid = (info.usbProductId ?? 0).toString(16).padStart(4, '0');
      const id = `webserial-${vid}:${pid}-${idx}`;
      this.portMap.set(id, port);
      const usb = this.toDescriptor(port);
      devices.push({
        id,
        transportKind: 'webserial',
        usb,
        chipset: identifyChipset(usb),
        connected: this.connectedDevice?.id === id
      });
    });
    this.addLog('info', 'discover', `Listed ${devices.length} WebSerial port(s).`);
    return devices;
  }

  public async connect(deviceId: string): Promise<DiscoveredDevice> {
    if (!this.portMap.has(deviceId)) {
      await this.listDevices();
    }
    const port = this.portMap.get(deviceId);
    if (!port) {
      throw new TransportError('DEVICE_NOT_FOUND', `WebSerial port "${deviceId}" not found.`);
    }
    await port.open({ baudRate: this.baudRate });
    const usb = this.toDescriptor(port);
    this.connectedPort = port;
    this.connectedDevice = {
      id: deviceId,
      transportKind: 'webserial',
      usb,
      chipset: identifyChipset(usb),
      connected: true
    };
    this.addLog('info', 'connect', `Opened WebSerial port ${deviceId} at ${this.baudRate} baud.`);
    return { ...this.connectedDevice };
  }

  public async disconnect(): Promise<void> {
    if (this.connectedPort) {
      try {
        await this.connectedPort.close();
      } catch {
        // Ignore close errors
      }
    }
    this.connectedPort = null;
    this.connectedDevice = null;
    this.addLog('info', 'disconnect', 'Closed WebSerial port.');
  }

  public isConnected(): boolean {
    return this.connectedPort !== null && this.connectedDevice !== null;
  }

  public getConnectedDevice(): DiscoveredDevice | null {
    return this.connectedDevice ? { ...this.connectedDevice } : null;
  }

  private async runReadOnlyCommand(port: WebSerialPortLike, command: string): Promise<string> {
    if (!port.writable || !port.readable) {
      throw new TransportError('PROTOCOL_ERROR', 'Serial port streams are not readable/writable.');
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const writer = port.writable.getWriter();
    const reader = port.readable.getReader();

    try {
      await writer.write(encoder.encode(command));

      let output = '';
      const deadline = Date.now() + this.commandTimeoutMs;

      while (Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
          timerId = setTimeout(() => resolve({ timedOut: true }), remaining);
        });

        const readResult = await Promise.race([
          reader.read().then((r) => ({ timedOut: false as const, r })),
          timeoutPromise
        ]);

        if (timerId !== undefined) clearTimeout(timerId);

        if (readResult.timedOut) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (readResult.r.done) {
          break;
        }
        if (readResult.r.value) {
          output += decoder.decode(readResult.r.value, { stream: true });
          // Stop early if shell prompt returns
          if (/(#|\$|=>)\s*$/.test(output)) {
            break;
          }
        }
      }
      return output;
    } finally {
      writer.releaseLock();
      reader.releaseLock();
    }
  }

  public async readHardwareConstraints(): Promise<HardwareConstraints> {
    return this.lock.runExclusive('readHardwareConstraints', async () => {
      if (!this.connectedPort || !this.connectedDevice) {
        throw new TransportError('NOT_CONNECTED', 'No WebSerial port is connected.');
      }

      const port = this.connectedPort;
      const dev = this.connectedDevice;

      if (dev.chipset.supportLevel === 'advisory-only' || dev.chipset.protocol !== 'cdc-acm') {
        throw new TransportError(
          'UNSUPPORTED_PROTOCOL',
          `Direct WebSerial probing is not supported for protocol "${dev.chipset.protocol}" (${dev.chipset.socFamily}).`,
          true,
          dev.chipset.notes
        );
      }

      await this.runReadOnlyCommand(port, '\r\n');
      const unameOut = await this.runReadOnlyCommand(port, 'uname -a\n');
      const cpuOut = await this.runReadOnlyCommand(port, 'cat /proc/cpuinfo\n');
      const mtdOut = await this.runReadOnlyCommand(port, 'cat /proc/mtd\n');
      const memOut = await this.runReadOnlyCommand(port, 'cat /proc/meminfo\n');

      const uname = parseUname(unameOut);
      const cpu = parseCpuInfo(cpuOut);
      const mtd = parseProcMtd(mtdOut);
      const mem = parseMemInfo(memOut);

      let offsetAcc = 0;
      const partitions: PartitionConstraint[] = mtd.map((m) => {
        const lower = m.name.toLowerCase();
        const isProtected =
          lower.includes('boot') || lower.includes('spl') || lower.includes('uboot');
        const p: PartitionConstraint = {
          name: m.name,
          kind: isProtected ? 'bootloader' : lower.includes('rootfs') ? 'rootfs' : 'firmware',
          offsetBytes: offsetAcc,
          maxBytes: m.sizeBytes,
          eraseBlockBytes: m.eraseSizeBytes > 0 ? m.eraseSizeBytes : 4096,
          pageSizeBytes: 2048,
          filesystem: 'unknown',
          protected: isProtected,
          immutable: false,
          readable: false,
          writable: false
        };
        offsetAcc += m.sizeBytes;
        return p;
      });

      const arch = cpu.architecture !== 'unknown' ? cpu.architecture : uname.machine;

      this.addLog('info', 'identify', `Probed CDC-ACM serial console (${partitions.length} MTD partition(s)).`);

      return {
        schemaVersion: SCHEMA_VERSION,
        deviceId: dev.id,
        capturedAt: new Date().toISOString(),
        identity: {
          vendorId: dev.usb.vendorId,
          productId: dev.usb.productId,
          manufacturer: dev.usb.manufacturerName || dev.chipset.socFamily,
          product: dev.usb.productName || 'CDC-ACM Serial Device',
          serialNumber: dev.usb.serialNumber || 'serial',
          socFamily: dev.chipset.socFamily,
          boardName: cpu.hardware !== 'unknown' ? cpu.hardware : 'serial-target',
          architecture: arch,
          abi: arch.includes('64') ? 'arm64-v8a' : 'armeabi-v7a'
        },
        memory: {
          ramBytes: mem.totalBytes,
          usableRamBytes: mem.availableBytes
        },
        storage: {
          type: partitions.length > 0 ? 'spi-nand' : 'unknown',
          totalBytes: offsetAcc,
          pageSizeBytes: 2048,
          eraseBlockBytes: partitions[0]?.eraseBlockBytes ?? 4096,
          requireEraseBlockAlignment: true
        },
        bootloader: {
          type: 'CDC-ACM Console (Read-Only Probe)',
          protocol: 'cdc-acm',
          locked: false
        },
        partitions,
        notes: [
          `Serial console telemetry probed (${uname.sysname} ${uname.release} ${arch}).`,
          'Binary partition read/write is disabled over raw CDC-ACM; use Fastboot/DFU/FEL or Companion Bridge.'
        ]
      };
    });
  }

  public async readArtifact(
    _partitionName: string,
    _onProgress?: (ev: ProgressEvent) => void,
    _signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    throw new TransportError(
      'UNSUPPORTED_PROTOCOL',
      'Binary partition capture is not supported over raw CDC-ACM serial.',
      true,
      'Use Fastboot/DFU/FEL or Companion Bridge for binary partition capture/flash'
    );
  }

  public async writeArtifact(
    _partitionName: string,
    _data: Uint8Array,
    _onProgress?: (ev: ProgressEvent) => void,
    _signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }> {
    throw new TransportError(
      'UNSUPPORTED_PROTOCOL',
      'Binary partition flashing is not supported over raw CDC-ACM serial.',
      true,
      'Use Fastboot/DFU/FEL or Companion Bridge for binary partition capture/flash'
    );
  }

  public async verifyPartition(_partitionName: string, _expectedSha256: string): Promise<boolean> {
    throw new TransportError(
      'UNSUPPORTED_PROTOCOL',
      'Binary partition verification is not supported over raw CDC-ACM serial.',
      true,
      'Use Fastboot/DFU/FEL or Companion Bridge for binary partition capture/flash'
    );
  }

  public getLog(): TransportLogEntry[] {
    return [...this.logs];
  }
}
