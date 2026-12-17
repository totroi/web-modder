#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createBridgeServer } from './bridgeServer.js';
import { generatePairingToken } from './security.js';

export interface ParsedBridgeCliArgs {
  help: boolean;
  host: string;
  port: number;
  simulate: boolean;
  token?: string;
  allowOrigins: string[];
  openWeb?: string;
  open: boolean;
}

export function getBridgeHelpText(): string {
  return [
    'WebModder Companion Bridge (web-modder-bridge)',
    '',
    'Usage:',
    '  web-modder-bridge [options]',
    '  node packages/bridge/dist/cli.js [options]',
    '',
    'Options:',
    '  --port <number>          Port to listen on (default: 8765, env: WEB_MODDER_BRIDGE_PORT)',
    '  --host <string>          Host interface to bind (default: 127.0.0.1, env: WEB_MODDER_BRIDGE_HOST)',
    '  --simulate               Enable built-in SimulatedTransport devices alongside host USB probe',
    '  --token <string>         Pairing token (default: random 24-byte CSPRNG hex token)',
    '  --allow-origin <origin>  Allowed browser Origin (repeatable or comma-separated)',
    '                           Default allows: http://localhost:*, http://127.0.0.1:*, https://localhost:*',
    '  --open-web <url>         WebModder URL to generate an auto-paired link for (auto-allows its origin)',
    '  --open                   Open the auto-paired WebModder URL in your default browser',
    '  -h, --help               Show this help message and exit cleanly',
    ''
  ].join('\n');
}

export function parseBridgeCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): ParsedBridgeCliArgs {
  const envPort = env['WEB_MODDER_BRIDGE_PORT'];
  let port = envPort ? Number.parseInt(envPort, 10) : 8765;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid WEB_MODDER_BRIDGE_PORT value: "${envPort}"`);
  }

  let host = env['WEB_MODDER_BRIDGE_HOST']?.trim() || '127.0.0.1';
  let simulate = false;
  let token: string | undefined;
  let help = false;
  let openWeb: string | undefined;
  let open = false;
  const allowOrigins: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';

    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }

    if (arg === '--simulate') {
      simulate = true;
      continue;
    }

    if (arg === '--open') {
      open = true;
      continue;
    }

    const readValue = (flagName: string): string => {
      const eqIdx = arg.indexOf('=');
      if (eqIdx >= 0) {
        return arg.slice(eqIdx + 1);
      }
      const next = argv[++i];
      if (next === undefined) {
        throw new Error(`Missing value for ${flagName}`);
      }
      return next;
    };

    if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = readValue('--port');
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${raw}"`);
      }
      port = parsed;
      continue;
    }

    if (arg === '--host' || arg.startsWith('--host=')) {
      const raw = readValue('--host').trim();
      if (!raw) {
        throw new Error('Invalid --host value: cannot be empty');
      }
      host = raw;
      continue;
    }

    if (arg === '--token' || arg.startsWith('--token=')) {
      const raw = readValue('--token');
      if (!raw) {
        throw new Error('Invalid --token value: cannot be empty');
      }
      token = raw;
      continue;
    }

    if (arg === '--allow-origin' || arg.startsWith('--allow-origin=')) {
      const raw = readValue('--allow-origin');
      for (const piece of raw.split(',')) {
        const trimmed = piece.trim();
        if (trimmed) {
          allowOrigins.push(trimmed);
        }
      }
      continue;
    }

    if (arg === '--open-web' || arg.startsWith('--open-web=')) {
      const raw = readValue('--open-web').trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(raw);
      } catch {
        throw new Error(`Invalid --open-web URL: "${raw}"`);
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`--open-web URL must use http: or https:, got "${parsedUrl.protocol}"`);
      }
      openWeb = parsedUrl.toString();
      if (!allowOrigins.includes(parsedUrl.origin)) {
        allowOrigins.push(parsedUrl.origin);
      }
      continue;
    }

    throw new Error(`Unknown CLI argument: "${arg}". Use --help for usage.`);
  }

  return {
    help,
    host,
    port,
    simulate,
    token,
    allowOrigins,
    ...(openWeb ? { openWeb } : {}),
    open
  };
}

export function buildBridgeAutoPairUrl(webUrl: string, bridgeBaseUrl: string, token: string): string {
  const url = new URL(webUrl);
  url.searchParams.set('bridgeUrl', bridgeBaseUrl);
  url.searchParams.set('autoProbeBridge', '1');
  url.hash = `bridgeToken=${encodeURIComponent(token)}`;
  return url.toString();
}

function openUrlInDefaultBrowser(targetUrl: string): void {
  const url = new URL(targetUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', targetUrl], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [targetUrl], () => {});
  } else {
    execFile('xdg-open', [targetUrl], () => {});
  }
}

export async function runBridgeCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseBridgeCliArgs(argv);

  if (parsed.help) {
    process.stdout.write(`${getBridgeHelpText()}\n`);
    return;
  }

  const token = parsed.token ?? generatePairingToken();
  const server = await createBridgeServer({
    host: parsed.host,
    port: parsed.port,
    simulate: parsed.simulate,
    token,
    allowOrigins: parsed.allowOrigins
  });

  const autoPairUrl = parsed.openWeb
    ? buildBridgeAutoPairUrl(parsed.openWeb, server.baseUrl, server.token)
    : null;

  process.stdout.write(
    [
      'WebModder Companion Bridge started',
      `  HTTP URL:        ${server.baseUrl}`,
      `  WebSocket URL:   ${server.wsUrl}`,
      `  Mode:            ${server.mode}`,
      `  Adapters:        ${server.adapters.join(', ')}`,
      `  Pairing Token:   ${server.token}`,
      `  Allowed Origins: ${server.allowedOrigins.join(', ')}`,
      ...(autoPairUrl ? [`  Auto-Pair URL:   ${autoPairUrl}`] : []),
      ''
    ].join('\n')
  );

  if (parsed.open && autoPairUrl) {
    openUrlInDefaultBrowser(autoPairUrl);
  }

  const shutdown = (): void => {
    void server.close().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = pathToFileURL(realpathSync(entry)).href;
    return import.meta.url === resolvedEntry;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runBridgeCli().catch((err) => {
    process.stderr.write(`Bridge error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
