export function safeExternalUrl(value?: string | null) {
  if (!value) return "";
  try {
    const url = new URL(value);
    // A link with a username or password part is refused: "https://www.google.com@evil.example/" reads as Google and goes
    // elsewhere (boundary review of S8, L2).
    if (url.username || url.password) return "";
    return ["https:", "http:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

/**
 * A Telegram group link, or "". Only `https://t.me/<+invite | name>` passes: no other host (not `t.me.evil.example`, not
 * `telegram.me`), no `http:`, no credentials, port, query or fragment. The result is rebuilt from the path, never echoed.
 * The server checks the stored value too; this is the second lock, because the link is opened from a signed-in page.
 */
export function safeTelegramGroupUrl(value?: string | null) {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "t.me" || url.port || url.username || url.password || url.search || url.hash) return "";
    return /^\/(?:\+[A-Za-z0-9_-]+|[A-Za-z0-9_]+)$/.test(url.pathname) ? `https://t.me${url.pathname}` : "";
  } catch {
    return "";
  }
}

