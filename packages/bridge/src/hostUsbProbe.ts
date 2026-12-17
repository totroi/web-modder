import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SCHEMA_VERSION,
  TransportError,
  TransportOperationLock,
  createSimpleZipBuffer,
  identifyChipset,
  parseCpuInfo,
  parseFastbootVars,
  parseMemInfo,
  parseProcMtd,
  parseUname,
  sha256Hex,
  throwIfAborted,
  type CapturedArtifactMeta,
  type DeviceTransport,
  type DiscoveredDevice,
  type HardwareConstraints,
  type PartitionConstraint,
  type ProgressEvent,
  type TransportLogEntry,
  type UsbDeviceDescriptorInput
} from '@web-modder/core';

export const PROBE_TIMEOUT_MS = 5000;
export const TRANSFER_TIMEOUT_MS = 120000;

export const CANDIDATE_BRIDGE_TOOLS = [
  'adb',
  'fastboot',
  'dfu-util',
  'xfel',
  'sunxi-fel',
  'rkdeveloptool'
] as const;

export type BridgeToolName = (typeof CANDIDATE_BRIDGE_TOOLS)[number];

export interface ExecFileRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ExecFileRunner = (
  file: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal }
) => Promise<ExecFileRunResult>;

export interface HostUsbProbeAdapterOptions {
  platform?: NodeJS.Platform;
  execRunner?: ExecFileRunner;
  probeTimeoutMs?: number;
  transferTimeoutMs?: number;
}

const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_SERIAL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
const SAFE_ADB_WIFI_ADDR_RE = /^[a-zA-Z0-9._-]+:\d{1,5}$/;
const INTERESTING_APK_RE =
  /(launcher|carplay|zlink|carlink|tlink|autokit|systemui|radio|media|bt|mcu|settings|car|auto)/i;

export const defaultExecFileRunner: ExecFileRunner = (file, args, options) => {
  return new Promise<ExecFileRunResult>((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        shell: false,
        signal: options.signal
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');

        if (!err) {
          resolve({ stdout: outStr, stderr: errStr, exitCode: 0 });
          return;
        }

        const errObj = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string;
          code?: string | number;
        };

        if (errObj.name === 'AbortError' || options.signal?.aborted) {
          reject(new TransportError('ABORTED', `Command "${file}" was aborted.`, true));
          return;
        }

        if (errObj.killed) {
          reject(
            new TransportError(
              'TIMEOUT',
              `Command "${file}" timed out after ${options.timeoutMs}ms.`,
              true
            )
          );
          return;
        }

        if (errObj.code === 'ENOENT') {
          reject(errObj);
          return;
        }

        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1;
        resolve({ stdout: outStr, stderr: errStr, exitCode });
      }
    );

    // Close stdin immediately so child CLI tools never block waiting for input.
    child.stdin?.end();
  });
};

interface RawHostUsbEntry {
  usb: UsbDeviceDescriptorInput;
  source: string;
  hintProtocol?: 'adb' | 'fastboot';
}

function parseHexId(raw: string | number | undefined): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw & 0xffff;
  }
  if (typeof raw === 'string') {
    const hexMatch = /0x([0-9a-fA-F]{1,4})/i.exec(raw) ?? /^([0-9a-fA-F]{4})$/i.exec(raw.trim());
    if (hexMatch?.[1]) {
      return Number.parseInt(hexMatch[1], 16) & 0xffff;
    }
    const dec = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(dec) && dec > 0) {
      return dec & 0xffff;
    }
  }
  return null;
}

export function parseWindowsPnpJson(stdout: string): RawHostUsbEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  const results: RawHostUsbEntry[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const instanceId = String(rec['InstanceId'] ?? '');
    const idMatch = /VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})(?:\\([^\\]+))?/i.exec(instanceId);
    if (!idMatch) continue;

    const vendorId = Number.parseInt(idMatch[1] ?? '0', 16);
    const productId = Number.parseInt(idMatch[2] ?? '0', 16);
    const rawSerial = idMatch[3] ?? '';
    const serialNumber =
      rawSerial && !rawSerial.includes('&') && SAFE_SERIAL_RE.test(rawSerial)
        ? rawSerial
        : undefined;

    const dedupeKey = `${vendorId}:${productId}:${serialNumber ?? instanceId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    results.push({
      source: 'win32-pnp',
      usb: {
        vendorId,
        productId,
        productName: typeof rec['FriendlyName'] === 'string' ? rec['FriendlyName'] : undefined,
        manufacturerName:
          typeof rec['Manufacturer'] === 'string' ? rec['Manufacturer'] : undefined,
        serialNumber
      }
    });
  }

  return results;
}

export function parseLsusbOutput(stdout: string): RawHostUsbEntry[] {
  const results: RawHostUsbEntry[] = [];
  const lineRe = /^Bus\s+\d+\s+Device\s+\d+:\s+ID\s+([0-9a-fA-F]{4}):([0-9a-fA-F]{4})\s*(.*)$/;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = lineRe.exec(rawLine.trim());
    if (!match) continue;
    const vendorId = Number.parseInt(match[1] ?? '0', 16);
    const productId = Number.parseInt(match[2] ?? '0', 16);
    const productName = match[3]?.trim() || undefined;
    results.push({
      source: 'linux-lsusb',
      usb: {
        vendorId,
        productId,
        productName
      }
    });
  }
  return results;
}

export function parseMacIoregOutput(stdout: string): RawHostUsbEntry[] {
  const results: RawHostUsbEntry[] = [];
  const blocks = stdout.split(/\+-o\s+/);
  for (const block of blocks) {
    const vidMatch = /"idVendor"\s*=\s*(\d+)/.exec(block);
    const pidMatch = /"idProduct"\s*=\s*(\d+)/.exec(block);
    if (!vidMatch || !pidMatch) continue;
    const vendorId = Number.parseInt(vidMatch[1] ?? '0', 10) & 0xffff;
    const productId = Number.parseInt(pidMatch[1] ?? '0', 10) & 0xffff;
    const prodNameMatch = /"USB Product Name"\s*=\s*"([^"]+)"/.exec(block);
    const vendorNameMatch = /"USB Vendor Name"\s*=\s*"([^"]+)"/.exec(block);
    const serialMatch = /"USB Serial Number"\s*=\s*"([^"]+)"/.exec(block);

    results.push({
      source: 'darwin-ioreg',
      usb: {
        vendorId,
        productId,
        productName: prodNameMatch?.[1],
        manufacturerName: vendorNameMatch?.[1],
        serialNumber: serialMatch?.[1]
      }
    });
  }
  return results;
}

export function parseMacSystemProfilerJson(stdout: string): RawHostUsbEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const results: RawHostUsbEntry[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    const vid = parseHexId(rec['vendor_id'] as string | number | undefined);
    const pid = parseHexId(rec['product_id'] as string | number | undefined);
    if (vid !== null && pid !== null) {
      results.push({
        source: 'darwin-system-profiler',
        usb: {
          vendorId: vid,
          productId: pid,
          productName: typeof rec['_name'] === 'string' ? rec['_name'] : undefined,
          manufacturerName:
            typeof rec['manufacturer'] === 'string' ? rec['manufacturer'] : undefined,
          serialNumber: typeof rec['serial_num'] === 'string' ? rec['serial_num'] : undefined
        }
      });
    }
    if (Array.isArray(rec['_items'])) {
      walk(rec['_items']);
    }
  };

  const root = parsed as Record<string, unknown>;
  walk(root['SPUSBDataType'] ?? parsed);
  return results;
}

function parseAdbDevicesOutput(stdout: string): RawHostUsbEntry[] {
  const entries: RawHostUsbEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state || state === 'offline') continue;
    const modelTok = parts.find((p) => p.startsWith('model:'));
    const productTok = parts.find((p) => p.startsWith('product:'));
    entries.push({
      source: 'adb-cli',
      hintProtocol: 'adb',
      usb: {
        vendorId: 0x18d1,
        productId: 0x4ee7,
        productName: modelTok?.slice('model:'.length) ?? productTok?.slice('product:'.length) ?? 'ADB Device',
        serialNumber: serial,
        interfaces: [{ interfaceNumber: 0, interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: 0x01 }]
      }
    });
  }
  return entries;
}

function parseFastbootDevicesOutput(stdout: string): RawHostUsbEntry[] {
  const entries: RawHostUsbEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\S+)\s+fastboot\b/.exec(line);
    if (!match?.[1]) continue;
    entries.push({
      source: 'fastboot-cli',
      hintProtocol: 'fastboot',
      usb: {
        vendorId: 0x18d1,
        productId: 0xd00d,
        productName: 'Fastboot Bootloader Device',
        serialNumber: match[1],
        interfaces: [{ interfaceNumber: 0, interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: 0x03 }]
      }
    });
  }
  return entries;
}

function parseAdbProps(stdout: string): Record<string, string> {
  const props: Record<string, string> = {};
  const re = /^\[([^\]]+)\]:\s*\[([^\]]*)\]/;
  for (const line of stdout.split(/\r?\n/)) {
    const m = re.exec(line.trim());
    if (m?.[1]) {
      props[m[1]] = m[2] ?? '';
    }
  }
  return props;
}

function parseAdbWmSize(stdout: string): { widthPx: number; heightPx: number } | null {
  const overrideMatch = /Override size:\s*(\d+)x(\d+)/i.exec(stdout);
  const physicalMatch = /Physical size:\s*(\d+)x(\d+)/i.exec(stdout);
  const match = overrideMatch ?? physicalMatch;
  if (!match) return null;
  const widthPx = Number.parseInt(match[1] ?? '0', 10);
  const heightPx = Number.parseInt(match[2] ?? '0', 10);
  if (widthPx > 0 && heightPx > 0) {
    return { widthPx, heightPx };
  }
  return null;
}

function parseAdbWmDensity(stdout: string): number {
  const overrideMatch = /Override density:\s*(\d+)/i.exec(stdout);
  const physicalMatch = /Physical density:\s*(\d+)/i.exec(stdout);
  const match = overrideMatch ?? physicalMatch;
  const dpi = match ? Number.parseInt(match[1] ?? '160', 10) : 160;
  return Number.isFinite(dpi) && dpi > 0 ? dpi : 160;
}

function parseAdbPackageList(
  stdout: string
): Array<{ packageName: string; apkPath: string; systemApp: boolean }> {
  const results: Array<{ packageName: string; apkPath: string; systemApp: boolean }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('package:')) continue;
    const eqIdx = line.lastIndexOf('=');
    if (eqIdx <= 'package:'.length) continue;
    const apkPath = line.slice('package:'.length, eqIdx).trim();
    const packageName = line.slice(eqIdx + 1).trim();
    if (!apkPath || !packageName || !apkPath.startsWith('/')) continue;
    const systemApp = apkPath.startsWith('/system') || apkPath.startsWith('/vendor') || apkPath.startsWith('/product');
    if (!systemApp || INTERESTING_APK_RE.test(packageName) || INTERESTING_APK_RE.test(apkPath)) {
      results.push({ packageName, apkPath, systemApp });
    }
    if (results.length >= 24) break;
  }
  return results;
}

export function parseXfelSpiSize(output: string): number {
  const withBytesMatch = /\bwith\s+(\d+)\s*bytes?\b/i.exec(output);
  if (withBytesMatch?.[1]) {
    const val = Number.parseInt(withBytesMatch[1], 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  const hexBytesMatch = /\b0x([0-9a-fA-F]+)\s*bytes?\b/i.exec(output);
  if (hexBytesMatch?.[1]) {
    const val = Number.parseInt(hexBytesMatch[1], 16);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return parseSunxiSpiFlashSize(output);
}

function parseSunxiSpiFlashSize(output: string): number {
  const byteMatch = /\bsize\s*[:=]\s*(\d+)\s*bytes?\b/i.exec(output) ?? /\b(\d+)\s*bytes?\b/i.exec(output);
  if (byteMatch?.[1]) {
    const val = Number.parseInt(byteMatch[1], 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  const mbMatch = /(\d+)\s*M(?:B|iB)\b/i.exec(output);
  if (mbMatch?.[1]) {
    const val = Number.parseInt(mbMatch[1], 10) * 1024 * 1024;
    if (Number.isFinite(val) && val > 0) return val;
  }
  return 0;
}

interface RockchipPartitionInfo {
  name: string;
  startSector: number;
  sectorCount: number;
}

function parseRockchipPpt(stdout: string): RockchipPartitionInfo[] {
  const results: RockchipPartitionInfo[] = [];
  // Common rkdeveloptool ppt lines: "00  00002000  00004000  uboot" or "0x00002000  0x00004000  boot"
  const lineRe = /^\s*(?:\d+\s+)?(?:0x)?([0-9a-fA-F]{4,8})\s+(?:0x)?([0-9a-fA-F]{4,8})\s+([a-zA-Z0-9._-]+)\s*$/;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = lineRe.exec(rawLine.trim());
    if (!m) continue;
    const startSector = Number.parseInt(m[1] ?? '0', 16);
    const sectorCount = Number.parseInt(m[2] ?? '0', 16);
    const name = m[3] ?? '';
    if (name && Number.isFinite(startSector) && Number.isFinite(sectorCount) && sectorCount > 0) {
      results.push({ name, startSector, sectorCount });
    }
  }
  return results;
}

function cleanFastbootOutputLines(combined: string): string[] {
  return combined
    .split(/\r?\n/)
    .map((line) => line.replace(/^\(bootloader\)\s*/i, '').trim())
    .filter(Boolean);
}

export class HostUsbProbeAdapter implements DeviceTransport {
  public readonly kind = 'bridge' as const;

  private readonly platform: NodeJS.Platform;
  private readonly execRunner: ExecFileRunner;
  private readonly probeTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly lock = new TransportOperationLock();
  private readonly logs: TransportLogEntry[] = [];

  private availableTools: string[] = [];
  private deviceMap = new Map<string, DiscoveredDevice>();
  private connectedDevice: DiscoveredDevice | null = null;
  private lastConstraints: HardwareConstraints | null = null;
  private adbApkPathMap = new Map<string, string>();
  private adbConfigSnapshotZip: Uint8Array | null = null;
  private felSpiFlashBytes = 0;
  private felBackend: 'xfel' | 'sunxi-fel' | null = null;
  private felSpiKind: 'spinor' | 'spinand' = 'spinor';
  private rockchipPartitionMap = new Map<string, RockchipPartitionInfo>();

  constructor(options: HostUsbProbeAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.execRunner = options.execRunner ?? defaultExecFileRunner;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.transferTimeoutMs = options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS;
  }

  private addLog(level: TransportLogEntry['level'], stage: string, message: string): void {
    this.logs.push({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    });
  }

  private async runExec(
    file: string,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<ExecFileRunResult | null> {
    try {
      return await this.execRunner(file, args, { timeoutMs, signal });
    } catch (err) {
      if (err instanceof TransportError) {
        throw err;
      }
      const errCode = (err as NodeJS.ErrnoException).code;
      if (errCode === 'ENOENT') {
        return null;
      }
      this.addLog('warn', 'probe', `Command "${file}" failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  public async probeAvailableTools(): Promise<string[]> {
    const locator = this.platform === 'win32' ? 'where.exe' : 'which';
    const found: string[] = [];

    for (const tool of CANDIDATE_BRIDGE_TOOLS) {
      const res = await this.runExec(locator, [tool], this.probeTimeoutMs);
      if (res && res.exitCode === 0 && res.stdout.trim().length > 0) {
        found.push(tool);
      }
    }

    this.availableTools = found;
    return [...found];
  }

  public getAvailableTools(): string[] {
    return [...this.availableTools];
  }

  private async enumerateOsUsb(): Promise<RawHostUsbEntry[]> {
    if (this.platform === 'win32') {
      const psScript =
        "Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'USB\\*' } | Select-Object InstanceId,FriendlyName,Manufacturer,Status | ConvertTo-Json -Compress";
      const res = await this.runExec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        this.probeTimeoutMs
      );
      if (!res || res.exitCode !== 0) return [];
      return parseWindowsPnpJson(res.stdout);
    }

    if (this.platform === 'darwin') {
      const ioregRes = await this.runExec('ioreg', ['-p', 'IOUSB', '-l', '-w', '0'], this.probeTimeoutMs);
      if (ioregRes && ioregRes.exitCode === 0) {
        const parsed = parseMacIoregOutput(ioregRes.stdout);
        if (parsed.length > 0) return parsed;
      }
      const spRes = await this.runExec('system_profiler', ['SPUSBDataType', '-json'], this.probeTimeoutMs);
      if (spRes && spRes.exitCode === 0) {
        return parseMacSystemProfilerJson(spRes.stdout);
      }
      return [];
    }

    if (this.platform === 'linux') {
      const res = await this.runExec('lsusb', [], this.probeTimeoutMs);
      if (!res || res.exitCode !== 0) return [];
      return parseLsusbOutput(res.stdout);
    }

    return [];
  }

  public async listDevices(): Promise<DiscoveredDevice[]> {
    const tools = await this.probeAvailableTools();
    const rawEntries = await this.enumerateOsUsb();

    if (tools.includes('adb')) {
      const adbRes = await this.runExec('adb', ['devices', '-l'], this.probeTimeoutMs);
      if (adbRes && adbRes.exitCode === 0) {
        const adbEntries = parseAdbDevicesOutput(adbRes.stdout);
        for (const adbEntry of adbEntries) {
          const matchingOs =
            rawEntries.find(
              (e) =>
                adbEntry.usb.serialNumber &&
                e.usb.serialNumber === adbEntry.usb.serialNumber
            ) ??
            (adbEntries.length === 1
              ? rawEntries.find(
                  (e) =>
                    !e.usb.serialNumber &&
                    identifyChipset(e.usb, { availableBridgeTools: tools }).protocol === 'adb'
                )
              : undefined);
          if (matchingOs) {
            matchingOs.usb.interfaces = adbEntry.usb.interfaces;
            if (!matchingOs.usb.serialNumber && adbEntry.usb.serialNumber) {
              matchingOs.usb.serialNumber = adbEntry.usb.serialNumber;
            }
          } else {
            rawEntries.push(adbEntry);
          }
        }
      }
    }

    if (tools.includes('fastboot')) {
      const fbRes = await this.runExec('fastboot', ['devices'], this.probeTimeoutMs);
      if (fbRes && fbRes.exitCode === 0) {
        const fbEntries = parseFastbootDevicesOutput(fbRes.stdout);
        for (const fbEntry of fbEntries) {
          const matchingOs =
            rawEntries.find(
              (e) =>
                fbEntry.usb.serialNumber &&
                e.usb.serialNumber === fbEntry.usb.serialNumber
            ) ??
            (fbEntries.length === 1
              ? rawEntries.find(
                  (e) =>
                    !e.usb.serialNumber &&
                    identifyChipset(e.usb, { availableBridgeTools: tools }).protocol === 'fastboot'
                )
              : undefined);
          if (matchingOs) {
            matchingOs.usb.interfaces = fbEntry.usb.interfaces;
            if (!matchingOs.usb.serialNumber && fbEntry.usb.serialNumber) {
              matchingOs.usb.serialNumber = fbEntry.usb.serialNumber;
            }
          } else {
            rawEntries.push(fbEntry);
          }
        }
      }
    }

    this.deviceMap.clear();
    const discovered: DiscoveredDevice[] = [];

    rawEntries.forEach((entry, idx) => {
      const vidHex = entry.usb.vendorId.toString(16).padStart(4, '0');
      const pidHex = entry.usb.productId.toString(16).padStart(4, '0');
      const serialSlug = entry.usb.serialNumber?.trim() || `idx${idx}`;
      const id = `host-${vidHex}:${pidHex}-${serialSlug}`;
      const chipset = identifyChipset(entry.usb, { availableBridgeTools: tools });

      const dev: DiscoveredDevice = {
        id,
        transportKind: 'bridge',
        usb: entry.usb,
        chipset,
        connected: this.connectedDevice?.id === id
      };
      this.deviceMap.set(id, dev);
      discovered.push(dev);
    });

    this.addLog(
      'info',
      'discover',
      `Host USB probe found ${discovered.length} device(s) on ${this.platform} (tools: ${tools.join(', ') || 'none'}).`
    );

    return discovered;
  }

  public async connectAdbWifi(address: string): Promise<DiscoveredDevice[]> {
    const trimmed = address.trim();
    if (!SAFE_ADB_WIFI_ADDR_RE.test(trimmed)) {
      throw new TransportError(
        'VALIDATION_FAILED',
        `Invalid ADB Wi-Fi address "${trimmed}". Use host:port such as 192.168.1.50:5555.`
      );
    }
    const tools = await this.probeAvailableTools();
    if (!tools.includes('adb')) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        'Required host tool "adb" was not found in PATH for ADB over Wi-Fi.',
        true,
        'Install Android Platform Tools (`adb`) and restart the Companion Bridge.'
      );
    }
    const res = await this.runExec('adb', ['connect', trimmed], this.probeTimeoutMs);
    if (!res || res.exitCode !== 0 || /unable to connect|failed to connect|cannot connect/i.test(`${res.stdout}\n${res.stderr}`)) {
      throw new TransportError(
        'DISCONNECTED',
        `Could not connect ADB over Wi-Fi to ${trimmed}${res ? `: ${(res.stderr || res.stdout).trim()}` : ''}.`,
        true,
        'Make sure your car unit and computer are on the same Wi-Fi network and Wireless ADB / port 5555 is enabled.'
      );
    }
    this.addLog('info', 'connect', `Connected ADB over Wi-Fi to ${trimmed}.`);
    return this.listDevices();
  }

  public async connect(deviceId: string): Promise<DiscoveredDevice> {
    if (!this.deviceMap.has(deviceId)) {
      await this.listDevices();
    }
    const dev = this.deviceMap.get(deviceId);
    if (!dev) {
      throw new TransportError('DEVICE_NOT_FOUND', `Host USB device "${deviceId}" not found.`);
    }
    this.connectedDevice = { ...dev, connected: true };
    this.lastConstraints = null;
    this.adbApkPathMap.clear();
    this.adbConfigSnapshotZip = null;
    this.felSpiFlashBytes = 0;
    this.felBackend = null;
    this.felSpiKind = 'spinor';
    this.rockchipPartitionMap.clear();
    this.addLog('info', 'connect', `Selected host USB device ${deviceId} (${dev.chipset.protocol}).`);
    return { ...this.connectedDevice };
  }

  public async disconnect(): Promise<void> {
    if (this.connectedDevice) {
      this.addLog('info', 'disconnect', `Disconnected host USB device ${this.connectedDevice.id}.`);
    }
    this.connectedDevice = null;
    this.lastConstraints = null;
    this.adbApkPathMap.clear();
    this.adbConfigSnapshotZip = null;
    this.felSpiFlashBytes = 0;
    this.felBackend = null;
    this.felSpiKind = 'spinor';
    this.rockchipPartitionMap.clear();
  }

  public isConnected(): boolean {
    return this.connectedDevice !== null;
  }

  public getConnectedDevice(): DiscoveredDevice | null {
    return this.connectedDevice ? { ...this.connectedDevice } : null;
  }

  private requireConnected(): DiscoveredDevice {
    if (!this.connectedDevice) {
      throw new TransportError('NOT_CONNECTED', 'No host USB device is connected.');
    }
    return this.connectedDevice;
  }

  private getSerialArgs(dev: DiscoveredDevice): string[] {
    const serial = dev.usb.serialNumber?.trim();
    if (serial && SAFE_SERIAL_RE.test(serial)) {
      return ['-s', serial];
    }
    return [];
  }

  private requireTool(tool: BridgeToolName, dev: DiscoveredDevice): void {
    if (!this.availableTools.includes(tool)) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        `Required host tool "${tool}" was not found in PATH for protocol "${dev.chipset.protocol}".`,
        true,
        `Install "${tool}" and add it to PATH, or check device driver setup. ${dev.chipset.driverHints.join(' ')}`.trim()
      );
    }
  }

  public async readHardwareConstraints(): Promise<HardwareConstraints> {
    return this.lock.runExclusive('readHardwareConstraints', async () => {
      const dev = this.requireConnected();
      await this.probeAvailableTools();

      let constraints: HardwareConstraints;
      switch (dev.chipset.protocol) {
        case 'fastboot':
          constraints = await this.readFastbootConstraints(dev);
          break;
        case 'adb':
          constraints = await this.readAdbConstraints(dev);
          break;
        case 'usb-dfu':
          constraints = await this.readDfuConstraints(dev);
          break;
        case 'allwinner-fel':
          constraints = await this.readFelConstraints(dev);
          break;
        case 'rockchip-rockusb':
          constraints = await this.readRockchipConstraints(dev);
          break;
        default:
          throw new TransportError(
            'UNSUPPORTED_PROTOCOL',
            `Host bridge cannot read hardware constraints for protocol "${dev.chipset.protocol}" (${dev.chipset.socFamily}).`,
            true,
            `${dev.chipset.notes} ${dev.chipset.driverHints.join(' ')}`.trim()
          );
      }

      this.lastConstraints = constraints;
      this.addLog('info', 'identify', `Read hardware constraints via ${dev.chipset.protocol} for ${dev.id}.`);
      return constraints;
    });
  }

  private async readFastbootConstraints(dev: DiscoveredDevice): Promise<HardwareConstraints> {
    this.requireTool('fastboot', dev);
    const args = [...this.getSerialArgs(dev), 'getvar', 'all'];
    const res = await this.runExec('fastboot', args, this.probeTimeoutMs);
    if (!res || res.exitCode !== 0) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `fastboot getvar all failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
        true,
        'Verify the device is in Fastboot bootloader mode and WinUSB/udev permissions allow access.'
      );
    }

    const lines = cleanFastbootOutputLines(`${res.stdout}\n${res.stderr}`);
    const vars = parseFastbootVars(lines);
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
    const partitions: PartitionConstraint[] = [];
    for (const [name, size] of partSizes.entries()) {
      const lower = name.toLowerCase();
      const isProtected =
        lower.includes('boot0') ||
        lower.includes('uboot') ||
        lower.includes('spl') ||
        lower.includes('bootloader');
      const fsRaw = (partTypes.get(name) ?? 'raw').toLowerCase();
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
      deviceId: dev.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: dev.usb.vendorId,
        productId: dev.usb.productId,
        manufacturer: dev.usb.manufacturerName || dev.chipset.socFamily,
        product: vars['product'] || dev.usb.productName || 'Fastboot Device',
        serialNumber: vars['serialno'] || dev.usb.serialNumber || 'unknown',
        socFamily: dev.chipset.socFamily,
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
      notes: [`fastboot getvar all returned ${Object.keys(vars).length} variable(s).`]
    };
  }

  private async readAdbConstraints(dev: DiscoveredDevice): Promise<HardwareConstraints> {
    this.requireTool('adb', dev);
    const sArgs = this.getSerialArgs(dev);

    const propRes = await this.runExec('adb', [...sArgs, 'shell', 'getprop'], this.probeTimeoutMs);
    if (!propRes || propRes.exitCode !== 0) {
      const errDetail = propRes?.stderr.trim() || propRes?.stdout.trim() || 'adb unavailable';
      const isAuth = /unauthorized/i.test(errDetail);
      throw new TransportError(
        isAuth ? 'PERMISSION_DENIED' : 'PROTOCOL_ERROR',
        `adb shell getprop failed: ${errDetail}`,
        true,
        isAuth
          ? 'Accept the RSA USB Debugging authorization dialog on the target device screen.'
          : 'Verify `adb devices` shows the device as `device` (not offline/unauthorized).'
      );
    }

    const props = parseAdbProps(propRes.stdout);
    const [cpuRes, memRes, mtdRes, unameRes, wmSizeRes, wmDensityRes, pmListRes] = await Promise.all([
      this.runExec('adb', [...sArgs, 'shell', 'cat', '/proc/cpuinfo'], this.probeTimeoutMs),
      this.runExec('adb', [...sArgs, 'shell', 'cat', '/proc/meminfo'], this.probeTimeoutMs),
      this.runExec('adb', [...sArgs, 'shell', 'cat', '/proc/mtd'], this.probeTimeoutMs),
      this.runExec('adb', [...sArgs, 'shell', 'uname', '-a'], this.probeTimeoutMs),
      this.runExec('adb', [...sArgs, 'shell', 'wm', 'size'], this.probeTimeoutMs),
      this.runExec('adb', [...sArgs, 'shell', 'wm', 'density'], this.probeTimeoutMs),
      this.runExec('adb', [...sArgs, 'shell', 'pm', 'list', 'packages', '-f'], this.probeTimeoutMs)
    ]);

    const cpu = parseCpuInfo(cpuRes?.stdout ?? '');
    const mem = parseMemInfo(memRes?.stdout ?? '');
    const mtd = parseProcMtd(mtdRes?.stdout ?? '');
    const uname = parseUname(unameRes?.stdout ?? '');
    const screenRes = parseAdbWmSize(wmSizeRes?.stdout ?? '');
    const screenDpi = parseAdbWmDensity(wmDensityRes?.stdout ?? '');
    const softwarePackages = parseAdbPackageList(pmListRes?.stdout ?? '');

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

    this.adbApkPathMap.clear();
    const softwareInventory: NonNullable<HardwareConstraints['softwareInventory']> = [];
    for (const pkg of softwarePackages) {
      const cleanName = pkg.packageName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const partName = `app_${cleanName}`.slice(0, 64);
      this.adbApkPathMap.set(partName, pkg.apkPath);
      softwareInventory.push({
        packageName: pkg.packageName,
        apkPath: pkg.apkPath,
        systemApp: pkg.systemApp
      });
      partitions.push({
        name: partName,
        kind: 'software',
        offsetBytes: 0,
        maxBytes: 128 * 1024 * 1024,
        eraseBlockBytes: 4096,
        pageSizeBytes: 2048,
        filesystem: 'apk',
        expectedMagicHex: '504b0304',
        protected: false,
        immutable: false,
        readable: true,
        writable: true
      });
    }

    // Build readable device_config ZIP snapshot with real probed hardware/OS info
    const snapshotJson = JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        deviceId: dev.id,
        props,
        cpu,
        mem,
        uname,
        display: screenRes ? { ...screenRes, dpi: screenDpi } : null,
        softwareInventory
      },
      null,
      2
    );
    const snapshotZip = createSimpleZipBuffer({
      'device-info.json': snapshotJson,
      'getprop.txt': propRes.stdout,
      'cpuinfo.txt': cpuRes?.stdout ?? '',
      'meminfo.txt': memRes?.stdout ?? '',
      'mtd.txt': mtdRes?.stdout ?? ''
    });
    this.adbConfigSnapshotZip = snapshotZip;
    partitions.push({
      name: 'device_config',
      kind: 'config',
      offsetBytes: 0,
      maxBytes: Math.max(snapshotZip.byteLength * 4, 64 * 1024),
      eraseBlockBytes: 4096,
      pageSizeBytes: 2048,
      filesystem: 'zip',
      protected: false,
      immutable: false,
      readable: true,
      writable: false
    });

    const abi = props['ro.product.cpu.abi'] || (uname.machine.includes('64') ? 'arm64-v8a' : 'armeabi-v7a');
    const arch = cpu.architecture !== 'unknown' ? cpu.architecture : uname.machine;

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: dev.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: dev.usb.vendorId,
        productId: dev.usb.productId,
        manufacturer: props['ro.product.manufacturer'] || dev.usb.manufacturerName || dev.chipset.socFamily,
        product: props['ro.product.model'] || dev.usb.productName || 'ADB Device',
        serialNumber: props['ro.serialno'] || dev.usb.serialNumber || 'adb',
        socFamily: props['ro.board.platform'] || dev.chipset.socFamily,
        boardName: props['ro.product.board'] || props['ro.product.device'] || cpu.hardware || 'adb-board',
        architecture: arch,
        abi
      },
      memory: {
        ramBytes: mem.totalBytes,
        usableRamBytes: mem.availableBytes
      },
      storage: {
        type: mtd.length > 0 ? 'spi-nand' : 'emmc',
        totalBytes: offsetAcc,
        pageSizeBytes: 2048,
        eraseBlockBytes: partitions[0]?.eraseBlockBytes ?? 4096,
        requireEraseBlockAlignment: true
      },
      ...(screenRes
        ? {
            display: {
              widthPx: screenRes.widthPx,
              heightPx: screenRes.heightPx,
              dpi: screenDpi,
              colorFormat: 'ARGB8888'
            }
          }
        : {}),
      bootloader: {
        type: props['ro.bootloader'] || 'Android / Linux ADB',
        protocol: 'adb',
        locked: props['ro.boot.flash.locked'] === '1'
      },
      ...(props['ro.build.version.release']
        ? { osVersion: `Android ${props['ro.build.version.release']}` }
        : {}),
      ...(softwareInventory.length > 0 ? { softwareInventory } : {}),
      partitions,
      notes: [
        `ADB probed ${Object.keys(props).length} system prop(s), ${mtd.length} MTD partition(s), ${softwareInventory.length} app package(s).`,
        'APKs and device_config snapshot can be pulled and updated via ADB; raw block partitions require Fastboot, FEL, or Rockusb.'
      ]
    };
  }

  private async readDfuConstraints(dev: DiscoveredDevice): Promise<HardwareConstraints> {
    this.requireTool('dfu-util', dev);
    const res = await this.runExec('dfu-util', ['-l'], this.probeTimeoutMs);
    if (!res || res.exitCode !== 0) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `dfu-util -l failed${res ? `: ${res.stderr.trim()}` : ''}`,
        true,
        'Ensure the device is in DFU mode and WinUSB/libusb permissions are configured.'
      );
    }

    const vidPid = `${dev.usb.vendorId.toString(16).padStart(4, '0')}:${dev.usb.productId.toString(16).padStart(4, '0')}`;
    const matchingLines = res.stdout
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes(vidPid.toLowerCase()));

    if (matchingLines.length === 0) {
      throw new TransportError(
        'DEVICE_NOT_FOUND',
        `dfu-util -l did not report an active DFU target matching ${vidPid}.`,
        true,
        'Check WinUSB driver binding (Zadig) on Windows or udev permissions on Linux.'
      );
    }

    const partitions: PartitionConstraint[] = matchingLines.map((line, idx) => {
      const altMatch = /name="([^"]+)"/.exec(line);
      const rawName = altMatch?.[1]?.replace(/[^a-zA-Z0-9._-]/g, '_') || `dfu_alt${idx}`;
      return {
        name: rawName,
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
      };
    });

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: dev.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: dev.usb.vendorId,
        productId: dev.usb.productId,
        manufacturer: dev.usb.manufacturerName || dev.chipset.socFamily,
        product: dev.usb.productName || 'USB DFU Target',
        serialNumber: dev.usb.serialNumber || 'dfu',
        socFamily: dev.chipset.socFamily,
        boardName: 'usb-dfu-target',
        architecture: 'arm-cortex-m',
        abi: 'eabi'
      },
      memory: { ramBytes: 0, usableRamBytes: 0 },
      storage: {
        type: 'spi-nor',
        totalBytes: 1024 * 1024,
        pageSizeBytes: 256,
        eraseBlockBytes: 4096,
        requireEraseBlockAlignment: false
      },
      bootloader: {
        type: 'USB DFU 1.1 (dfu-util)',
        protocol: 'usb-dfu',
        locked: false
      },
      partitions,
      notes: [`dfu-util discovered ${partitions.length} DFU alt interface(s) for ${vidPid}.`]
    };
  }

  private async readFelConstraints(dev: DiscoveredDevice): Promise<HardwareConstraints> {
    const useXfel = this.availableTools.includes('xfel');
    const useSunxi = this.availableTools.includes('sunxi-fel');
    if (!useXfel && !useSunxi) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        'Neither xfel nor sunxi-fel was found in PATH.',
        true,
        'Install xfel (recommended for Allwinner F133 / D1s RISC-V head units) or sunxi-tools (`sunxi-fel`).'
      );
    }

    if (useXfel) {
      this.felBackend = 'xfel';
      this.felSpiKind = 'spinor';
      const verRes = await this.runExec('xfel', ['version'], this.probeTimeoutMs);
      if (!verRes || verRes.exitCode !== 0) {
        throw new TransportError(
          'PROTOCOL_ERROR',
          `xfel version failed${verRes ? `: ${verRes.stderr.trim() || verRes.stdout.trim()}` : ''}`,
          true,
          'Verify Allwinner FEL device (0x1F3A:0xEFE8) is connected and accessible.'
        );
      }

      const verLine = verRes.stdout.trim() || verRes.stderr.trim() || 'AWUSBFEX';
      const socMatch = /(?:ID=|soc=)([0-9a-fx()/\w-]+)/i.exec(verLine);
      const socStr = socMatch?.[1] ?? 'sunxi';
      const isF133 = /1859|f133|d1s|\bd1\b/i.test(verLine);

      let spiFlashBytes = 0;
      const norRes = await this.runExec('xfel', ['spinor'], this.probeTimeoutMs);
      const norSize =
        norRes && norRes.exitCode === 0
          ? parseXfelSpiSize(`${norRes.stdout}\n${norRes.stderr}`)
          : 0;
      if (norSize > 0) {
        this.felSpiKind = 'spinor';
        spiFlashBytes = norSize;
      } else {
        const nandRes = await this.runExec('xfel', ['spinand'], this.probeTimeoutMs);
        const nandSize =
          nandRes && nandRes.exitCode === 0
            ? parseXfelSpiSize(`${nandRes.stdout}\n${nandRes.stderr}`)
            : 0;
        if (nandSize > 0) {
          this.felSpiKind = 'spinand';
          spiFlashBytes = nandSize;
        }
      }
      this.felSpiFlashBytes = spiFlashBytes;

      const partitions: PartitionConstraint[] = [
        {
          name: 'sram',
          kind: 'bootloader',
          offsetBytes: 0x2000,
          maxBytes: 32 * 1024,
          eraseBlockBytes: 4096,
          pageSizeBytes: 512,
          filesystem: 'raw',
          protected: true,
          immutable: false,
          readable: true,
          writable: true
        }
      ];

      if (spiFlashBytes > 0) {
        partitions.push({
          name: 'spiflash_full',
          kind: 'full-flash',
          offsetBytes: 0,
          maxBytes: spiFlashBytes,
          eraseBlockBytes: 4096,
          pageSizeBytes: this.felSpiKind === 'spinand' ? 2048 : 256,
          filesystem: 'raw',
          protected: false,
          immutable: false,
          readable: true,
          writable: true
        });
      }

      return {
        schemaVersion: SCHEMA_VERSION,
        deviceId: dev.id,
        capturedAt: new Date().toISOString(),
        identity: {
          vendorId: dev.usb.vendorId,
          productId: dev.usb.productId,
          manufacturer: 'Allwinner Technology',
          product: dev.usb.productName || (isF133 ? 'Allwinner F133 / D1s FEL' : `Allwinner FEL (${socStr})`),
          serialNumber: dev.usb.serialNumber || 'fel',
          socFamily: 'Allwinner',
          boardName: isF133 ? 'allwinner-f133-d1s' : `sunxi-${socStr}`,
          architecture: isF133 ? 'riscv64' : 'armv7l',
          abi: isF133 ? 'lp64d' : 'armeabi-v7a'
        },
        memory: isF133
          ? { ramBytes: 64 * 1024 * 1024, usableRamBytes: 48 * 1024 * 1024 }
          : { ramBytes: 0, usableRamBytes: 0 },
        storage: {
          type: this.felSpiKind === 'spinand' ? 'spi-nand' : 'spi-nor',
          totalBytes: spiFlashBytes > 0 ? spiFlashBytes : 32 * 1024,
          pageSizeBytes: this.felSpiKind === 'spinand' ? 2048 : 256,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: spiFlashBytes > 0
        },
        bootloader: {
          type: 'Allwinner BROM FEL (xfel)',
          protocol: 'allwinner-fel',
          locked: false
        },
        partitions,
        notes: [
          `xfel version: ${verLine}`,
          ...(spiFlashBytes > 0
            ? [`SPI flash detected via xfel ${this.felSpiKind} (${spiFlashBytes} bytes).`]
            : [`No SPI NOR/NAND flash reported by xfel; SRAM read/write available.`])
        ]
      };
    }

    this.felBackend = 'sunxi-fel';
    this.felSpiKind = 'spinor';
    this.requireTool('sunxi-fel', dev);
    const res = await this.runExec('sunxi-fel', ['ver'], this.probeTimeoutMs);
    if (!res || res.exitCode !== 0) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `sunxi-fel ver failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
        true,
        'Verify Allwinner FEL device (0x1F3A:0xEFE8) has WinUSB/libusb driver access.'
      );
    }

    const verLine = res.stdout.trim() || 'AWUSBFEX';
    const socMatch = /soc=([0-9a-fx]+)/i.exec(verLine);
    const socStr = socMatch?.[1] ?? 'sunxi';

    const spiInfoRes = await this.runExec('sunxi-fel', ['spiflash-info'], this.probeTimeoutMs);
    const spiFlashBytes =
      spiInfoRes && spiInfoRes.exitCode === 0
        ? parseSunxiSpiFlashSize(`${spiInfoRes.stdout}\n${spiInfoRes.stderr}`)
        : 0;
    this.felSpiFlashBytes = spiFlashBytes;

    const partitions: PartitionConstraint[] = [
      {
        name: 'sram',
        kind: 'bootloader',
        offsetBytes: 0x2000,
        maxBytes: 32 * 1024,
        eraseBlockBytes: 4096,
        pageSizeBytes: 512,
        filesystem: 'raw',
        protected: true,
        immutable: false,
        readable: true,
        writable: true
      }
    ];

    if (spiFlashBytes > 0) {
      partitions.push({
        name: 'spiflash_full',
        kind: 'full-flash',
        offsetBytes: 0,
        maxBytes: spiFlashBytes,
        eraseBlockBytes: 4096,
        pageSizeBytes: 256,
        filesystem: 'raw',
        protected: false,
        immutable: false,
        readable: true,
        writable: true
      });
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: dev.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: dev.usb.vendorId,
        productId: dev.usb.productId,
        manufacturer: 'Allwinner Technology',
        product: dev.usb.productName || `Allwinner FEL (${socStr})`,
        serialNumber: dev.usb.serialNumber || 'fel',
        socFamily: 'Allwinner',
        boardName: `sunxi-${socStr}`,
        architecture: 'armv7l',
        abi: 'armeabi-v7a'
      },
      memory: { ramBytes: 0, usableRamBytes: 0 },
      storage: {
        type: spiFlashBytes > 0 ? 'spi-nor' : 'spi-nand',
        totalBytes: spiFlashBytes > 0 ? spiFlashBytes : 32 * 1024,
        pageSizeBytes: spiFlashBytes > 0 ? 256 : 512,
        eraseBlockBytes: 4096,
        requireEraseBlockAlignment: spiFlashBytes > 0
      },
      bootloader: {
        type: `Allwinner FEL (${verLine})`,
        protocol: 'allwinner-fel',
        locked: false
      },
      partitions,
      notes: [
        `sunxi-fel ver: ${verLine}`,
        ...(spiFlashBytes > 0
          ? [`SPI flash detected via spiflash-info (${spiFlashBytes} bytes).`]
          : ['No SPI NOR flash reported by spiflash-info; SRAM read/write available.'])
      ]
    };
  }

  private async readRockchipConstraints(dev: DiscoveredDevice): Promise<HardwareConstraints> {
    this.requireTool('rkdeveloptool', dev);
    const res = await this.runExec('rkdeveloptool', ['ppt'], this.probeTimeoutMs);
    if (!res || res.exitCode !== 0) {
      throw new TransportError(
        'PROTOCOL_ERROR',
        `rkdeveloptool ppt failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
        true,
        'Ensure your Rockchip device is in Loader/MaskROM mode (with loader downloaded if in MaskROM).'
      );
    }

    const parsed = parseRockchipPpt(`${res.stdout}\n${res.stderr}`);
    this.rockchipPartitionMap.clear();
    const partitions: PartitionConstraint[] = parsed.map((p) => {
      this.rockchipPartitionMap.set(p.name, p);
      const lower = p.name.toLowerCase();
      const isProtected =
        lower.includes('uboot') ||
        lower.includes('loader') ||
        lower.includes('trust') ||
        lower.includes('parameter') ||
        lower.includes('spl');
      return {
        name: p.name,
        kind: isProtected
          ? 'bootloader'
          : lower.includes('boot') || lower.includes('kernel')
            ? 'kernel'
            : lower.includes('rootfs') || lower.includes('system')
              ? 'rootfs'
              : 'firmware',
        offsetBytes: p.startSector * 512,
        maxBytes: p.sectorCount * 512,
        eraseBlockBytes: 4096,
        pageSizeBytes: 512,
        filesystem: 'raw',
        protected: isProtected,
        immutable: false,
        readable: true,
        writable: true
      };
    });

    const totalBytes = partitions.reduce((acc, p) => acc + p.maxBytes, 0);

    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId: dev.id,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: dev.usb.vendorId,
        productId: dev.usb.productId,
        manufacturer: dev.usb.manufacturerName || 'Rockchip Electronics',
        product: dev.usb.productName || 'Rockchip Device',
        serialNumber: dev.usb.serialNumber || 'rockusb',
        socFamily: 'Rockchip',
        boardName: 'rockchip-rockusb',
        architecture: 'armv7l',
        abi: 'armeabi-v7a'
      },
      memory: { ramBytes: 0, usableRamBytes: 0 },
      storage: {
        type: 'emmc',
        totalBytes,
        pageSizeBytes: 512,
        eraseBlockBytes: 4096,
        requireEraseBlockAlignment: true
      },
      bootloader: {
        type: 'Rockchip Rockusb Loader',
        protocol: 'rockchip-rockusb',
        locked: false
      },
      partitions,
      notes: [`rkdeveloptool ppt discovered ${partitions.length} partition(s).`]
    };
  }

  private async readArtifactUnlocked(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    throwIfAborted(signal);
    const dev = this.requireConnected();
    if (!SAFE_NAME_RE.test(partitionName)) {
      throw new TransportError('VALIDATION_FAILED', `Invalid partition name "${partitionName}".`);
    }

    await this.probeAvailableTools();

    const tmpDir = await mkdtemp(join(tmpdir(), 'webmodder-read-'));
    try {
      const outPath = join(tmpDir, `${partitionName}.bin`);
      onProgress?.({
        stage: 'read',
        artifactName: partitionName,
        bytesProcessed: 0,
        totalBytes: 0,
        percent: 0,
        message: `Starting host ${dev.chipset.protocol} capture for ${partitionName}`
      });

      if (dev.chipset.protocol === 'fastboot') {
        this.requireTool('fastboot', dev);
        const args = [...this.getSerialArgs(dev), 'fetch', partitionName, outPath];
        const res = await this.runExec('fastboot', args, this.transferTimeoutMs, signal);
        if (!res || res.exitCode !== 0) {
          throw new TransportError(
            'UNSUPPORTED_PROTOCOL',
            `fastboot fetch failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
            true,
            'Many vendor Fastboot bootloaders disable `fetch` readback. Use FEL/DFU or recovery dump.'
          );
        }
      } else if (dev.chipset.protocol === 'usb-dfu') {
        this.requireTool('dfu-util', dev);
        const vidPid = `${dev.usb.vendorId.toString(16).padStart(4, '0')}:${dev.usb.productId.toString(16).padStart(4, '0')}`;
        const res = await this.runExec('dfu-util', ['-d', vidPid, '-U', outPath], this.transferTimeoutMs, signal);
        if (!res || res.exitCode !== 0) {
          throw new TransportError(
            'UNSUPPORTED_PROTOCOL',
            `dfu-util upload failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
            true,
            'Verify DFU readback is permitted by the target bootloader.'
          );
        }
      } else if (dev.chipset.protocol === 'allwinner-fel') {
        const backend =
          this.felBackend ?? (this.availableTools.includes('xfel') ? 'xfel' : 'sunxi-fel');
        this.requireTool(backend, dev);
        if (backend === 'xfel') {
          if (partitionName === 'sram') {
            const res = await this.runExec(
              'xfel',
              ['read', '0x2000', '0x8000', outPath],
              this.transferTimeoutMs,
              signal
            );
            if (!res || res.exitCode !== 0) {
              throw new TransportError(
                'PROTOCOL_ERROR',
                `xfel read failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
                true
              );
            }
          } else if (partitionName === 'spiflash_full' && this.felSpiFlashBytes > 0) {
            const res = await this.runExec(
              'xfel',
              [this.felSpiKind, 'read', '0x0', `0x${this.felSpiFlashBytes.toString(16)}`, outPath],
              this.transferTimeoutMs,
              signal
            );
            if (!res || res.exitCode !== 0) {
              throw new TransportError(
                'PROTOCOL_ERROR',
                `xfel ${this.felSpiKind} read failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
                true
              );
            }
          } else {
            throw new TransportError(
              'UNSUPPORTED_PROTOCOL',
              `xfel capture for "${partitionName}" requires probing SPI flash first via hardware constraints.`,
              true,
              'Use `sram` or `spiflash_full` when SPI NOR/NAND flash is detected.'
            );
          }
        } else if (partitionName === 'sram') {
          const res = await this.runExec(
            'sunxi-fel',
            ['read', '0x2000', '0x8000', outPath],
            this.transferTimeoutMs,
            signal
          );
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `sunxi-fel read failed${res ? `: ${res.stderr.trim()}` : ''}`,
              true
            );
          }
        } else if (partitionName === 'spiflash_full' && this.felSpiFlashBytes > 0) {
          const res = await this.runExec(
            'sunxi-fel',
            ['spiflash-read', '0', String(this.felSpiFlashBytes), outPath],
            this.transferTimeoutMs,
            signal
          );
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `sunxi-fel spiflash-read failed${res ? `: ${res.stderr.trim()}` : ''}`,
              true
            );
          }
        } else {
          throw new TransportError(
            'UNSUPPORTED_PROTOCOL',
            `sunxi-fel raw partition capture for "${partitionName}" requires a board-specific DRAM/flash stub.`,
            true,
            'Use `sram` or `spiflash_full` when SPI NOR flash is detected.'
          );
        }
      } else if (dev.chipset.protocol === 'adb') {
        this.requireTool('adb', dev);
        const sArgs = this.getSerialArgs(dev);
        if (partitionName === 'device_config' && this.adbConfigSnapshotZip) {
          await writeFile(outPath, this.adbConfigSnapshotZip);
        } else {
          const apkPath = this.adbApkPathMap.get(partitionName);
          if (!apkPath) {
            throw new TransportError(
              'UNSUPPORTED_PROTOCOL',
              `ADB capture does not support raw partition "${partitionName}". Pull an app_* package or device_config instead.`,
              true
            );
          }
          const res = await this.runExec(
            'adb',
            [...sArgs, 'pull', apkPath, outPath],
            this.transferTimeoutMs,
            signal
          );
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `adb pull failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
              true
            );
          }
        }
      } else if (dev.chipset.protocol === 'rockchip-rockusb') {
        this.requireTool('rkdeveloptool', dev);
        const rkPart = this.rockchipPartitionMap.get(partitionName);
        if (!rkPart) {
          throw new TransportError(
            'DEVICE_NOT_FOUND',
            `Rockchip partition "${partitionName}" not found in partition table. Read hardware constraints first.`
          );
        }
        const res = await this.runExec(
          'rkdeveloptool',
          ['rl', `0x${rkPart.startSector.toString(16)}`, `0x${rkPart.sectorCount.toString(16)}`, outPath],
          this.transferTimeoutMs,
          signal
        );
        if (!res || res.exitCode !== 0) {
          throw new TransportError(
            'PROTOCOL_ERROR',
            `rkdeveloptool rl failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
            true
          );
        }
      } else {
        throw new TransportError(
          'UNSUPPORTED_PROTOCOL',
          `Host bridge cannot read raw partition "${partitionName}" over protocol "${dev.chipset.protocol}".`,
          true,
          `${dev.chipset.notes} ${dev.chipset.driverHints.join(' ')}`.trim()
        );
      }

      const fileBuf = await readFile(outPath);
      const data = new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength);
      const sha256 = await sha256Hex(data);
      const partConstraint = this.lastConstraints?.partitions.find((p) => p.name === partitionName);

      onProgress?.({
        stage: 'read',
        artifactName: partitionName,
        bytesProcessed: data.byteLength,
        totalBytes: data.byteLength,
        percent: 100,
        message: `Captured ${partitionName} (${data.byteLength} bytes)`
      });

      const ext =
        dev.chipset.protocol === 'adb'
          ? partitionName === 'device_config'
            ? 'zip'
            : this.adbApkPathMap.has(partitionName)
              ? 'apk'
              : 'bin'
          : 'bin';

      return {
        meta: {
          id: `${dev.id}-${partitionName}`,
          partitionName,
          fileName: `${partitionName}.${ext}`,
          kind: partConstraint?.kind ?? 'firmware',
          offsetBytes: partConstraint?.offsetBytes ?? 0,
          sizeBytes: data.byteLength,
          sha256,
          capturedAt: new Date().toISOString(),
          verifiedReadback: true
        },
        data
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  public async readArtifact(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    return this.lock.runExclusive(`readArtifact:${partitionName}`, () =>
      this.readArtifactUnlocked(partitionName, onProgress, signal)
    );
  }

  public async writeArtifact(
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }> {
    return this.lock.runExclusive(`writeArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const dev = this.requireConnected();
      if (!SAFE_NAME_RE.test(partitionName)) {
        throw new TransportError('VALIDATION_FAILED', `Invalid partition name "${partitionName}".`);
      }
      if (data.byteLength === 0) {
        throw new TransportError('VALIDATION_FAILED', 'Cannot flash empty payload.');
      }

      await this.probeAvailableTools();

      const tmpDir = await mkdtemp(join(tmpdir(), 'webmodder-write-'));
      try {
        const inPath = join(tmpDir, `${partitionName}.bin`);
        await writeFile(inPath, data);

        onProgress?.({
          stage: 'write',
          artifactName: partitionName,
          bytesProcessed: 0,
          totalBytes: data.byteLength,
          percent: 0,
          message: `Flashing ${partitionName} via ${dev.chipset.protocol}...`
        });

        if (dev.chipset.protocol === 'fastboot') {
          this.requireTool('fastboot', dev);
          const args = [...this.getSerialArgs(dev), 'flash', partitionName, inPath];
          const res = await this.runExec('fastboot', args, this.transferTimeoutMs, signal);
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `fastboot flash failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
              true
            );
          }
        } else if (dev.chipset.protocol === 'usb-dfu') {
          this.requireTool('dfu-util', dev);
          const vidPid = `${dev.usb.vendorId.toString(16).padStart(4, '0')}:${dev.usb.productId.toString(16).padStart(4, '0')}`;
          const res = await this.runExec('dfu-util', ['-d', vidPid, '-D', inPath], this.transferTimeoutMs, signal);
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `dfu-util download failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
              true
            );
          }
        } else if (dev.chipset.protocol === 'allwinner-fel' && partitionName === 'spiflash_full') {
          const backend =
            this.felBackend ?? (this.availableTools.includes('xfel') ? 'xfel' : 'sunxi-fel');
          this.requireTool(backend, dev);
          if (backend === 'xfel') {
            const res = await this.runExec(
              'xfel',
              [this.felSpiKind, 'write', '0x0', inPath],
              this.transferTimeoutMs,
              signal
            );
            if (!res || res.exitCode !== 0) {
              throw new TransportError(
                'PROTOCOL_ERROR',
                `xfel ${this.felSpiKind} write failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
                true
              );
            }
          } else {
            const res = await this.runExec(
              'sunxi-fel',
              ['spiflash-write', '0', inPath],
              this.transferTimeoutMs,
              signal
            );
            if (!res || res.exitCode !== 0) {
              throw new TransportError(
                'PROTOCOL_ERROR',
                `sunxi-fel spiflash-write failed${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
                true
              );
            }
          }
        } else if (
          dev.chipset.protocol === 'adb' &&
          (this.adbApkPathMap.has(partitionName) || partitionName.startsWith('app_'))
        ) {
          this.requireTool('adb', dev);
          const sArgs = this.getSerialArgs(dev);
          const apkInPath = join(tmpDir, `${partitionName}.apk`);
          await writeFile(apkInPath, data);
          let res = await this.runExec(
            'adb',
            [...sArgs, 'install', '-r', '-d', apkInPath],
            this.transferTimeoutMs,
            signal
          );
          if (!res || res.exitCode !== 0) {
            res = await this.runExec(
              'adb',
              [...sArgs, 'install', '-r', apkInPath],
              this.transferTimeoutMs,
              signal
            );
          }
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `adb install failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
              true
            );
          }
        } else if (dev.chipset.protocol === 'rockchip-rockusb') {
          this.requireTool('rkdeveloptool', dev);
          const rkPart = this.rockchipPartitionMap.get(partitionName);
          if (!rkPart) {
            throw new TransportError(
              'DEVICE_NOT_FOUND',
              `Rockchip partition "${partitionName}" not found in partition table. Read hardware constraints first.`
            );
          }
          const res = await this.runExec(
            'rkdeveloptool',
            ['wl', `0x${rkPart.startSector.toString(16)}`, inPath],
            this.transferTimeoutMs,
            signal
          );
          if (!res || res.exitCode !== 0) {
            throw new TransportError(
              'PROTOCOL_ERROR',
              `rkdeveloptool wl failed for "${partitionName}"${res ? `: ${res.stderr.trim() || res.stdout.trim()}` : ''}`,
              true
            );
          }
        } else {
          throw new TransportError(
            'UNSUPPORTED_PROTOCOL',
            `Host bridge does not support flashing "${partitionName}" over protocol "${dev.chipset.protocol}".`,
            true,
            `${dev.chipset.notes} ${dev.chipset.driverHints.join(' ')}`.trim()
          );
        }

        onProgress?.({
          stage: 'write',
          artifactName: partitionName,
          bytesProcessed: data.byteLength,
          totalBytes: data.byteLength,
          percent: 100,
          message: `Flashed ${partitionName} (${data.byteLength} bytes)`
        });

        this.addLog('info', 'write', `Flashed ${partitionName} (${data.byteLength} bytes) via ${dev.chipset.protocol}.`);
        return { bytesWritten: data.byteLength };
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  }

  public async verifyPartition(partitionName: string, expectedSha256: string): Promise<boolean> {
    return this.lock.runExclusive(`verifyPartition:${partitionName}`, async () => {
      const { meta } = await this.readArtifactUnlocked(partitionName);
      return meta.sha256.toLowerCase() === expectedSha256.toLowerCase();
    });
  }

  public getLog(): TransportLogEntry[] {
    return [...this.logs];
  }
}
