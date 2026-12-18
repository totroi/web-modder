export const FEL_CMD = {
  VERIFY_DEVICE: 0x0001,
  SWITCH_ROLE: 0x0002,
  IS_READY: 0x0003,
  GET_CMD_SET_VER: 0x0004,
  DISCONNECT: 0x0010,
  WRITE: 0x0101,
  EXEC: 0x0102,
  READ: 0x0103
} as const;

export type FelCommandCode = (typeof FEL_CMD)[keyof typeof FEL_CMD];

export interface FelRequestInput {
  cmd: number;
  address?: number;
  length?: number;
  tag?: number;
  flags?: number;
}

export interface FelResponse {
  magic: string;
  tag: number;
  residue: number;
  status: number;
  ok: boolean;
}

export interface FelDeviceVersionInfo {
  signature: string;
  socId: number;
  firmwareVersion: number;
  protocol: number;
  scratchpad: number;
}

export const AW_USB_READ = 0x0011;
export const AW_USB_WRITE = 0x0012;

const AWUC_BYTES = [0x41, 0x57, 0x55, 0x43] as const; // 'AWUC'

/**
 * Encodes the real 32-byte packed `struct usb_request_t` header used by Allwinner BROM FEL (`xboot/xfel`).
 */
export function encodeFelUsbRequest(direction: 'read' | 'write', length: number): Uint8Array {
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);

  buf[0] = AWUC_BYTES[0];
  buf[1] = AWUC_BYTES[1];
  buf[2] = AWUC_BYTES[2];
  buf[3] = AWUC_BYTES[3];

  const len = length >>> 0;
  view.setUint32(4, 0, true);
  view.setUint32(8, len, true);
  view.setUint32(12, 0x0c000000, true);
  view.setUint16(16, direction === 'read' ? AW_USB_READ : AW_USB_WRITE, true);
  view.setUint32(18, len, true);

  return buf;
}

/**
 * Encodes an Allwinner FEL 32-byte AWUC USB request header.
 */
export function encodeFelRequest(input: FelRequestInput): Uint8Array {
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);

  buf[0] = AWUC_BYTES[0];
  buf[1] = AWUC_BYTES[1];
  buf[2] = AWUC_BYTES[2];
  buf[3] = AWUC_BYTES[3];

  const tag = (input.tag ?? 0) >>> 0;
  const address = (input.address ?? 0) >>> 0;
  const length = (input.length ?? 0) >>> 0;
  const flags = (input.flags ?? 0x0c00) >>> 0;

  view.setUint32(4, tag, true);
  view.setUint32(8, length, true);
  view.setUint32(12, flags, true);
  view.setUint32(16, input.cmd >>> 0, true);
  view.setUint32(20, address, true);
  view.setUint32(24, length, true);
  view.setUint32(28, flags, true);

  return buf;
}

/**
 * Encodes a 16-byte inner FEL command payload (`aw_fel_request`).
 */
export function encodeFelCommandPacket(cmd: number, address = 0, length = 0, flags = 0): Uint8Array {
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setUint32(0, cmd >>> 0, true);
  view.setUint32(4, address >>> 0, true);
  view.setUint32(8, length >>> 0, true);
  view.setUint32(12, flags >>> 0, true);
  return buf;
}

/**
 * Decodes a 13-byte Allwinner `AWUS` status block.
 */
export function decodeFelResponse(data: Uint8Array): FelResponse {
  if (data.byteLength < 13) {
    throw new Error(`FEL AWUS status block too short (${data.byteLength} bytes, expected >= 13)`);
  }
  const magic = String.fromCharCode(data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, data[3] ?? 0);
  if (magic !== 'AWUS') {
    throw new Error(`Invalid FEL status magic "${magic}", expected "AWUS"`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = view.getUint32(4, true);
  const residue = view.getUint32(8, true);
  const status = view.getUint8(12);
  return {
    magic,
    tag,
    residue,
    status,
    ok: status === 0
  };
}

/**
 * Parses the 32-byte `aw_fel_version` payload returned by `FEL_VERIFY_DEVICE`.
 */
export function parseFelVersion(data: Uint8Array): FelDeviceVersionInfo {
  if (data.byteLength < 24) {
    throw new Error(`FEL version payload too short (${data.byteLength} bytes)`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const signature = String.fromCharCode(
    data[0] ?? 0,
    data[1] ?? 0,
    data[2] ?? 0,
    data[3] ?? 0,
    data[4] ?? 0,
    data[5] ?? 0,
    data[6] ?? 0,
    data[7] ?? 0
  ).replace(/\0+$/, '');
  const socId = view.getUint32(8, true);
  const firmwareVersion = view.getUint32(12, true);
  const protocol = view.getUint16(16, true);
  const scratchpad = view.getUint32(20, true);
  return {
    signature,
    socId,
    firmwareVersion,
    protocol,
    scratchpad
  };
}
