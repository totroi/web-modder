export const DFU_REQUEST = {
  DETACH: 0x00,
  DNLOAD: 0x01,
  UPLOAD: 0x02,
  GETSTATUS: 0x03,
  CLRSTATUS: 0x04,
  GETSTATE: 0x05,
  ABORT: 0x06
} as const;

export const DFU_STATE = {
  APP_IDLE: 0,
  APP_DETACH: 1,
  DFU_IDLE: 2,
  DFU_DNLOAD_SYNC: 3,
  DFU_DNBUSY: 4,
  DFU_DNLOAD_IDLE: 5,
  DFU_MANIFEST_SYNC: 6,
  DFU_MANIFEST: 7,
  DFU_MANIFEST_WAIT_RESET: 8,
  DFU_UPLOAD_IDLE: 9,
  DFU_ERROR: 10
} as const;

export interface DfuStatus {
  status: number;
  pollTimeoutMs: number;
  state: number;
  iString: number;
  ok: boolean;
}

export interface DfuSuffix {
  bcdDevice: number;
  idProduct: number;
  idVendor: number;
  bcdDfu: number;
  ucDfuSignature: string;
  bLength: number;
  dwCRC: number;
  crcValid: boolean;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeDfuCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const idx = (crc ^ (bytes[i] ?? 0)) & 0xff;
    crc = (CRC32_TABLE[idx] ?? 0) ^ (crc >>> 8);
  }
  return crc >>> 0;
}

export function parseDfuStatus(data: Uint8Array): DfuStatus {
  if (data.byteLength < 6) {
    throw new Error(`DFU status response too short (${data.byteLength} bytes, expected 6)`);
  }
  const status = data[0] ?? 0xff;
  const pollTimeoutMs = (data[1] ?? 0) | ((data[2] ?? 0) << 8) | ((data[3] ?? 0) << 16);
  const state = data[4] ?? 0xff;
  const iString = data[5] ?? 0;
  return {
    status,
    pollTimeoutMs,
    state,
    iString,
    ok: status === 0
  };
}

export function parseDfuSuffix(data: Uint8Array): DfuSuffix | null {
  if (data.byteLength < 16) return null;
  const offset = data.byteLength - 16;
  const view = new DataView(data.buffer, data.byteOffset + offset, 16);
  const sig = String.fromCharCode(
    data[offset + 8] ?? 0,
    data[offset + 9] ?? 0,
    data[offset + 10] ?? 0
  );
  const bLength = data[offset + 11] ?? 0;
  if (sig !== 'UFD' || bLength !== 16) {
    return null;
  }

  const dwCRC = view.getUint32(12, true);
  const computed = computeDfuCrc32(data.subarray(0, data.byteLength - 4));

  return {
    bcdDevice: view.getUint16(0, true),
    idProduct: view.getUint16(2, true),
    idVendor: view.getUint16(4, true),
    bcdDfu: view.getUint16(6, true),
    ucDfuSignature: sig,
    bLength,
    dwCRC,
    crcValid: dwCRC === computed
  };
}

export function appendDfuSuffix(
  payload: Uint8Array,
  ids: { vendorId: number; productId: number; bcdDevice?: number; bcdDfu?: number }
): Uint8Array {
  const out = new Uint8Array(payload.byteLength + 16);
  out.set(payload, 0);

  const offset = payload.byteLength;
  const view = new DataView(out.buffer, offset, 16);
  view.setUint16(0, ids.bcdDevice ?? 0xffff, true);
  view.setUint16(2, ids.productId & 0xffff, true);
  view.setUint16(4, ids.vendorId & 0xffff, true);
  view.setUint16(6, ids.bcdDfu ?? 0x0100, true);
  out[offset + 8] = 0x55; // 'U'
  out[offset + 9] = 0x46; // 'F'
  out[offset + 10] = 0x44; // 'D'
  out[offset + 11] = 16;

  const crc = computeDfuCrc32(out.subarray(0, out.byteLength - 4));
  view.setUint32(12, crc, true);
  return out;
}
