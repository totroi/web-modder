import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  MAX_BRIDGE_CHUNK_BYTES,
  SimulatedTransport,
  TransportError,
  type DeviceTransport,
  type DiscoveredDevice,
  type ProgressEvent,
  type TransportLogEntry
} from '@web-modder/core';
import { WebSocket, WebSocketServer } from 'ws';
import { HostUsbProbeAdapter } from './hostUsbProbe.js';
import {
  applyCorsAndPnaHeaders,
  generatePairingToken,
  isOriginAllowed,
  isTokenValid,
  normalizeAllowedOrigins
} from './security.js';

export const BRIDGE_VERSION = '1.0.0';

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  token?: string;
  simulate?: boolean;
  enableHostProbe?: boolean;
  allowOrigins?: string[];
  simulatedTransport?: SimulatedTransport;
  hostUsbAdapter?: DeviceTransport;
  streamChunkBytes?: number;
  authTimeoutMs?: number;
}

export interface BridgeServerHandle {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly mode: 'simulate' | 'live';
  readonly allowedOrigins: string[];
  readonly adapters: string[];
  close(): Promise<void>;
}

interface PendingUploadBuffer {
  chunks: Map<number, Buffer>;
  totalChunks?: number;
  errorMessage?: string;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function serializeTransportError(err: unknown): {
  code: string;
  message: string;
  hint?: string;
} {
  if (err instanceof TransportError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {})
    };
  }
  return {
    code: 'PROTOCOL_ERROR',
    message: err instanceof Error ? err.message : String(err)
  };
}

export async function createBridgeServer(
  options: BridgeServerOptions = {}
): Promise<BridgeServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 8765;
  const token = options.token ?? generatePairingToken();
  const simulate = options.simulate ?? false;
  const enableHostProbe = options.enableHostProbe ?? true;
  const allowedOrigins = normalizeAllowedOrigins(options.allowOrigins);
  const streamChunkBytes = Math.min(
    MAX_BRIDGE_CHUNK_BYTES,
    Math.max(1024, options.streamChunkBytes ?? MAX_BRIDGE_CHUNK_BYTES)
  );
  const authTimeoutMs = options.authTimeoutMs ?? 10_000;

  const adapterEntries: Array<{ name: string; transport: DeviceTransport }> = [];
  if (simulate) {
    adapterEntries.push({
      name: 'simulated',
      transport: options.simulatedTransport ?? new SimulatedTransport()
    });
  }
  if (enableHostProbe) {
    adapterEntries.push({
      name: 'host-usb',
      transport: options.hostUsbAdapter ?? new HostUsbProbeAdapter()
    });
  }
  if (adapterEntries.length === 0) {
    adapterEntries.push({
      name: 'host-usb',
      transport: options.hostUsbAdapter ?? new HostUsbProbeAdapter()
    });
  }

  const adapterNames = adapterEntries.map((a) => a.name);
  const deviceOwnerMap = new Map<string, DeviceTransport>();
  let activeAdapter: DeviceTransport | null = null;
  const serverLogs: TransportLogEntry[] = [];

  const addLog = (level: TransportLogEntry['level'], stage: string, message: string): void => {
    serverLogs.push({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    });
    if (serverLogs.length > 500) {
      serverLogs.splice(0, serverLogs.length - 500);
    }
  };

  const listAllDevices = async (): Promise<DiscoveredDevice[]> => {
    const all: DiscoveredDevice[] = [];
    deviceOwnerMap.clear();
    for (const entry of adapterEntries) {
      try {
        const list = await entry.transport.listDevices();
        for (const dev of list) {
          deviceOwnerMap.set(dev.id, entry.transport);
          all.push({
            ...dev,
            transportKind: 'bridge'
          });
        }
      } catch (err) {
        addLog(
          'warn',
          'discover',
          `Adapter "${entry.name}" device discovery failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return all;
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const isPreflight = req.method === 'OPTIONS';
    const originAllowed = applyCorsAndPnaHeaders(req, res, allowedOrigins, { isPreflight });
    if (!originAllowed) {
      sendJson(res, 403, {
        error: {
          code: 'PERMISSION_DENIED',
          message: 'Origin is not allowed by Companion Bridge policy.'
        }
      });
      return;
    }

    if (isPreflight) {
      res.statusCode = 204;
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${requestedPort}`}`);

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      let availableTools: string[] = [];
      for (const entry of adapterEntries) {
        if (entry.transport instanceof HostUsbProbeAdapter) {
          availableTools = entry.transport.getAvailableTools();
          if (availableTools.length === 0) {
            availableTools = await entry.transport.probeAvailableTools().catch(() => []);
          }
        }
      }
      sendJson(res, 200, {
        status: 'ok',
        version: BRIDGE_VERSION,
        mode: simulate ? 'simulate' : 'live',
        os: process.platform,
        pairingRequired: true,
        adapters: adapterNames,
        availableTools
      });
      return;
    }

    if (reqUrl.pathname.startsWith('/api/')) {
      const rawToken = req.headers['x-bridge-token'];
      const providedToken = Array.isArray(rawToken) ? rawToken[0] : rawToken;
      if (!isTokenValid(providedToken, token)) {
        sendJson(res, 401, {
          error: {
            code: 'PERMISSION_DENIED',
            message: 'Missing or invalid X-Bridge-Token.'
          }
        });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/devices') {
        const devices = await listAllDevices();
        sendJson(res, 200, { devices });
        return;
      }

      sendJson(res, 404, {
        error: {
          code: 'PROTOCOL_ERROR',
          message: `Unknown bridge API endpoint: ${req.method} ${reqUrl.pathname}`
        }
      });
      return;
    }

    sendJson(res, 404, {
      error: {
        code: 'PROTOCOL_ERROR',
        message: `Not found: ${reqUrl.pathname}`
      }
    });
  };

  const httpServer: Server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: serializeTransportError(err)
        });
      }
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024 * 1024
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${requestedPort}`}`);
    if (reqUrl.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawOrigin = req.headers.origin;
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (!isOriginAllowed(origin, allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    let authenticated = false;
    const pendingUploads = new Map<string, PendingUploadBuffer>();

    const authTimer = setTimeout(() => {
      if (!authenticated && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'auth_error',
            message: 'Authentication timed out.'
          })
        );
        ws.close(4001, 'Auth timeout');
      }
    }, authTimeoutMs);

    const sendWsJson = (obj: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    };

    const handleRpc = async (
      id: string,
      action: string,
      payload: Record<string, unknown> | undefined
    ): Promise<void> => {
      try {
        switch (action) {
          case 'listDevices': {
            const devices = await listAllDevices();
            sendWsJson({ id, ok: true, result: devices });
            return;
          }

          case 'connectAdbWifi': {
            const address = String(payload?.['address'] ?? '').trim();
            const hostEntry = adapterEntries.find(
              (entry) => entry.transport instanceof HostUsbProbeAdapter
            );
            if (!hostEntry || !(hostEntry.transport instanceof HostUsbProbeAdapter)) {
              throw new TransportError(
                'UNSUPPORTED_PROTOCOL',
                'Host USB / ADB adapter is not enabled on this Companion Bridge.'
              );
            }
            await hostEntry.transport.connectAdbWifi(address);
            const devices = await listAllDevices();
            sendWsJson({ id, ok: true, result: devices });
            return;
          }

          case 'connect': {
            const deviceId = String(payload?.['deviceId'] ?? '');
            if (!deviceId) {
              throw new TransportError('DEVICE_NOT_FOUND', 'Missing deviceId in connect request.');
            }
            if (!deviceOwnerMap.has(deviceId)) {
              await listAllDevices();
            }
            const owner = deviceOwnerMap.get(deviceId);
            if (!owner) {
              throw new TransportError('DEVICE_NOT_FOUND', `Device "${deviceId}" not found on bridge.`);
            }
            if (activeAdapter && activeAdapter !== owner) {
              await activeAdapter.disconnect().catch(() => {});
            }
            const connected = await owner.connect(deviceId);
            activeAdapter = owner;
            addLog('info', 'connect', `Client connected to device ${deviceId}.`);
            sendWsJson({
              id,
              ok: true,
              result: { ...connected, transportKind: 'bridge', connected: true }
            });
            return;
          }

          case 'disconnect': {
            if (activeAdapter) {
              await activeAdapter.disconnect();
              activeAdapter = null;
              addLog('info', 'disconnect', 'Client disconnected device.');
            }
            sendWsJson({ id, ok: true, result: { disconnected: true } });
            return;
          }

          case 'readHardwareConstraints': {
            if (!activeAdapter) {
              throw new TransportError('NOT_CONNECTED', 'No device is connected on Companion Bridge.');
            }
            const constraints = await activeAdapter.readHardwareConstraints();
            sendWsJson({ id, ok: true, result: constraints });
            return;
          }

          case 'readArtifact': {
            if (!activeAdapter) {
              throw new TransportError('NOT_CONNECTED', 'No device is connected on Companion Bridge.');
            }
            const partitionName = String(payload?.['partitionName'] ?? '');
            const onProgress = (event: ProgressEvent): void => {
              sendWsJson({ type: 'progress', requestId: id, event });
            };
            const { meta, data } = await activeAdapter.readArtifact(partitionName, onProgress);

            if (data.byteLength > 0) {
              const totalChunks = Math.ceil(data.byteLength / streamChunkBytes);
              for (let seq = 0; seq < totalChunks; seq++) {
                const start = seq * streamChunkBytes;
                const end = Math.min(data.byteLength, start + streamChunkBytes);
                const slice = data.subarray(start, end);
                const dataBase64 = Buffer.from(
                  slice.buffer,
                  slice.byteOffset,
                  slice.byteLength
                ).toString('base64');
                sendWsJson({
                  type: 'chunk',
                  requestId: id,
                  seq,
                  totalChunks,
                  dataBase64
                });
              }
              sendWsJson({ id, ok: true, result: { meta } });
            } else {
              sendWsJson({ id, ok: true, result: { meta, dataBase64: '' } });
            }
            return;
          }

          case 'writeArtifact': {
            if (!activeAdapter) {
              throw new TransportError('NOT_CONNECTED', 'No device is connected on Companion Bridge.');
            }
            const partitionName = String(payload?.['partitionName'] ?? '');
            let data: Uint8Array;

            const staged = pendingUploads.get(id);
            if (staged?.errorMessage) {
              pendingUploads.delete(id);
              throw new TransportError('PROTOCOL_ERROR', staged.errorMessage);
            }
            if (staged && staged.chunks.size > 0) {
              pendingUploads.delete(id);
              const total = staged.totalChunks ?? staged.chunks.size;
              const ordered: Buffer[] = [];
              for (let i = 0; i < total; i++) {
                const part = staged.chunks.get(i);
                if (!part) {
                  throw new TransportError('PROTOCOL_ERROR', `Missing upload chunk ${i}/${total}.`);
                }
                ordered.push(part);
              }
              const joined = Buffer.concat(ordered);
              data = new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
            } else {
              const dataBase64 = String(payload?.['dataBase64'] ?? '');
              const buf = Buffer.from(dataBase64, 'base64');
              data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            }

            const onProgress = (event: ProgressEvent): void => {
              sendWsJson({ type: 'progress', requestId: id, event });
            };
            const result = await activeAdapter.writeArtifact(partitionName, data, onProgress);
            sendWsJson({ id, ok: true, result });
            return;
          }

          case 'verifyPartition': {
            if (!activeAdapter) {
              throw new TransportError('NOT_CONNECTED', 'No device is connected on Companion Bridge.');
            }
            const partitionName = String(payload?.['partitionName'] ?? '');
            const expectedSha256 = String(payload?.['expectedSha256'] ?? '');
            const matched = await activeAdapter.verifyPartition(partitionName, expectedSha256);
            sendWsJson({ id, ok: true, result: matched });
            return;
          }

          case 'getLog': {
            const adapterLogs = activeAdapter ? activeAdapter.getLog() : [];
            sendWsJson({ id, ok: true, result: [...serverLogs, ...adapterLogs] });
            return;
          }

          default: {
            throw new TransportError('PROTOCOL_ERROR', `Unsupported bridge action "${action}".`);
          }
        }
      } catch (err) {
        sendWsJson({
          id,
          ok: false,
          error: serializeTransportError(err)
        });
      }
    };

    ws.on('message', (rawData) => {
      let msg: Record<string, unknown>;
      try {
        const text =
          typeof rawData === 'string'
            ? rawData
            : Buffer.isBuffer(rawData)
              ? rawData.toString('utf8')
              : Array.isArray(rawData)
                ? Buffer.concat(rawData).toString('utf8')
                : Buffer.from(rawData).toString('utf8');
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        if (!authenticated) {
          clearTimeout(authTimer);
          sendWsJson({ type: 'auth_error', message: 'Invalid JSON in auth frame.' });
          ws.close(4001, 'Invalid auth frame');
        }
        return;
      }

      if (!authenticated) {
        clearTimeout(authTimer);
        if (msg['type'] !== 'auth' || typeof msg['token'] !== 'string') {
          sendWsJson({
            type: 'auth_error',
            message: 'First WebSocket frame must be { type: "auth", token }.'
          });
          ws.close(4001, 'Auth required');
          return;
        }
        if (!isTokenValid(msg['token'], token)) {
          sendWsJson({
            type: 'auth_error',
            message: 'Invalid pairing token.'
          });
          ws.close(4001, 'Invalid pairing token');
          return;
        }
        authenticated = true;
        sendWsJson({ type: 'auth_ok' });
        return;
      }

      if (msg['type'] === 'upload_chunk') {
        const reqId = String(msg['requestId'] ?? '');
        if (!reqId) {
          sendWsJson({
            id: '',
            ok: false,
            error: {
              code: 'PROTOCOL_ERROR',
              message: 'upload_chunk missing requestId.'
            }
          });
          return;
        }

        let entry = pendingUploads.get(reqId);
        if (!entry) {
          entry = { chunks: new Map() };
          pendingUploads.set(reqId, entry);
        }

        const seq = Number(msg['seq']);
        const hasTotalChunks = msg['totalChunks'] !== undefined;
        const totalChunks = Number(msg['totalChunks']);
        if (
          !Number.isInteger(seq) ||
          seq < 0 ||
          (hasTotalChunks && (!Number.isInteger(totalChunks) || totalChunks <= 0 || seq >= totalChunks))
        ) {
          const errMsg = `Invalid upload_chunk seq (${String(msg['seq'])}) or totalChunks (${String(msg['totalChunks'])}).`;
          entry.errorMessage = errMsg;
          sendWsJson({
            id: reqId,
            ok: false,
            error: { code: 'PROTOCOL_ERROR', message: errMsg }
          });
          return;
        }

        const dataBase64 = String(msg['dataBase64'] ?? '');
        const decoded = Buffer.from(dataBase64, 'base64');
        if (decoded.byteLength > MAX_BRIDGE_CHUNK_BYTES) {
          const errMsg = `Upload chunk ${seq} exceeded 1 MiB limit (${decoded.byteLength} bytes > ${MAX_BRIDGE_CHUNK_BYTES} bytes).`;
          entry.errorMessage = errMsg;
          sendWsJson({
            id: reqId,
            ok: false,
            error: { code: 'PROTOCOL_ERROR', message: errMsg }
          });
          return;
        }

        entry.chunks.set(seq, decoded);
        if (hasTotalChunks && Number.isInteger(totalChunks) && totalChunks > 0) {
          entry.totalChunks = totalChunks;
        }
        return;
      }

      const id = msg['id'];
      const action = msg['action'];
      if (typeof id === 'string' && typeof action === 'string') {
        const payload =
          msg['payload'] && typeof msg['payload'] === 'object'
            ? (msg['payload'] as Record<string, unknown>)
            : undefined;
        void handleRpc(id, action, payload);
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      pendingUploads.clear();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('error', onError);
      reject(err);
    };
    httpServer.once('error', onError);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', onError);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const boundHost = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
  const baseUrl = `http://${boundHost}:${boundPort}`;
  const wsUrl = `ws://${boundHost}:${boundPort}/ws`;

  addLog('info', 'startup', `Bridge listening on ${baseUrl} (mode=${simulate ? 'simulate' : 'live'}).`);

  return {
    host: addr.address,
    port: boundPort,
    baseUrl,
    wsUrl,
    token,
    mode: simulate ? 'simulate' : 'live',
    allowedOrigins,
    adapters: adapterNames,
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.close(1001, 'Server shutting down');
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      if (activeAdapter) {
        await activeAdapter.disconnect().catch(() => {});
        activeAdapter = null;
      }
    }
  };
}
