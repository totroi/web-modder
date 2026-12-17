import {
  TransportError,
  type BrowserCapabilities,
  type CapturedBundle,
  type DiscoveredDevice,
  type HardwareConstraints,
  type TransportLogEntry
} from '@web-modder/core';

export interface DiagnosticErrorEvent {
  timestamp: string;
  stage: string;
  scenarioId?: string;
  errorCode?: string;
  errorName?: string;
  rawMessage: string;
  hint?: string;
  transportKind?: string;
  deviceId?: string;
  stack?: string;
}

export interface DiagnosticAppContext {
  origin: string;
  viewMode: string;
  guidedStep: string;
  connectionMode: string;
  bridgeUrl: string;
  bridgeStatus: string;
  bridgeVersion?: string;
  bridgeAvailableTools: string[];
}

export interface DiagnosticReportPayload {
  schemaVersion: '1.0.0';
  reportType: 'webmodder-diagnostic-report';
  generatedAt: string;
  userNote?: string;
  appContext: DiagnosticAppContext;
  environment: BrowserCapabilities;
  discoveredDevices: Array<{
    id: string;
    transportKind: string;
    vendorIdHex: string;
    productIdHex: string;
    usb: DiscoveredDevice['usb'];
    chipset: DiscoveredDevice['chipset'];
    firmwareVersion?: string;
    osVersion?: string;
    connected: boolean;
  }>;
  connectedDevice: DiscoveredDevice | null;
  hardwareConstraints: HardwareConstraints | null;
  capturedManifestSummary: {
    captureId: string;
    deviceId: string;
    artifactCount: number;
    totalBytes: number;
    artifacts: Array<{
      partitionName: string;
      fileName: string;
      sizeBytes: number;
      sha256: string;
    }>;
  } | null;
  errorEvents: DiagnosticErrorEvent[];
  logs: TransportLogEntry[];
}

export function sanitizeDiagnosticText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/bridgeToken=[^&#\s]+/gi, 'bridgeToken=[REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED_OAUTH_TOKEN]')
    .replace(/(access_token["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1[REDACTED]')
    .replace(/(token["']?\s*[:=]\s*["']?)[0-9a-f]{32,}/gi, '$1[REDACTED]');
}

export function createDiagnosticErrorEvent(
  err: unknown,
  ctx: {
    stage: string;
    scenarioId?: string;
    transportKind?: string;
    deviceId?: string;
  }
): DiagnosticErrorEvent {
  let errorCode: string | undefined;
  let errorName = 'Error';
  let rawMessage = 'Unknown error';
  let hint: string | undefined;
  let stack: string | undefined;

  if (err instanceof TransportError) {
    errorCode = err.code;
    errorName = err.name;
    rawMessage = err.message;
    hint = err.hint;
    stack = err.stack;
  } else if (err instanceof Error) {
    errorName = err.name || 'Error';
    rawMessage = err.message;
    stack = err.stack;
    const rec = err as unknown as Record<string, unknown>;
    if (typeof rec['code'] === 'string') {
      errorCode = rec['code'];
    }
  } else if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    errorName = typeof rec['name'] === 'string' ? rec['name'] : 'ObjectError';
    errorCode = typeof rec['code'] === 'string' ? rec['code'] : undefined;
    rawMessage = typeof rec['message'] === 'string' ? rec['message'] : JSON.stringify(err);
  } else {
    rawMessage = String(err ?? 'Unknown error');
  }

  return {
    timestamp: new Date().toISOString(),
    stage: ctx.stage,
    ...(ctx.scenarioId ? { scenarioId: ctx.scenarioId } : {}),
    ...(errorCode ? { errorCode } : {}),
    errorName,
    rawMessage: sanitizeDiagnosticText(rawMessage),
    ...(hint ? { hint: sanitizeDiagnosticText(hint) } : {}),
    ...(ctx.transportKind ? { transportKind: ctx.transportKind } : {}),
    ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}),
    ...(stack ? { stack: sanitizeDiagnosticText(stack) } : {})
  };
}

function formatHex16(num: number): string {
  return `0x${(num & 0xffff).toString(16).padStart(4, '0')}`;
}

export function buildDiagnosticReport(input: {
  appContext: DiagnosticAppContext;
  environment: BrowserCapabilities;
  discoveredDevices: DiscoveredDevice[];
  connectedDevice: DiscoveredDevice | null;
  constraints: HardwareConstraints | null;
  capturedBundle: CapturedBundle | null;
  errorEvents: DiagnosticErrorEvent[];
  logs: TransportLogEntry[];
  userNote?: string;
}): DiagnosticReportPayload {
  const sanitizedLogs = input.logs.map((entry) => ({
    ...entry,
    message: sanitizeDiagnosticText(entry.message)
  }));

  const cleanedNote = input.userNote?.trim();

  return {
    schemaVersion: '1.0.0',
    reportType: 'webmodder-diagnostic-report',
    generatedAt: new Date().toISOString(),
    ...(cleanedNote ? { userNote: sanitizeDiagnosticText(cleanedNote) } : {}),
    appContext: {
      ...input.appContext,
      bridgeUrl: sanitizeDiagnosticText(input.appContext.bridgeUrl)
    },
    environment: input.environment,
    discoveredDevices: input.discoveredDevices.map((dev) => ({
      id: dev.id,
      transportKind: dev.transportKind,
      vendorIdHex: formatHex16(dev.usb.vendorId),
      productIdHex: formatHex16(dev.usb.productId),
      usb: dev.usb,
      chipset: dev.chipset,
      ...(dev.firmwareVersion ? { firmwareVersion: dev.firmwareVersion } : {}),
      ...(dev.osVersion ? { osVersion: dev.osVersion } : {}),
      connected: dev.connected
    })),
    connectedDevice: input.connectedDevice,
    hardwareConstraints: input.constraints,
    capturedManifestSummary: input.capturedBundle
      ? {
          captureId: input.capturedBundle.manifest.captureId,
          deviceId: input.capturedBundle.manifest.deviceId,
          artifactCount: input.capturedBundle.manifest.artifacts.length,
          totalBytes: input.capturedBundle.manifest.totalBytes,
          artifacts: input.capturedBundle.manifest.artifacts.map((a) => ({
            partitionName: a.partitionName,
            fileName: a.fileName,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256
          }))
        }
      : null,
    errorEvents: input.errorEvents,
    logs: sanitizedLogs
  };
}

export function buildDiagnosticFileName(deviceId?: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const slug = (deviceId || 'session').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40);
  return `webmodder-debug-${slug}-${stamp}.json`;
}
