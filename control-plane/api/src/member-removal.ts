/**
 * "Remove member": an organizer ends someone's place on a trip.
 *
 * Until this existed the only way to take a person off a trip was SQL, and the
 * dashboard could revoke an invite only while it was UNUSED — the moment it was
 * redeemed the organizer had no lever at all. This is the lever, and it has to
 * actually end access rather than flag it, so one transaction does all of:
 *
 *   - the membership goes to `revoked`. That status change is what fires the
 *     database trigger which revokes the person's Telegram member link for this
 *     trip and the web sessions that link minted (migration 20261020120000);
 *   - their trip-password credential is deleted, so the password stops working;
 *   - the invite they redeemed is marked `revoked` (frees the username too);
 *   - any launch grant they hold for the trip and have not used is spent;
 *   - their WhatsApp private chat, if they connected one, is closed (`membership_ended`) and its person link deleted;
 *   - every WhatsApp number whose link to them ends here is blocked from the group's identity prompts, so it cannot claim the traveller back;
 *   - if this was their last active membership anywhere, every portal session
 *     of theirs ends. If they still belong to other trips their sessions stay —
 *     a portal session is per person, not per trip, and every trip route checks
 *     membership on every request, so they cannot reach this one anyway.
 *
 * NOT covered here: the trip SITE's own session for them (its cookie lives in
 * the runtime gateway, and the control plane has no call to end it). Their
 * portal membership is gone, so they cannot mint a new launch; an existing
 * runtime session runs out on its own clock.
 *
 * Refusals: a caller who is not an owner/organizer of the trip with dashboard
 * access gets the SAME 404 as a trip that does not exist; the owner/organizer
 * can be told why they cannot (409): not yourself, not the last owner, not an
 * owner unless you are one.
 */
import type pg from "pg";
import { closeEndedMembershipBindings } from "./chat-binding-codes.js";
import { scheduleIdentityMirrorPush } from "./identity/mirror.js";
import { clearForRemoval, identityLockKey } from "./identity/write.js";
import { structuredLog } from "./redaction.js";
import { blockWhatsAppSender } from "./relay/whatsapp/identity-claim.js";

export type RemoveMemberOutcome =
  | { ok: true }
  | { ok: false; status: 404 | 409; error: "NOT_FOUND" | "CANNOT_REMOVE_SELF" | "LAST_OWNER" | "LAST_ORGANIZER" | "OWNER_ONLY" };

const NOT_FOUND: RemoveMemberOutcome = { ok: false, status: 404, error: "NOT_FOUND" };

export async function removeMember(
  db: pg.Pool,
  input: { tripId: string; actorUserId: string; targetUserId: string },
): Promise<RemoveMemberOutcome> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const actor = await client.query<{ role: string }>(
      `SELECT role FROM control_plane.trip_memberships
        WHERE trip_id = $1 AND user_id = $2 AND status = 'active' AND dashboard_access = true
          AND role IN ('owner', 'organizer')`,
      [input.tripId, input.actorUserId],
    );
    if (!actor.rows[0]) { await client.query("ROLLBACK"); return NOT_FOUND; }
    // Lock the trip's memberships in one statement, in a stable order, so two
    // organizers removing each other (or the last two owners) serialise here.
    const members = await client.query<{ user_id: string; role: string }>(
      `SELECT user_id, role FROM control_plane.trip_memberships
        WHERE trip_id = $1 AND status = 'active' ORDER BY id FOR UPDATE`,
      [input.tripId],
    );
    const target = members.rows.find((row) => row.user_id === input.targetUserId);
    if (!target) { await client.query("ROLLBACK"); return NOT_FOUND; }
    if (input.targetUserId === input.actorUserId) { await client.query("ROLLBACK"); return { ok: false, status: 409, error: "CANNOT_REMOVE_SELF" }; }
    if (target.role === "owner" && actor.rows[0].role !== "owner") { await client.query("ROLLBACK"); return { ok: false, status: 409, error: "OWNER_ONLY" }; }
    const others = members.rows.filter((row) => row.user_id !== input.targetUserId);
    if (target.role === "owner" && !others.some((row) => row.role === "owner")) { await client.query("ROLLBACK"); return { ok: false, status: 409, error: "LAST_OWNER" }; }
    if (["owner", "organizer"].includes(target.role) && !others.some((row) => ["owner", "organizer"].includes(row.role))) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, error: "LAST_ORGANIZER" };
    }

    // The traveller this account is on the trip (the invite it redeemed, or its trip password), read BEFORE those are revoked below: a
    // Telegram link the person made themselves from the group (x-telegram-identity-link, AC-19) ends with their membership. Only the
    // control plane's row goes; this function has no call to the trip site, so the site's own Telegram id for the traveller stays until
    // an operator clears it on the site (no organizer route clears an id; the agent key's PATCH only replaces one).
    // Inside a savepoint: a database from before the `platform` column (the WhatsApp schema) has no such link to delete, and the removal
    // must not fail on it (the same tolerance `closeEndedMembershipBindings` below has).
    let endedWhatsAppSenders: string[] = [];
    await client.query("SAVEPOINT self_made_links");
    try {
      await client.query(
        `DELETE FROM control_plane.trip_person_links
          WHERE trip_id = $1 AND platform = 'telegram' AND verified_via = 'group_chat_claim' AND role = 'participant'
            AND participant_username IN (
                  SELECT runtime_username FROM control_plane.site_invites WHERE trip_id = $1 AND redeemed_by = $2 AND state = 'redeemed'
                  UNION
                  SELECT runtime_username FROM control_plane.web_password_credentials WHERE trip_id = $1 AND user_id = $2)`,
        [input.tripId, input.targetUserId],
      );
      // The WhatsApp links made from the group (`group_membership`, `organizer_confirmed`: no account) name the same traveller, and
      // `closeEndedMembershipBindings` below ends only the links that name this ACCOUNT. Without this, a removed member's WhatsApp number
      // still resolves to their username and the companion would write moments in their name. Same trip, same traveller (the
      // runtime username of the invite or the trip password this account used), read BEFORE those are revoked below; deleted, as
      // every other link of a removed member is.
      // ONLY the links with no account (boundary review F1): a `me` connection names the account AND the invite's traveller, and its link
      // is the one `closeEndedMembershipBindings` finds the open private binding by. Deleting it here would leave that binding open.
      const accountLinks = await client.query<{ telegram_user_id: string }>(
        "SELECT telegram_user_id FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp' AND account_user_id = $2",
        [input.tripId, input.targetUserId],
      );
      const groupLinks = await client.query<{ telegram_user_id: string }>(
        `DELETE FROM control_plane.trip_person_links
          WHERE trip_id = $1 AND platform = 'whatsapp' AND account_user_id IS NULL
            AND participant_username IN (
                  SELECT runtime_username FROM control_plane.site_invites WHERE trip_id = $1 AND redeemed_by = $2 AND state = 'redeemed'
                  UNION
                  SELECT runtime_username FROM control_plane.web_password_credentials WHERE trip_id = $1 AND user_id = $2)
        RETURNING telegram_user_id`,
        [input.tripId, input.targetUserId],
      );
      endedWhatsAppSenders = [...new Set([...accountLinks.rows, ...groupLinks.rows].map((row) => row.telegram_user_id))];
      await client.query("RELEASE SAVEPOINT self_made_links");
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== "42703") throw error; // undefined_column: the old schema
      await client.query("ROLLBACK TO SAVEPOINT self_made_links");
    }
    // Each WhatsApp sender whose link ended is blocked from the group's identity prompts for good, exactly as an organizer's Release does
    // it (`blockWhatsAppSender`): otherwise the next message of the removed member's number is offered the traveller again and they
    // claim their identity back (boundary review F2). A savepoint, because a database from before the presence table has no row to write.
    if (endedWhatsAppSenders.length > 0) {
      await client.query("SAVEPOINT whatsapp_presence_block");
      try {
        for (const senderId of endedWhatsAppSenders) await blockWhatsAppSender(client, input.tripId, senderId);
        await client.query("RELEASE SAVEPOINT whatsapp_presence_block");
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== "42P01") throw error; // undefined_table: no presence table yet
        await client.query("ROLLBACK TO SAVEPOINT whatsapp_presence_block");
      }
    }
    // The new identity record (single_identity): every channel's rows for this person end with the membership, so the resolver answers nobody for
    // their numbers and ids at once. NOT gated on the switch (a row that outlived an off/on cycle would be #908 again), and in a savepoint of its
    // own: it is best effort for the removal, which never fails or changes because of it; a failure is one fixed line (and an old database with no
    // such table is silent). The usernames are read here, before the invite and the credential below are revoked.
    await client.query("SAVEPOINT identity_rows");
    try {
      // The identity writers' own per-trip lock, held to the end of this transaction: a shadow write queued before this removal either finishes
      // first (and is cleared below) or waits, then sees the revoked invite and refuses the username. Never a row for a removed member.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identityLockKey(input.tripId)]);
      const names = await client.query<{ runtime_username: string | null }>(
        `SELECT runtime_username FROM control_plane.site_invites WHERE trip_id = $1 AND redeemed_by = $2 AND state = 'redeemed'
          UNION SELECT runtime_username FROM control_plane.web_password_credentials WHERE trip_id = $1 AND user_id = $2`,
        [input.tripId, input.targetUserId],
      );
      const ended = await clearForRemoval(client, input.tripId, { usernames: names.rows.map((row) => row.runtime_username ?? ""), accountUserId: input.targetUserId });
      // A count, never an id: how many rows this removal ended (so a removal that ended none, or a failure below, is visible beside it).
      if (ended > 0) process.stderr.write(`${structuredLog("info", "identity.removal_cleared", { ended })}\n`);
      await client.query("RELEASE SAVEPOINT identity_rows");
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT identity_rows");
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "42P01") {
        process.stderr.write(`${structuredLog("warn", "identity.removal_clear_failed", { safe_error_code: typeof code === "string" ? code : "UNKNOWN", effect: "the removed member's identity rows were not ended here; the resolver and the mirror still answer nobody for a row that records the removed account, a row that names only a traveller is left as it was" })}\n`);
      }
    }
    // The removed usernames are REMEMBERED, in a savepoint of their own (separate from the clear above): a member who had only a trip password leaves no
    // revoked invite behind, and the credential deleted below was the only thing tying the username to this account, so nothing else would tell the
    // identity writers (the backfill's site step, a shadow write that raced this removal) that the roster name the site still lists belongs to a removed
    // person. Not gated on the switch, for the reason `clearForRemoval` is not: a removal made while it is off must still hold when it is switched on.
    // WHICH FAILURE WINS: neither undoes the other and neither fails the removal (ending a person's access is not held up by identity bookkeeping);
    // a failure of this record is its own fixed line, because a missing record is exactly the gap it closes. An old database with no table is silent.
    await client.query("SAVEPOINT identity_removed_names");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identityLockKey(input.tripId)]);
      await client.query(
        `INSERT INTO control_plane.trip_removed_usernames (trip_id, runtime_username)
         SELECT $1, u FROM (
           SELECT runtime_username AS u FROM control_plane.site_invites WHERE trip_id = $1 AND redeemed_by = $2 AND state = 'redeemed'
           UNION SELECT runtime_username FROM control_plane.web_password_credentials WHERE trip_id = $1 AND user_id = $2
         ) names WHERE u ~ '^[a-z0-9][a-z0-9._-]{0,79}$'
         ON CONFLICT (trip_id, runtime_username) DO UPDATE SET removed_at = now()`,
        [input.tripId, input.targetUserId],
      );
      await client.query("RELEASE SAVEPOINT identity_removed_names");
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT identity_removed_names");
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "42P01") process.stderr.write(`${structuredLog("warn", "identity.removal_record_failed", { safe_error_code: typeof code === "string" ? code : "UNKNOWN" })}\n`);
    }
    await client.query(
      "UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2",
      [input.tripId, input.targetUserId],
    );
    await client.query(
      "DELETE FROM control_plane.web_password_credentials WHERE trip_id = $1 AND user_id = $2",
      [input.tripId, input.targetUserId],
    );
    await client.query(
      `UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now()
        WHERE trip_id = $1 AND redeemed_by = $2 AND state = 'redeemed'`,
      [input.tripId, input.targetUserId],
    );
    await client.query(
      `UPDATE control_plane.runtime_launch_grants SET consumed_at = now()
        WHERE trip_id = $1 AND user_id = $2 AND consumed_at IS NULL`,
      [input.tripId, input.targetUserId],
    );
    await client.query(
      `UPDATE control_plane.web_sessions SET revoked_at = now()
        WHERE user_id = $1 AND revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM control_plane.trip_memberships m WHERE m.user_id = $1 AND m.status = 'active')`,
      [input.targetUserId],
    );
    // The person's WhatsApp private chat ends with the membership (AC-14, spec 625): binding closed `membership_ended`,
    // person link deleted, inside this same transaction. A no-op on a database without the WhatsApp schema.
    await closeEndedMembershipBindings(client, input.tripId, input.targetUserId);
    await client.query("COMMIT");
    // The rows this removal deleted are gone from the site's mirror too: a push after the commit (debounced; a no-op with no mirror configured, and the
    // push itself asks the switch). Without it only the five-minute sweep would clear them.
    scheduleIdentityMirrorPush(db, input.tripId);
    return { ok: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
