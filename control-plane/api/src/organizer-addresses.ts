/**
 * Organizers' email addresses, kept ENCRYPTED, for announcements only (owner decision 2026-12-05; docs/specs/sprint-10/x-owner-dashboard.md S6,
 * decision 5). The control plane otherwise holds an address only as an irreversible digest, so this is the one place a mailable address
 * exists, and the rules around it are narrow on purpose:
 *   - ORGANIZERS ONLY. An address is stored for an account that organizes at least one trip (an active `owner` or `organizer` membership
 *     with dashboard access), checked at capture AND again at every read. A member's address is never stored, and an organizer who stops
 *     organizing is no longer readable.
 *   - ENCRYPTED. AES-256-GCM under a key the deployment supplies by secret reference (`owner.announcements.address_key_secret_ref`): the
 *     same 32-byte base64 key format and loader as the photo-library credentials (photo-credentials.ts). A fresh random nonce each time;
 *     the authenticated data binds the ciphertext to its key id and its user, so a sealed address copied onto another row does not open.
 *     With no key configured NOTHING IS STORED (the boot log says so once). A row sealed under a key that is no longer configured reads as
 *     "no address" and is replaced at the person's next sign-in.
 *   - THE DIGEST STAYS THE LOOKUP. The address is only ever fetched by user id; `email_digest` (the existing digest of the address) is
 *     kept beside it so a capture can be checked against the account's own identity row and an unchanged address is not rewritten.
 *   - CAPTURED AT SIGN-IN, never blocking it. `capture` swallows every failure; it is called after the session exists.
 *   - GONE WITH THE ACCOUNT: the row cascades with the user and a trigger removes it the moment an account's status becomes 'deleted'.
 *   - NEVER SERVED. The only reader is `addressFor`, which the delivery worker and the preview call in-process. Nothing here is logged, put
 *     in an audit row, a delivery row or an API response; a log line carries a code.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type pg from "pg";
import { loadCredentialKey, type CredentialKey } from "./photo-credentials.js";
import { digestEmail } from "./password-identity.js";
import { structuredLog } from "./redaction.js";
import { ORGANIZER_MEMBERSHIP_SQL } from "./announcements.js";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_CACHE_MS = 5 * 60_000;

function additionalData(keyId: string, userId: string): Buffer {
  return Buffer.from(`organizer-address:v1:${keyId}:${userId}`, "utf8");
}

export function sealAddress(key: CredentialKey, address: string, userId: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(additionalData(key.id, userId));
  const body = Buffer.concat([cipher.update(address, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

/** The address, or null when the key is not the one it was sealed under or anything about it does not check out. */
export function openAddress(key: CredentialKey, sealed: { ciphertext: string; keyId: string }, userId: string): string | null {
  if (sealed.keyId !== key.id) return null;
  try {
    const raw = Buffer.from(sealed.ciphertext, "base64url");
    if (raw.length < NONCE_BYTES + TAG_BYTES + 1) return null;
    const decipher = createDecipheriv("aes-256-gcm", key.key, raw.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(additionalData(sealed.keyId, userId));
    decipher.setAuthTag(raw.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** One spelling of an address (trimmed, lower-cased), or null when it is not a plain single address. */
export function cleanAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim().toLowerCase();
  return address.length <= 254 && /^[^\s@<>(),;:"\\\u0000-\u001f\u007f]+@[^\s@<>(),;:"\\\u0000-\u001f\u007f]+\.[^\s@<>(),;:"\\\u0000-\u001f\u007f]+$/.test(address) ? address : null;
}

/** The same definition of "organizes a trip" as announcements.ts: past draft (every sign-up owns a draft), active, with dashboard access. */
const ORGANIZES_SQL = `EXISTS (
  SELECT 1 FROM control_plane.trip_memberships m JOIN control_plane.trips t ON t.id = m.trip_id
   WHERE m.user_id = u.id AND ${ORGANIZER_MEMBERSHIP_SQL})`;

export interface OrganizerAddressStore {
  /** Stores the address of an organizer who has just signed in with it. Resolves always; a failure is a log line with a code. */
  capture(userId: string, email: string): Promise<void>;
  /** The decrypted address of an organizer, or null (no address, not an organizer any more, key rotated). In-process use only. */
  addressFor(userId: string): Promise<string | null>;
}

export function createOrganizerAddressStore(
  db: pg.Pool,
  loadKey: () => Promise<CredentialKey>,
  log: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): OrganizerAddressStore {
  let cached: { key: CredentialKey; at: number } | null = null;
  const key = async (): Promise<CredentialKey> => {
    if (cached && Date.now() - cached.at < KEY_CACHE_MS) return cached.key;
    const loaded = await loadKey();
    cached = { key: loaded, at: Date.now() };
    return loaded;
  };
  const fail = (event: string, error: unknown) => log(structuredLog("warn", event, { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));

  return {
    async capture(userId, email) {
      try {
        const address = cleanAddress(email);
        if (!address || !/^user_[A-Za-z0-9]{8,64}$/.test(userId)) return;
        const digest = digestEmail(address);
        const k = await key();
        // The account must organize a trip, be active, and own this address by its own identity row (the sign-in just proved it).
        const eligible = await db.query(
          `SELECT 1 FROM control_plane.users u
            WHERE u.id = $1 AND u.status = 'active' AND ${ORGANIZES_SQL}
              AND EXISTS (SELECT 1 FROM control_plane.user_identities i WHERE i.user_id = u.id AND i.provider = 'password' AND i.provider_subject_digest = $2)`,
          [userId, digest],
        );
        if (eligible.rowCount !== 1) return;
        // An unchanged address under the current key is not rewritten (a sign-in is not a write).
        await db.query(
          `INSERT INTO control_plane.organizer_addresses (user_id, email_digest, ciphertext, key_id) VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id) DO UPDATE SET email_digest = EXCLUDED.email_digest, ciphertext = EXCLUDED.ciphertext, key_id = EXCLUDED.key_id, updated_at = now()
            WHERE organizer_addresses.email_digest <> EXCLUDED.email_digest OR organizer_addresses.key_id <> EXCLUDED.key_id`,
          [userId, digest, sealAddress(k, address, userId), k.id],
        );
      } catch (error) {
        fail("organizer_address.capture_failed", error);
      }
    },

    async addressFor(userId) {
      try {
        const k = await key();
        const row = await db.query<{ ciphertext: string; key_id: string }>(
          `SELECT a.ciphertext, a.key_id FROM control_plane.organizer_addresses a JOIN control_plane.users u ON u.id = a.user_id
            WHERE a.user_id = $1 AND u.status = 'active' AND ${ORGANIZES_SQL}`,
          [userId],
        );
        return row.rows[0] ? openAddress(k, { ciphertext: row.rows[0].ciphertext, keyId: row.rows[0].key_id }, userId) : null;
      } catch (error) {
        fail("organizer_address.read_failed", error);
        return null;
      }
    },
  };
}

/** The store for a profile's key reference, or null (with ONE boot line saying why) when nothing can be stored. */
export async function organizerAddressStoreFromRef(
  db: pg.Pool,
  ref: string | undefined,
  log: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): Promise<OrganizerAddressStore | null> {
  if (!ref) {
    log(structuredLog("warn", "organizer_address.off", { reason: "owner.announcements.address_key_secret_ref is not set", effect: "no organizer address is stored, so announcement email reaches nobody" }));
    return null;
  }
  try {
    await loadCredentialKey(ref);
  } catch (error) {
    log(structuredLog("error", "organizer_address.off", { reason: "the address key could not be read as 32 base64 bytes", safe_error_code: error instanceof Error ? error.name : "UNKNOWN", effect: "no organizer address is stored, so announcement email reaches nobody" }));
    return null;
  }
  return createOrganizerAddressStore(db, () => loadCredentialKey(ref), log);
}
