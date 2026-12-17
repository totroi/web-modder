import { zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import {
  BridgeTransport,
  MAX_BRIDGE_CHUNK_BYTES,
  SimulatedTransport,
  WebSerialTransport,
  WebUsbTransport,
  captureDeviceBundle,
  deployWithSafetyGate,
  encodeBase64,
  inspectBundleZip,
  validateDeploymentPackage,
  type WebSerialLike,
  type WebSocketLike,
  type WebUsbDeviceLike
} from '../src/index.js';

describe('challenger regression tests', () => {
  it('blocks stale constraints, pageSizeBytes=0, maxBytes=0, and never invokes writeArtifact', async () => {
    const transport = new SimulatedTransport();
    await transport.connect('sim-allwinner-carplay');
    const bundle = await captureDeviceBundle(transport, { partitionNames: ['config'] });
    const writeSpy = vi.spyOn(transport, 'writeArtifact');

    // Stale constraints: connect a different device after capturing
    await transport.connect('sim-sunplus-dongle');
    await expect(
      deployWithSafetyGate(
        transport,
        {
          partitionName: 'config',
          fileName: 'config.bin',
          payload: new Uint8Array(4096).fill(0x11)
        },
        bundle.constraints,
        bundle.manifest,
        {},
        `FLASH config ON ${bundle.constraints.deviceId}`
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(writeSpy).not.toHaveBeenCalled();

    // Reconnect matching device, test pageSizeBytes = 0 and maxBytes = 0
    await transport.connect('sim-allwinner-carplay');

    const zeroPageConstraints = structuredClone(bundle.constraints);
    zeroPageConstraints.partitions.find((p) => p.name === 'config')!.pageSizeBytes = 0;
    const zeroPageReport = await validateDeploymentPackage(
      { partitionName: 'config', fileName: 'config.bin', payload: new Uint8Array(4096).fill(0x22) },
      zeroPageConstraints,
      bundle.manifest,
      { requireEraseBlockAlignment: false }
    );
    expect(zeroPageReport.canProceed).toBe(false);
    expect(zeroPageReport.checks.find((c) => c.id === 'alignment-check')?.passed).toBe(false);

    await expect(
      deployWithSafetyGate(
        transport,
        { partitionName: 'config', fileName: 'config.bin', payload: new Uint8Array(4096).fill(0x22) },
        zeroPageConstraints,
        bundle.manifest,
        { requireEraseBlockAlignment: false },
        `FLASH config ON ${zeroPageConstraints.deviceId}`
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const zeroMaxConstraints = structuredClone(bundle.constraints);
    zeroMaxConstraints.partitions.find((p) => p.name === 'config')!.maxBytes = 0;
    const zeroMaxReport = await validateDeploymentPackage(
      { partitionName: 'config', fileName: 'config.bin', payload: new Uint8Array(4096).fill(0x33) },
      zeroMaxConstraints,
      bundle.manifest
    );
    expect(zeroMaxReport.canProceed).toBe(false);
    expect(zeroMaxReport.checks.find((c) => c.id === 'size-within-limit')?.passed).toBe(false);

    await expect(
      deployWithSafetyGate(
        transport,
        { partitionName: 'config', fileName: 'config.bin', payload: new Uint8Array(4096).fill(0x33) },
        zeroMaxConstraints,
        bundle.manifest,
        {},
        `FLASH config ON ${zeroMaxConstraints.deviceId}`
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('rejects nested path traversal (artifacts/../../x), drive letters, and highly compressed zip bombs', async () => {
    const nestedTraversal = zipSync({
      'artifacts/../../x': new TextEncoder().encode('traversal')
    });
    await expect(inspectBundleZip(nestedTraversal)).rejects.toThrow(/traversal|zip-slip/i);

    const driveLetterZip = zipSync({
      'C:evil.txt': new TextEncoder().encode('drive')
    });
    await expect(inspectBundleZip(driveLetterZip)).rejects.toThrow(/zip-slip|unsafe/i);

    const bombZip = zipSync({
      'zeroes.bin': new Uint8Array(256 * 1024)
    });
    expect(bombZip.byteLength).toBeLessThan(8 * 1024);
    await expect(inspectBundleZip(bombZip, 64 * 1024)).rejects.toThrow(/maximum allowed/i);
  });

  it('rejects concurrent readArtifact and writeArtifact on SimulatedTransport with BUSY', async () => {
    const transport = new SimulatedTransport({ stepDelayMs: 20, chunkSizeBytes: 4096 });
    await transport.connect('sim-allwinner-carplay');

    const activeRead = transport.readArtifact('rootfs');
    await expect(
      transport.writeArtifact('config', new Uint8Array(4096).fill(0x77))
    ).rejects.toMatchObject({ code: 'BUSY' });

    await activeRead;
  });

  it('fails closed with UNSUPPORTED_PROTOCOL and zero USB transfers on Rockchip MaskROM and MediaTek BROM', async () => {
    const cases = [
      { label: 'Rockchip MaskROM', vid: 0x2207, pid: 0x320c },
      { label: 'MediaTek BROM', vid: 0x0e8d, pid: 0x0003 }
    ];

    for (const tc of cases) {
      const transferInSpy = vi.fn(async () => ({ status: 'ok' as const }));
      const transferOutSpy = vi.fn(async () => ({ status: 'ok' as const, bytesWritten: 0 }));
      const controlInSpy = vi.fn(async () => ({ status: 'ok' as const }));
      const controlOutSpy = vi.fn(async () => ({ status: 'ok' as const }));

      const usbDev: WebUsbDeviceLike = {
        vendorId: tc.vid,
        productId: tc.pid,
        manufacturerName: tc.label,
        productName: tc.label,
        serialNumber: 'CHALLENGER-01',
        opened: false,
        configuration: {
          configurationValue: 1,
          interfaces: [
            {
              interfaceNumber: 0,
              alternate: {
                alternateSetting: 0,
                interfaceClass: 0xff,
                interfaceSubclass: 0x00,
                interfaceProtocol: 0x00,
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
          usbDev.opened = true;
        },
        async close() {
          usbDev.opened = false;
        },
        async selectConfiguration() {},
        async claimInterface() {},
        async releaseInterface() {},
        transferIn: transferInSpy,
        transferOut: transferOutSpy,
        controlTransferIn: controlInSpy,
        controlTransferOut: controlOutSpy
      };

      const transport = new WebUsbTransport({
        usb: {
          getDevices: async () => [usbDev],
          requestDevice: async () => usbDev
        }
      });

      const [discovered] = await transport.listDevices();
      expect(discovered?.chipset.supportLevel).toBe('advisory-only');
      await transport.connect(discovered!.id);

      await expect(transport.readHardwareConstraints()).rejects.toMatchObject({
        code: 'UNSUPPORTED_PROTOCOL'
      });
      await expect(transport.readArtifact('boot')).rejects.toMatchObject({
        code: 'UNSUPPORTED_PROTOCOL'
      });
      await expect(transport.writeArtifact('boot', new Uint8Array(16))).rejects.toMatchObject({
        code: 'UNSUPPORTED_PROTOCOL'
      });
      await expect(transport.verifyPartition('boot', 'a'.repeat(64))).rejects.toMatchObject({
        code: 'UNSUPPORTED_PROTOCOL'
      });

      expect(transferInSpy).not.toHaveBeenCalled();
      expect(transferOutSpy).not.toHaveBeenCalled();
      expect(controlInSpy).not.toHaveBeenCalled();
      expect(controlOutSpy).not.toHaveBeenCalled();
    }
  });

  it('rejects bridge server chunks exceeding MAX_BRIDGE_CHUNK_BYTES (1 MiB)', async () => {
    const sim = new SimulatedTransport();
    const simDevices = await sim.listDevices();
    const oversizedChunkB64 = encodeBase64(new Uint8Array(MAX_BRIDGE_CHUNK_BYTES + 1));

    class OversizedChunkWebSocket implements WebSocketLike {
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
        const msg = JSON.parse(raw) as { type?: string; id?: string; action?: string };
        if (msg.type === 'auth') {
          this.emit('message', { data: JSON.stringify({ type: 'auth_ok' }) });
          return;
        }
        if (msg.action === 'connect') {
          this.emit('message', { data: JSON.stringify({ id: msg.id, ok: true, result: simDevices[0] }) });
          return;
        }
        if (msg.action === 'readArtifact') {
          this.emit('message', {
            data: JSON.stringify({
              type: 'chunk',
              requestId: msg.id,
              seq: 0,
              totalChunks: 1,
              dataBase64: oversizedChunkB64
            })
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const bridge = new BridgeTransport({
      token: 'tok',
      WebSocketImpl: OversizedChunkWebSocket
    });
    await bridge.connect(simDevices[0]!.id);

    await expect(bridge.readArtifact('config')).rejects.toMatchObject({
      code: 'PROTOCOL_ERROR'
    });
  });

  it('blocks WebSerialTransport.readHardwareConstraints on non-CDC / advisory-only devices with 0 writes', async () => {
    const cases = [
      { name: 'Qualcomm EDL 9008', usbVendorId: 0x05c6, usbProductId: 0x9008 },
      { name: 'Rockchip Rockusb', usbVendorId: 0x2207, usbProductId: 0x320c },
      { name: 'MediaTek BROM', usbVendorId: 0x0e8d, usbProductId: 0x0003 }
    ];

    for (const tc of cases) {
      const writeSpy = vi.fn(async () => {});
      const serial: WebSerialLike = {
        async getPorts() {
          return [
            {
              getInfo: () => ({ usbVendorId: tc.usbVendorId, usbProductId: tc.usbProductId }),
              async open() {},
              async close() {},
              writable: {
                getWriter: () => ({
                  write: writeSpy,
                  releaseLock: () => {}
                })
              },
              readable: {
                getReader: () => ({
                  read: async () => ({ done: true }),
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

      const transport = new WebSerialTransport({ serial, commandTimeoutMs: 250 });
      const [port] = await transport.listDevices();
      expect(port).toBeDefined();
      await transport.connect(port!.id);

      await expect(transport.readHardwareConstraints()).rejects.toMatchObject({
        code: 'UNSUPPORTED_PROTOCOL'
      });
      expect(writeSpy).not.toHaveBeenCalled();
    }
  });

  it('rejects a CaptureManifest from a different device in backup-present-guard', async () => {
    const transport = new SimulatedTransport();

    await transport.connect('sim-rockchip-px5');
    const rockchipBundle = await captureDeviceBundle(transport, {
      partitionNames: ['uboot']
    });

    await transport.connect('sim-allwinner-carplay');
    const allwinnerConstraints = await transport.readHardwareConstraints();

    const payload = new Uint8Array(8192).fill(0x2a);
    const report = await validateDeploymentPackage(
      {
        partitionName: 'uboot',
        fileName: 'uboot.bin',
        payload
      },
      allwinnerConstraints,
      rockchipBundle.manifest,
      { allowProtectedPartitionWrite: true }
    );

    expect(report.canProceed).toBe(false);
    const backupCheck = report.checks.find((c) => c.id === 'backup-present-guard');
    expect(backupCheck?.passed).toBe(false);
    expect(backupCheck?.message).toContain('sim-rockchip-px5');
    expect(backupCheck?.message).toContain('sim-allwinner-carplay');
  });
});
