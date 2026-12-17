const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type FastbootResponseType = 'OKAY' | 'FAIL' | 'INFO' | 'DATA' | 'UNKNOWN';

export interface FastbootResponse {
  type: FastbootResponseType;
  payload: string;
  dataLength?: number;
  raw: string;
}

export function encodeFastbootCommand(command: string): Uint8Array {
  return textEncoder.encode(command);
}

export function parseFastbootResponse(data: Uint8Array | string): FastbootResponse {
  const raw = typeof data === 'string' ? data : textDecoder.decode(data);
  const prefix = raw.slice(0, 4);
  const payload = raw.slice(4);

  if (prefix === 'OKAY' || prefix === 'FAIL' || prefix === 'INFO') {
    return {
      type: prefix,
      payload,
      raw
    };
  }

  if (prefix === 'DATA') {
    const parsedLen = Number.parseInt(payload.trim(), 16);
    return {
      type: 'DATA',
      payload,
      dataLength: Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : undefined,
      raw
    };
  }

  return {
    type: 'UNKNOWN',
    payload: raw,
    raw
  };
}

export function parseFastbootVars(infoLines: string[]): Record<string, string> {
  const vars: Record<string, string> = {};
  const varPattern = /^((?:partition-(?:size|type):)?[^:]+):(.*)$/;
  for (const rawLine of infoLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = varPattern.exec(line);
    if (!match) continue;
    const key = (match[1] ?? '').trim();
    const val = (match[2] ?? '').trim();
    if (key) {
      vars[key] = val;
    }
  }
  return vars;
}
