import { identifyChipset, type UsbDeviceDescriptorInput, type UsbInterfaceDescriptorSummary } from '../chipsets/index.js';
import { sha256Hex } from '../capture/sha256.js';
import {
  DFU_REQUEST,
  DFU_STATE,
  parseDfuStatus,
  decodeFelResponse,
  encodeFelCommandPacket,
  encodeFelUsbRequest,
  encodeFastbootCommand,
  FEL_CMD,
  parseFastbootResponse,
  parseFastbootVars,
  parseFelVersion
} from '../protocol/index.js';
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

export interface WebUsbEndpointLike {
  endpointNumber: number;
  direction: 'in' | 'out';
  type: 'bulk' | 'interrupt' | 'isochronous';
  packetSize?: number;
}

export interface WebUsbAlternateInterfaceLike {
  alternateSetting: number;
  interfaceClass: number;
  interfaceSubclass: number;
  interfaceProtocol: number;
  endpoints: WebUsbEndpointLike[];
}

export interface WebUsbInterfaceLike {
  interfaceNumber: number;
  alternate: WebUsbAlternateInterfaceLike;
  alternates: WebUsbAlternateInterfaceLike[];
}

export interface WebUsbConfigurationLike {
  configurationValue: number;
  interfaces: WebUsbInterfaceLike[];
}

export interface WebUsbTransferResult {
  status: 'ok' | 'stall' | 'babble';
  data?: DataView;
  bytesWritten?: number;
}

export interface WebUsbControlTransferParameters {
  requestType: 'standard' | 'class' | 'vendor';
  recipient: 'device' | 'interface' | 'endpoint' | 'other';
  request: number;
  value: number;
  index: number;
}

export interface WebUsbDeviceLike {
  vendorId: number;
  productId: number;
  manufacturerName?: string;
  productName?: string;
  serialNumber?: string;
  opened: boolean;
  configuration?: WebUsbConfigurationLike | null;
  configurations?: WebUsbConfigurationLike[];
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(configurationValue: number): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  releaseInterface?(interfaceNumber: number): Promise<void>;
  transferIn(endpointNumber: number, length: number): Promise<WebUsbTransferResult>;
  transferOut(endpointNumber: number, data: BufferSource): Promise<WebUsbTransferResult>;
  controlTransferIn(
    setup: WebUsbControlTransferParameters,
    length: number
  ): Promise<WebUsbTransferResult>;
  controlTransferOut(
    setup: WebUsbControlTransferParameters,
    data?: BufferSource
  ): Promise<WebUsbTransferResult>;
}

export interface WebUsbLike {
  getDevices(): Promise<WebUsbDeviceLike[]>;
  requestDevice(options: { filters: Array<{ vendorId?: number; productId?: number; classCode?: number }> }): Promise<WebUsbDeviceLike>;
}

export interface WebUsbTransportOptions {
  usb?: WebUsbLike;
}

function getDeviceId(dev: WebUsbDeviceLike, index: number): string {
  const vid = dev.vendorId.toString(16).padStart(4, '0');
  const pid = dev.productId.toString(16).padStart(4, '0');
  const serial = dev.serialNumber?.trim() || `idx${index}`;
  return `webusb-${vid}:${pid}-${serial}`;
}

function extractInterfaces(dev: WebUsbDeviceLike): UsbInterfaceDescriptorSummary[] {
  const cfg = dev.configuration ?? dev.configurations?.[0];
  if (!cfg) return [];
  return cfg.interfaces.map((iface) => ({
    interfaceNumber: iface.interfaceNumber,
    interfaceClass: iface.alternate.interfaceClass,
    interfaceSubclass: iface.alternate.interfaceSubclass,
    interfaceProtocol: iface.alternate.interfaceProtocol
  }));
}

function toDescriptorInput(dev: WebUsbDeviceLike): UsbDeviceDescriptorInput {
  return {
    vendorId: dev.vendorId,
    productId: dev.productId,
    manufacturerName: dev.manufacturerName,
    productName: dev.productName,
    serialNumber: dev.serialNumber,
    interfaces: extractInterfaces(dev)
  };
}

function dataViewToUint8Array(view?: DataView): Uint8Array {
  if (!view) return new Uint8Array(0);
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

const DIRECT_PROTOCOLS = new Set(['fastboot', 'allwinner-fel', 'usb-dfu']);

export class WebUsbTransport implements DeviceTransport {
  public readonly kind = 'webusb' as const;

  private readonly lock = new TransportOperationLock();
  private readonly usbOverride?: WebUsbLike;
  private readonly logs: TransportLogEntry[] = [];
  private deviceMap: Map<string, WebUsbDeviceLike> = new Map();
  private connectedDevice: DiscoveredDevice | null = null;
  private connectedUsbDevice: WebUsbDeviceLike | null = null;
  private claimedInterfaceNumber: number | null = null;
  private bulkInEp: number | null = null;
  private bulkOutEp: number | null = null;
  private lastConstraints: HardwareConstraints | null = null;
  private felScratchpadAddr = 0x00002000;

  constructor(options: WebUsbTransportOptions = {}) {
    this.usbOverride = options.usb;
  }

  private getUsbApi(): WebUsbLike {
    const api =
      this.usbOverride ??
      ((globalThis as { navigator?: { usb?: WebUsbLike } }).navigator?.usb);
    if (!api) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        'WebUSB API is unavailable in this browser/runtime.',
        true,
        'Use Chrome/Edge on HTTPS/localhost or connect via the Local Companion Bridge.'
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

  public async requestDevice(
    filters: Array<{ vendorId?: number; productId?: number; classCode?: number }> = [
      { vendorId: 0x1f3a },
      { vendorId: 0x18d1 },
      { vendorId: 0x2207 },
      { vendorId: 0x0e8d },
      { vendorId: 0x05c6 },
      { vendorId: 0x04fc },
      { vendorId: 0x0483 },
      { vendorId: 0x28e9 },
      { vendorId: 0x1a86 },
      { vendorId: 0x10c4 },
      { vendorId: 0x0403 },
      { vendorId: 0x067b },
      { vendorId: 0x0525 },
      { vendorId: 0x1d6b },
      { classCode: 0xff },
      { classCode: 0xfe },
      { classCode: 0x02 }
    ]
  ): Promise<DiscoveredDevice> {
    const api = this.getUsbApi();
    try {
      const dev = await api.requestDevice({ filters });
      const id = getDeviceId(dev, this.deviceMap.size);
      this.deviceMap.set(id, dev);
      const usbDesc = toDescriptorInput(dev);
      const chipset = identifyChipset(usbDesc);
      this.addLog('info', 'discover', `Granted WebUSB permission for ${id} (${chipset.socFamily}).`);
      return {
        id,
        transportKind: 'webusb',
        usb: usbDesc,
        chipset,
        connected: false
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransportError(
        'PERMISSION_DENIED',
        `WebUSB device selection cancelled or denied: ${msg}`,
        true
      );
    }
  }

  public async listDevices(): Promise<DiscoveredDevice[]> {
    const api = this.getUsbApi();
    const rawDevices = await api.getDevices();
    this.deviceMap.clear();
    const discovered: DiscoveredDevice[] = [];
    rawDevices.forEach((dev, index) => {
      const id = getDeviceId(dev, index);
      this.deviceMap.set(id, dev);
      const usbDesc = toDescriptorInput(dev);
      const chipset = identifyChipset(usbDesc);
      discovered.push({
        id,
        transportKind: 'webusb',
        usb: usbDesc,
        chipset,
        connected: this.connectedDevice?.id === id
      });
    });
    this.addLog('info', 'discover', `Enumerated ${discovered.length} paired WebUSB device(s).`);
    return discovered;
  }

  public async connect(deviceId: string): Promise<DiscoveredDevice> {
    if (!this.deviceMap.has(deviceId)) {
      await this.listDevices();
    }
    const usbDev = this.deviceMap.get(deviceId);
    if (!usbDev) {
      throw new TransportError('DEVICE_NOT_FOUND', `WebUSB device "${deviceId}" not found.`);
    }

    const usbDesc = toDescriptorInput(usbDev);
    const chipset = identifyChipset(usbDesc);

    try {
      if (!usbDev.opened) {
        await usbDev.open();
      }
      if (!usbDev.configuration) {
        const defaultCfg = usbDev.configurations?.[0]?.configurationValue ?? 1;
        await usbDev.selectConfiguration(defaultCfg);
      }

      const cfg = usbDev.configuration ?? usbDev.configurations?.[0];
      const targetIface = this.selectTargetInterface(cfg, chipset.protocol);
      if (targetIface) {
        await usbDev.claimInterface(targetIface.interfaceNumber);
        this.claimedInterfaceNumber = targetIface.interfaceNumber;
        const inEp = targetIface.alternate.endpoints.find(
          (e) => e.direction === 'in' && e.type === 'bulk'
        );
        const outEp = targetIface.alternate.endpoints.find(
          (e) => e.direction === 'out' && e.type === 'bulk'
        );
        this.bulkInEp = inEp?.endpointNumber ?? null;
        this.bulkOutEp = outEp?.endpointNumber ?? null;
      } else {
        this.claimedInterfaceNumber = 0;
        this.bulkInEp = null;
        this.bulkOutEp = null;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!DIRECT_PROTOCOLS.has(chipset.protocol) || chipset.supportLevel === 'advisory-only') {
        throw new TransportError(
          'UNSUPPORTED_PROTOCOL',
          `Cannot claim WebUSB interface for ${chipset.protocol} (${msg}).`,
          true,
          chipset.driverHints.join(' ') || chipset.notes
        );
      }
      throw new TransportError(
        'PERMISSION_DENIED',
        `Failed to open/claim WebUSB interface: ${msg}`,
        true,
        chipset.driverHints.join(' ') || 'Ensure WinUSB/udev permissions are configured.'
      );
    }

    this.connectedUsbDevice = usbDev;
    this.connectedDevice = {
      id: deviceId,
      transportKind: 'webusb',
      usb: usbDesc,
      chipset,
      connected: true
    };
    this.lastConstraints = null;
    this.felScratchpadAddr = 0x00002000;
    this.addLog('info', 'connect', `Connected WebUSB device ${deviceId} (${chipset.protocol}).`);
    return { ...this.connectedDevice };
  }

  private selectTargetInterface(
    cfg: WebUsbConfigurationLike | null | undefined,
    protocol: string
  ): WebUsbInterfaceLike | undefined {
    if (!cfg || cfg.interfaces.length === 0) return undefined;
    if (protocol === 'fastboot') {
      return (
        cfg.interfaces.find(
          (i) =>
            i.alternate.interfaceClass === 0xff &&
            i.alternate.interfaceSubclass === 0x42 &&
            i.alternate.interfaceProtocol === 0x03
        ) ?? cfg.interfaces[0]
      );
    }
    if (protocol === 'usb-dfu') {
      return (
        cfg.interfaces.find(
          (i) => i.alternate.interfaceClass === 0xfe && i.alternate.interfaceSubclass === 0x01
        ) ?? cfg.interfaces[0]
      );
    }
    return cfg.interfaces[0];
  }

  public async disconnect(): Promise<void> {
    if (this.connectedUsbDevice) {
      try {
        if (this.claimedInterfaceNumber !== null && this.connectedUsbDevice.releaseInterface) {
          await this.connectedUsbDevice.releaseInterface(this.claimedInterfaceNumber);
        }
        if (this.connectedUsbDevice.opened) {
          await this.connectedUsbDevice.close();
        }
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.connectedUsbDevice = null;
    this.connectedDevice = null;
    this.claimedInterfaceNumber = null;
    this.bulkInEp = null;
    this.bulkOutEp = null;
    this.lastConstraints = null;
    this.felScratchpadAddr = 0x00002000;
    this.addLog('info', 'disconnect', 'Disconnected WebUSB device.');
  }

  public isConnected(): boolean {
    return this.connectedDevice !== null && this.connectedUsbDevice !== null;
  }

  public getConnectedDevice(): DiscoveredDevice | null {
    return this.connectedDevice ? { ...this.connectedDevice } : null;
  }

  private requireConnected(): { device: DiscoveredDevice; usbDev: WebUsbDeviceLike } {
    if (!this.connectedDevice || !this.connectedUsbDevice) {
      throw new TransportError('NOT_CONNECTED', 'No WebUSB device is connected.');
    }
    return { device: this.connectedDevice, usbDev: this.connectedUsbDevice };
  }

  private assertProtocolSupported(device: DiscoveredDevice): void {
    if (device.chipset.supportLevel === 'advisory-only' || !DIRECT_PROTOCOLS.has(device.chipset.protocol)) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        `Direct WebUSB does not support protocol "${device.chipset.protocol}" (${device.chipset.socFamily}).`,
        true,
        `${device.chipset.notes} ${device.chipset.driverHints.join(' ')}`.trim()
      );
    }
  }

  private requireBulkEndpoints(): { inEp: number; outEp: number } {
    if (this.bulkInEp === null || this.bulkOutEp === null) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        'Bulk IN/OUT endpoints were not found on claimed USB interface.'
      );
    }
    return { inEp: this.bulkInEp, outEp: this.bulkOutEp };
  }

  public async readHardwareConstraints(): Promise<HardwareConstraints> {
    return this.lock.runExclusive('readHardwareConstraints', async () => {
      const { device, usbDev } = this.requireConnected();
      this.assertProtocolSupported(device);

      let constraints: HardwareConstraints;
      if (device.chipset.protocol === 'fastboot') {
        constraints = await this.readFastbootConstraints(device, usbDev);
      } else if (device.chipset.protocol === 'allwinner-fel') {
        constraints = await this.readFelConstraints(device, usbDev);
      } else if (device.chipset.protocol === 'usb-dfu') {
        constraints = await this.readDfuConstraints(device, usbDev);
      } else {
        throw new TransportError('UNSUPPORTED_PROTOCOL', `Unsupported protocol "${device.chipset.protocol}".`);
      }

      this.lastConstraints = constraints;
      this.addLog('info', 'identify', `Read hardware constraints via ${device.chipset.protocol}.`);
      return constraints;
    });
  }

  private async readFastbootConstraints(
    device: DiscoveredDevice,
    usbDev: WebUsbDeviceLike
  ): Promise<HardwareConstraints> {
    const { inEp, outEp } = this.requireBulkEndpoints();
    const infoLines: string[] = [];

    const sendRes = await usbDev.transferOut(outEp, encodeFastbootCommand('getvar:all') as BufferSource);
    if (sendRes.status !== 'ok') {
      throw new TransportError('PROTOCOL_ERROR', `Fastboot getvar:all failed to send (${sendRes.status}).`);
    }

    for (let i = 0; i < 256; i++) {
      const res = await usbDev.transferIn(inEp, 4096);
      const parsed = parseFastbootResponse(dataViewToUint8Array(res.data));
      if (parsed.type === 'INFO') {
        infoLines.push(parsed.payload);
      } else if (parsed.type === 'OKAY') {
        break;
      } else if (parsed.type === 'FAIL') {
        break;
      } else {
        throw new TransportError('PROTOCOL_ERROR', `Unexpected Fastboot response: ${parsed.raw}`);
      }
    }

    const vars = parseFastbootVars(infoLines);
    const partitions: PartitionConstraint[] = [];
    const partSizes = new Map<string, number>();
    const partTypes = new Map<string, string>();

    for (const [k, v] of Object.entries(vars)) {
      if (k.startsWith('partition-size:')) {
        const name = k.slice('partition-size:'.length).trim();
        const bytes = Number.parseInt(v, v.startsWith('0x') ? 16 : 10);
        if (name && Number.isFinite(bytes) && bytes > 0) {
          partSizes.set(name, bytes);
        }
      } else if (k.startsWith('partition-type:')) {
        const name = k.slice('partition-type:'.length).trim();
        if (name) partTypes.set(name, v);
      }
    }

    let offsetAcc = 0;
    for (const [name, size] of partSizes.entries()) {
      const lower = name.toLowerCase();
      const isProtected =
        lower.includes('boot0') ||
        lower.includes('uboot') ||
        lower.includes('spl') ||
        lower.includes('bootloader');
      const fsRaw = (partTypes.get(name) ?? 'unknown').toLowerCase();
      const fs: PartitionConstraint['filesystem'] =
        fsRaw === 'ext4' || fsRaw === 'squashfs' || fsRaw === 'ubifs' || fsRaw === 'fat32'
          ? fsRaw
          : 'raw';
      partitions.push({
        name,
        kind: isProtected ? 'bootloader' : lower.includes('boot') || lower.includes('kernel') ? 'kernel' : 'firmware',
        offsetBytes: offsetAcc,
        maxBytes: size,
        eraseBlockBytes: 4096,
        pageSizeBytes: 2048,
        filesystem: fs,
        protected: isProtected,
        immutable: false,
        readable: true,
        writable: true
      });
      offsetAcc += size;
    }

    const totalStorage = Array.from(partSizes.values()).reduce((a, b) => a + b, 0);
    const unlockedVal = (vars['unlocked'] ?? '').toLowerCase();

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: device.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: device.usb.vendorId,
        productId: device.usb.productId,
        manufacturer: device.usb.manufacturerName || device.chipset.socFamily,
        product: vars['product'] || device.usb.productName || 'Fastboot Device',
        serialNumber: vars['serialno'] || device.usb.serialNumber || 'unknown',
        socFamily: device.chipset.socFamily,
        boardName: vars['variant'] || vars['product'] || 'fastboot-board',
        architecture: vars['cpu-abi'] || 'armv7l',
        abi: vars['cpu-abi'] || 'armeabi-v7a'
      },
      memory: {
        ramBytes: 0,
        usableRamBytes: 0
      },
      storage: {
        type: 'emmc',
        totalBytes: totalStorage,
        pageSizeBytes: 2048,
        eraseBlockBytes: 4096,
        requireEraseBlockAlignment: true
      },
      bootloader: {
        type: vars['version-bootloader'] || 'Fastboot Bootloader',
        protocol: 'fastboot',
        locked: unlockedVal === 'no' || unlockedVal === 'false'
      },
      partitions,
      notes: [
        `Fastboot vars read (${Object.keys(vars).length} entries).`,
        'Note: Many vendor Fastboot bootloaders disable partition readback (`fetch`/`upload`); WebModder fails closed if rejected.'
      ]
    };
  }

  private async felUsbWrite(
    usbDev: WebUsbDeviceLike,
    inEp: number,
    outEp: number,
    payload: Uint8Array
  ): Promise<void> {
    await usbDev.transferOut(outEp, encodeFelUsbRequest('write', payload.byteLength) as BufferSource);
    await usbDev.transferOut(outEp, payload as BufferSource);
    const statusRes = await usbDev.transferIn(inEp, 13);
    const status = decodeFelResponse(dataViewToUint8Array(statusRes.data));
    if (!status.ok) {
      throw new TransportError('PROTOCOL_ERROR', `FEL USB write failed with status ${status.status}.`);
    }
  }

  private async felUsbRead(
    usbDev: WebUsbDeviceLike,
    inEp: number,
    outEp: number,
    length: number
  ): Promise<Uint8Array> {
    await usbDev.transferOut(outEp, encodeFelUsbRequest('read', length) as BufferSource);
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const chunkRes = await usbDev.transferIn(inEp, length - offset);
      const chunk = dataViewToUint8Array(chunkRes.data);
      if (chunk.byteLength === 0) break;
      const take = Math.min(chunk.byteLength, length - offset);
      out.set(chunk.subarray(0, take), offset);
      offset += take;
    }
    const statusRes = await usbDev.transferIn(inEp, 13);
    const status = decodeFelResponse(dataViewToUint8Array(statusRes.data));
    if (!status.ok) {
      throw new TransportError('PROTOCOL_ERROR', `FEL USB read failed with status ${status.status}.`);
    }
    return offset === length ? out : out.subarray(0, offset);
  }

  private async felSendCommand(
    usbDev: WebUsbDeviceLike,
    inEp: number,
    outEp: number,
    cmd: number,
    address = 0,
    length = 0
  ): Promise<void> {
    await this.felUsbWrite(usbDev, inEp, outEp, encodeFelCommandPacket(cmd, address, length, 0));
  }

  private async felReadStatus(usbDev: WebUsbDeviceLike, inEp: number, outEp: number): Promise<void> {
    await this.felUsbRead(usbDev, inEp, outEp, 8);
  }

  private async readFelConstraints(
    device: DiscoveredDevice,
    usbDev: WebUsbDeviceLike
  ): Promise<HardwareConstraints> {
    const { inEp, outEp } = this.requireBulkEndpoints();
    await this.felSendCommand(usbDev, inEp, outEp, FEL_CMD.VERIFY_DEVICE, 0, 0);
    const verBytes = await this.felUsbRead(usbDev, inEp, outEp, 32);
    await this.felReadStatus(usbDev, inEp, outEp);
    const verInfo = parseFelVersion(verBytes);

    const isF133RiscV = verInfo.socId === 0x00185900 || (verInfo.socId & 0xffff) === 0x1859;
    this.felScratchpadAddr =
      verInfo.scratchpad > 0 ? verInfo.scratchpad : isF133RiscV ? 0x00020000 : 0x00002000;

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: device.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: device.usb.vendorId,
        productId: device.usb.productId,
        manufacturer: device.usb.manufacturerName || 'Allwinner Technology',
        product:
          device.usb.productName ||
          (isF133RiscV
            ? 'Allwinner F133 / D1s FEL (RISC-V)'
            : `Allwinner FEL (SoC 0x${verInfo.socId.toString(16)})`),
        serialNumber: device.usb.serialNumber || 'fel-brom',
        socFamily: 'Allwinner',
        boardName: isF133RiscV ? 'allwinner-f133-d1s' : `sunxi-0x${verInfo.socId.toString(16)}`,
        architecture: isF133RiscV ? 'riscv64' : 'armv7l',
        abi: isF133RiscV ? 'lp64d' : 'armeabi-v7a'
      },
      memory: isF133RiscV
        ? {
            ramBytes: 64 * 1024 * 1024,
            usableRamBytes: 48 * 1024 * 1024
          }
        : {
            ramBytes: 0,
            usableRamBytes: 0
          },
      storage: {
        type: isF133RiscV ? 'spi-nor' : 'spi-nand',
        totalBytes: 32 * 1024,
        pageSizeBytes: 512,
        eraseBlockBytes: 4096,
        requireEraseBlockAlignment: false
      },
      bootloader: {
        type: `Allwinner BROM FEL (${verInfo.signature || 'AWUSBFEX'})`,
        protocol: 'allwinner-fel',
        locked: false
      },
      partitions: [
        {
          name: 'sram',
          kind: 'bootloader',
          offsetBytes: this.felScratchpadAddr,
          maxBytes: 32 * 1024,
          eraseBlockBytes: 4096,
          pageSizeBytes: 512,
          filesystem: 'raw',
          protected: true,
          immutable: false,
          readable: true,
          writable: true
        },
        {
          name: 'nand_raw',
          kind: 'full-flash',
          offsetBytes: 0,
          maxBytes: 128 * 1024 * 1024,
          eraseBlockBytes: 4096,
          pageSizeBytes: 2048,
          filesystem: 'raw',
          protected: true,
          immutable: false,
          readable: false,
          writable: false
        }
      ],
      notes: [
        `FEL VERIFY_DEVICE reported SoC ID 0x${verInfo.socId.toString(16)}, FW 0x${verInfo.firmwareVersion.toString(16)}, scratchpad 0x${this.felScratchpadAddr.toString(16)}.`,
        isF133RiscV
          ? 'Detected Allwinner F133 / D1s RISC-V SoC (64 MB integrated DDR2). Use Companion Bridge with `xfel` for full SPI NOR/NAND read and write.'
          : 'Raw NAND/eMMC read/write in FEL mode requires loading a DRAM/flash stub via Companion Bridge (`xfel` or `sunxi-fel`).'
      ]
    };
  }

  private async readDfuConstraints(
    device: DiscoveredDevice,
    usbDev: WebUsbDeviceLike
  ): Promise<HardwareConstraints> {
    const iface = this.claimedInterfaceNumber ?? 0;
    const statusRes = await usbDev.controlTransferIn(
      {
        requestType: 'class',
        recipient: 'interface',
        request: DFU_REQUEST.GETSTATUS,
        value: 0,
        index: iface
      },
      6
    );
    const status = parseDfuStatus(dataViewToUint8Array(statusRes.data));
    if (status.state === DFU_STATE.DFU_ERROR) {
      await usbDev.controlTransferOut({
        requestType: 'class',
        recipient: 'interface',
        request: DFU_REQUEST.CLRSTATUS,
        value: 0,
        index: iface
      });
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: device.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: device.usb.vendorId,
        productId: device.usb.productId,
        manufacturer: device.usb.manufacturerName || device.chipset.socFamily,
        product: device.usb.productName || 'USB DFU Target',
        serialNumber: device.usb.serialNumber || 'dfu',
        socFamily: device.chipset.socFamily,
        boardName: 'usb-dfu-target',
        architecture: 'arm-cortex-m',
        abi: 'eabi'
      },
      memory: {
        ramBytes: 0,
        usableRamBytes: 0
      },
      storage: {
        type: 'spi-nor',
        totalBytes: 1024 * 1024,
        pageSizeBytes: 256,
        eraseBlockBytes: 4096,
        requireEraseBlockAlignment: false
      },
      bootloader: {
        type: 'USB DFU 1.1',
        protocol: 'usb-dfu',
        locked: false
      },
      partitions: [
        {
          name: 'dfu_flash',
          kind: 'firmware',
          offsetBytes: 0,
          maxBytes: 1024 * 1024,
          eraseBlockBytes: 4096,
          pageSizeBytes: 256,
          filesystem: 'raw',
          protected: false,
          immutable: false,
          readable: true,
          writable: true
        }
      ],
      notes: [`USB DFU status ok=${status.ok}, state=${status.state}.`]
    };
  }

  public async readArtifact(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    return this.lock.runExclusive(`readArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const { device, usbDev } = this.requireConnected();
      this.assertProtocolSupported(device);

      let data: Uint8Array;
      if (device.chipset.protocol === 'fastboot') {
        data = await this.readFastbootPartition(usbDev, partitionName, onProgress, signal);
      } else if (device.chipset.protocol === 'allwinner-fel') {
        data = await this.readFelRegion(usbDev, partitionName, onProgress, signal);
      } else if (device.chipset.protocol === 'usb-dfu') {
        data = await this.readDfuFlash(usbDev, partitionName, onProgress, signal);
      } else {
        throw new TransportError('UNSUPPORTED_PROTOCOL', `Unsupported protocol "${device.chipset.protocol}".`);
      }

      const sha256 = await sha256Hex(data);
      const partConstraint = this.lastConstraints?.partitions.find((p) => p.name === partitionName);
      return {
        meta: {
          id: `${device.id}-${partitionName}`,
          partitionName,
          fileName: `${partitionName.replace(/[^a-zA-Z0-9._-]/g, '_')}.bin`,
          kind: partConstraint?.kind ?? 'firmware',
          offsetBytes: partConstraint?.offsetBytes ?? 0,
          sizeBytes: data.byteLength,
          sha256,
          capturedAt: new Date().toISOString(),
          verifiedReadback: true
        },
        data
      };
    });
  }

  private async readFastbootPartition(
    usbDev: WebUsbDeviceLike,
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    const { inEp, outEp } = this.requireBulkEndpoints();
    await usbDev.transferOut(
      outEp,
      encodeFastbootCommand(`fetch:${partitionName}`) as BufferSource
    );

    const headerRes = await usbDev.transferIn(inEp, 512);
    const parsedHeader = parseFastbootResponse(dataViewToUint8Array(headerRes.data));
    if (parsedHeader.type === 'FAIL') {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        `Bootloader rejected Fastboot fetch for "${partitionName}": ${parsedHeader.payload}`,
        true,
        'Most Android/head-unit Fastboot bootloaders disable readback (`fetch`). Use FEL/DFU or Companion Bridge (`adb`/dump) instead.'
      );
    }
    if (parsedHeader.type !== 'DATA' || parsedHeader.dataLength === undefined) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `Unexpected Fastboot response to fetch:${partitionName}: ${parsedHeader.raw}`
      );
    }

    const total = parsedHeader.dataLength;
    const out = new Uint8Array(total);
    let offset = 0;

    while (offset < total) {
      throwIfAborted(signal);
      const chunkRes = await usbDev.transferIn(inEp, Math.min(16384, total - offset));
      const chunk = dataViewToUint8Array(chunkRes.data);
      if (chunk.byteLength === 0) break;
      const take = Math.min(chunk.byteLength, total - offset);
      out.set(chunk.subarray(0, take), offset);
      offset += take;
      onProgress?.({
        stage: 'read',
        artifactName: partitionName,
        bytesProcessed: offset,
        totalBytes: total,
        percent: Math.round((offset / Math.max(1, total)) * 100),
        message: `Fastboot reading ${partitionName} (${offset}/${total} bytes)`
      });
    }

    const doneRes = await usbDev.transferIn(inEp, 512);
    const doneParsed = parseFastbootResponse(dataViewToUint8Array(doneRes.data));
    if (doneParsed.type !== 'OKAY') {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `Fastboot fetch did not complete with OKAY: ${doneParsed.raw}`
      );
    }
    return out;
  }

  private async readFelRegion(
    usbDev: WebUsbDeviceLike,
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    if (partitionName !== 'sram') {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        `Allwinner FEL direct WebUSB cannot read raw partition "${partitionName}" without a DRAM/NAND stub.`,
        true,
        'Use the Companion Bridge with `xfel` (F133/D1s) or `sunxi-fel` to dump full SPI flash, or read `sram` only.'
      );
    }
    const { inEp, outEp } = this.requireBulkEndpoints();
    const sramLen = 4096;
    await this.felSendCommand(usbDev, inEp, outEp, FEL_CMD.READ, this.felScratchpadAddr, sramLen);
    throwIfAborted(signal);
    const payload = await this.felUsbRead(usbDev, inEp, outEp, sramLen);
    await this.felReadStatus(usbDev, inEp, outEp);
    onProgress?.({
      stage: 'read',
      artifactName: partitionName,
      bytesProcessed: payload.byteLength,
      totalBytes: payload.byteLength,
      percent: 100,
      message: `FEL read ${payload.byteLength} bytes from SRAM (0x${this.felScratchpadAddr.toString(16)})`
    });
    return payload;
  }

  private async readDfuFlash(
    usbDev: WebUsbDeviceLike,
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    const iface = this.claimedInterfaceNumber ?? 0;
    const chunkSize = 1024;
    const chunks: Uint8Array[] = [];
    let total = 0;

    for (let blockNum = 0; blockNum < 4096; blockNum++) {
      throwIfAborted(signal);
      const res = await usbDev.controlTransferIn(
        {
          requestType: 'class',
          recipient: 'interface',
          request: DFU_REQUEST.UPLOAD,
          value: blockNum,
          index: iface
        },
        chunkSize
      );
      const chunk = dataViewToUint8Array(res.data);
      if (chunk.byteLength === 0) break;
      chunks.push(new Uint8Array(chunk));
      total += chunk.byteLength;
      onProgress?.({
        stage: 'read',
        artifactName: partitionName,
        bytesProcessed: total,
        totalBytes: total,
        percent: 50,
        message: `DFU uploaded ${total} bytes`
      });
      if (chunk.byteLength < chunkSize) break;
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    onProgress?.({
      stage: 'read',
      artifactName: partitionName,
      bytesProcessed: total,
      totalBytes: total,
      percent: 100,
      message: `DFU upload complete (${total} bytes)`
    });
    return out;
  }

  public async writeArtifact(
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }> {
    return this.lock.runExclusive(`writeArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const { device, usbDev } = this.requireConnected();
      this.assertProtocolSupported(device);

      if (device.chipset.protocol === 'fastboot') {
        await this.writeFastbootPartition(usbDev, partitionName, data, onProgress, signal);
        return { bytesWritten: data.byteLength };
      }
      if (device.chipset.protocol === 'allwinner-fel') {
        if (partitionName !== 'sram') {
          throw new TransportError(
            'UNSUPPORTED_PROTOCOL',
            `Allwinner FEL direct WebUSB cannot flash raw partition "${partitionName}" without a DRAM/NAND stub.`,
            true,
            'Use Companion Bridge with `xfel` (F133/D1s) or `sunxi-fel`, or switch device to Fastboot.'
          );
        }
        const { inEp, outEp } = this.requireBulkEndpoints();
        await this.felSendCommand(
          usbDev,
          inEp,
          outEp,
          FEL_CMD.WRITE,
          this.felScratchpadAddr,
          data.byteLength
        );
        await this.felUsbWrite(usbDev, inEp, outEp, data);
        await this.felReadStatus(usbDev, inEp, outEp);
        onProgress?.({
          stage: 'write',
          artifactName: partitionName,
          bytesProcessed: data.byteLength,
          totalBytes: data.byteLength,
          percent: 100,
          message: `FEL wrote ${data.byteLength} bytes to SRAM (0x${this.felScratchpadAddr.toString(16)})`
        });
        return { bytesWritten: data.byteLength };
      }
      if (device.chipset.protocol === 'usb-dfu') {
        await this.writeDfuFlash(usbDev, partitionName, data, onProgress, signal);
        return { bytesWritten: data.byteLength };
      }

      throw new TransportError('UNSUPPORTED_PROTOCOL', `Unsupported protocol "${device.chipset.protocol}".`);
    });
  }

  private async writeFastbootPartition(
    usbDev: WebUsbDeviceLike,
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const { inEp, outEp } = this.requireBulkEndpoints();
    const hexLen = data.byteLength.toString(16).padStart(8, '0');
    await usbDev.transferOut(
      outEp,
      encodeFastbootCommand(`download:${hexLen}`) as BufferSource
    );

    const dlResp = parseFastbootResponse(dataViewToUint8Array((await usbDev.transferIn(inEp, 512)).data));
    if (dlResp.type !== 'DATA') {
      throw new TransportError('PROTOCOL_ERROR', `Fastboot download rejected: ${dlResp.raw}`);
    }

    const chunkSize = 16384;
    for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
      throwIfAborted(signal);
      const end = Math.min(data.byteLength, offset + chunkSize);
      await usbDev.transferOut(outEp, data.subarray(offset, end) as BufferSource);
      onProgress?.({
        stage: 'write',
        artifactName: partitionName,
        bytesProcessed: end,
        totalBytes: data.byteLength,
        percent: Math.round((end / Math.max(1, data.byteLength)) * 100),
        message: `Fastboot downloading ${partitionName} (${end}/${data.byteLength} bytes)`
      });
    }

    const dlDone = parseFastbootResponse(dataViewToUint8Array((await usbDev.transferIn(inEp, 512)).data));
    if (dlDone.type !== 'OKAY') {
      throw new TransportError('PROTOCOL_ERROR', `Fastboot download failed: ${dlDone.raw}`);
    }

    await usbDev.transferOut(
      outEp,
      encodeFastbootCommand(`flash:${partitionName}`) as BufferSource
    );
    const flashDone = parseFastbootResponse(dataViewToUint8Array((await usbDev.transferIn(inEp, 512)).data));
    if (flashDone.type !== 'OKAY') {
      throw new TransportError('PROTOCOL_ERROR', `Fastboot flash:${partitionName} failed: ${flashDone.raw}`);
    }
  }

  private async writeDfuFlash(
    usbDev: WebUsbDeviceLike,
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const iface = this.claimedInterfaceNumber ?? 0;
    const chunkSize = 1024;
    let blockNum = 0;
    for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
      throwIfAborted(signal);
      const end = Math.min(data.byteLength, offset + chunkSize);
      await usbDev.controlTransferOut(
        {
          requestType: 'class',
          recipient: 'interface',
          request: DFU_REQUEST.DNLOAD,
          value: blockNum++,
          index: iface
        },
        data.subarray(offset, end) as BufferSource
      );
      const statusRes = await usbDev.controlTransferIn(
        {
          requestType: 'class',
          recipient: 'interface',
          request: DFU_REQUEST.GETSTATUS,
          value: 0,
          index: iface
        },
        6
      );
      const status = parseDfuStatus(dataViewToUint8Array(statusRes.data));
      if (!status.ok) {
        throw new TransportError('PROTOCOL_ERROR', `DFU download error status ${status.status}.`);
      }
      onProgress?.({
        stage: 'write',
        artifactName: partitionName,
        bytesProcessed: end,
        totalBytes: data.byteLength,
        percent: Math.round((end / Math.max(1, data.byteLength)) * 100),
        message: `DFU flashing ${partitionName} (${end}/${data.byteLength} bytes)`
      });
    }
    // Zero-length DFU_DNLOAD triggers manifest
    await usbDev.controlTransferOut({
      requestType: 'class',
      recipient: 'interface',
      request: DFU_REQUEST.DNLOAD,
      value: blockNum,
      index: iface
    });
  }

  public async verifyPartition(partitionName: string, expectedSha256: string): Promise<boolean> {
    const { meta } = await this.readArtifact(partitionName);
    return meta.sha256.toLowerCase() === expectedSha256.toLowerCase();
  }

  public getLog(): TransportLogEntry[] {
    return [...this.logs];
  }
}
