/**
 * Every piece of a trip's data, and what each choice does to it (docs/specs/sprint-10/x-trip-delete.md, "Every piece of a trip's
 * data"). This is the ONE data file the delete path imports; it is not a second list kept beside the schema.
 *
 * WHY IT IS A FILE AND NOT A COMMENT. `trip-clear.ts`'s module doc records four rounds (F1, R6-2, R7-4, R8-1) in which a hand-kept
 * list of tables went stale and a table was missed. Here the list is checked by `test/trip-data-inventory.test.ts`, which derives
 * every table with a foreign key to `control_plane.trips` from `pg_constraint` and fails if this file does not name it (AC-17), and
 * fails again if a name here stops being such a table. A migration that adds a table keyed by a trip cannot merge until somebody has
 * said here what Close and Purge do to its rows.
 *
 * THE TWO PHASES. "Close" is what happens at once, in `teardown-trip.py`'s order: nobody can reach the trip any more. "Purge" is what
 * a reaper does after the grace window (7 days, owner 2026-12-25). Keep memories runs the same Close and freezes the rest as the
 * archive instead of purging it; so a table's `close` entry is what BOTH choices do, and `purge` is what Remove everything does later.
 *
 * WHAT `purge` MEANS FOR A TABLE WITH A FOREIGN KEY TO trips:
 *   - `delete`        the purge deletes the trip's rows itself, in foreign-key order, children first (the foreign key is NO ACTION,
 *                     or SET NULL on a table whose rows must not outlive the trip).
 *   - `cascade`       the foreign key is ON DELETE CASCADE: the rows go when the `trips` row does.
 *   - `keep_id_only`  the rows stay (owner, 2026-12-25: records of ids and counts only); the foreign key is ON DELETE SET NULL, so the
 *                     trip id goes with the `trips` row and what is left names no trip and holds no traveller text.
 * The test checks `cascade` and `keep_id_only` against the real `confdeltype`, so the word cannot drift from the constraint.
 *
 * NOT HERE: how Close does it. The statements live in `scripts/teardown-trip.py` (and, in S2, `scripts/trip_teardown.py`), which stay
 * the one place the order lives. The `close` word says what ought to be true afterwards; S2's tests read the rows.
 */

/** What Close does to a table's rows. `kept` is "nothing; the rows stay as they are". */
export const CLOSE_ACTIONS = ["kept", "closed", "expired", "revoked", "cleared", "pinned_off", "unstored"] as const;
export type CloseAction = (typeof CLOSE_ACTIONS)[number];

/** What Purge (Remove everything, after the grace window) does to a table's rows. */
export const PURGE_ACTIONS = ["delete", "cascade", "keep_id_only"] as const;
export type PurgeAction = (typeof PURGE_ACTIONS)[number];

export interface TripTable {
  /** The column that carries the foreign key to `trips(id)`. The test checks it against `pg_constraint`. */
  readonly column: string;
  readonly close: CloseAction;
  readonly purge: PurgeAction;
  /** One line: why this is what happens to it. */
  readonly why: string;
}

const rows = (column: string, purge: PurgeAction, why: string, close: CloseAction = "kept"): TripTable => ({ column, close, purge, why });
/** The common case: Close leaves the rows, and the purge deletes them in foreign-key order. */
const remove = (why: string, close: CloseAction = "kept", column = "trip_id"): TripTable => rows(column, "delete", why, close);
/** The foreign key is ON DELETE CASCADE: the rows go with the trips row. */
const cascade = (why: string, close: CloseAction = "kept", column = "trip_id"): TripTable => rows(column, "cascade", why, close);
/** The foreign key is ON DELETE SET NULL and the rows are records of ids and counts, kept after the purge (owner, 2026-12-25). */
const keepIdOnly = (why: string): TripTable => rows("trip_id", "keep_id_only", why);

/** The `trips` row itself. Close retires the slug (`retired-<slug>-<date>`), which frees it; Purge deletes the row. */
export const TRIPS_ROW = Object.freeze({
  close: "slug_retired",
  purge: "delete",
  why: "the slug is freed at Close so a new trip may take it; the row (title, dates) goes at the purge, and the archive keeps a copy of what the memory copy needs",
} as const);

/**
 * Every table with a foreign key to `control_plane.trips`, keyed by its bare name. Checked against `pg_constraint` by
 * `test/trip-data-inventory.test.ts` (AC-17): add the table here, with what Close and Purge do, in the migration's own commit.
 */
export const TRIP_TABLES: Readonly<Record<string, TripTable>> = Object.freeze({
  activations: remove("activation approvals of the trip"),
  announcement_deliveries: remove("what was sent to the trip's people"),
  announcements: remove("a message addressed to this trip's people", "kept", "audience_trip_id"),
  assistant_events: keepIdOnly("a record of ids and outcomes, no text; it loses its trip id by its own foreign key"),
  chat_binding_codes: remove("one-time codes that bind a chat; expired before the bindings close (the lock order)", "expired"),
  companion_bug_reports: cascade("a report written about the trip's companion"),
  companion_gateway_events: keepIdOnly("closed codes and a profile name; the history stays, the trip id goes"),
  companion_gateways: remove("the gateway record and the teardown pin: pinned off first, the pin cleared last", "pinned_off"),
  feature_switch_settings: remove("the trip's switch settings"),
  flight_change_cursors: remove("where the flight poller had got to"),
  funnel_events: keepIdOnly("a record of ids and event names; it loses its trip id by its own foreign key"),
  intake_pending_changes: cascade("changes proposed to the interview answers"),
  intake_sessions: remove("the interview's sessions; closed by teardown, deleted at the purge", "closed"),
  intake_versions: remove("the confirmed interview answers"),
  interview_enrollments: remove("the organizer's way into the interview: the unused links are revoked", "revoked"),
  jobs: remove("provisioning jobs; the request route refuses while one is not terminal"),
  map_snapshots: cascade("the trip's map images"),
  messaging_bindings: remove("older messaging binding rows"),
  model_bindings: cascade("a model chain for this trip"),
  notification_outbox: remove("messages queued for the trip's people"),
  organizer_invitations: remove("invitations to organize the trip"),
  organizer_link_requests: cascade("requests to link an organizer's Telegram account"),
  photo_google_albums: cascade("Kinerary's own record of a Google Photos album; the album itself is never touched"),
  photo_save_log: cascade("Kinerary's own record of photos copied to a library; the library is never touched"),
  plan_change_cursors: remove("where the plan-change poller had got to"),
  plan_review_proposals: cascade("proposals of the post-deploy plan review"),
  plan_reviews: cascade("the post-deploy plan review"),
  plans: remove("the plans the trip was built from"),
  resources: remove("what was provisioned for the trip"),
  runtime_launch_grants: remove("one-time grants that open the site; the route they open is cleared"),
  runtime_routes: remove("the trip's address: host and upstream cleared, state suspended", "cleared"),
  signup_approval_requests: remove("the sign-up approval that created the trip"),
  site_invites: remove("join links for the site: the unused ones are revoked", "revoked"),
  source_artifacts: remove("documents the interview was given"),
  telegram_chat_bindings: remove("chat bindings: closed, with the chat address cleared in the same statement", "closed"),
  telegram_group_binding_tokens: cascade("tokens that bind a group; expired before the bindings close (the lock order)", "expired"),
  telegram_identity_prompts: cascade("a prompt asking a group member who they are"),
  telegram_interview_bindings: remove("the interview's Telegram binding; the bind route gives a removed trip's row to the next trip"),
  telegram_link_tokens: remove("dashboard-issued Telegram link tokens"),
  telegram_member_links: remove("a member's Telegram link and the web sessions it minted: revoked", "revoked"),
  telegram_organizer_trip_links: remove("an organizer's Telegram link and the web sessions it minted: revoked", "revoked"),
  trip_answer_conflicts: cascade("conflicts between interview answers"),
  trip_answer_sources: cascade("where each interview answer came from"),
  trip_clear_archives: remove("Kinerary's earlier copies of the trip's interview layer: erased at the purge (owner, 2026-12-25)"),
  trip_connection_bindings: remove("the trip's connection bindings"),
  trip_contexts: remove("the trip's stored context"),
  trip_document_corrections: cascade("corrections an organizer made to an extracted document"),
  trip_document_extractions: cascade("what was extracted from a document"),
  trip_documents: cascade("the documents registry; Close marks the rows unstored and archives the originals", "unstored"),
  trip_identities: cascade("the people of the trip, as the control plane knows them"),
  trip_memberships: remove("who is on the trip and in what role; also copied into the memory copy"),
  trip_memory_items: cascade("the owner's memory copy of an archived trip: items the allow-list let through"),
  trip_memory_snapshots: cascade("when the memory copy was made, from which archive"),
  trip_person_links: cascade("links between a person on the trip and their chat identities"),
  trip_photo_library: cascade("Kinerary's own record of where the trip's photos go; the library is never touched"),
  trip_removed_usernames: cascade("usernames of people removed from the trip, so the name is not given back to them; it means nothing without the trip"),
  trip_rollouts: remove("which release steps the trip went through"),
  trip_secondary_organizer_tokens: cascade("one-time tokens for a secondary organizer"),
  trip_secondary_organizers: cascade("co-organizers of the trip"),
  trip_suspension_history: remove("Kinerary's earlier copies of the trip's suspensions: erased at the purge (owner, 2026-12-25)"),
  verification_evidence: remove("evidence recorded when the trip was verified"),
  web_password_credentials: cascade("a member's password for this one trip"),
  whatsapp_chat_presence: cascade("who was seen in the trip's WhatsApp chat"),
});

export interface UnkeyedTripTable {
  /** The column that holds the trip's id, with no foreign key. */
  readonly column: string;
  readonly purge: "delete" | "keep_id_only";
  readonly why: string;
}

/**
 * Tables that keep a trip's id with NO foreign key to `trips`, found by `test/trip-data-inventory.test.ts` by looking for trip-id
 * columns, so a new one cannot be forgotten. Their rows do not block the purge and do not go with it by themselves: `delete` means the
 * purge deletes them by trip id, `keep_id_only` means they stay (records of ids and counts only).
 */
export const TRIP_ID_TABLES_WITHOUT_FK: Readonly<Record<string, UnkeyedTripTable>> = Object.freeze({
  companion_gateways: { column: "pin_trip_id", purge: "delete", why: "the teardown pin names the trip it was set for; it goes with the gateway record" },
  companion_model_deliveries: { column: "trip_id", purge: "delete", why: "what the companion was told about its model chain: state of a companion that is gone" },
  companion_model_states: { column: "trip_id", purge: "delete", why: "the companion's model chain as last read: state of a companion that is gone" },
  companion_usage_reads: { column: "trip_id", purge: "delete", why: "when the companion's usage was last read: state of a companion that is gone" },
  feature_switch_history: { column: "trip_id", purge: "keep_id_only", why: "who changed which switch, and when: ids and booleans, no text" },
  flight_provider_calls: { column: "trip_id", purge: "keep_id_only", why: "a count of provider calls per month: the usage ledger" },
  flight_provider_usage: { column: "trip_id", purge: "keep_id_only", why: "a count of provider calls per month: the usage ledger" },
  limit_events: { column: "trip_id", purge: "keep_id_only", why: "a usage limit that was reached: ids, amounts and dates, no text; kept like the usage ledger (`subject_id` may be the trip's id too)" },
  model_usage_events: { column: "trip_id", purge: "keep_id_only", why: "the usage ledger (owner, 2026-12-25): tokens and cost, no text" },
  trip_deletion_requests: { column: "trip_id", purge: "keep_id_only", why: "the tombstone: ids, dates, choice and counts; it has no foreign key so that it outlives the purge" },
});

/**
 * A trip's id kept BY VALUE in a column that is not named for a trip, so no query can find it. Named here and checked to exist;
 * nothing else can be derived.
 */
export const TRIP_REFERENCED_BY_VALUE: Readonly<Record<string, UnkeyedTripTable>> = Object.freeze({
  audit_events: { column: "target_ref", purge: "keep_id_only", why: "the audit trail (owner, 2026-12-25): who did what to which id; evidence holds ids and counts only" },
  owner_alerts: { column: "subject", purge: "keep_id_only", why: "a cost or budget alert the owner was shown: ids, amounts and dates, no text; `subject` is the trip's id for a trip alert" },
});

export interface SiteTable {
  /** What Keep memories does with it: `archived` (frozen with the store; S4 decides which of it becomes memory items) or never in the memory copy. */
  readonly archive: "archived" | "archived_never_in_memory_copy";
  /** Every table in the trip site's database lives in the store directory: it is deleted with it at the purge. */
  readonly purge: "with_store";
  readonly why: string;
}

const site = (why: string, archive: SiteTable["archive"] = "archived"): SiteTable => ({ archive, purge: "with_store", why });
const never = (why: string): SiteTable => site(why, "archived_never_in_memory_copy");

/**
 * The trip site's own database (`server-data/` in the trip's store directory), by table. Checked against the `CREATE TABLE`
 * statements in `server/` by `test/trip-data-inventory.test.ts`; `tests/trip-site-tables.test.js` is meant to check it again against a
 * booted site's `sqlite_master` (the second half of AC-17), which catches a table a static scan cannot see.
 *
 * Close touches none of it: the container is gone, so it is unreachable (every MCP token stops working at once). The purge deletes it
 * with the directory; the archive keeps it, location history included (F1).
 */
export const SITE_TABLES: Readonly<Record<string, SiteTable>> = Object.freeze({
  bookings: site("bookings"),
  budget_items: site("budget"),
  chat_attachments: site("chat attachments (D7); the files are in the archive"),
  chat_conversation_parties: site("who is in each private conversation"),
  chat_conversations: site("web chat conversations; a private one reaches the memory copy as its existence only"),
  chat_locations: never("locations shared in chat: kept for albums (F1), never in the memory copy"),
  chat_messages: site("web chat messages"),
  chat_read_state: site("who has read what"),
  chat_room_state: site("web chat room state"),
  chat_schema_version: site("the chat tables' schema version"),
  companion_connection: site("how the companion reaches the site"),
  companion_conversation: site("the companion conversation shown on the site"),
  companion_inbox_status: site("the companion's inbox status"),
  control_plane_identities: never("who the control plane says each user is: chat ids and addresses, never in the memory copy"),
  control_plane_secondary_organizers: site("co-organizers as the site knows them"),
  feature_switches_pushed: site("the switches the control plane pushed to the site"),
  flight_changes: site("flight changes seen"),
  flight_watch: site("flights watched"),
  identity_mirror: never("the site's copy of who the control plane says each sender is: raw chat ids, never in the memory copy"),
  itinerary_plan_days: site("the plan, by day"),
  itinerary_plan_items: site("the plan's items"),
  itinerary_plan_versions: site("the plan's versions"),
  lost_found: site("lost and found"),
  mcp_oauth_clients: never("the trip connector's OAuth clients: credentials"),
  mcp_oauth_codes: never("the trip connector's OAuth codes: credentials"),
  mcp_oauth_grants: never("the trip connector's OAuth grants: credentials"),
  mcp_oauth_tokens: never("the trip connector's OAuth tokens: credentials; they stop working when the container goes"),
  phase_plan_days: site("the plan, by phase and day"),
  phase_plan_import_log: site("how the plan was imported"),
  phase_plan_items: site("the plan's items, by phase"),
  photo_comments: site("comments on photos"),
  photo_library_albums: site("Kinerary's own record of the photo-library albums; the library is never touched"),
  photo_library_jobs: site("Kinerary's own record of copy jobs to a photo library; the library is never touched"),
  photo_reactions: site("reactions to photos"),
  photos: site("photos on the trip's own storage, with their GPS; never deleted through the site's own photo-delete path"),
  provider_observations: site("what the flight provider reported"),
  ratings: site("ratings"),
  rsvps: site("RSVPs"),
  seed_reconcile_state: site("the site's own seed bookkeeping"),
  task_done: site("tasks marked done"),
  trip_config_versions: never("raw versions of the trip's config: no raw config value is ever served"),
  trip_daily_messages: site("the daily messages"),
  trip_details: site("the trip's details"),
  trip_group_photo_requests: site("requests to set the group's photo"),
  trip_itinerary_state: site("which plan version is active"),
  trip_moments: site("moments, drafts and published"),
  trip_quality_issues: site("quality findings about the trip"),
  trip_resource_revisions: site("revisions of the trip's resources"),
  trip_settings: site("the trip's settings"),
  trip_stop_history: site("stops and their history"),
  trip_stop_overrides: site("stops an organizer changed"),
  trip_ui_settings: site("the trip's display settings"),
  trivia_scores: site("trivia scores"),
  users: site("the people on the trip, as the site knows them"),
  venue_comments: site("comments on venues"),
  whatsapp_senders: never("WhatsApp senders as the site knows them: aliases and numbers, never in the memory copy"),
});
