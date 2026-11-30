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

