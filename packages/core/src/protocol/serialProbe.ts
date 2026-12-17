export interface ParsedCpuInfo {
  processor: string;
  modelName: string;
  hardware: string;
  architecture: string;
  cores: number;
  features: string[];
}

export interface ParsedMtdPartition {
  dev: string;
  sizeBytes: number;
  eraseSizeBytes: number;
  name: string;
}

export interface ParsedMemInfo {
  totalBytes: number;
  freeBytes: number;
  availableBytes: number;
}

export interface ParsedUname {
  sysname: string;
  release: string;
  machine: string;
}

export function parseCpuInfo(text: string): ParsedCpuInfo {
  let processor = '';
  let modelName = '';
  let hardware = '';
  let architecture = 'unknown';
  let cores = 0;
  let features: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx < 0) continue;
    const key = rawLine.slice(0, colonIdx).trim().toLowerCase();
    const val = rawLine.slice(colonIdx + 1).trim();

    if (key === 'processor') {
      cores += 1;
      if (!processor) processor = val;
    } else if (key === 'model name' && !modelName) {
      modelName = val;
    } else if (key === 'hardware' && !hardware) {
      hardware = val;
    } else if (key === 'cpu architecture' && architecture === 'unknown') {
      if (val === '7' || val.startsWith('7')) architecture = 'armv7l';
      else if (val === '8' || val.startsWith('8')) architecture = 'aarch64';
      else architecture = val;
    } else if (key === 'isa' && architecture === 'unknown') {
      architecture = val.includes('64') ? 'riscv64' : 'riscv32';
    } else if ((key === 'features' || key === 'flags') && features.length === 0) {
      features = val.split(/\s+/).filter(Boolean);
    }
  }

  return {
    processor: modelName || processor || 'unknown',
    modelName,
    hardware: hardware || 'unknown',
    architecture,
    cores: Math.max(cores, 1),
    features
  };
}

export function parseProcMtd(text: string): ParsedMtdPartition[] {
  const partitions: ParsedMtdPartition[] = [];
  const lineRe = /^(mtd\d+):\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+"([^"]+)"/;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('dev:')) continue;
    const match = lineRe.exec(trimmed);
    if (!match) continue;
    const dev = match[1] ?? '';
    const sizeBytes = Number.parseInt(match[2] ?? '0', 16);
    const eraseSizeBytes = Number.parseInt(match[3] ?? '0', 16);
    const name = match[4] ?? '';
    if (dev && name && Number.isFinite(sizeBytes) && Number.isFinite(eraseSizeBytes)) {
      partitions.push({
        dev,
        sizeBytes,
        eraseSizeBytes,
        name
      });
    }
  }

  return partitions;
}

export function parseMemInfo(text: string): ParsedMemInfo {
  let totalBytes = 0;
  let freeBytes = 0;
  let availableBytes = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+):\s+(\d+)\s*(kB|mB|B)?/i.exec(rawLine.trim());
    if (!match) continue;
    const key = match[1] ?? '';
    const num = Number.parseInt(match[2] ?? '0', 10);
    const unit = (match[3] ?? 'kB').toLowerCase();
    const multiplier = unit === 'mb' ? 1024 * 1024 : unit === 'kb' ? 1024 : 1;
    const bytes = num * multiplier;

    if (key === 'MemTotal') totalBytes = bytes;
    else if (key === 'MemFree') freeBytes = bytes;
    else if (key === 'MemAvailable') availableBytes = bytes;
  }

  return {
    totalBytes,
    freeBytes,
    availableBytes: availableBytes || freeBytes
  };
}

export function parseUname(text: string): ParsedUname {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const sysname = tokens[0] ?? 'Linux';
  const release = tokens[2] ?? '';
  // Typically machine architecture is near the end (e.g. armv7l, aarch64, riscv64)
  const archToken =
    tokens.find((t) => /^(armv\w+|aarch64|arm64|riscv\d+|mips\w*|x86_64|i\d86)$/i.test(t)) ??
    tokens[tokens.length - 1] ??
    'unknown';
  return {
    sysname,
    release,
    machine: archToken
  };
}
