import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { isCanonicalRecordSafe } from "../src/canonical.js";
import { applyMigrations } from "../src/migrations.js";
import { loadCanonicalFixtures } from "./canonical-fixtures.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

async function reset(client: pg.PoolClient) {
  await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
  await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
}

test("fresh and upgrade migrations succeed on PostgreSQL", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await client.query(`CREATE TABLE public.control_plane_schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query(await readFile(`${migrationsDir}/0001_foundation.sql`, "utf8"));
    await client.query("INSERT INTO public.control_plane_schema_migrations(version) VALUES ('0001_foundation.sql')");
    assert.deepEqual(await applyMigrations(client, migrationsDir), [
      "0002_canonical_guardrails.sql",
      "0003_sprint0_review_hardening.sql",
      "0004_canonical_guardrail_key_matching.sql",
      "0005_opaque_id_format.sql",
      "0006_sprint1_signup.sql",
      "0007_sprint1_signup_unique_fix.sql",
      "0008_sprint2_interview.sql",
      "0009_sprint2_review.sql",
      "0010_sprint3_planner.sql",
      "0011_sprint3_review.sql",
      "0012_plans_updated_at.sql",
      "0013_sprint4.sql",
      "0014_telegram_callback_refs.sql",
      "0015_intake_versions_canonical_guard.sql",
      "0016_sprint4_seed_development_release.sql",
      "0017_telegram_chat_id.sql",
      "0018_release_accepts_intake_schema_v2.sql",
      "0019_telegram_chat_bindings.sql",
      "0020_web_portal.sql",
      "0021_password_identity.sql",
      "0021_web_password_credentials.sql",
      "0022_interview_chat_id_hint.sql",
      "0023_country_reference.sql",
      "0024_intake_source_document.sql",
      "0025_venue_links_reference.sql",
      "0026_plans_retryable_digest.sql",
      "0027_release_manifest.sql",
      "0028_interview_chat_binding.sql",
      "0029_telegram_binding_lifecycle.sql",
      "0030_trip_assistant_names.sql",
      "0031_interview_agent_turns.sql",
      "0032_release_accepts_intake_schema_v3.sql",
      "0033_router_prompt_handoff.sql",
      "0034_web_portal_addenda.sql",
      "0035_interview_ui_state.sql",
      "0036_interview_language.sql",
      "0037_interview_phase.sql",
      "0038_interview_floor.sql",
      "0039_interview_inbound_settle.sql",
      "0040_interview_document_floor.sql",
      "0041_drop_plan_operations_reviews.sql",
      "0042_trip_reachability.sql",
      "0043_binding_without_companion.sql",
      "0044_companion_intro_facts.sql",
      "0045_group_binding_tokens.sql",
      "0046_intake_version_language.sql",
      "0047_agent_spoke_on_turn.sql",
      "0048_interview_interpretations.sql",
      "0049_interview_session_expiry.sql",
      "0050_plan_reviews.sql",
      "0051_trip_person_links.sql",
      "0052_telegram_organizer_links.sql",
      "0053_companion_reply_capture.sql",
      "0054_companion_bug_reports.sql",
      "20260918110129_document_registry.sql",
      "20260918110130_answer_provenance.sql",
      "20260918110131_model_task_settings.sql",
      "20260918110132_document_corrections.sql",
      "20260922060000_organizer_invitations.sql",
      "20260922060001_one_organizer_per_address.sql",
      "20260922120000_destination_info.sql",
      "20260925143012_assistant_events.sql",
      "20260925180000_intake_pending_changes.sql",
      "20261003060350_trip_suspend.sql",
      "20261003140000_assistant_events_tool_outcome.sql",
      "20261003150000_tool_call_missing_data.sql",
      "20261012190000_operator_trip_clear.sql",
      "20261016120000_group_conversation_window.sql",
      "20261016130000_group_proactive_level.sql",
      "20261017120000_assistant_events_silent_on_addressed.sql",
      "20261020120000_telegram_mini_app_sign_in.sql",
      "20261020130000_runtime_launch_session_binding.sql",
      "20261021100000_companion_gateways.sql",
      "20261021120000_telegram_organizer_trip_links.sql",
      "20261022120000_membership_end_demotes_person_link.sql",
      "20261023120000_person_link_demotion_marker.sql",
      "20261023130000_telegram_link_restore.sql",
      "20261023140000_portal_email_auth.sql",
      "20261024100000_google_signin_nonces.sql",
      "20261030120000_account_given_name.sql",
      "20261106120000_organizer_link_requests.sql",
      "20261106130000_organizer_link_scope.sql",
      "20261107120000_main_telegram_and_secondary_organizers.sql",
      "20261114120000_feature_switches.sql",
      "20261114130000_trip_rollouts.sql",
      "20261116120000_runtime_route_hosts.sql",
      "20261116140000_runtime_route_trip_key.sql",
      "20261117090000_trip_audience_outbox.sql",
      "20261117120000_owner_access_backfill.sql",
      "20261122090000_chat_binding_platform.sql",
      "20261127120000_photo_libraries.sql",
      "20261129100000_chat_binding_web.sql",
      "20261130100000_photo_google.sql",
      "20261201100000_companion_rename_policy.sql",
      "20261201120000_flight_change_cursors.sql",
    "20261203120000_photo_save_log.sql",
    "20261203130000_trip_details_edited.sql",
    "20261203140000_map_snapshots.sql",
    "20261204100000_owner_dashboard.sql",
    "20261204140000_owner_enrolment_token.sql",
    "20261205100000_model_usage_ledger.sql",
    "20261205120000_announcements.sql",
    "20261205130000_organizer_addresses.sql",
    "20261205140000_announcement_delivery_skipped.sql",
    "20261205150000_usage_ledger_calls_and_companion_cursors.sql",
    "20261205160000_owner_live_view.sql",
    "20261206120000_telegram_identity_link.sql",
    "20261206130000_usage_ledger_reported_cost.sql",
    "20261206140000_whatsapp_identity_link.sql",
    "20261207100000_whatsapp_presence_ignored_by.sql",
    "20261208100000_flight_provider_usage.sql",
    "20261209100000_flight_provider_status.sql",
    "20261210100000_flight_provider_per_provider.sql",
    "20261210120000_map_snapshot_places.sql",
    "20261216100000_trip_identities.sql",
    "20261219100000_owner_model_settings.sql",
    "20261220100000_companion_usage_reads.sql",
    "20261221100000_companion_model_delivery.sql",
    "20261223100000_model_bindings.sql",
    "20261223200000_strategy_profiles.sql",
    "20261225100000_trip_delete.sql",
    "20261226100000_owner_provider_status_alerts.sql",
    "20261226200000_owner_operations_health.sql",
    "20261226300000_trip_removed_usernames.sql",
    "20261229100000_trip_delete_close_failed.sql",
    ]);
    assert.deepEqual(await applyMigrations(client, migrationsDir), []);
    const tables = await client.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'control_plane'");
    assert.equal(tables.rows[0].count >= 20, true);
    await reset(client);
    assert.deepEqual(await applyMigrations(client, migrationsDir), [
      "0001_foundation.sql",
      "0002_canonical_guardrails.sql",
      "0003_sprint0_review_hardening.sql",
      "0004_canonical_guardrail_key_matching.sql",
      "0005_opaque_id_format.sql",
      "0006_sprint1_signup.sql",
      "0007_sprint1_signup_unique_fix.sql",
      "0008_sprint2_interview.sql",
      "0009_sprint2_review.sql",
      "0010_sprint3_planner.sql",
      "0011_sprint3_review.sql",
      "0012_plans_updated_at.sql",
      "0013_sprint4.sql",
      "0014_telegram_callback_refs.sql",
      "0015_intake_versions_canonical_guard.sql",
      "0016_sprint4_seed_development_release.sql",
      "0017_telegram_chat_id.sql",
      "0018_release_accepts_intake_schema_v2.sql",
      "0019_telegram_chat_bindings.sql",
      "0020_web_portal.sql",
      "0021_password_identity.sql",
      "0021_web_password_credentials.sql",
      "0022_interview_chat_id_hint.sql",
      "0023_country_reference.sql",
      "0024_intake_source_document.sql",
      "0025_venue_links_reference.sql",
      "0026_plans_retryable_digest.sql",
      "0027_release_manifest.sql",
      "0028_interview_chat_binding.sql",
      "0029_telegram_binding_lifecycle.sql",
      "0030_trip_assistant_names.sql",
      "0031_interview_agent_turns.sql",
      "0032_release_accepts_intake_schema_v3.sql",
      "0033_router_prompt_handoff.sql",
      "0034_web_portal_addenda.sql",
      "0035_interview_ui_state.sql",
      "0036_interview_language.sql",
      "0037_interview_phase.sql",
      "0038_interview_floor.sql",
      "0039_interview_inbound_settle.sql",
      "0040_interview_document_floor.sql",
      "0041_drop_plan_operations_reviews.sql",
      "0042_trip_reachability.sql",
      "0043_binding_without_companion.sql",
      "0044_companion_intro_facts.sql",
      "0045_group_binding_tokens.sql",
      "0046_intake_version_language.sql",
      "0047_agent_spoke_on_turn.sql",
      "0048_interview_interpretations.sql",
      "0049_interview_session_expiry.sql",
      "0050_plan_reviews.sql",
      "0051_trip_person_links.sql",
      "0052_telegram_organizer_links.sql",
      "0053_companion_reply_capture.sql",
      "0054_companion_bug_reports.sql",
      "20260918110129_document_registry.sql",
      "20260918110130_answer_provenance.sql",
      "20260918110131_model_task_settings.sql",
      "20260918110132_document_corrections.sql",
      "20260922060000_organizer_invitations.sql",
      "20260922060001_one_organizer_per_address.sql",
      "20260922120000_destination_info.sql",
      "20260925143012_assistant_events.sql",
      "20260925180000_intake_pending_changes.sql",
      "20261003060350_trip_suspend.sql",
      "20261003140000_assistant_events_tool_outcome.sql",
      "20261003150000_tool_call_missing_data.sql",
      "20261012190000_operator_trip_clear.sql",
      "20261016120000_group_conversation_window.sql",
      "20261016130000_group_proactive_level.sql",
      "20261017120000_assistant_events_silent_on_addressed.sql",
      "20261020120000_telegram_mini_app_sign_in.sql",
      "20261020130000_runtime_launch_session_binding.sql",
      "20261021100000_companion_gateways.sql",
      "20261021120000_telegram_organizer_trip_links.sql",
      "20261022120000_membership_end_demotes_person_link.sql",
      "20261023120000_person_link_demotion_marker.sql",
      "20261023130000_telegram_link_restore.sql",
      "20261023140000_portal_email_auth.sql",
      "20261024100000_google_signin_nonces.sql",
      "20261030120000_account_given_name.sql",
      "20261106120000_organizer_link_requests.sql",
      "20261106130000_organizer_link_scope.sql",
      "20261107120000_main_telegram_and_secondary_organizers.sql",
      "20261114120000_feature_switches.sql",
      "20261114130000_trip_rollouts.sql",
      "20261116120000_runtime_route_hosts.sql",
      "20261116140000_runtime_route_trip_key.sql",
      "20261117090000_trip_audience_outbox.sql",
      "20261117120000_owner_access_backfill.sql",
      "20261122090000_chat_binding_platform.sql",
      "20261127120000_photo_libraries.sql",
      "20261129100000_chat_binding_web.sql",
      "20261130100000_photo_google.sql",
      "20261201100000_companion_rename_policy.sql",
      "20261201120000_flight_change_cursors.sql",
      "20261203120000_photo_save_log.sql",
      "20261203130000_trip_details_edited.sql",
      "20261203140000_map_snapshots.sql",
      "20261204100000_owner_dashboard.sql",
      "20261204140000_owner_enrolment_token.sql",
      "20261205100000_model_usage_ledger.sql",
      "20261205120000_announcements.sql",
      "20261205130000_organizer_addresses.sql",
      "20261205140000_announcement_delivery_skipped.sql",
      "20261205150000_usage_ledger_calls_and_companion_cursors.sql",
      "20261205160000_owner_live_view.sql",
    "20261206120000_telegram_identity_link.sql",
    "20261206130000_usage_ledger_reported_cost.sql",
    "20261206140000_whatsapp_identity_link.sql",
    "20261207100000_whatsapp_presence_ignored_by.sql",
    "20261208100000_flight_provider_usage.sql",
    "20261209100000_flight_provider_status.sql",
    "20261210100000_flight_provider_per_provider.sql",
    "20261210120000_map_snapshot_places.sql",
    "20261216100000_trip_identities.sql",
    "20261219100000_owner_model_settings.sql",
    "20261220100000_companion_usage_reads.sql",
    "20261221100000_companion_model_delivery.sql",
    "20261223100000_model_bindings.sql",
    "20261223200000_strategy_profiles.sql",
    "20261225100000_trip_delete.sql",
    "20261226100000_owner_provider_status_alerts.sql",
    "20261226200000_owner_operations_health.sql",
    "20261226300000_trip_removed_usernames.sql",
    "20261229100000_trip_delete_close_failed.sql",
    ]);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("failed jobs are durable without a resource side effect", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    await client.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ('user_abcdefgh','active','Test')");
    await client.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ('trip_abcdefgh','japan-demo','planned')");
    await client.query("INSERT INTO control_plane.plans(id,trip_id,kind,digest,status) VALUES ('plan_abcdefgh','trip_abcdefgh','provision',$1,'approved')", [`sha256:${"a".repeat(64)}`]);
    await client.query("INSERT INTO control_plane.jobs(id,trip_id,plan_id,job_type,idempotency_key,correlation_id,state,safe_error_code) VALUES ('job_abcdefgh','trip_abcdefgh','plan_abcdefgh','provision','provision-japan-v1','corr_abcdefgh','failed','CONTROLLED_PROVIDER_FAILURE')");
    const job = await client.query("SELECT state,safe_error_code FROM control_plane.jobs WHERE id='job_abcdefgh'");
    const resources = await client.query("SELECT count(*)::int AS count FROM control_plane.resources");
    assert.deepEqual(job.rows[0], { state: "failed", safe_error_code: "CONTROLLED_PROVIDER_FAILURE" });
    assert.equal(resources.rows[0].count, 0);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("database guardrails reject secrets, private addressing and unlabelled test resources", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    await client.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ('trip_abcdefgh','japan-demo','draft')");
    await assert.rejects(client.query("INSERT INTO control_plane.resources(id,trip_id,provider,resource_type,provider_resource_ref,environment,state) VALUES ('res_abcdefgh','trip_abcdefgh','fake','runtime','prv_abcdefgh','test','planned')"));
    await assert.rejects(client.query("INSERT INTO control_plane.plans(id,trip_id,kind,digest,status,desired) VALUES ('plan_secret01','trip_abcdefgh','provision',$1,'draft',$2::jsonb)", [`sha256:${"c".repeat(64)}`, JSON.stringify({ secret: "raw-value" })]));
    await assert.rejects(client.query("INSERT INTO control_plane.plans(id,trip_id,kind,digest,status,desired) VALUES ('plan_abcdefgh','trip_abcdefgh','provision',$1,'draft',$2::jsonb)", [`sha256:${"b".repeat(64)}`, JSON.stringify({ upstream: "192.168.1.10" })]));
    await client.query("INSERT INTO control_plane.plans(id,trip_id,kind,digest,status,desired) VALUES ('plan_secretref','trip_abcdefgh','provision',$1,'draft',$2::jsonb)", [`sha256:${"d".repeat(64)}`, JSON.stringify({ connection_secret_ref: "file:///run/secrets/database_url" })]);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("audit events reject update, delete and truncate", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    await client.query("INSERT INTO control_plane.audit_events(id,actor_ref,action,target_ref,correlation_id,occurred_at) VALUES ('audit_abcdefgh','user_abcdefgh','test.recorded','trip_abcdefgh','corr_abcdefgh',now())");
    await assert.rejects(client.query("UPDATE control_plane.audit_events SET action='test.changed'"));
    await assert.rejects(client.query("DELETE FROM control_plane.audit_events"));
    await assert.rejects(client.query("TRUNCATE control_plane.audit_events"));
    const count = await client.query("SELECT count(*)::int AS count FROM control_plane.audit_events");
    assert.equal(count.rows[0].count, 1);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("failed job steps require a formatted safe error code", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    await client.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ('user_abcdefgh','active','Test')");
    await client.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ('trip_abcdefgh','japan-demo','planned')");
    await client.query("INSERT INTO control_plane.plans(id,trip_id,kind,digest,status) VALUES ('plan_abcdefgh','trip_abcdefgh','provision',$1,'approved')", [`sha256:${"e".repeat(64)}`]);
    await client.query("INSERT INTO control_plane.jobs(id,trip_id,plan_id,job_type,idempotency_key,correlation_id,state) VALUES ('job_abcdefgh','trip_abcdefgh','plan_abcdefgh','provision','job-step-parent-v1','corr_abcdefgh','running')");
    await assert.rejects(client.query("INSERT INTO control_plane.job_steps(id,job_id,step_key,state,idempotency_key) VALUES ('step_abcdefgh','job_abcdefgh','allocate','failed','step-allocate-v1')"));
    await assert.rejects(client.query("INSERT INTO control_plane.job_steps(id,job_id,step_key,state,idempotency_key,safe_error_code) VALUES ('step_badcode01','job_abcdefgh','allocate','failed','step-allocate-v2','bad code')"));
    await client.query("INSERT INTO control_plane.job_steps(id,job_id,step_key,state,idempotency_key,safe_error_code) VALUES ('step_safeerr01','job_abcdefgh','allocate','failed','step-allocate-v3','CONTROLLED_PROVIDER_FAILURE')");
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

// Sensitive-key matching must not depend on snake_case word boundaries, a
// *_secret_ref key must actually hold a reference rather than being exempt,
// and the private-address check must need a whole dotted quad so that ordinary
// version strings and dates survive.
const unsafeDocuments: Record<string, unknown> = {
  "camelCase token key": { accessToken: "ghp_RAWSECRET123" },
  "camelCase api key": { apiKey: "sk-live-RAWKEY" },
  "snake_case api key": { api_key: "RAWKEY" },
  "credential substring": { userCredential: "RAWVALUE" },
  "passphrase key": { passphrase: "RAWVALUE" },
  "secret_ref holding a literal": { secret_ref: "hunter2-not-a-reference" },
  "secret_ref holding a connection string": { db_secret_ref: "postgresql://u:PASSWORD@h/db" },
  "secret_ref holding a non-string": { secret_ref: { inline: "value" } },
  "private class C address": { upstream: "192.168.1.10" },
  "private class A address": { node: "10.0.0.5" },
  "loopback address": { loopback: "127.0.0.1" },
  "private class B address": { vpn: "172.16.0.9" },
  "nested camelCase secret": { runtime: { agent: { chatId: "8100200300" } } },
};

const safeDocuments: Record<string, unknown> = {
  "semver that starts like a private range": { app_version: "10.15.7" },
  "dotted date": { departure: "10.11.2025" },
  "public address": { dns: "8.8.8.8" },
  "file secret reference": { connection_secret_ref: "file:///run/secrets/database_url" },
  "env secret reference": { db_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  "nested camelCase vault reference": { nested: { deep: { secretRef: "vault://kv/data/trip" } } },
};

test("canonical guardrail matches sensitive keys regardless of case style", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    for (const [label, document] of Object.entries(unsafeDocuments)) {
      const result = await client.query("SELECT control_plane.canonical_json_is_safe($1::jsonb) AS safe", [JSON.stringify(document)]);
      assert.equal(result.rows[0].safe, false, `expected rejection: ${label}`);
    }
    for (const [label, document] of Object.entries(safeDocuments)) {
      const result = await client.query("SELECT control_plane.canonical_json_is_safe($1::jsonb) AS safe", [JSON.stringify(document)]);
      assert.equal(result.rows[0].safe, true, `expected acceptance: ${label}`);
    }
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("every canonical record carries an opaque identifier", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    // 0001 constrained only users.id and trips.id; the shape now holds across
    // the schema, including the identifiers that cross the API/worker boundary.
    await assert.rejects(client.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ('nope','japan-demo','draft')"));
    await client.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ('trip_abcdefgh','japan-demo','draft')");
    await assert.rejects(client.query(
      "INSERT INTO control_plane.plans(id,trip_id,kind,digest,status) VALUES ('short','trip_abcdefgh','provision',$1,'draft')",
      [`sha256:${"3".repeat(64)}`],
    ));
    await client.query(
      "INSERT INTO control_plane.plans(id,trip_id,kind,digest,status) VALUES ('plan_abcdefgh','trip_abcdefgh','provision',$1,'approved')",
      [`sha256:${"4".repeat(64)}`],
    );
    await assert.rejects(client.query(
      "INSERT INTO control_plane.jobs(id,trip_id,plan_id,job_type,idempotency_key,correlation_id,state) VALUES ('job_abcdefgh','trip_abcdefgh','plan_abcdefgh','provision','opaque-v1','not-opaque','queued')",
    ));
    await client.query(
      "INSERT INTO control_plane.jobs(id,trip_id,plan_id,job_type,idempotency_key,correlation_id,state) VALUES ('job_abcdefgh','trip_abcdefgh','plan_abcdefgh','provision','opaque-v2','corr_abcdefgh','queued')",
    );
    await assert.rejects(client.query(
      "INSERT INTO control_plane.audit_events(id,actor_ref,action,target_ref,correlation_id,occurred_at) VALUES ('audit_abcdefgh','user_abcdefgh','test.recorded','trip_abcdefgh','bare',now())",
    ));
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("canonical guardrail is enforced by the table constraints it backs", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    await client.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ('trip_abcdefgh','japan-demo','draft')");
    await assert.rejects(client.query(
      "INSERT INTO control_plane.plans(id,trip_id,kind,digest,status,desired) VALUES ('plan_camelcase','trip_abcdefgh','provision',$1,'draft',$2::jsonb)",
      [`sha256:${"f".repeat(64)}`, JSON.stringify({ accessToken: "ghp_RAWSECRET123" })],
    ));
    await assert.rejects(client.query(
      "INSERT INTO control_plane.plans(id,trip_id,kind,digest,status,desired) VALUES ('plan_fakeref01','trip_abcdefgh','provision',$1,'draft',$2::jsonb)",
      [`sha256:${"1".repeat(64)}`, JSON.stringify({ db_secret_ref: "postgresql://u:PASSWORD@h/db" })],
    ));
    await client.query(
      "INSERT INTO control_plane.plans(id,trip_id,kind,digest,status,desired) VALUES ('plan_version01','trip_abcdefgh','provision',$1,'draft',$2::jsonb)",
      [`sha256:${"2".repeat(64)}`, JSON.stringify({ app_version: "10.15.7", departure: "10.11.2025" })],
    );
    await assert.rejects(client.query(
      `INSERT INTO control_plane.intake_versions
         (id,trip_id,version,artifact_ref,digest,confirmed_at,schema_version,data)
       VALUES ('intk_unsafe01','trip_abcdefgh',1,'intake:test:unsafe',$1,now(),1,$2::jsonb)`,
      [`sha256:${"3".repeat(64)}`, JSON.stringify({ destination: { text: "Private endpoint 192.168.1.10" } })],
    ));
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("the SQL guardrail and the application guard agree on every shared fixture", { skip: !databaseUrl }, async () => {
  // The previous application-layer copy was transliterated by hand and drifted
  // from the SQL, carrying the same three defects. Both are now driven from one
  // fixture file, and disagreement on any single case fails here.
  const { unsafe, safe } = await loadCanonicalFixtures();
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);
    for (const [expected, fixtures] of [[false, unsafe], [true, safe]] as const) {
      for (const { label, document } of fixtures) {
        const result = await client.query("SELECT control_plane.canonical_json_is_safe($1::jsonb) AS safe", [JSON.stringify(document)]);
        const sql: boolean = result.rows[0].safe;
        const app = isCanonicalRecordSafe(document);
        assert.equal(sql, expected, `SQL disagrees with the fixture: ${label}`);
        assert.equal(app, sql, `application guard disagrees with SQL: ${label}`);
      }
    }
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("20260922060001 merges the two accounts an invited organizer used to end up with", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    // Everything up to and including the migration that introduced the split.
    const files = (await applyMigrations(client, migrationsDir));
    assert.ok(files.includes("20260922060001_one_organizer_per_address.sql"));

    // Rebuild, by hand, exactly what the old code left behind: an invited user
    // with no identity row owning the built trip, and a separately created
    // credentialed user for the SAME address, which is the only one that can
    // log in. This is the state migration 20260922060001 exists to repair.
    const digest = "sha256:" + "a".repeat(64);
    const invitedUser = "user_" + "1".repeat(32);
    const webUser = "user_" + "2".repeat(32);
    const tripId = "trip_" + "3".repeat(32);
    const tgDigest = "sha256:" + "b".repeat(64);

    await client.query(
      "INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active','Invited'), ($2,'active','Signed up')",
      [invitedUser, webUser]);
    await client.query(
      "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'ready_private')",
      [tripId, "draft-" + tripId.replace(/_/g, "-")]);
    await client.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')",
      ["memb_" + "4".repeat(32), tripId, invitedUser]);
    await client.query(
      "INSERT INTO control_plane.organizer_invitations(id, email_digest, user_id, trip_id, kind, language, invited_by) VALUES ($1,$2,$3,$4,'new','en','an operator')",
      ["invt_" + "5".repeat(32), digest, invitedUser, tripId]);
    await client.query(
      "INSERT INTO control_plane.telegram_organizer_links(id, user_id, telegram_subject_digest, verified_via) VALUES ($1,$2,$3,'enrollment_redemption')",
      ["tol_" + "6".repeat(32), invitedUser, tgDigest]);
    // The account they can actually log in with, holding the address.
    await client.query(
      "INSERT INTO control_plane.user_identities(id, user_id, provider, provider_subject_digest, verified_at) VALUES ($1,$2,'password',$3, now())",
      ["idnt_" + "7".repeat(32), webUser, digest]);
    await client.query(
      "INSERT INTO control_plane.password_credentials(user_id, email_digest, password_hash) VALUES ($1,$2,$3)",
      [webUser, digest, "scrypt:" + "c".repeat(40)]);

    // Re-run just the repair, as an upgrade of a database that already held it.
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20260922060001_one_organizer_per_address.sql'");
    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20260922060001_one_organizer_per_address.sql"]);

    // The trip now belongs to the account they log in with.
    const owner = await client.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'owner'", [tripId]);
    assert.deepEqual(owner.rows.map((r) => r.user_id), [webUser]);

    // The Telegram link moved with it, so the bot still finds their trip.
    const link = await client.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.telegram_organizer_links WHERE telegram_subject_digest = $1", [tgDigest]);
    assert.deepEqual(link.rows.map((r) => r.user_id), [webUser]);

    // The audit record still points at an account that owns something.
    const invitation = await client.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.organizer_invitations WHERE email_digest = $1", [digest]);
    assert.deepEqual(invitation.rows.map((r) => r.user_id), [webUser]);

    // The emptied account is marked rather than left looking like an organizer.
    const stale = await client.query<{ status: string }>(
      "SELECT status FROM control_plane.users WHERE id = $1", [invitedUser]);
    assert.equal(stale.rows[0].status, "deleted");

    // One identity for the address, and re-running changes nothing further.
    const identities = await client.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = 'password' AND provider_subject_digest = $1", [digest]);
    assert.deepEqual(identities.rows.map((r) => r.user_id), [webUser]);
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20260922060001_one_organizer_per_address.sql'");
    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20260922060001_one_organizer_per_address.sql"]);
    const afterRerun = await client.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'owner'", [tripId]);
    assert.deepEqual(afterRerun.rows.map((r) => r.user_id), [webUser]);
  } finally {
    client.release();
    await pool.end();
  }
});

test("20260922060001 gives an invited account with no rival an identity of its own", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    await applyMigrations(client, migrationsDir);

    const digest = "sha256:" + "d".repeat(64);
    const invitedUser = "user_" + "8".repeat(32);
    const tripId = "trip_" + "9".repeat(32);
    await client.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active','Invited')", [invitedUser]);
    await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'draft')",
      [tripId, "draft-" + tripId.replace(/_/g, "-")]);
    await client.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')",
      ["memb_" + "a".repeat(32), tripId, invitedUser]);
    await client.query(
      "INSERT INTO control_plane.organizer_invitations(id, email_digest, user_id, trip_id, kind, language, invited_by) VALUES ($1,$2,$3,$4,'new','en','an operator')",
      ["invt_" + "b".repeat(32), digest, invitedUser, tripId]);

    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20260922060001_one_organizer_per_address.sql'");
    await applyMigrations(client, migrationsDir);

    // The account they were invited into is now the address's canonical one, so
    // signing up later completes it instead of building a second organizer.
    const identities = await client.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = 'password' AND provider_subject_digest = $1", [digest]);
    assert.deepEqual(identities.rows.map((r) => r.user_id), [invitedUser]);
    const stale = await client.query<{ status: string }>("SELECT status FROM control_plane.users WHERE id = $1", [invitedUser]);
    assert.equal(stale.rows[0].status, "active");
  } finally {
    client.release();
    await pool.end();
  }
});

test("20261106130000 narrows every link that came from a dashboard one-time link to its own trip, restores of it included", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes("20261106130000_organizer_link_scope.sql"));
    // Un-apply it, so the rows below are what a database looked like BEFORE the column existed.
    await client.query("ALTER TABLE control_plane.telegram_organizer_trip_links DROP COLUMN binding_scope");
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20261106130000_organizer_link_scope.sql'");

    const user = "user_" + "1".repeat(32);
    const trip = "trip_" + "2".repeat(32);
    await client.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active','Owner')", [user]);
    await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'draft')", [trip, "scope-" + trip.replace(/_/g, "-")]);
    const digest = (c: string) => "sha256:" + c.repeat(64);
    const link = (id: string, d: string, via: string, restoredTo: string | null, live: boolean) => client.query(
      `INSERT INTO control_plane.telegram_organizer_trip_links
         (id, user_id, trip_id, telegram_subject_digest, verified_via, revoked_at, revoked_reason, restored_at, restored_by, restored_link_id)
       VALUES ($1,$2,$3,$4,$5, ${live ? "NULL" : "now()"}, ${live ? "NULL" : "'owner_unlinked'"},
               ${restoredTo ? "now()" : "NULL"}, ${restoredTo ? "$2" : "NULL"}, $6)`,
      [id, user, trip, digest(d), via, restoredTo]);
    // 'a': one-time link, unlinked, restored once. 'b': one-time link, restored, unlinked, restored again (a chain).
    // 'c': an ordinary redemption, unlinked, restored. 'd': a live one-time link. 'e': a live ordinary redemption.
    await link("otl_a1aaaaaaaa", "a", "dashboard_link_token", "otl_a2aaaaaaaa", false);
    await link("otl_a2aaaaaaaa", "a", "dashboard_restore", null, true);
    await link("otl_b1bbbbbbbb", "b", "dashboard_link_token", "otl_b2bbbbbbbb", false);
    await link("otl_b2bbbbbbbb", "b", "dashboard_restore", "otl_b3bbbbbbbb", false);
    await link("otl_b3bbbbbbbb", "b", "dashboard_restore", null, true);
    await link("otl_c1cccccccc", "c", "enrollment_redemption", "otl_c2cccccccc", false);
    await link("otl_c2cccccccc", "c", "dashboard_restore", null, true);
    await link("otl_d1dddddddd", "d", "dashboard_link_token", null, true);
    await link("otl_e1eeeeeeee", "e", "enrollment_redemption", null, true);

    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20261106130000_organizer_link_scope.sql"]);
    const scopes = await client.query<{ id: string; binding_scope: string }>("SELECT id, binding_scope FROM control_plane.telegram_organizer_trip_links ORDER BY id");
    assert.deepEqual(Object.fromEntries(scopes.rows.map((r) => [r.id, r.binding_scope])), {
      otl_a1aaaaaaaa: "trip", otl_a2aaaaaaaa: "trip",
      otl_b1bbbbbbbb: "trip", otl_b2bbbbbbbb: "trip", otl_b3bbbbbbbb: "trip",
      otl_c1cccccccc: "account", otl_c2cccccccc: "account",
      otl_d1dddddddd: "trip",
      otl_e1eeeeeeee: "account",
    });
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("20261114130000 backfills a trip's release from its latest executed provision plan, and trip_rollouts only closes its own row", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes("20261114130000_trip_rollouts.sql"));
    // Un-apply it, so the rows below are what a database looked like BEFORE the columns existed.
    await client.query("DROP TABLE control_plane.trip_rollouts");
    await client.query("DROP FUNCTION control_plane.trip_rollouts_guard()");
    await client.query("ALTER TABLE control_plane.trips DROP COLUMN current_release_id, DROP COLUMN previous_release_id");
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20261114130000_trip_rollouts.sql'");

    const digest = (c: string) => "sha256:" + c.repeat(64);
    for (const [id, rev] of [["rls_aaaaaaaa", "a"], ["rls_bbbbbbbb", "b"], ["rls_cccccccc", "c"]]) {
      await client.query(
        `INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status, promoted_to_available_at, promoted_by)
         VALUES ($1, $2, $3, 1, 1, 1, 'available', now(), 'test:fixture')`, [id, rev.repeat(40), digest(rev)]);
    }
    const trips = { executed: "trip_" + "1".repeat(32), failedjob: "trip_" + "2".repeat(32), approvedonly: "trip_" + "3".repeat(32), twice: "trip_" + "4".repeat(32), none: "trip_" + "5".repeat(32) };
    for (const [name, id] of Object.entries(trips)) {
      await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'ready_private')", [id, `backfill-${name}`]);
    }
    let n = 0;
    const plan = async (trip: string, release: string, status: string, job: string | null, ageDays: number) => {
      n += 1;
      const planId = `plan_${String(n).padStart(8, "0")}`;
      await client.query(
        `INSERT INTO control_plane.plans(id, trip_id, release_id, kind, digest, status, desired, created_at)
         VALUES ($1,$2,$3,'provision',$4,$5,'{}'::jsonb, now() - ($6 || ' days')::interval)`,
        [planId, trip, release, digest(String(n)), status, String(ageDays)]);
      if (job) {
        await client.query(
          `INSERT INTO control_plane.jobs(id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state, safe_error_code)
           VALUES ($1,$2,$3,'provision',$4,$5,$6,$7)`,
          [`job_${String(n).padStart(8, "0")}`, trip, planId, `idem-${n}`, `corr_${String(n).padStart(8, "0")}`, job, job === "failed" ? "FAKE_FAILURE" : null]);
      }
    };
    await plan(trips.executed, "rls_aaaaaaaa", "executed", "succeeded", 1);
    await plan(trips.failedjob, "rls_aaaaaaaa", "executed", "failed", 1);
    await plan(trips.approvedonly, "rls_aaaaaaaa", "approved", "succeeded", 1);
    await plan(trips.twice, "rls_aaaaaaaa", "executed", "succeeded", 5);
    await plan(trips.twice, "rls_bbbbbbbb", "executed", "succeeded", 1);

    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20261114130000_trip_rollouts.sql"]);
    const rows = await client.query<{ slug: string; current_release_id: string | null; previous_release_id: string | null }>(
      "SELECT slug, current_release_id, previous_release_id FROM control_plane.trips ORDER BY slug");
    assert.deepEqual(Object.fromEntries(rows.rows.map((r) => [r.slug, r.current_release_id])), {
      "backfill-approvedonly": null,
      "backfill-executed": "rls_aaaaaaaa",
      "backfill-failedjob": null,
      "backfill-none": null,
      "backfill-twice": "rls_bbbbbbbb",
    });
    assert.ok(rows.rows.every((r) => r.previous_release_id === null), "previous_release_id has nothing to be read from, so it is never backfilled");

    // A rollout row: written running, closed once, then frozen.
    const insert = (id: string) => client.query(
      `INSERT INTO control_plane.trip_rollouts(id, trip_id, from_release_id, to_release_id, steps, result, actor, plan_digest)
       VALUES ($1,$2,'rls_aaaaaaaa','rls_bbbbbbbb','["site","bridge"]'::jsonb,'running','cli:tester',$3)`, [id, trips.executed, digest("d")]);
    await insert("rollout_aaaaaaaa");
    await assert.rejects(insert("rollout_bbbbbbbb"), /trip_rollouts_one_running_idx/, "one running rollout per trip");
    await assert.rejects(
      client.query("UPDATE control_plane.trip_rollouts SET to_release_id = 'rls_cccccccc' WHERE id = 'rollout_aaaaaaaa'"),
      /only result, failed_step and finished_at close a row/);
    await assert.rejects(
      client.query("UPDATE control_plane.trip_rollouts SET result = 'ok' WHERE id = 'rollout_aaaaaaaa'"),
      /trip_rollouts_finished_when_closed/, "closing without finished_at is refused");
    await client.query("UPDATE control_plane.trip_rollouts SET result = 'failed', failed_step = 'bridge', finished_at = now() WHERE id = 'rollout_aaaaaaaa'");
    await assert.rejects(
      client.query("UPDATE control_plane.trip_rollouts SET result = 'ok', failed_step = NULL WHERE id = 'rollout_aaaaaaaa'"),
      /already closed/);
    await assert.rejects(client.query("DELETE FROM control_plane.trip_rollouts WHERE id = 'rollout_aaaaaaaa'"), /never deleted/);
    await insert("rollout_bbbbbbbb"); // the previous one is closed, so the trip may run another
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("20261116120000 adds nullable public_host and upstream_url; a row from before behaves as today; the name is a lowercase DNS name, unique", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes("20261116120000_runtime_route_hosts.sql"));
    // Un-apply it, so the row below is what a route looked like BEFORE the columns existed.
    await client.query("DROP INDEX control_plane.runtime_routes_public_host_key");
    await client.query("ALTER TABLE control_plane.runtime_routes DROP CONSTRAINT runtime_routes_public_host_dns, DROP COLUMN public_host, DROP COLUMN upstream_url");
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20261116120000_runtime_route_hosts.sql'");
    const trip = (n: number) => `trip_${String(n).repeat(32)}`;
    for (const n of [1, 2, 3]) await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'ready_private')", [trip(n), `route-host-${n}`]);
    await client.query("INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state) VALUES ($1,'route_beforehosts1','ready')", [trip(1)]);

    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20261116120000_runtime_route_hosts.sql"]);
    const earlier = await client.query("SELECT route_ref, state, public_host, upstream_url FROM control_plane.runtime_routes WHERE trip_id = $1", [trip(1)]);
    assert.deepEqual(earlier.rows, [{ route_ref: "route_beforehosts1", state: "ready", public_host: null, upstream_url: null }], "an old row is untouched and has no host route");

    const insert = (n: number, host: string | null) => client.query(
      "INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state, public_host, upstream_url) VALUES ($1,$2,'ready',$3,'http://192.0.2.10:8080')", [trip(n), `route_hostcase000${n}`, host]);
    await insert(2, null); // many rows may have no host
    await client.query("DELETE FROM control_plane.runtime_routes WHERE trip_id = $1", [trip(2)]);
    for (const bad of ["Mixed.example.test", "under_score.example.test", "single", "-lead.example.test", "trail-.example.test", "a..example.test", "a.example.test.", `${"x".repeat(64)}.example.test`, "has space.example.test", ""]) {
      await assert.rejects(insert(2, bad), /runtime_routes_public_host_dns/, `refuses ${JSON.stringify(bad)}`);
    }
    await insert(2, "alpha.example.test");
    await assert.rejects(insert(3, "alpha.example.test"), /runtime_routes_public_host_key/, "one name, one trip");
    await insert(3, "beta.example.test");
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("20261116140000 adds runtime_routes.trip_key: a route from before holds the shared key, and only shared or derived is accepted", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes("20261116140000_runtime_route_trip_key.sql"));
    // Un-apply it, so the row below is what a route looked like BEFORE the column existed.
    await client.query("ALTER TABLE control_plane.runtime_routes DROP COLUMN trip_key");
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20261116140000_runtime_route_trip_key.sql'");
    const trip = (n: number) => `trip_${String(n).repeat(32)}`;
    for (const n of [1, 2]) await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'ready_private')", [trip(n), `route-key-${n}`]);
    await client.query("INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state) VALUES ($1,'route_beforekeys001','ready')", [trip(1)]);

    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20261116140000_runtime_route_trip_key.sql"]);
    const earlier = await client.query("SELECT route_ref, state, trip_key FROM control_plane.runtime_routes WHERE trip_id = $1", [trip(1)]);
    assert.deepEqual(earlier.rows, [{ route_ref: "route_beforekeys001", state: "ready", trip_key: "shared" }], "every route that exists holds the shared key");
    // An older worker's INSERT, which does not name the column, still works and lands on the default.
    await client.query("INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state) VALUES ($1,'route_olderworker01','ready')", [trip(2)]);
    assert.equal((await client.query("SELECT trip_key FROM control_plane.runtime_routes WHERE trip_id = $1", [trip(2)])).rows[0].trip_key, "shared");
    await client.query("UPDATE control_plane.runtime_routes SET trip_key = 'derived' WHERE trip_id = $1", [trip(2)]);
    for (const bad of ["legacy", "", "SHARED"]) {
      await assert.rejects(client.query("UPDATE control_plane.runtime_routes SET trip_key = $2 WHERE trip_id = $1", [trip(2), bad]), /runtime_routes_trip_key_check/);
    }
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("20261201100000 gives every trip that exists the policy `organizers`, a fresh trip the same, and the CHECK refuses any other value", { skip: !databaseUrl }, async () => {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes("20261201100000_companion_rename_policy.sql"));
    // Un-apply it, so the trips below are what a database looked like BEFORE the column existed.
    await client.query("ALTER TABLE control_plane.trips DROP COLUMN companion_rename_policy");
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20261201100000_companion_rename_policy.sql'");
    for (const name of ["a", "b"]) {
      await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1,$2,'ready_private')", [`trip_${name.repeat(8)}`, `before-${name}`]);
    }

    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20261201100000_companion_rename_policy.sql"]);
    await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ('trip_cccccccc','after-c','draft')");
    const rows = await client.query<{ slug: string; companion_rename_policy: string }>("SELECT slug, companion_rename_policy FROM control_plane.trips ORDER BY slug");
    assert.deepEqual(Object.fromEntries(rows.rows.map((r) => [r.slug, r.companion_rename_policy])), { "after-c": "organizers", "before-a": "organizers", "before-b": "organizers" });

    await client.query("UPDATE control_plane.trips SET companion_rename_policy = 'everyone' WHERE id = 'trip_aaaaaaaa'");
    for (const bad of ["", "Everyone", "owner", "anyone", "organizers "]) {
      await assert.rejects(client.query("UPDATE control_plane.trips SET companion_rename_policy = $1 WHERE id = 'trip_bbbbbbbb'", [bad]), /companion_rename_policy_check/, JSON.stringify(bad));
    }
    await assert.rejects(client.query("UPDATE control_plane.trips SET companion_rename_policy = NULL WHERE id = 'trip_bbbbbbbb'"), /not-null|null value/i);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});

test("20261210120000 adds map_snapshots.places: a picture from before reads NULL (a PNG-only map), the column holds an array of at most eight, and the header says compatible", { skip: !databaseUrl }, async () => {
  const header = (await readFile(`${migrationsDir}/20261210120000_map_snapshot_places.sql`, "utf8")).split("\n")[0]!;
  assert.match(header, /^-- rollback: compatible — /);
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes("20261210120000_map_snapshot_places.sql"));
    // Un-apply it, so the row below is a map as it was stored BEFORE the column existed.
    await client.query("ALTER TABLE control_plane.map_snapshots DROP COLUMN places");
    await client.query("DELETE FROM public.control_plane_schema_migrations WHERE version = '20261210120000_map_snapshot_places.sql'");
    await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ('trip_mapplaces1','map-places','ready_private')");
    await client.query("INSERT INTO control_plane.map_snapshots(id, trip_id, png, status, expires_at) VALUES ($1, 'trip_mapplaces1', '\\x89504e47', 'ok', now() + interval '1 day')", [`map_${"a".repeat(24)}`]);
    assert.deepEqual(await applyMigrations(client, migrationsDir), ["20261210120000_map_snapshot_places.sql"]);
    const before = await client.query("SELECT places FROM control_plane.map_snapshots");
    assert.equal(before.rows[0].places, null);
    const insert = (id: string, places: unknown) => client.query("INSERT INTO control_plane.map_snapshots(id, trip_id, png, places, expires_at) VALUES ($1, 'trip_mapplaces1', '\\x00', $2::jsonb, now())", [id, JSON.stringify(places)]);
    await insert(`map_${"b".repeat(24)}`, [{ n: 1, name: "A", lat: 1, lng: 2 }]);
    await assert.rejects(insert(`map_${"c".repeat(24)}`, Array.from({ length: 9 }, (_, i) => ({ n: i }))), /map_snapshots_places_check/);
    await assert.rejects(insert(`map_${"d".repeat(24)}`, { n: 1 }), /map_snapshots_places_check/);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});
