import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:*',
  'http://127.0.0.1:*',
  'https://localhost:*'
] as const;

export function generatePairingToken(): string {
  return randomBytes(24).toString('hex');
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function isTokenValid(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) {
    return false;
  }
  const a = sha256Digest(provided);
  const b = sha256Digest(expected);
  return timingSafeEqual(a, b);
}

export function normalizeAllowedOrigins(customOrigins?: string[]): string[] {
  const combined = [...DEFAULT_ALLOWED_ORIGINS, ...(customOrigins ?? [])];
  const deduped = new Set<string>();
  for (const raw of combined) {
    const trimmed = raw.trim();
    if (trimmed) {
      deduped.add(trimmed);
    }
  }
  return Array.from(deduped);
}

export function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins: readonly string[]
): boolean {
  // Non-browser CLI/Node/test requests may omit Origin.
  if (originHeader === undefined || originHeader === '') {
    return true;
  }
  if (originHeader === 'null') {
    return allowedOrigins.includes('null');
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  const normalizedOrigin = parsedOrigin.origin.toLowerCase();

  for (const pattern of allowedOrigins) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    if (trimmed === '*') {
      return true;
    }

    if (trimmed.endsWith(':*')) {
      const baseStr = trimmed.slice(0, -2);
      try {
        const baseUrl = new URL(baseStr);
        if (
          parsedOrigin.protocol === baseUrl.protocol &&
          parsedOrigin.hostname.toLowerCase() === baseUrl.hostname.toLowerCase()
        ) {
          return true;
        }
      } catch {
        continue;
      }
      continue;
    }

    try {
      const patternUrl = new URL(trimmed);
      if (normalizedOrigin === patternUrl.origin.toLowerCase()) {
        return true;
      }
    } catch {
      if (normalizedOrigin === trimmed.toLowerCase()) {
        return true;
      }
    }
  }

  return false;
}

export function applyCorsAndPnaHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: readonly string[],
  options?: { isPreflight?: boolean }
): boolean {
  const rawOrigin = req.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;

  res.setHeader('Vary', 'Origin');

  if (origin !== undefined) {
    if (!isOriginAllowed(origin, allowedOrigins)) {
      return false;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);

    const reqPnaRaw = req.headers['access-control-request-private-network'];
    const reqPnaVal = Array.isArray(reqPnaRaw) ? (reqPnaRaw[0] ?? '') : (reqPnaRaw ?? '');
    const reqPna = reqPnaVal.toLowerCase() === 'true';

    if (options?.isPreflight) {
      if (reqPna) {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
    } else {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  }

  if (options?.isPreflight) {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token');
    res.setHeader('Access-Control-Max-Age', '600');
  }

  return true;
}
