import { describe, expect, it } from 'vitest';
import {
  AW_USB_READ,
  AW_USB_WRITE,
  FEL_CMD,
  appendDfuSuffix,
  decodeFelResponse,
  encodeFastbootCommand,
  encodeFelRequest,
  encodeFelUsbRequest,
  parseCpuInfo,
  parseDfuStatus,
  parseDfuSuffix,
  parseFastbootResponse,
  parseFastbootVars,
  parseFelVersion,
  parseMemInfo,
  parseProcMtd,
  parseUname
} from '../src/protocol/index.js';

describe('protocol helpers', () => {
  it('encodes and parses Fastboot commands, responses, and variables', () => {
    const cmd = encodeFastbootCommand('getvar:all');
    expect(new TextDecoder().decode(cmd)).toBe('getvar:all');

    expect(parseFastbootResponse('OKAY').type).toBe('OKAY');
    expect(parseFastbootResponse('FAILcommand not allowed').payload).toBe('command not allowed');
    expect(parseFastbootResponse('INFOproduct: t113-carplay').type).toBe('INFO');
    const dataResp = parseFastbootResponse('DATA00008000');
    expect(dataResp.type).toBe('DATA');
    expect(dataResp.dataLength).toBe(0x8000);

    const vars = parseFastbootVars([
      'product: t113-carplay',
      'serialno: AA:BB:CC:11:22:33',
      'timestamp: 12:34:56',
      'partition-size:boot0: 0x8000',
      'partition-type:rootfs: squashfs',
      'unlocked: yes'
    ]);
    expect(vars['product']).toBe('t113-carplay');
    expect(vars['serialno']).toBe('AA:BB:CC:11:22:33');
    expect(vars['timestamp']).toBe('12:34:56');
    expect(vars['partition-size:boot0']).toBe('0x8000');
    expect(vars['partition-type:rootfs']).toBe('squashfs');
    expect(vars['unlocked']).toBe('yes');
  });

  it('encodes and decodes Allwinner FEL AWUC/AWUS frames and device version', () => {
    const req = encodeFelRequest({
      cmd: FEL_CMD.READ,
      address: 0x00002000,
      length: 4096,
      tag: 7
    });
    expect(req.byteLength).toBe(32);
    expect(String.fromCharCode(req[0]!, req[1]!, req[2]!, req[3]!)).toBe('AWUC');

    const awus = new Uint8Array(13);
    awus.set(new TextEncoder().encode('AWUS'), 0);
    new DataView(awus.buffer).setUint32(4, 7, true);
    new DataView(awus.buffer).setUint32(8, 0, true);
    awus[12] = 0;

    const decoded = decodeFelResponse(awus);
    expect(decoded.ok).toBe(true);
    expect(decoded.tag).toBe(7);

    const bad = new Uint8Array(13);
    bad.set(new TextEncoder().encode('NOPE'), 0);
    expect(() => decodeFelResponse(bad)).toThrow(/AWUS/);

    const ver = new Uint8Array(32);
    ver.set(new TextEncoder().encode('AWUSBFEX'), 0);
    new DataView(ver.buffer).setUint32(8, 0x00185900, true);
    new DataView(ver.buffer).setUint32(12, 1, true);
    const parsedVer = parseFelVersion(ver);
    expect(parsedVer.signature).toBe('AWUSBFEX');
    expect(parsedVer.socId).toBe(0x00185900);

    const usbReadReq = encodeFelUsbRequest('read', 32);
    expect(usbReadReq.byteLength).toBe(32);
    expect(String.fromCharCode(usbReadReq[0]!, usbReadReq[1]!, usbReadReq[2]!, usbReadReq[3]!)).toBe('AWUC');
    const readView = new DataView(usbReadReq.buffer);
    expect(readView.getUint32(8, true)).toBe(32);
    expect(readView.getUint32(12, true)).toBe(0x0c000000);
    expect(readView.getUint16(16, true)).toBe(AW_USB_READ);
    expect(readView.getUint32(18, true)).toBe(32);

    const usbWriteReq = encodeFelUsbRequest('write', 16);
    expect(usbWriteReq.byteLength).toBe(32);
    const writeView = new DataView(usbWriteReq.buffer);
    expect(writeView.getUint32(8, true)).toBe(16);
    expect(writeView.getUint32(12, true)).toBe(0x0c000000);
    expect(writeView.getUint16(16, true)).toBe(AW_USB_WRITE);
    expect(writeView.getUint32(18, true)).toBe(16);
  });

  it('handles USB DFU status and suffix CRC verification', () => {
    const statusBytes = new Uint8Array([0x00, 0x10, 0x00, 0x00, 0x02, 0x00]);
    const status = parseDfuStatus(statusBytes);
    expect(status.ok).toBe(true);
    expect(status.pollTimeoutMs).toBe(16);
    expect(status.state).toBe(2);

    const fw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const withSuffix = appendDfuSuffix(fw, { vendorId: 0x0483, productId: 0xdf11 });
    expect(withSuffix.byteLength).toBe(24);
    const parsed = parseDfuSuffix(withSuffix);
    expect(parsed).not.toBeNull();
    expect(parsed!.idVendor).toBe(0x0483);
    expect(parsed!.idProduct).toBe(0xdf11);
    expect(parsed!.crcValid).toBe(true);

    // Corrupt a byte and verify CRC detects tampering
    const corrupted = new Uint8Array(withSuffix);
    corrupted[0] = 99;
    const parsedBad = parseDfuSuffix(corrupted);
    expect(parsedBad?.crcValid).toBe(false);
  });

  it('parses Linux /proc/cpuinfo, /proc/mtd, /proc/meminfo, and uname outputs', () => {
    const cpu = parseCpuInfo(
      'processor\t: 0\nmodel name\t: ARMv7 Processor rev 5 (v7l)\nCPU architecture: 7\nHardware\t: Allwinner sun8i\n'
    );
    expect(cpu.architecture).toBe('armv7l');
    expect(cpu.hardware).toBe('Allwinner sun8i');

    const mtd = parseProcMtd(
      'dev:    size   erasesize  name\nmtd0: 00040000 00010000 "uboot"\nmtd1: 00800000 00020000 "rootfs"\n'
    );
    expect(mtd).toHaveLength(2);
    expect(mtd[0]).toEqual({
      dev: 'mtd0',
      sizeBytes: 0x40000,
      eraseSizeBytes: 0x10000,
      name: 'uboot'
    });

    const mem = parseMemInfo('MemTotal:         262144 kB\nMemFree:          131072 kB\nMemAvailable:     196608 kB\n');
    expect(mem.totalBytes).toBe(262144 * 1024);
    expect(mem.availableBytes).toBe(196608 * 1024);

    const uname = parseUname('Linux carplay 5.4.61 #1 SMP armv7l GNU/Linux');
    expect(uname.machine).toBe('armv7l');
    expect(uname.release).toBe('5.4.61');
  });
});
