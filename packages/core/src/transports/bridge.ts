import type { CapturedArtifactMeta, HardwareConstraints } from '../types/index.js';
import {
  TransportError,
  TransportOperationLock,
  throwIfAborted,
  type DeviceTransport,
  type DiscoveredDevice,
  type ProgressEvent,
  type TransportErrorCode,
  type TransportLogEntry
} from './types.js';

export const MAX_BRIDGE_CHUNK_BYTES = 1048576; // 1 MiB

export interface BridgeHealthResponse {
  status: string;
  version: string;
  mode: string;
  os: string;
  pairingRequired: boolean;
  adapters: string[];
  availableTools?: string[];
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: unknown) => void): void;
  removeEventListener?(type: 'open' | 'message' | 'close' | 'error', listener: (ev: unknown) => void): void;
}

export type WebSocketConstructorLike = new (url: string) => WebSocketLike;

export interface BridgeTransportOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WebSocketConstructorLike;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export function encodeBase64(bytes: Uint8Array): string {
  if (typeof globalThis.btoa === 'function') {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      const sub = bytes.subarray(i, i + chunk);
      binary += String.fromCharCode(...sub);
    }
    return globalThis.btoa(binary);
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.length ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < bytes.length ? (bytes[i + 2] ?? 0) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(triple >> 18) & 63];
    out += alphabet[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? alphabet[triple & 63] : '=';
  }
  return out;
}

export function decodeBase64(base64: string): Uint8Array {
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i) & 0xff;
    }
    return out;
  }
  const clean = base64.replace(/[\r\n\s]/g, '');
  const lookup = new Int16Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i++) {
    lookup[alphabet.charCodeAt(i)] = i;
  }
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const outLen = Math.max(0, (clean.length * 3) / 4 - pad);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = lookup[clean.charCodeAt(i)] ?? 0;
    const c1 = lookup[clean.charCodeAt(i + 1)] ?? 0;
    const c2 = clean[i + 2] === '=' ? 0 : (lookup[clean.charCodeAt(i + 2)] ?? 0);
    const c3 = clean[i + 3] === '=' ? 0 : (lookup[clean.charCodeAt(i + 3)] ?? 0);
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

function normalizeHttpBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://127.0.0.1:8765';
  return trimmed;
}

function toWebSocketUrl(httpBaseUrl: string): string {
  const url = new URL(httpBaseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/ws`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (ev: ProgressEvent) => void;
  chunks: Map<number, Uint8Array>;
  totalChunks?: number;
  timerId: ReturnType<typeof setTimeout>;
}

export class BridgeTransport implements DeviceTransport {
  public readonly kind = 'bridge' as const;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: WebSocketConstructorLike;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly lock = new TransportOperationLock();
  private readonly logs: TransportLogEntry[] = [];

  private ws: WebSocketLike | null = null;
  private wsAuthenticated = false;
  private connectPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingRequest>();
  private connectedDevice: DiscoveredDevice | null = null;
  private nextRequestSeq = 1;

  constructor(options: BridgeTransportOptions = {}) {
    this.baseUrl = normalizeHttpBaseUrl(options.baseUrl ?? 'http://127.0.0.1:8765');
    this.token = options.token ?? '';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const wsCtor =
      options.WebSocketImpl ??
      (globalThis as unknown as { WebSocket?: WebSocketConstructorLike }).WebSocket;
    if (!wsCtor) {
      throw new TransportError(
        'UNSUPPORTED_PROTOCOL',
        'WebSocket implementation is unavailable in this environment.'
      );
    }
    this.WebSocketImpl = wsCtor;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120000;
  }

  public static async pingHealth(
    baseUrl: string,
    fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<BridgeHealthResponse> {
    const normalized = normalizeHttpBaseUrl(baseUrl);
    const externalSignal = options?.signal;
    const timeoutMs = options?.timeoutMs;

    if (externalSignal?.aborted) {
      throw new TransportError('ABORTED', 'Bridge health check was aborted.', true);
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      throw new TransportError(
        'TIMEOUT',
        `Bridge health check timed out after ${timeoutMs}ms.`,
        true,
        'Verify the WebModder Companion Bridge is running and reachable.'
      );
    }

    const useController = Boolean(externalSignal) || timeoutMs !== undefined;
    if (!useController) {
      const res = await fetchImpl(`${normalized}/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new TransportError(
          'PROTOCOL_ERROR',
          `Bridge health check failed (${res.status}): ${body || res.statusText}`,
          true,
          'Verify the WebModder Companion Bridge is running and reachable.'
        );
      }
      return (await res.json()) as BridgeHealthResponse;
    }

    const controller = new AbortController();
    let timedOut = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let onExternalAbort: (() => void) | undefined;

    const abortRacePromise = new Promise<never>((_, reject) => {
      const handleAbort = () => {
        if (timedOut) {
          reject(
            new TransportError(
              'TIMEOUT',
              `Bridge health check timed out after ${timeoutMs}ms.`,
              true,
              'Verify the WebModder Companion Bridge is running and reachable.'
            )
          );
        } else {
          reject(new TransportError('ABORTED', 'Bridge health check was aborted.', true));
        }
      };

      controller.signal.addEventListener('abort', handleAbort, { once: true });

      if (externalSignal) {
        onExternalAbort = () => {
          controller.abort(externalSignal.reason);
        };
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      if (timeoutMs !== undefined) {
        timerId = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
    });

    const fetchTask = (async (): Promise<BridgeHealthResponse> => {
      const res = await fetchImpl(`${normalized}/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new TransportError(
          'PROTOCOL_ERROR',
          `Bridge health check failed (${res.status}): ${body || res.statusText}`,
          true,
          'Verify the WebModder Companion Bridge is running and reachable.'
        );
      }
      return (await res.json()) as BridgeHealthResponse;
    })();
    // Prevent unhandled rejection if timeout/abort settles the race first
    fetchTask.catch(() => {});

    try {
      return await Promise.race([fetchTask, abortRacePromise]);
    } catch (err) {
      if (timedOut) {
        throw new TransportError(
          'TIMEOUT',
          `Bridge health check timed out after ${timeoutMs}ms.`,
          true,
          'Verify the WebModder Companion Bridge is running and reachable.'
        );
      }
      if (externalSignal?.aborted) {
        throw new TransportError('ABORTED', 'Bridge health check was aborted.', true);
      }
      throw err;
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private addLog(level: TransportLogEntry['level'], stage: string, message: string): void {
    this.logs.push({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    });
  }

  private ensureSocket(): Promise<void> {
    if (this.ws && this.wsAuthenticated && this.ws.readyState === 1) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise<void>((resolve, reject) => {
      const wsUrl = toWebSocketUrl(this.baseUrl);
      let settled = false;
      const ws = new this.WebSocketImpl(wsUrl);
      this.ws = ws;
      this.wsAuthenticated = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          ws.close();
          reject(
            new TransportError(
              'TIMEOUT',
              `Timed out connecting to Companion Bridge WebSocket at ${wsUrl}.`,
              true,
              'Ensure the Companion Bridge is running and the pairing token matches.'
            )
          );
        }
      }, this.connectTimeoutMs);

      const fail = (err: TransportError) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectPromise = null;
          reject(err);
        }
      };

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: this.token }));
      });

      ws.addEventListener('message', (rawEv) => {
        const dataStr =
          typeof rawEv === 'object' && rawEv !== null && 'data' in rawEv
            ? String((rawEv as { data: unknown }).data)
            : String(rawEv);

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          return;
        }

        if (!this.wsAuthenticated) {
          if (msg['type'] === 'auth_ok') {
            this.wsAuthenticated = true;
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              this.connectPromise = null;
              resolve();
            }
            return;
          }
          if (msg['type'] === 'auth_error') {
            fail(
              new TransportError(
                'PERMISSION_DENIED',
                String(msg['message'] ?? 'Companion Bridge rejected pairing token.'),
                true,
                'Check the pairing token printed by `web-modder-bridge`.'
              )
            );
            ws.close(4001, 'Auth failed');
            return;
          }
        }

        this.handleIncomingMessage(msg);
      });

      ws.addEventListener('error', () => {
        fail(
          new TransportError(
            'DISCONNECTED',
            `Companion Bridge WebSocket error on ${wsUrl}.`,
            true,
            'Verify the bridge URL, port, and --allow-origin flags.'
          )
        );
      });

      ws.addEventListener('close', (ev) => {
        const code =
          typeof ev === 'object' && ev !== null && 'code' in ev
            ? Number((ev as { code: unknown }).code)
            : 1000;
        const wasAuthed = this.wsAuthenticated;
        this.wsAuthenticated = false;
        this.ws = null;
        this.connectedDevice = null;

        if (!settled) {
          fail(
            new TransportError(
              code === 4001 ? 'PERMISSION_DENIED' : 'DISCONNECTED',
              code === 4001
                ? 'Companion Bridge closed connection (4001: invalid pairing token).'
                : `Companion Bridge WebSocket closed (code ${code}).`,
              true
            )
          );
        }

        if (wasAuthed) {
          for (const [reqId, pendingReq] of this.pending.entries()) {
            clearTimeout(pendingReq.timerId);
            pendingReq.reject(
              new TransportError('DISCONNECTED', 'Companion Bridge connection closed during request.')
            );
            this.pending.delete(reqId);
          }
        }
      });
    });

    return this.connectPromise;
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const type = msg['type'];
    if (type === 'progress') {
      const reqId = String(msg['requestId'] ?? '');
      const pending = this.pending.get(reqId);
      if (pending && msg['event']) {
        pending.onProgress?.(msg['event'] as ProgressEvent);
      }
      return;
    }

    if (type === 'chunk') {
      const reqId = String(msg['requestId'] ?? '');
      const pending = this.pending.get(reqId);
      if (!pending) return;

      const seq = Number(msg['seq']);
      const totalChunks = Number(msg['totalChunks']);
      const dataBase64 = String(msg['dataBase64'] ?? '');
      const decoded = decodeBase64(dataBase64);

      if (decoded.byteLength > MAX_BRIDGE_CHUNK_BYTES) {
        clearTimeout(pending.timerId);
        this.pending.delete(reqId);
        pending.reject(
          new TransportError(
            'PROTOCOL_ERROR',
            `Bridge chunk ${seq} exceeded 1 MiB limit (${decoded.byteLength} bytes).`
          )
        );
        return;
      }

      pending.chunks.set(seq, decoded);
      if (Number.isFinite(totalChunks) && totalChunks >= 0) {
        pending.totalChunks = totalChunks;
      }
      return;
    }

    const id = msg['id'];
    if (typeof id === 'string') {
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timerId);
      this.pending.delete(id);

      if (msg['ok'] === true) {
        const resultObj = msg['result'];
        if (pending.chunks.size > 0 && resultObj && typeof resultObj === 'object') {
          const total = pending.totalChunks ?? pending.chunks.size;
          const ordered: Uint8Array[] = [];
          let totalBytes = 0;
          for (let i = 0; i < total; i++) {
            const c = pending.chunks.get(i);
            if (!c) {
              pending.reject(
                new TransportError('PROTOCOL_ERROR', `Missing bridge stream chunk ${i}/${total}.`)
              );
              return;
            }
            ordered.push(c);
            totalBytes += c.byteLength;
          }
          const combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const c of ordered) {
            combined.set(c, offset);
            offset += c.byteLength;
          }
          pending.resolve({ ...(resultObj as Record<string, unknown>), _reassembledData: combined });
          return;
        }
        pending.resolve(resultObj);
      } else {
        const errObj = (msg['error'] ?? {}) as Record<string, unknown>;
        const code = (errObj['code'] as TransportErrorCode | undefined) ?? 'PROTOCOL_ERROR';
        const message = String(errObj['message'] ?? 'Companion Bridge RPC error');
        const hint = typeof errObj['hint'] === 'string' ? errObj['hint'] : undefined;
        pending.reject(new TransportError(code, message, true, hint));
      }
    }
  }

  private async rpc<T>(
    action: string,
    payload?: unknown,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<T> {
    throwIfAborted(signal);
    await this.ensureSocket();
    throwIfAborted(signal);

    const ws = this.ws;
    if (!ws || ws.readyState !== 1) {
      throw new TransportError('DISCONNECTED', 'Companion Bridge WebSocket is not open.');
    }

    const id = `req-${this.nextRequestSeq++}`;
    return new Promise<T>((resolve, reject) => {
      const timerId = setTimeout(() => {
        this.pending.delete(id);
        reject(new TransportError('TIMEOUT', `Bridge action "${action}" timed out.`));
      }, this.requestTimeoutMs);

      const onAbort = () => {
        clearTimeout(timerId);
        this.pending.delete(id);
        reject(new TransportError('ABORTED', `Bridge action "${action}" was aborted.`));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (res) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(res as T);
        },
        reject: (err) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
        onProgress,
        chunks: new Map(),
        timerId
      });

      ws.send(JSON.stringify({ id, action, payload }));
    });
  }

  public async listDevices(): Promise<DiscoveredDevice[]> {
    const devices = await this.rpc<DiscoveredDevice[]>('listDevices');
    this.addLog('info', 'discover', `Bridge reported ${devices.length} device(s).`);
    return devices;
  }

  public async connectAdbWifi(address: string): Promise<DiscoveredDevice[]> {
    const devices = await this.rpc<DiscoveredDevice[]>('connectAdbWifi', { address });
    this.addLog('info', 'discover', `Connected ADB over Wi-Fi (${address}); found ${devices.length} device(s).`);
    return devices;
  }

  public async connect(deviceId: string): Promise<DiscoveredDevice> {
    const dev = await this.rpc<DiscoveredDevice>('connect', { deviceId });
    this.connectedDevice = { ...dev, transportKind: 'bridge', connected: true };
    this.addLog('info', 'connect', `Connected via bridge to ${deviceId}.`);
    return { ...this.connectedDevice };
  }

  public async disconnect(): Promise<void> {
    if (this.ws && this.wsAuthenticated) {
      try {
        await this.rpc<void>('disconnect');
      } catch {
        // Ignore disconnect RPC failures during teardown
      }
    }
    this.connectedDevice = null;
    if (this.ws) {
      this.ws.close(1000, 'Client disconnect');
      this.ws = null;
      this.wsAuthenticated = false;
    }
    this.addLog('info', 'disconnect', 'Disconnected from Companion Bridge.');
  }

  public isConnected(): boolean {
    return this.connectedDevice !== null && this.ws !== null && this.wsAuthenticated;
  }

  public getConnectedDevice(): DiscoveredDevice | null {
    return this.connectedDevice ? { ...this.connectedDevice } : null;
  }

  public async readHardwareConstraints(): Promise<HardwareConstraints> {
    return this.lock.runExclusive('readHardwareConstraints', async () => {
      if (!this.isConnected()) {
        throw new TransportError('NOT_CONNECTED', 'Bridge is not connected to a device.');
      }
      const constraints = await this.rpc<HardwareConstraints>('readHardwareConstraints');
      this.addLog('info', 'identify', `Read hardware constraints via bridge for ${constraints.deviceId}.`);
      return constraints;
    });
  }

  public async readArtifact(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    return this.lock.runExclusive(`readArtifact:${partitionName}`, async () => {
      if (!this.isConnected()) {
        throw new TransportError('NOT_CONNECTED', 'Bridge is not connected to a device.');
      }
      const res = await this.rpc<{
        meta: CapturedArtifactMeta;
        dataBase64?: string;
        _reassembledData?: Uint8Array;
      }>('readArtifact', { partitionName }, onProgress, signal);

      const data =
        res._reassembledData ??
        (res.dataBase64 ? decodeBase64(res.dataBase64) : new Uint8Array(0));
      this.addLog('info', 'read', `Bridge read ${partitionName} (${data.byteLength} bytes).`);
      return { meta: res.meta, data };
    });
  }

  public async writeArtifact(
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }> {
    return this.lock.runExclusive(`writeArtifact:${partitionName}`, async () => {
      if (!this.isConnected()) {
        throw new TransportError('NOT_CONNECTED', 'Bridge is not connected to a device.');
      }
      const res = await this.rpc<{ bytesWritten: number; readbackSha256?: string }>(
        'writeArtifact',
        {
          partitionName,
          dataBase64: encodeBase64(data)
        },
        onProgress,
        signal
      );
      this.addLog('info', 'write', `Bridge wrote ${partitionName} (${res.bytesWritten} bytes).`);
      return res;
    });
  }

  public async verifyPartition(partitionName: string, expectedSha256: string): Promise<boolean> {
    return this.lock.runExclusive(`verifyPartition:${partitionName}`, async () => {
      if (!this.isConnected()) {
        throw new TransportError('NOT_CONNECTED', 'Bridge is not connected to a device.');
      }
      return this.rpc<boolean>('verifyPartition', { partitionName, expectedSha256 });
    });
  }

  public getLog(): TransportLogEntry[] {
    return [...this.logs];
  }
}
