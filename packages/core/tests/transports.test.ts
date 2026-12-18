import { describe, expect, it, vi } from 'vitest';
import {
  AW_USB_WRITE,
  BridgeTransport,
  FEL_CMD,
  OfflineFirmwareTransport,
  SimulatedTransport,
  TransportError,
  WebSerialTransport,
  WebUsbTransport,
  encodeBase64,
  encodeFastbootCommand,
  type WebSerialLike,
  type WebUsbDeviceLike,
  type WebUsbLike,
  type WebSocketLike
} from '../src/index.js';

function dv(strOrBytes: string | Uint8Array): DataView {
  const bytes = typeof strOrBytes === 'string' ? new TextEncoder().encode(strOrBytes) : strOrBytes;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

describe('SimulatedTransport', () => {
  it('lists all 3 built-in device profiles and performs read/write/verify', async () => {
    const transport = new SimulatedTransport();
    const devices = await transport.listDevices();
    expect(devices.map((d) => d.id)).toEqual([
      'sim-allwinner-carplay',
      'sim-rockchip-px5',
      'sim-sunplus-dongle'
    ]);

    await transport.connect('sim-allwinner-carplay');
    const constraints = await transport.readHardwareConstraints();
    expect(constraints.schemaVersion).toBe('1.0.0');
    expect(constraints.partitions.some((p) => p.name === 'brom' && p.immutable)).toBe(true);

    const { meta, data } = await transport.readArtifact('config');
    expect(data.byteLength).toBe(16 * 1024);
    expect(await transport.verifyPartition('config', meta.sha256)).toBe(true);

    const modified = new Uint8Array(16 * 1024).fill(0x5a);
    const writeRes = await transport.writeArtifact('config', modified);
    expect(writeRes.bytesWritten).toBe(16 * 1024);
    expect(await transport.verifyPartition('config', writeRes.readbackSha256!)).toBe(true);
  });

  it('enforces concurrency lock (BUSY) and AbortSignal (ABORTED)', async () => {
    const transport = new SimulatedTransport({ stepDelayMs: 15, chunkSizeBytes: 4096 });
    await transport.connect('sim-allwinner-carplay');

    const first = transport.readArtifact('rootfs');
    await expect(transport.readArtifact('config')).rejects.toMatchObject({ code: 'BUSY' });
    await first;

    const ac = new AbortController();
    ac.abort();
    await expect(transport.readArtifact('config', undefined, ac.signal)).rejects.toMatchObject({
      code: 'ABORTED'
    });
  });

  it('supports fault injection for disconnect on write and checksum mismatch on verify', async () => {
    const transport = new SimulatedTransport({ simulateDisconnectOnWrite: true });
    await transport.connect('sim-sunplus-dongle');
    const payload = new Uint8Array(4096).fill(0x11);
    await expect(transport.writeArtifact('firmware', payload)).rejects.toMatchObject({
      code: 'DISCONNECTED'
    });
    expect(transport.isConnected()).toBe(false);

    transport.setFaultOptions({
      simulateDisconnectOnWrite: false,
      simulateChecksumMismatchOnVerify: true
    });
    await transport.connect('sim-sunplus-dongle');
    const { meta } = await transport.readArtifact('firmware');
    expect(await transport.verifyPartition('firmware', meta.sha256)).toBe(false);
  });
});

describe('WebUsbTransport', () => {
  function makeMockUsbDevice(opts: {
    vid: number;
    pid: number;
    ifaceClass: number;
    ifaceSub: number;
    ifaceProto: number;
    inQueue?: Uint8Array[];
    controlInQueue?: Uint8Array[];
  }): { dev: WebUsbDeviceLike; sentOut: Uint8Array[] } {
    const sentOut: Uint8Array[] = [];
    const inQueue = [...(opts.inQueue ?? [])];
    const controlInQueue = [...(opts.controlInQueue ?? [])];

    const dev: WebUsbDeviceLike = {
      vendorId: opts.vid,
      productId: opts.pid,
      manufacturerName: 'MockVendor',
      productName: 'MockTarget',
      serialNumber: 'MOCK001',
      opened: false,
      configuration: {
        configurationValue: 1,
        interfaces: [
          {
            interfaceNumber: 0,
            alternate: {
              alternateSetting: 0,
              interfaceClass: opts.ifaceClass,
              interfaceSubclass: opts.ifaceSub,
              interfaceProtocol: opts.ifaceProto,
              endpoints: [
                { endpointNumber: 1, direction: 'in', type: 'bulk' },
                { endpointNumber: 2, direction: 'out', type: 'bulk' }
              ]
            },
            alternates: []
          }
        ]
      },
      async open() {
        dev.opened = true;
      },
      async close() {
        dev.opened = false;
      },
      async selectConfiguration() {},
      async claimInterface() {},
      async releaseInterface() {},
      async transferOut(_ep, data) {
        const view = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        sentOut.push(new Uint8Array(view));
        return { status: 'ok', bytesWritten: view.byteLength };
      },
      async transferIn() {
        const next = inQueue.shift() ?? new Uint8Array(0);
        return { status: 'ok', data: dv(next) };
      },
      async controlTransferIn() {
        const next = controlInQueue.shift() ?? new Uint8Array(0);
        return { status: 'ok', data: dv(next) };
      },
      async controlTransferOut() {
        return { status: 'ok' };
      }
    };
    return { dev, sentOut };
  }

  it('reads Fastboot vars, fails closed on FAIL fetch, and flashes payload', async () => {
    const enc = new TextEncoder();
    const { dev } = makeMockUsbDevice({
      vid: 0x1f3a,
      pid: 0x1007,
      ifaceClass: 0xff,
      ifaceSub: 0x42,
      ifaceProto: 0x03,
      inQueue: [
        enc.encode('INFOproduct: t113-unit'),
        enc.encode('INFOpartition-size:app: 0x2000'),
        enc.encode('INFOunlocked: yes'),
        enc.encode('OKAY'),
        // fetch:app -> FAIL
        enc.encode('FAILreadback disabled'),
        // download + flash
        enc.encode('DATA00000010'),
        enc.encode('OKAY'),
        enc.encode('OKAY')
      ]
    });

    const usb: WebUsbLike = {
      getDevices: async () => [dev],
      requestDevice: async () => dev
    };
    const transport = new WebUsbTransport({ usb });
    const list = await transport.listDevices();
    expect(list).toHaveLength(1);
    await transport.connect(list[0]!.id);

    const constraints = await transport.readHardwareConstraints();
    expect(constraints.identity.product).toBe('t113-unit');
    expect(constraints.partitions[0]?.name).toBe('app');
    expect(constraints.partitions[0]?.maxBytes).toBe(0x2000);

    await expect(transport.readArtifact('app')).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });

    const res = await transport.writeArtifact('app', new Uint8Array(16).fill(0xab));
    expect(res.bytesWritten).toBe(16);
  });

  it('handles Allwinner FEL 3-phase VERIFY_DEVICE, uses F133 scratchpad, and supports unfiltered requestDevice', async () => {
    const verPayload = new Uint8Array(32);
    verPayload.set(new TextEncoder().encode('AWUSBFEX'), 0);
    new DataView(verPayload.buffer).setUint32(8, 0x00185900, true);
    new DataView(verPayload.buffer).setUint32(20, 0x00020000, true); // scratchpad
    const awusOk = new Uint8Array(13);
    awusOk.set(new TextEncoder().encode('AWUS'), 0);
    const felStatus = new Uint8Array(8);

    const { dev, sentOut } = makeMockUsbDevice({
      vid: 0x1f3a,
      pid: 0xefe8,
      ifaceClass: 0xff,
      ifaceSub: 0x00,
      ifaceProto: 0x00,
      // 3-phase queue for VERIFY_DEVICE:
      // 1) felSendCommand -> AWUS
      // 2) felUsbRead(32) -> verPayload, AWUS
      // 3) felReadStatus -> felStatus(8), AWUS
      inQueue: [awusOk, verPayload, awusOk, felStatus, awusOk]
    });

    const requestDeviceMock = vi.fn(async () => dev);
    const transport = new WebUsbTransport({
      usb: { getDevices: async () => [dev], requestDevice: requestDeviceMock }
    });
    await transport.requestDevice([]);
    expect(requestDeviceMock).toHaveBeenCalledWith({ filters: [] });

    const [d] = await transport.listDevices();
    await transport.connect(d!.id);
    const constraints = await transport.readHardwareConstraints();
    expect(constraints.bootloader.protocol).toBe('allwinner-fel');
    expect(constraints.identity.architecture).toBe('riscv64');
    expect(constraints.identity.abi).toBe('lp64d');
    expect(constraints.memory.ramBytes).toBe(64 * 1024 * 1024);
    expect(constraints.partitions.find((p) => p.name === 'sram')?.offsetBytes).toBe(0x00020000);
    expect(String.fromCharCode(...sentOut[0]!.subarray(0, 4))).toBe('AWUC');
    expect(new DataView(sentOut[0]!.buffer).getUint16(16, true)).toBe(AW_USB_WRITE);
    expect(new DataView(sentOut[0]!.buffer).getUint32(8, true)).toBe(16);
    expect(new DataView(sentOut[1]!.buffer).getUint32(0, true)).toBe(FEL_CMD.VERIFY_DEVICE);

    await expect(transport.readArtifact('nand_raw')).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });
  });

  it('fails closed with UNSUPPORTED_PROTOCOL on advisory-only devices like Qualcomm 9008', async () => {
    const { dev } = makeMockUsbDevice({
      vid: 0x05c6,
      pid: 0x9008,
      ifaceClass: 0xff,
      ifaceSub: 0xff,
      ifaceProto: 0xff
    });
    const transport = new WebUsbTransport({
      usb: { getDevices: async () => [dev], requestDevice: async () => dev }
    });
    const [d] = await transport.listDevices();
    expect(d!.chipset.supportLevel).toBe('advisory-only');
    await transport.connect(d!.id);

    await expect(transport.readHardwareConstraints()).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });
    await expect(transport.readArtifact('boot')).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });
    await expect(transport.writeArtifact('boot', new Uint8Array(4))).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });
  });

  it('supports USB DFU status, upload, and download', async () => {
    const dfuStatus = new Uint8Array([0, 5, 0, 0, 2, 0]);
    const dfuData = new Uint8Array([10, 20, 30, 40]);
    const { dev } = makeMockUsbDevice({
      vid: 0x0483,
      pid: 0xdf11,
      ifaceClass: 0xfe,
      ifaceSub: 0x01,
      ifaceProto: 0x02,
      controlInQueue: [dfuStatus, dfuData, dfuStatus]
    });
    const transport = new WebUsbTransport({
      usb: { getDevices: async () => [dev], requestDevice: async () => dev }
    });
    const [d] = await transport.listDevices();
    await transport.connect(d!.id);

    const constraints = await transport.readHardwareConstraints();
    expect(constraints.bootloader.protocol).toBe('usb-dfu');
    const { data } = await transport.readArtifact('dfu_flash');
    expect(Array.from(data)).toEqual([10, 20, 30, 40]);
    const writeRes = await transport.writeArtifact('dfu_flash', new Uint8Array([1, 2, 3]));
    expect(writeRes.bytesWritten).toBe(3);
  });
});

describe('WebSerialTransport', () => {
  it('probes read-only hardware constraints and fails closed on binary partition read/write', async () => {
    const enc = new TextEncoder();
    const responses = [
      '# ',
      'Linux dongle 4.9.113 #1 arm926ej-s GNU/Linux\n# ',
      'processor : 0\nHardware : Sunplus SPHE8368\nCPU architecture: 5TEJ\n# ',
      'dev:    size   erasesize  name\nmtd0: 00040000 00010000 "spl"\nmtd1: 00400000 00010000 "firmware"\n# ',
      'MemTotal:          65536 kB\nMemAvailable:      49152 kB\n# '
    ];
    let respIdx = 0;

    const serial: WebSerialLike = {
      async getPorts() {
        return [
          {
            getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }),
            async open() {},
            async close() {},
            writable: {
              getWriter: () => ({
                write: async () => {},
                releaseLock: () => {}
              })
            },
            readable: {
              getReader: () => ({
                read: async () => {
                  const next = responses[respIdx++];
                  if (next === undefined) return { done: true };
                  return { value: enc.encode(next), done: false };
                },
                cancel: async () => {},
                releaseLock: () => {}
              })
            }
          }
        ];
      },
      async requestPort() {
        throw new Error('not used');
      }
    };

    const transport = new WebSerialTransport({ serial, commandTimeoutMs: 500 });
    const [port] = await transport.listDevices();
    await transport.connect(port!.id);

    const constraints = await transport.readHardwareConstraints();
    expect(constraints.memory.ramBytes).toBe(65536 * 1024);
    expect(constraints.partitions.map((p) => p.name)).toEqual(['spl', 'firmware']);
    expect(constraints.identity.boardName).toBe('Sunplus SPHE8368');

    await expect(transport.readArtifact('firmware')).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });
    await expect(transport.writeArtifact('firmware', new Uint8Array(64))).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL'
    });
  });
});

describe('BridgeTransport', () => {
  it('pings health, authenticates WS, and reassembles <= 1 MiB binary chunks', async () => {
    const healthFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        status: 'ok',
        version: '1.0.0',
        mode: 'simulate',
        os: 'win32',
        pairingRequired: true,
        adapters: ['simulated']
      })
    })) as unknown as typeof fetch;

    const health = await BridgeTransport.pingHealth('http://127.0.0.1:8765', healthFetch);
    expect(health.status).toBe('ok');
    expect(health.pairingRequired).toBe(true);

    const sim = new SimulatedTransport();
    const simDevices = await sim.listDevices();

    class MockWebSocket implements WebSocketLike {
      public readyState = 0;
      private listeners = new Map<string, Array<(ev: unknown) => void>>();

      constructor(_url: string) {
        setTimeout(() => {
          this.readyState = 1;
          this.emit('open', {});
        }, 0);
      }

      addEventListener(type: string, listener: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }

      private emit(type: string, ev: unknown): void {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(ev);
        }
      }

      send(raw: string): void {
        const msg = JSON.parse(raw) as { type?: string; token?: string; id?: string; action?: string; payload?: Record<string, unknown> };
        if (msg.type === 'auth') {
          if (msg.token === 'secret-token') {
            this.emit('message', { data: JSON.stringify({ type: 'auth_ok' }) });
          } else {
            this.emit('message', { data: JSON.stringify({ type: 'auth_error', message: 'Bad token' }) });
          }
          return;
        }

        if (msg.action === 'listDevices') {
          this.emit('message', {
            data: JSON.stringify({ id: msg.id, ok: true, result: simDevices })
          });
        } else if (msg.action === 'connect') {
          this.emit('message', {
            data: JSON.stringify({ id: msg.id, ok: true, result: simDevices[0] })
          });
        } else if (msg.action === 'readArtifact') {
          const part1 = new Uint8Array([1, 2, 3, 4]);
          const part2 = new Uint8Array([5, 6, 7, 8]);
          this.emit('message', {
            data: JSON.stringify({
              type: 'progress',
              requestId: msg.id,
              event: {
                stage: 'read',
                artifactName: 'config',
                bytesProcessed: 4,
                totalBytes: 8,
                percent: 50,
                message: 'halfway'
              }
            })
          });
          this.emit('message', {
            data: JSON.stringify({
              type: 'chunk',
              requestId: msg.id,
              seq: 0,
              totalChunks: 2,
              dataBase64: encodeBase64(part1)
            })
          });
          this.emit('message', {
            data: JSON.stringify({
              type: 'chunk',
              requestId: msg.id,
              seq: 1,
              totalChunks: 2,
              dataBase64: encodeBase64(part2)
            })
          });
          this.emit('message', {
            data: JSON.stringify({
              id: msg.id,
              ok: true,
              result: {
                meta: {
                  id: 'x',
                  partitionName: 'config',
                  fileName: 'config.bin',
                  kind: 'config',
                  offsetBytes: 0,
                  sizeBytes: 8,
                  sha256: 'a'.repeat(64),
                  capturedAt: new Date().toISOString(),
                  verifiedReadback: true
                }
              }
            })
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const badTokenBridge = new BridgeTransport({
      token: 'wrong',
      WebSocketImpl: MockWebSocket,
      fetchImpl: healthFetch
    });
    await expect(badTokenBridge.listDevices()).rejects.toThrow(TransportError);

    const bridge = new BridgeTransport({
      token: 'secret-token',
      WebSocketImpl: MockWebSocket,
      fetchImpl: healthFetch
    });
    const list = await bridge.listDevices();
    expect(list).toHaveLength(3);
    await bridge.connect(list[0]!.id);

    const progressEvents: number[] = [];
    const artifact = await bridge.readArtifact('config', (ev) => progressEvents.push(ev.percent));
    expect(Array.from(artifact.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(progressEvents).toEqual([50]);
  });

  it('supports optional timeoutMs and AbortSignal in pingHealth and cleans up timers', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    // Fast response cleans up timeout timer
    const fastFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        status: 'ok',
        version: '1.0.0',
        mode: 'simulate',
        os: 'linux',
        pairingRequired: true,
        adapters: ['simulated']
      })
    })) as unknown as typeof fetch;

    const okHealth = await BridgeTransport.pingHealth('http://127.0.0.1:8765', fastFetch, {
      timeoutMs: 2000
    });
    expect(okHealth.status).toBe('ok');
    expect(clearSpy).toHaveBeenCalled();

    // Hanging fetch rejects with TIMEOUT after timeoutMs
    const hangingFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        })
    ) as unknown as typeof fetch;

    await expect(
      BridgeTransport.pingHealth('http://127.0.0.1:8765', hangingFetch, { timeoutMs: 25 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    // Caller AbortSignal rejects with ABORTED
    const ac = new AbortController();
    const pendingAbort = BridgeTransport.pingHealth('http://127.0.0.1:8765', hangingFetch, {
      signal: ac.signal,
      timeoutMs: 5000
    });
    ac.abort();
    await expect(pendingAbort).rejects.toMatchObject({ code: 'ABORTED' });

    // Already-aborted AbortSignal rejects immediately without calling fetch
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const neverCalled = vi.fn() as unknown as typeof fetch;
    await expect(
      BridgeTransport.pingHealth('http://127.0.0.1:8765', neverCalled, {
        signal: alreadyAborted.signal
      })
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(neverCalled).not.toHaveBeenCalled();

    clearSpy.mockRestore();
  });
});

describe('OfflineFirmwareTransport Allwinner F133 / Melis support', () => {
  it('loads exported config.ini with F133/Melis metadata into device_config partition', async () => {
    const transport = new OfflineFirmwareTransport();
    const iniBytes = new TextEncoder().encode(
      '[system]\nos=Melis-20220511\napp=F133-XFH-AKW-HY-20250616103521\nscreen=800x480\n'
    );
    const dev = await transport.loadFirmwareFile('config.ini', iniBytes);
    await transport.connect(dev.id);
    const constraints = await transport.readHardwareConstraints();
    expect(constraints.identity.socFamily).toBe('Allwinner');
    expect(constraints.identity.architecture).toBe('riscv64');
    expect(constraints.memory.ramBytes).toBe(64 * 1024 * 1024);
    expect(constraints.usbUpdateFileName).toBe('config.ini');
    expect(constraints.partitions.map((p) => p.name)).toEqual(['device_config']);

    const { data } = await transport.readArtifact('device_config');
    expect(data).toEqual(iniBytes);
  });

  it('loads raw F133 Melis SPI dump with riscv64 architecture and 64 MB RAM hints', async () => {
    const transport = new OfflineFirmwareTransport();
    const rawDump = new Uint8Array(8192);
    rawDump.set(new TextEncoder().encode('eGON.BT0'), 0);
    rawDump.set(new TextEncoder().encode('Melis-20220511 F133-XFH 800x480'), 256);

    const dev = await transport.loadFirmwareFile('f133_spi_dump.bin', rawDump);
    await transport.connect(dev.id);
    const constraints = await transport.readHardwareConstraints();
    expect(constraints.identity.socFamily).toBe('Allwinner');
    expect(constraints.identity.boardName).toBe('allwinner-f133-melis');
    expect(constraints.identity.architecture).toBe('riscv64');
    expect(constraints.identity.abi).toBe('lp64d');
    expect(constraints.memory.ramBytes).toBe(64 * 1024 * 1024);
    expect(constraints.storage.type).toBe('spi-nor');
  });
});
