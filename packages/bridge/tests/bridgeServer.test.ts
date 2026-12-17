import { afterEach, describe, expect, it } from 'vitest';
import {
  BridgeTransport,
  MAX_BRIDGE_CHUNK_BYTES,
  SimulatedTransport,
  TransportError,
  sha256Hex,
  type ProgressEvent,
  type SimulatedDeviceSpec,
  type WebSocketConstructorLike
} from '@web-modder/core';
import WebSocket from 'ws';
import { createBridgeServer, type BridgeServerHandle } from '../src/index.js';

const openServers: BridgeServerHandle[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await srv.close();
    }
  }
});

async function startTestBridge(
  opts: Parameters<typeof createBridgeServer>[0] = {}
): Promise<BridgeServerHandle> {
  const server = await createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    simulate: true,
    enableHostProbe: false,
    token: 'test-bridge-token-1234',
    ...opts
  });
  openServers.push(server);
  return server;
}

const NodeWsAdapter: WebSocketConstructorLike = WebSocket as unknown as WebSocketConstructorLike;

describe('Companion Bridge HTTP & WebSocket integration', () => {
  it('serves unauthenticated /health with CORS and PNA headers', async () => {
    const server = await startTestBridge({
      allowOrigins: ['https://webmodder.example']
    });

    const health = await BridgeTransport.pingHealth(server.baseUrl);
    expect(health.status).toBe('ok');
    expect(health.mode).toBe('simulate');
    expect(health.pairingRequired).toBe(true);
    expect(health.adapters).toContain('simulated');
    expect(Array.isArray(health.availableTools)).toBe(true);

    const res = await fetch(`${server.baseUrl}/health`, {
      headers: {
        Origin: 'https://webmodder.example'
      }
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://webmodder.example');
    expect(res.headers.get('vary')).toContain('Origin');
    expect(res.headers.get('access-control-allow-private-network')).toBe('true');
  });

  it('handles OPTIONS preflight with Private Network Access headers and rejects disallowed origins with 403', async () => {
    const server = await startTestBridge({
      allowOrigins: ['https://hosted-app.netlify.app']
    });

    const preflightAllowed = await fetch(`${server.baseUrl}/api/devices`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://hosted-app.netlify.app',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Content-Type, X-Bridge-Token',
        'Access-Control-Request-Private-Network': 'true'
      }
    });
    expect(preflightAllowed.status).toBe(204);
    expect(preflightAllowed.headers.get('access-control-allow-origin')).toBe(
      'https://hosted-app.netlify.app'
    );
    expect(preflightAllowed.headers.get('vary')).toContain('Origin');
    expect(preflightAllowed.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
    expect(preflightAllowed.headers.get('access-control-allow-headers')).toBe(
      'Content-Type, X-Bridge-Token'
    );
    expect(preflightAllowed.headers.get('access-control-max-age')).toBe('600');
    expect(preflightAllowed.headers.get('access-control-allow-private-network')).toBe('true');

    // Default localhost:* wildcard should allow arbitrary port
    const preflightLocalhost = await fetch(`${server.baseUrl}/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:4173'
      }
    });
    expect(preflightLocalhost.status).toBe(204);
    expect(preflightLocalhost.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:4173'
    );

    // Subdomain prefix bypass attempt must fail with 403
    const evilGet = await fetch(`${server.baseUrl}/health`, {
      headers: {
        Origin: 'http://localhost.evil.com'
      }
    });
    expect(evilGet.status).toBe(403);
    expect(evilGet.headers.get('access-control-allow-origin')).toBeNull();

    const evilPreflight = await fetch(`${server.baseUrl}/api/devices`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example'
      }
    });
    expect(evilPreflight.status).toBe(403);
  });

  it('enforces X-Bridge-Token on /api/* endpoints', async () => {
    const server = await startTestBridge();

    const unauth = await fetch(`${server.baseUrl}/api/devices`);
    expect(unauth.status).toBe(401);

    const wrong = await fetch(`${server.baseUrl}/api/devices`, {
      headers: { 'X-Bridge-Token': 'wrong-token' }
    });
    expect(wrong.status).toBe(401);

    const valid = await fetch(`${server.baseUrl}/api/devices`, {
      headers: { 'X-Bridge-Token': server.token }
    });
    expect(valid.status).toBe(200);
    const body = (await valid.json()) as { devices: Array<{ id: string }> };
    expect(body.devices.length).toBeGreaterThanOrEqual(3);
    expect(body.devices.some((d) => d.id === 'sim-allwinner-carplay')).toBe(true);
  });

  it('closes WebSocket with 4001 on invalid token or non-auth first frame, and rejects disallowed WS Origin', async () => {
    const server = await startTestBridge();

    // Disallowed WS Origin
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(server.wsUrl, {
        headers: { Origin: 'https://attacker.example' }
      });
      ws.on('unexpected-response', (_req, res) => {
        expect(res.statusCode).toBe(403);
        resolve();
      });
      ws.on('open', () => reject(new Error('Expected 403 handshake failure')));
      ws.on('error', () => {
        // expected after unexpected-response
      });
    });

    // Wrong token -> 4001
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(server.wsUrl);
      let sawAuthError = false;
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }));
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as { type?: string };
        if (msg.type === 'auth_error') sawAuthError = true;
      });
      ws.on('close', (code) => {
        expect(sawAuthError).toBe(true);
        expect(code).toBe(4001);
        resolve();
      });
      ws.on('error', reject);
    });

    // Non-auth first frame -> 4001
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(server.wsUrl);
      ws.on('open', () => {
        ws.send(JSON.stringify({ id: 'req-1', action: 'listDevices' }));
      });
      ws.on('close', (code) => {
        expect(code).toBe(4001);
        resolve();
      });
      ws.on('error', reject);
    });
  });

  it('runs BridgeTransport end-to-end against live simulated bridge', async () => {
    const server = await startTestBridge();

    const transport = new BridgeTransport({
      baseUrl: server.baseUrl,
      token: server.token,
      WebSocketImpl: NodeWsAdapter
    });

    const devices = await transport.listDevices();
    expect(devices.length).toBeGreaterThanOrEqual(3);
    const allwinner = devices.find((d) => d.id === 'sim-allwinner-carplay');
    expect(allwinner).toBeDefined();
    expect(allwinner?.transportKind).toBe('bridge');

    const connected = await transport.connect('sim-allwinner-carplay');
    expect(connected.connected).toBe(true);
    expect(transport.isConnected()).toBe(true);

    const constraints = await transport.readHardwareConstraints();
    expect(constraints.deviceId).toBe('sim-allwinner-carplay');
    expect(constraints.identity.socFamily).toBe('Allwinner');
    expect(constraints.partitions.length).toBeGreaterThan(0);

    const readProgress: ProgressEvent[] = [];
    const readRes = await transport.readArtifact('kernel', (ev) => readProgress.push(ev));
    expect(readRes.meta.partitionName).toBe('kernel');
    expect(readRes.data.byteLength).toBe(64 * 1024);
    expect(await sha256Hex(readRes.data)).toBe(readRes.meta.sha256);
    expect(readProgress.length).toBeGreaterThan(0);

    // Write a modified aligned payload to 'config' (16 KiB, 4 KiB aligned)
    const newConfig = new Uint8Array(8192);
    newConfig.fill(0x5a);
    const expectedNewSha = await sha256Hex(newConfig);

    const writeProgress: ProgressEvent[] = [];
    const writeRes = await transport.writeArtifact('config', newConfig, (ev) =>
      writeProgress.push(ev)
    );
    expect(writeRes.bytesWritten).toBe(8192);
    expect(writeRes.readbackSha256).toBe(expectedNewSha);
    expect(writeProgress.length).toBeGreaterThan(0);

    expect(await transport.verifyPartition('config', expectedNewSha)).toBe(true);
    expect(await transport.verifyPartition('config', '0'.repeat(64))).toBe(false);

    const logs = await transport.getLog();
    expect(Array.isArray(logs)).toBe(true);

    await transport.disconnect();
    expect(transport.isConnected()).toBe(false);
  });

  it('streams multi-chunk transfers bounded to <= 1 MiB per frame for large partitions', async () => {
    const payloadSize = MAX_BRIDGE_CHUNK_BYTES + 256 * 1024; // 1.25 MiB -> 2 chunks
    const largeData = new Uint8Array(payloadSize);
    for (let i = 0; i < payloadSize; i++) {
      largeData[i] = (i * 7) & 0xff;
    }

    const customSpec: SimulatedDeviceSpec = {
      id: 'sim-large-device',
      usb: { vendorId: 0x1f3a, productId: 0x1007, productName: 'Large Flash Sim' },
      constraints: {
        identity: {
          vendorId: 0x1f3a,
          productId: 0x1007,
          manufacturer: 'Allwinner',
          product: 'Large Flash Sim',
          serialNumber: 'LARGE-01',
          socFamily: 'Allwinner',
          boardName: 'sim-large',
          architecture: 'armv7l',
          abi: 'armeabi-v7a'
        },
        memory: { ramBytes: 512 * 1024 * 1024, usableRamBytes: 480 * 1024 * 1024 },
        storage: {
          type: 'emmc',
          totalBytes: 4 * 1024 * 1024,
          pageSizeBytes: 2048,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: true
        },
        bootloader: { type: 'Fastboot', protocol: 'fastboot', locked: false },
        notes: []
      },
      partitions: [
        {
          fileName: 'rootfs.bin',
          initialData: largeData,
          constraint: {
            name: 'rootfs',
            kind: 'rootfs',
            offsetBytes: 0,
            maxBytes: payloadSize,
            eraseBlockBytes: 4096,
            pageSizeBytes: 2048,
            filesystem: 'raw',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        }
      ]
    };

    const sim = new SimulatedTransport({
      customDevices: [customSpec],
      chunkSizeBytes: 512 * 1024
    });

    const server = await startTestBridge({
      simulatedTransport: sim
    });

    // Verify raw WS frames stay <= MAX_BRIDGE_CHUNK_BYTES and totalChunks === 2
    const chunkSizes: number[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(server.wsUrl);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: server.token }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg['type'] === 'auth_ok') {
          ws.send(
            JSON.stringify({ id: 'c1', action: 'connect', payload: { deviceId: 'sim-large-device' } })
          );
          return;
        }
        if (msg['id'] === 'c1' && msg['ok'] === true) {
          ws.send(
            JSON.stringify({
              id: 'r1',
              action: 'readArtifact',
              payload: { partitionName: 'rootfs' }
            })
          );
          return;
        }
        if (msg['type'] === 'chunk' && msg['requestId'] === 'r1') {
          const decoded = Buffer.from(String(msg['dataBase64']), 'base64');
          chunkSizes.push(decoded.byteLength);
          expect(decoded.byteLength).toBeLessThanOrEqual(MAX_BRIDGE_CHUNK_BYTES);
          expect(msg['totalChunks']).toBe(2);
          return;
        }
        if (msg['id'] === 'r1') {
          ws.close();
          resolve();
        }
      });
      ws.on('error', reject);
    });
    expect(chunkSizes).toEqual([MAX_BRIDGE_CHUNK_BYTES, 256 * 1024]);

    // Also verify BridgeTransport reassembles the multi-chunk response identically
    const client = new BridgeTransport({
      baseUrl: server.baseUrl,
      token: server.token,
      WebSocketImpl: NodeWsAdapter
    });
    await client.connect('sim-large-device');
    const readBack = await client.readArtifact('rootfs');
    expect(readBack.data.byteLength).toBe(payloadSize);
    expect(await sha256Hex(readBack.data)).toBe(await sha256Hex(largeData));
    await client.disconnect();
  });

  it('rejects invalid pairing token via BridgeTransport with PERMISSION_DENIED', async () => {
    const server = await startTestBridge();
    const client = new BridgeTransport({
      baseUrl: server.baseUrl,
      token: 'bad-token',
      WebSocketImpl: NodeWsAdapter
    });

    await expect(client.listDevices()).rejects.toMatchObject({
      name: 'TransportError',
      code: 'PERMISSION_DENIED'
    } satisfies Partial<TransportError>);
  });
});
