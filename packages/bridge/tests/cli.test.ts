import { describe, expect, it } from 'vitest';
import {
  buildBridgeAutoPairUrl,
  generatePairingToken,
  getBridgeHelpText,
  parseBridgeCliArgs
} from '../src/index.js';

describe('Companion Bridge CLI argument parser & token generation', () => {
  it('uses default host/port and respects env overrides', () => {
    const defaults = parseBridgeCliArgs([], {});
    expect(defaults.host).toBe('127.0.0.1');
    expect(defaults.port).toBe(8765);
    expect(defaults.simulate).toBe(false);
    expect(defaults.token).toBeUndefined();
    expect(defaults.allowOrigins).toEqual([]);

    const fromEnv = parseBridgeCliArgs([], {
      WEB_MODDER_BRIDGE_HOST: '0.0.0.0',
      WEB_MODDER_BRIDGE_PORT: '9001'
    });
    expect(fromEnv.host).toBe('0.0.0.0');
    expect(fromEnv.port).toBe(9001);
  });

  it('parses flags including repeatable and comma-separated --allow-origin', () => {
    const parsed = parseBridgeCliArgs([
      '--port',
      '9123',
      '--host=127.0.0.1',
      '--simulate',
      '--token',
      'custom-secret-token',
      '--allow-origin',
      'https://one.netlify.app,https://two.vercel.app',
      '--allow-origin=https://three.github.io'
    ]);

    expect(parsed.port).toBe(9123);
    expect(parsed.host).toBe('127.0.0.1');
    expect(parsed.simulate).toBe(true);
    expect(parsed.token).toBe('custom-secret-token');
    expect(parsed.allowOrigins).toEqual([
      'https://one.netlify.app',
      'https://two.vercel.app',
      'https://three.github.io'
    ]);
  });

  it('handles --help / -h and rejects invalid options', () => {
    expect(parseBridgeCliArgs(['--help']).help).toBe(true);
    expect(parseBridgeCliArgs(['-h']).help).toBe(true);
    expect(getBridgeHelpText()).toContain('--allow-origin');
    expect(() => parseBridgeCliArgs(['--port', 'not-a-port'])).toThrow();
    expect(() => parseBridgeCliArgs(['--unknown-flag'])).toThrow();
  });

  it('generates a 24-byte (48-hex-char) CSPRNG pairing token', () => {
    const t1 = generatePairingToken();
    const t2 = generatePairingToken();
    expect(t1).toMatch(/^[0-9a-f]{48}$/);
    expect(t2).toMatch(/^[0-9a-f]{48}$/);
    expect(t1).not.toBe(t2);
  });

  it('parses --open-web / --open and builds fragment-based auto-pair URL', () => {
    const parsed = parseBridgeCliArgs([
      '--open-web',
      'https://my-user.github.io/web-modder/',
      '--open'
    ]);
    expect(parsed.openWeb).toBe('https://my-user.github.io/web-modder/');
    expect(parsed.open).toBe(true);
    expect(parsed.allowOrigins).toContain('https://my-user.github.io');

    const pairUrl = buildBridgeAutoPairUrl(
      'https://my-user.github.io/web-modder/',
      'http://127.0.0.1:8765',
      'secret-token-xyz'
    );
    const parsedPair = new URL(pairUrl);
    expect(parsedPair.searchParams.get('bridgeUrl')).toBe('http://127.0.0.1:8765');
    expect(parsedPair.searchParams.get('autoProbeBridge')).toBe('1');
    expect(parsedPair.hash).toBe('#bridgeToken=secret-token-xyz');

    expect(() => parseBridgeCliArgs(['--open-web', 'javascript:alert(1)'])).toThrow();
  });
});
