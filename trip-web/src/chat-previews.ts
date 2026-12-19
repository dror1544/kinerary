// The pictures this browser sent: once a message with photos is posted, the member's own copy of each picture (the object URL the
// pending message showed) is kept under the file's id, so the real message shows the same picture at once instead of fetching it again.
// It is the member's own device and own file; nothing is sent anywhere. The newest few are kept: the oldest is revoked.
const KEEP = 40;
const kept = new Map<string, string>();

export function rememberPreview(id: string, url: string | null) {
  if (!url) return;
  const old = kept.get(id);
  if (old && old !== url && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(old);
  kept.delete(id);
  kept.set(id, url);
  while (kept.size > KEEP) {
    const [oldest, oldUrl] = kept.entries().next().value as [string, string];
    kept.delete(oldest);
    if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(oldUrl);
  }
}

export function previewFor(id: string): string | null {
  return kept.get(id) ?? null;
}
