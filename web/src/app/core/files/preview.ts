/**
 * Decides whether decrypted bytes may be previewed, from their magic bytes only. The name and
 * type in the file meta come from whoever uploaded the file and are never trusted for this.
 * HTML, SVG and anything else stay download only, because a `blob:` document runs with the
 * app's origin.
 */
export type PreviewKind =
  | {
      readonly kind: 'image';
      readonly mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    }
  | { readonly kind: 'pdf' }
  | { readonly kind: 'none' };

export function sniffPreview(head: Uint8Array): PreviewKind {
  const starts = (...sig: number[]): boolean => sig.every((b, i) => head[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return { kind: 'image', mime: 'image/png' };
  if (starts(0xff, 0xd8, 0xff)) return { kind: 'image', mime: 'image/jpeg' };
  if (starts(0x47, 0x49, 0x46, 0x38) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61)
    return { kind: 'image', mime: 'image/gif' };
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  )
    return { kind: 'image', mime: 'image/webp' };
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return { kind: 'pdf' };
  return { kind: 'none' };
}

/** Saves a Blob under a name through a temporary link. The object URL is revoked right away. */
export function saveBlob(blob: Blob, name: string): void {
  // Always opaque bytes, so the browser saves instead of rendering.
  const opaque =
    blob.type === 'application/octet-stream'
      ? blob
      : new Blob([blob], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(opaque);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  try {
    a.click();
  } finally {
    a.remove();
    // Revoking in the same task can cancel the save in some browsers, the next task is enough.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
