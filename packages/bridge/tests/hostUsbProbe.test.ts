import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { sha256Hex, TransportError } from '@web-modder/core';
import {
  HostUsbProbeAdapter,
  PROBE_TIMEOUT_MS,
  TRANSFER_TIMEOUT_MS,
  parseLsusbOutput,
  parseMacIoregOutput,
  parseMacSystemProfilerJson,
  parseWindowsPnpJson,
  type ExecFileRunner
} from '../src/hostUsbProbe.js';

describe('OS USB output parsers', () => {
  it('parses Windows Get-PnpDevice JSON array and single object', () => {
    const winJson = JSON.stringify([
      {
        InstanceId: 'USB\\VID_1F3A&PID_EFE8\\AW_FEL_01',
        FriendlyName: 'Allwinner USB FEL',
        Manufacturer: 'Allwinner',
        Status: 'OK'
      },
      {
        InstanceId: 'USB\\VID_05C6&PID_9008\\6&1234&0&2',
        FriendlyName: 'Qualcomm HS-USB QDLoader 9008',
        Manufacturer: 'Qualcomm',
        Status: 'OK'
      }
    ]);
    const entries = parseWindowsPnpJson(winJson);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.usb.vendorId).toBe(0x1f3a);
    expect(entries[0]?.usb.productId).toBe(0xefe8);
    expect(entries[0]?.usb.serialNumber).toBe('AW_FEL_01');
    expect(entries[1]?.usb.vendorId).toBe(0x05c6);
    expect(entries[1]?.usb.productId).toBe(0x9008);
    expect(entries[1]?.usb.serialNumber).toBeUndefined();
  });

  it('parses Linux lsusb and macOS ioreg / system_profiler outputs', () => {
    const lsusb = [
      'Bus 001 Device 004: ID 1f3a:1007 Onda (unverified) Fastboot',
      'Bus 001 Device 005: ID 2207:330c Fuzhou Rockchip Electronics Co., Ltd.'
    ].join('\n');
    const linuxEntries = parseLsusbOutput(lsusb);
    expect(linuxEntries).toHaveLength(2);
    expect(linuxEntries[0]?.usb.vendorId).toBe(0x1f3a);
    expect(linuxEntries[1]?.usb.productId).toBe(0x330c);

    const ioreg = [
      '+-o Allwinner FEL@14100000  <class IOUSBHostDevice>',
      '    "idVendor" = 7994',
      '    "idProduct" = 61416',
      '    "USB Product Name" = "AW FEL"',
      '    "USB Serial Number" = "FEL001"'
    ].join('\n');
    const macEntries = parseMacIoregOutput(ioreg);
    expect(macEntries).toHaveLength(1);
    expect(macEntries[0]?.usb.vendorId).toBe(0x1f3a);
    expect(macEntries[0]?.usb.productId).toBe(0xefe8);
    expect(macEntries[0]?.usb.serialNumber).toBe('FEL001');

    const spJson = JSON.stringify({
      SPUSBDataType: [
        {
          _name: 'USB30Bus',
          _items: [
            {
              _name: 'STM32 BOOTLOADER',
              vendor_id: '0x0483 (STMicroelectronics)',
              product_id: '0xdf11',
              serial_num: 'STM32-01'
            }
          ]
        }
      ]
    });
    const spEntries = parseMacSystemProfilerJson(spJson);
    expect(spEntries).toHaveLength(1);
    expect(spEntries[0]?.usb.vendorId).toBe(0x0483);
    expect(spEntries[0]?.usb.productId).toBe(0xdf11);
  });
});

describe('HostUsbProbeAdapter with mocked execFile runner', () => {
  it('enumerates devices, probes tools, reads fastboot constraints/artifacts, and flashes safely', async () => {
    const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    const expectedFetchBytes = new Uint8Array([0x41, 0x4e, 0x44, 0x52, 0x4f, 0x49, 0x44, 0x21]);
    let flashedBytes: Uint8Array | null = null;

    const mockRunner: ExecFileRunner = async (file, args, options) => {
      calls.push({ file, args, timeoutMs: options.timeoutMs });

      if (file === 'where.exe') {
        const tool = args[0];
        if (tool === 'fastboot' || tool === 'adb') {
          return { stdout: `C:\\tools\\${tool}.exe\n`, stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'INFO: Could not find files', exitCode: 1 };
      }

      if (file === 'powershell.exe') {
        return {
          stdout: JSON.stringify([
            {
              InstanceId: 'USB\\VID_1F3A&PID_1007\\AW-FB-99',
              FriendlyName: 'Allwinner Fastboot',
              Manufacturer: 'Allwinner',
              Status: 'OK'
            },
            {
              InstanceId: 'USB\\VID_05C6&PID_9008\\EDL-01',
              FriendlyName: 'Qualcomm EDL 9008',
              Manufacturer: 'Qualcomm',
              Status: 'OK'
            }
          ]),
          stderr: '',
          exitCode: 0
        };
      }

      if (file === 'adb' && args[0] === 'devices') {
        return { stdout: 'List of devices attached\n', stderr: '', exitCode: 0 };
      }

      if (file === 'fastboot') {
        if (args.includes('devices')) {
          return { stdout: 'AW-FB-99\tfastboot\n', stderr: '', exitCode: 0 };
        }
        if (args.includes('getvar')) {
          return {
            stdout: '',
            stderr: [
              '(bootloader) product: t113-carplay',
              '(bootloader) variant: evb',
              '(bootloader) unlocked: yes',
              '(bootloader) partition-size:kernel: 0x10000',
              '(bootloader) partition-type:kernel: raw',
              'all: Done!'
            ].join('\n'),
            exitCode: 0
          };
        }
        if (args.includes('fetch')) {
          const outPath = args[args.length - 1] ?? '';
          await writeFile(outPath, expectedFetchBytes);
          return { stdout: '', stderr: 'OKAY', exitCode: 0 };
        }
        if (args.includes('flash')) {
          const inPath = args[args.length - 1] ?? '';
          const buf = await readFile(inPath);
          flashedBytes = new Uint8Array(buf);
          return { stdout: '', stderr: 'Sending OKAY Writing OKAY', exitCode: 0 };
        }
      }

      return { stdout: '', stderr: '', exitCode: 1 };
    };

    const adapter = new HostUsbProbeAdapter({
      platform: 'win32',
      execRunner: mockRunner
    });

    const devices = await adapter.listDevices();
    expect(devices).toHaveLength(2);
    expect(adapter.getAvailableTools()).toEqual(['adb', 'fastboot']);

    const fbDev = devices.find((d) => d.usb.vendorId === 0x1f3a && d.usb.productId === 0x1007);
    expect(fbDev).toBeDefined();
    await adapter.connect(fbDev!.id);

    const constraints = await adapter.readHardwareConstraints();
    expect(constraints.identity.product).toBe('t113-carplay');
    expect(constraints.bootloader.locked).toBe(false);
    expect(constraints.partitions).toHaveLength(1);
    expect(constraints.partitions[0]?.name).toBe('kernel');
    expect(constraints.partitions[0]?.maxBytes).toBe(0x10000);

    const captured = await adapter.readArtifact('kernel');
    expect(captured.data).toEqual(expectedFetchBytes);
    expect(captured.meta.sha256).toBe(await sha256Hex(expectedFetchBytes));

    const writePayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const writeRes = await adapter.writeArtifact('kernel', writePayload);
    expect(writeRes.bytesWritten).toBe(8);
    expect(flashedBytes).toEqual(writePayload);

    // Verify bounded timeouts were passed to execRunner
    const probeCall = calls.find((c) => c.file === 'powershell.exe');
    expect(probeCall?.timeoutMs).toBe(PROBE_TIMEOUT_MS);
    const transferCall = calls.find((c) => c.file === 'fastboot' && c.args.includes('flash'));
    expect(transferCall?.timeoutMs).toBe(TRANSFER_TIMEOUT_MS);

    // Fail closed on advisory-only Qualcomm EDL device — never fabricate data
    const edlDev = devices.find((d) => d.usb.vendorId === 0x05c6 && d.usb.productId === 0x9008);
    expect(edlDev).toBeDefined();
    await adapter.connect(edlDev!.id);
    await expect(adapter.readHardwareConstraints()).rejects.toMatchObject({
      name: 'TransportError',
      code: 'UNSUPPORTED_PROTOCOL'
    } satisfies Partial<TransportError>);
    await expect(adapter.readArtifact('boot')).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    } satisfies Partial<TransportError>);
  });

  it('probes ADB hardware constraints on Linux and rejects unsafe partition names', async () => {
    const mockRunner: ExecFileRunner = async (file, args) => {
      if (file === 'which') {
        return args[0] === 'adb'
          ? { stdout: '/usr/bin/adb\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 };
      }
      if (file === 'lsusb') {
        return {
          stdout: 'Bus 001 Device 002: ID 18d1:4ee7 Google Inc. Android ADB',
          stderr: '',
          exitCode: 0
        };
      }
      if (file === 'adb') {
        if (args[0] === 'devices') {
          return { stdout: 'List of devices attached\nHU-01\tdevice model:CarPlayUnit\n', stderr: '', exitCode: 0 };
        }
        const cmd = args.join(' ');
        if (cmd.includes('getprop')) {
          return {
            stdout: [
              '[ro.product.manufacturer]: [CarAudio]',
              '[ro.product.model]: [CP-T113]',
              '[ro.board.platform]: [sun8iw20]',
              '[ro.product.cpu.abi]: [armeabi-v7a]'
            ].join('\n'),
            stderr: '',
            exitCode: 0
          };
        }
        if (cmd.includes('/proc/cpuinfo')) {
          return { stdout: 'processor\t: 0\nCPU architecture: 7\nHardware\t: sun8i\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('/proc/meminfo')) {
          return { stdout: 'MemTotal: 262144 kB\nMemAvailable: 200000 kB\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('/proc/mtd')) {
          return { stdout: 'dev: size erasesize name\nmtd0: 00040000 00001000 "uboot"\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('uname')) {
          return { stdout: 'Linux localhost 5.4.61 #1 SMP armv7l GNU/Linux', stderr: '', exitCode: 0 };
        }
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };

    const adapter = new HostUsbProbeAdapter({
      platform: 'linux',
      execRunner: mockRunner
    });

    const devs = await adapter.listDevices();
    expect(devs).toHaveLength(1);
    await adapter.connect(devs[0]!.id);

    const constraints = await adapter.readHardwareConstraints();
    expect(constraints.identity.product).toBe('CP-T113');
    expect(constraints.memory.ramBytes).toBe(262144 * 1024);
    expect(constraints.partitions[0]?.name).toBe('uboot');

    await expect(adapter.readArtifact('../etc/passwd')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    } satisfies Partial<TransportError>);

    await expect(adapter.writeArtifact('uboot', new Uint8Array([1, 2]))).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    } satisfies Partial<TransportError>);
  });

  it('fails closed when required CLI tool is missing from PATH', async () => {
    const mockRunner: ExecFileRunner = async (file) => {
      if (file === 'which') {
        return { stdout: '', stderr: '', exitCode: 1 };
      }
      if (file === 'lsusb') {
        return {
          stdout: 'Bus 001 Device 003: ID 1f3a:efe8 Allwinner Technology Co., Ltd sunxi-fel',
          stderr: '',
          exitCode: 0
        };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };

    const adapter = new HostUsbProbeAdapter({
      platform: 'linux',
      execRunner: mockRunner
    });

    const devs = await adapter.listDevices();
    await adapter.connect(devs[0]!.id);
    await expect(adapter.readHardwareConstraints()).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    } satisfies Partial<TransportError>);
  });

  it('captures & installs APKs + display specs via ADB (USB & Wi-Fi), Allwinner FEL spiflash, and Rockchip rkdeveloptool', async () => {
    const fakeApk = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03, 0x04]);
    const fakeSpiDump = new Uint8Array(4096);
    fakeSpiDump.fill(0xab);
    const fakeRkBoot = new Uint8Array(4096);
    fakeRkBoot.fill(0xcd);

    let adbInstalledBytes: Uint8Array | null = null;
    let felWrittenBytes: Uint8Array | null = null;
    let rkWrittenBytes: Uint8Array | null = null;
    let wifiConnected = false;

    const mockRunner: ExecFileRunner = async (file, args) => {
      if (file === 'which') {
        if (args[0] === 'xfel') {
          return { stdout: '', stderr: '', exitCode: 1 };
        }
        return { stdout: `/usr/bin/${args[0]}\n`, stderr: '', exitCode: 0 };
      }
      if (file === 'lsusb') {
        return {
          stdout: [
            'Bus 001 Device 002: ID 18d1:4ee7 Google Inc. Android ADB',
            'Bus 001 Device 003: ID 1f3a:efe8 Allwinner FEL',
            'Bus 001 Device 004: ID 2207:330c Rockchip PX5'
          ].join('\n'),
          stderr: '',
          exitCode: 0
        };
      }
      if (file === 'adb') {
        if (args[0] === 'connect') {
          wifiConnected = true;
          return { stdout: `connected to ${args[1]}\n`, stderr: '', exitCode: 0 };
        }
        if (args[0] === 'devices') {
          return {
            stdout: wifiConnected
              ? 'List of devices attached\nHU-01\tdevice\n192.168.1.50:5555\tdevice\n'
              : 'List of devices attached\nHU-01\tdevice\n',
            stderr: '',
            exitCode: 0
          };
        }
        const cmd = args.join(' ');
        if (cmd.includes('getprop')) {
          return { stdout: '[ro.product.model]: [Zafira-Android-HU]\n[ro.build.version.release]: [11]\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('wm size')) {
          return { stdout: 'Physical size: 1280x480\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('wm density')) {
          return { stdout: 'Physical density: 160\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('pm list packages')) {
          return { stdout: 'package:/vendor/app/ZLink.apk=com.zjinnova.zlink\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('/proc/meminfo')) {
          return { stdout: 'MemTotal: 2097152 kB\nMemAvailable: 1500000 kB\n', stderr: '', exitCode: 0 };
        }
        if (args.includes('pull')) {
          await writeFile(args[args.length - 1]!, fakeApk);
          return { stdout: '1 file pulled', stderr: '', exitCode: 0 };
        }
        if (args.includes('install')) {
          adbInstalledBytes = new Uint8Array(await readFile(args[args.length - 1]!));
          return { stdout: 'Success\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (file === 'sunxi-fel') {
        if (args[0] === 'ver') return { stdout: 'AWUSBFEX soc=00185900(T113)\n', stderr: '', exitCode: 0 };
        if (args[0] === 'spiflash-info') return { stdout: 'size: 4096 bytes\n', stderr: '', exitCode: 0 };
        if (args[0] === 'spiflash-read') {
          await writeFile(args[args.length - 1]!, fakeSpiDump);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'spiflash-write') {
          felWrittenBytes = new Uint8Array(await readFile(args[args.length - 1]!));
          return { stdout: '', stderr: '', exitCode: 0 };
        }
      }
      if (file === 'rkdeveloptool') {
        if (args[0] === 'ppt') {
          return { stdout: '00  00002000  00000008  boot\n', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'rl') {
          await writeFile(args[args.length - 1]!, fakeRkBoot);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'wl') {
          rkWrittenBytes = new Uint8Array(await readFile(args[args.length - 1]!));
          return { stdout: '', stderr: '', exitCode: 0 };
        }
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };

    const adapter = new HostUsbProbeAdapter({ platform: 'linux', execRunner: mockRunner });
    await expect(adapter.connectAdbWifi('bad address; rm -rf /')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    });
    const wifiDevs = await adapter.connectAdbWifi('192.168.1.50:5555');
    expect(wifiDevs.some((d) => d.usb.serialNumber === '192.168.1.50:5555')).toBe(true);

    // 1. ADB display + APK capture & install
    const adbDev = wifiDevs.find((d) => d.chipset.protocol === 'adb')!;
    await adapter.connect(adbDev.id);
    const adbConstraints = await adapter.readHardwareConstraints();
    expect(adbConstraints.display).toEqual({
      widthPx: 1280,
      heightPx: 480,
      dpi: 160,
      colorFormat: 'ARGB8888'
    });
    expect(adbConstraints.softwareInventory?.[0]?.packageName).toBe('com.zjinnova.zlink');
    const pulledApk = await adapter.readArtifact('app_com.zjinnova.zlink');
    expect(pulledApk.meta.fileName).toBe('app_com.zjinnova.zlink.apk');
    expect(pulledApk.data).toEqual(fakeApk);
    const cfgZip = await adapter.readArtifact('device_config');
    expect(cfgZip.meta.fileName).toBe('device_config.zip');
    await adapter.writeArtifact('app_com.zjinnova.zlink', fakeApk);
    expect(adbInstalledBytes).toEqual(fakeApk);

    // 2. Allwinner FEL SPI flash read & write
    const felDev = wifiDevs.find((d) => d.chipset.protocol === 'allwinner-fel')!;
    await adapter.connect(felDev.id);
    const felConstraints = await adapter.readHardwareConstraints();
    expect(felConstraints.partitions.some((p) => p.name === 'spiflash_full')).toBe(true);
    const spiRead = await adapter.readArtifact('spiflash_full');
    expect(spiRead.data).toEqual(fakeSpiDump);
    await adapter.writeArtifact('spiflash_full', fakeSpiDump);
    expect(felWrittenBytes).toEqual(fakeSpiDump);

    // 3. Rockchip rkdeveloptool ppt / rl / wl
    const rkDev = wifiDevs.find((d) => d.chipset.protocol === 'rockchip-rockusb')!;
    expect(rkDev.chipset.supportLevel).toBe('bridge-supported');
    await adapter.connect(rkDev.id);
    const rkConstraints = await adapter.readHardwareConstraints();
    expect(rkConstraints.partitions[0]?.name).toBe('boot');
    const rkRead = await adapter.readArtifact('boot');
    expect(rkRead.data).toEqual(fakeRkBoot);
    await adapter.writeArtifact('boot', fakeRkBoot);
    expect(rkWrittenBytes).toEqual(fakeRkBoot);
  });

  it('supports xfel on macOS for Allwinner F133 / D1s RISC-V SPI NOR read & write', async () => {
    const fakeSpiDump = new Uint8Array(64).fill(0x5a);
    let writtenBytes: Uint8Array | null = null;
    const xfelCalls: string[][] = [];

    const mockRunner: ExecFileRunner = async (file, args) => {
      if (file === 'which') {
        return args[0] === 'xfel'
          ? { stdout: '/usr/local/bin/xfel\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 };
      }
      if (file === 'ioreg') {
        return {
          stdout: [
            '+-o USB@14100000  <class IOUSBHostDevice>',
            '    "idVendor" = 7994',
            '    "idProduct" = 61416',
            '    "USB Product Name" = "Allwinner FEL"',
            '    "USB Serial Number" = "F133FEL01"'
          ].join('\n'),
          stderr: '',
          exitCode: 0
        };
      }
      if (file === 'xfel') {
        xfelCalls.push(args);
        if (args[0] === 'version') {
          return { stdout: 'AWUSBFEX ID=0x00185900(D1/F133) dflag=0x44', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'spinor' && args.length === 1) {
          return { stdout: "Found spi nor flash 'W25Q128' with 16777216 bytes\n", stderr: '', exitCode: 0 };
        }
        if (args[0] === 'spinor' && args[1] === 'read') {
          await writeFile(args[4]!, fakeSpiDump);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'spinor' && args[1] === 'write') {
          writtenBytes = new Uint8Array(await readFile(args[3]!));
          return { stdout: '', stderr: '', exitCode: 0 };
        }
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };

    const adapter = new HostUsbProbeAdapter({ platform: 'darwin', execRunner: mockRunner });
    const devs = await adapter.listDevices();
    expect(adapter.getAvailableTools()).toEqual(['xfel']);
    const felDev = devs.find((d) => d.usb.vendorId === 0x1f3a && d.usb.productId === 0xefe8)!;
    expect(felDev).toBeDefined();

    await adapter.connect(felDev.id);
    const constraints = await adapter.readHardwareConstraints();
    expect(constraints.identity.architecture).toBe('riscv64');
    expect(constraints.identity.abi).toBe('lp64d');
    expect(constraints.memory.ramBytes).toBe(64 * 1024 * 1024);
    const spiPart = constraints.partitions.find((p) => p.name === 'spiflash_full');
    expect(spiPart?.maxBytes).toBe(16777216);

    const captured = await adapter.readArtifact('spiflash_full');
    expect(captured.data).toEqual(fakeSpiDump);
    expect(captured.meta.sha256).toBe(await sha256Hex(fakeSpiDump));
    expect(xfelCalls.some((c) => c[0] === 'spinor' && c[1] === 'read' && c[3] === '0x1000000')).toBe(true);

    const modPayload = new Uint8Array(64).fill(0x3c);
    await adapter.writeArtifact('spiflash_full', modPayload);
    expect(writtenBytes).toEqual(modPayload);
    expect(xfelCalls.some((c) => c[0] === 'spinor' && c[1] === 'write' && c[2] === '0x0')).toBe(true);
  });
});
