/**
 * TOTP (RFC 6238) for the owner's sign-in: HMAC-SHA1, 30-second steps, six digits, which is what every authenticator app
 * implements by default. Written on `node:crypto` rather than pulled in as a package: it is forty lines, the RFC publishes its own
 * test vectors (owner-totp.test.ts runs them), and a new dependency on the one credential that guards every account is a supply
 * chain a person would have to review anyway.
 *
 * THE SECRET is 20 random bytes (the RFC's 160 bits) written base32, which is how an authenticator app is given one by hand. It is
 * 32 characters, `A-Z2-7`, no padding.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Codes from the previous and the next step are accepted too: clocks drift, and a person takes a few seconds to type. */
export const TOTP_WINDOW_STEPS = 1;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.replace(/=+$/, "").toUpperCase()) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error("not base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The code for one counter value (RFC 4226 section 5.3, dynamic truncation). */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, secret).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

export function totpCode(secretBase32: string, nowMs: number): string {
  return hotp(base32Decode(secretBase32), totpStep(nowMs));
}

/**
 * The step a presented code is valid for, or null. Every step in the window is compared (not stopped at the first match) and every
 * comparison is constant-time, so how long this takes does not say which step matched or how close a wrong code was.
 * The caller must also refuse a step at or below the last accepted one (`owner_accounts.totp_last_step`): a code is single-use.
 */
export function matchTotp(secretBase32: string, presented: string, nowMs: number): number | null {
  if (!/^[0-9]{6}$/.test(presented)) return null;
  const secret = base32Decode(secretBase32);
  const current = totpStep(nowMs);
  let matched: number | null = null;
  const given = Buffer.from(presented);
  for (let step = current - TOTP_WINDOW_STEPS; step <= current + TOTP_WINDOW_STEPS; step += 1) {
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), given) && (matched === null || step > matched)) matched = step;
  }
  return matched;
}

/** What an authenticator app scans (as a QR code) or is given by hand. `issuer` and `account` are labels only. */
export function otpauthUri(secretBase32: string, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}
