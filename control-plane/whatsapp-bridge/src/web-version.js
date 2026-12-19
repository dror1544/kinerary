// WhatsApp refuses a socket that offers an out-of-date web version with a 405.
// The library finds the current version in a file in its own repository; on
// 2026-12-06 that file was gone, the lookup answered `isLatest: false` with an
// error, and the library's built-in (stale) version was offered instead, so a
// bridge that restarted could not reconnect. This asks the web client itself.

const SW_URL = "https://web.whatsapp.com/sw.js";
const LOOKUP_MS = 10_000;

export function parseClientRevision(text) {
  const match = /client_revision\\?"?\s*:\s*(\d+)/.exec(String(text ?? ""));
  if (!match) return null;
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) && revision >= 1_000_000 && revision <= 9_999_999_999 ? revision : null;
}

async function fromWebClient(fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_MS);
  try {
    const response = await fetchImpl(SW_URL, { signal: controller.signal, headers: { "user-agent": "Mozilla/5.0" } });
    if (!response?.ok) return null;
    const revision = parseClientRevision(await response.text());
    return revision === null ? null : [2, 3000, revision];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves `{ version }`, or throws when nothing trustworthy was found. */
export async function resolveWebVersion(lib, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const answer = await lib.fetchLatestBaileysVersion?.();
    if (answer?.version && !answer.error && answer.isLatest !== false) return { version: answer.version };
  } catch {
    // fall through to the web client
  }
  const version = typeof fetchImpl === "function" ? await fromWebClient(fetchImpl) : null;
  if (version) return { version };
  throw new Error("no current WhatsApp web version found");
}
