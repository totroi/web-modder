export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${idx === 0 ? val : val.toFixed(val >= 100 ? 0 : 1)} ${units[idx] ?? 'B'}`;
}

export function formatHexId(value: number): string {
  return `0x${value.toString(16).padStart(4, '0')}`;
}

export function formatVidPid(vendorId: number, productId: number): string {
  return `${formatHexId(vendorId)}:${formatHexId(productId)}`;
}

export function triggerDelayedBlobDownload(
  blob: Blob,
  fileName: string,
  revokeDelayMs = 10_000
): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, revokeDelayMs);
}

export function formatErrorWithHint(err: unknown): string {
  if (err instanceof Error) {
    const hint = (err as { hint?: unknown }).hint;
    if (typeof hint === 'string' && hint.trim() !== '') {
      return `${err.message} (Hint: ${hint.trim()})`;
    }
    return err.message;
  }
  return String(err);
}
