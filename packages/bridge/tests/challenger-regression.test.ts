import { afterEach, describe, expect, it } from 'vitest';
import { MAX_BRIDGE_CHUNK_BYTES, TransportError } from '@web-modder/core';
import WebSocket from 'ws';
import {
  HostUsbProbeAdapter,
  createBridgeServer,
  type BridgeServerHandle,
  type ExecFileRunner
} from '../src/index.js';

const openServers: BridgeServerHandle[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await srv.close();
    }
  }
});

describe('Gate 2 challenger regressions', () => {
  it('rejects disallowed https://example.netlify.app by default and enforces strict Origin matching when allowed', async () => {
    const defaultSrv = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      simulate: true,
      enableHostProbe: false,
      token: 'challenger-origin-default'
    });
    openServers.push(defaultSrv);

    const defaultRes = await fetch(`${defaultSrv.baseUrl}/health`, {
      headers: { Origin: 'https://example.netlify.app' }
    });
    expect(defaultRes.status).toBe(403);

    const allowSrv = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      simulate: true,
      enableHostProbe: false,
      token: 'challenger-origin-allow',
      allowOrigins: ['https://example.netlify.app'],
      authTimeoutMs: 120
    });
    openServers.push(allowSrv);

    const okRes = await fetch(`${allowSrv.baseUrl}/health`, {
      headers: { Origin: 'https://example.netlify.app' }
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('access-control-allow-origin')).toBe('https://example.netlify.app');

    for (const disallowedOrigin of [
      'https://example.netlify.app.evil.com',
      'http://example.netlify.app',
      'https://example.netlify.app:8443',
      'null'
    ]) {
      const badRes = await fetch(`${allowSrv.baseUrl}/health`, {
        headers: { Origin: disallowedOrigin }
      });
      expect(badRes.status).toBe(403);
    }

    // Idle unauthenticated WS should close with 4001 after authTimeoutMs
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(allowSrv.wsUrl);
      ws.on('close', (code) => {
        expect(code).toBe(4001);
        resolve();
      });
      ws.on('error', reject);
    });
  });

  it('rejects partition names starting with "-" or "." before invoking host CLI tools', async () => {
    const cliCalls: Array<{ file: string; args: string[] }> = [];
    const mockRunner: ExecFileRunner = async (file, args) => {
      cliCalls.push({ file, args });
      if (file === 'which') {
        return args[0] === 'fastboot'
          ? { stdout: '/usr/bin/fastboot\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 };
      }
      if (file === 'lsusb') {
        return {
          stdout: 'Bus 001 Device 002: ID 1f3a:1007 Allwinner Fastboot',
          stderr: '',
          exitCode: 0
        };
      }
      if (file === 'fastboot' && args.includes('devices')) {
        return { stdout: 'AW-01\tfastboot\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };

    const adapter = new HostUsbProbeAdapter({
      platform: 'linux',
      execRunner: mockRunner
    });

    const devs = await adapter.listDevices();
    await adapter.connect(devs[0]!.id);
    cliCalls.length = 0;

    for (const badName of ['-w', '--reboot', '.', '..', '.hidden', '../boot']) {
      await expect(adapter.readArtifact(badName)).rejects.toMatchObject({
        name: 'TransportError',
        code: 'VALIDATION_FAILED'
      } satisfies Partial<TransportError>);

      await expect(adapter.writeArtifact(badName, new Uint8Array([1, 2, 3, 4]))).rejects.toMatchObject({
        name: 'TransportError',
        code: 'VALIDATION_FAILED'
      } satisfies Partial<TransportError>);
    }

    // Ensure no fastboot flash/fetch command was ever invoked with unsafe names
    const fastbootWriteOrRead = cliCalls.filter(
      (c) => c.file === 'fastboot' && (c.args.includes('fetch') || c.args.includes('flash'))
    );
    expect(fastbootWriteOrRead).toHaveLength(0);
  });

  it('returns PROTOCOL_ERROR on oversized upload_chunk and on subsequent writeArtifact', async () => {
    const server = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      simulate: true,
      enableHostProbe: false,
      token: 'challenger-test-token'
    });
    openServers.push(server);

    const oversized = Buffer.alloc(MAX_BRIDGE_CHUNK_BYTES + 1, 0xaa).toString('base64');

    const responses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const collected: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(server.wsUrl);

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: server.token }));
      });

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg['type'] === 'auth_ok') {
          ws.send(
            JSON.stringify({
              id: 'conn-1',
              action: 'connect',
              payload: { deviceId: 'sim-allwinner-carplay' }
            })
          );
          return;
        }
        if (msg['id'] === 'conn-1') {
          ws.send(
            JSON.stringify({
              type: 'upload_chunk',
              requestId: 'write-oversized',
              seq: 0,
              totalChunks: 1,
              dataBase64: oversized
            })
          );
          return;
        }
        if (msg['id'] === 'write-oversized') {
          collected.push(msg);
          if (collected.length === 1) {
            ws.send(
              JSON.stringify({
                id: 'write-oversized',
                action: 'writeArtifact',
                payload: { partitionName: 'config' }
              })
            );
          } else {
            ws.close();
            resolve(collected);
          }
        }
      });

      ws.on('error', reject);
    });

    expect(responses).toHaveLength(2);
    for (const res of responses) {
      expect(res['ok']).toBe(false);
      const err = res['error'] as { code?: string; message?: string };
      expect(err.code).toBe('PROTOCOL_ERROR');
      expect(err.message).toContain('1 MiB');
    }
  });

  it('returns PROTOCOL_ERROR on invalid upload_chunk seq or totalChunks', async () => {
    const server = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      simulate: true,
      enableHostProbe: false,
      token: 'challenger-test-token-2'
    });
    openServers.push(server);

    const smallChunk = Buffer.from([1, 2, 3, 4]).toString('base64');

    const errRes = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(server.wsUrl);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: server.token }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg['type'] === 'auth_ok') {
          ws.send(
            JSON.stringify({
              type: 'upload_chunk',
              requestId: 'bad-seq',
              seq: -1,
              totalChunks: 1,
              dataBase64: smallChunk
            })
          );
          return;
        }
        if (msg['id'] === 'bad-seq') {
          ws.close();
          resolve(msg);
        }
      });
      ws.on('error', reject);
    });

    expect(errRes['ok']).toBe(false);
    expect((errRes['error'] as { code?: string }).code).toBe('PROTOCOL_ERROR');
  });
});
