# Owner dashboard: provider keys, model per functionality, fallback chains

Status: in build (PR #922), draft of 2026-12-19. Build authorised by Dror's task of 2026-12-19 on the recommended defaults below; the five decisions are still his to make · Issue: (to file) · Track: T-owner · Size: L · Tier: High
Security path: yes (owner auth surface, stored provider credentials) · Migration: yes (compatible) · Live-trip behaviour: no, until the owner saves a key or a chain

This is a first cut of slice S3 of `x-owner-dashboard.md` ("Model bindings in the DB; settings page"), narrowed to
**one global setting per functionality**, plus two things S3 did not have: provider credentials and chains longer than
one hop. Per-trip and per-user bindings, strategy profiles, limits and `@latest` stay in S3.

## Decisions for Dror

Each has a recommended default. The build follows the defaults, and each is isolated so a different answer changes one
module, not the design.

| # | Decision | Recommended (built) | Alternative |
|---|---|---|---|
| D1 | **Where provider keys live** | In the control-plane database, sealed with AES-256-GCM (the primitive organizer addresses and photo-library credentials already use) under a key named by a secret reference in `MODEL_CREDENTIAL_KEY_REF`. A stored key wins over the environment's; with nothing stored the environment's key serves as today. | Keep keys only in the deployment's env files and make the page read-only status. No key ever passes through the browser, but replacing one still needs a shell. |
| D2 | **How a change reaches a companion (Hermes profile)** | Not built in this PR. Proposed: the chain is saved as desired state; the existing companion step of the rollout reads it and writes only `model` and `fallback_providers` into the profile, then restarts that gateway; the page shows "pending on N trips". It needs one change to the installer's merge (today the existing profile wins, so a template change never reaches a running companion). | The page restarts companions itself. Refused as a default: the API has no shell on the host, and restarting gateways under live conversations is a deploy. |
| D3 | **Connecting Codex** | Status only. The page shows whether the relay holds a Codex login and names the existing device-login command. Codex's login rotates single-use refresh tokens, so pasting an `auth.json` copied from another machine locks one of the two holders out (already on record for this account). | Store an OpenAI API key and hand it to Codex: metered billing instead of the subscription. |
| D4 | **When a chain moves to the next entry** | Only on a quota or rate limit, after the entry's own retry (decision 48's rule, unchanged). A broken or misconfigured entry still fails loudly. `interpret` may now be given a chain because this request asks for one per functionality, but it ships with none, and the page warns on it: a model swap in the middle of an interview is the 2026-09-07 failure. | Also move on "credential rejected" and "provider unavailable". More resilient; hides a broken first entry. |
| D5 | **Who may write a provider key** | A signed-in owner session only (password and TOTP). An owner API key, even act-scoped, is refused: a leaked script key must not be able to replace the provider credentials. Chains may be changed with an act-scoped key. | Act-scoped keys may write credentials too (spec `x-owner-dashboard.md` AC-8 read literally). |

Also to confirm:

- **The default chain** (Dror, 2026-12-19): Claude Sonnet, then Luna, then Claude Haiku over OpenRouter. Built as
  `anthropic claude-sonnet-5-5` → `openai-codex gpt-6-luna` → `openrouter anthropic/claude-haiku-5.5` for new companions,
  and offered as the "recommended chain" preset on every relay functionality. `gpt-6.2-astra`, direct Claude Haiku and
  `minimax/minimax-m3` leave the default and stay selectable. Two things to know: `gpt-6-luna` is the newest Luna the Codex
  catalogue lists (the repo's measured one is `gpt-5.6-luna`), and a Sonnet-first companion pays a failed first hop on every
  turn whenever the Anthropic account has no credit. The companion's `delegation` model is not part of this change.
- **Existing companions keep their current model** until D2 is built.

## Problem

- A provider key is replaced by editing an env file on the host and recreating a container. The 2026-12-03 credit outage
  was found from logs.
- Which model serves a relay task can be changed without a restart, but only from the super admin's Telegram `/model`
  command (`control-plane/api/src/model-task-settings.ts`), one binding per task, and an override drops the fallback.
- A fallback is one hop, set in the environment, and exists only for document reading and the group judge
  (`quotaFallbackRunner` in `model-runner.ts`).
- The owner dashboard has no page for any of it (slice S3 is not built).

## Behaviour

A new owner page, **Models**, with two parts.

**Providers.** One card per provider: Anthropic (API key), OpenRouter (API key), Claude CLI (the token from
`claude setup-token`), Codex (status only, D3). A card shows: connected or not, as the relay last reported it; where the
credential in force comes from (saved here, the environment, none); the last four characters of a saved one; who saved it
and when. The owner may save a new value, test the saved one, or remove it. A saved value is never shown again.
An API key is checked against its provider before it is stored; a key the provider refuses is not stored.

**Functionalities.** Every place a model is chosen, in three groups:

| Group | Functionality (task id) | Editable here in this cut |
|---|---|---|
| Relay | Interview: understand an answer (`interpret`) · Documents: what does it answer (`extract_intake`) · Documents: day by day (`extract_itinerary`) · Photos and scans (`read_image`) · Group chat: is this for the assistant (`group_judge`) | Yes: a chain of 1 to 4 entries, each a runner and a model |
| Control plane | Plan review (`plan_review`) | No: environment only; shown with its binding |
| Companions and agents | Companion chat, and its scheduled jobs, which run on the same model (`companion`) · Companion delegation · Interview agent (fallback path) · Document extraction agent · Fleet monitor | No (D2): shown with where each is set |

For an editable functionality the owner sets the first entry and up to three fallbacks, reorders them, applies the
recommended chain, or goes back to the environment's default. The row shows where the chain in force comes from (saved
here or the environment) and, from the usage ledger, what last served it and whether a fallback was used.

A saved chain reaches the relay within 30 seconds with no restart. A call in flight finishes on the model it started on.

The owner pages also get a restyle: grouped navigation, cards, status pills and consistent tables, scoped to the owner
route tree. Organizer pages do not change.

## Acceptance criteria

- AC-1 `GET /v1/owner/models/providers` returns, per provider, `configured`, `source`, `hint` (last four), `changedAt`,
  `changedBy` and the relay's last status. No response of any owner route, no audit row, no history row and no log line
  contains a stored credential or any part of it other than the four-character hint.
- AC-2 `PUT /v1/owner/models/providers/:provider/credential` stores the value sealed; the database row holds no plaintext.
  With no credential key configured it answers 503 `CREDENTIAL_KEY_MISSING` and stores nothing.
- AC-3 An API key the provider refuses is not stored (422 `KEY_REJECTED`). A provider that cannot be reached stores nothing
  (502 `PROVIDER_UNREACHABLE`) unless the request says `skipVerify: true`, which is audited.
- AC-4 Credential writes and removals need an owner session with a valid CSRF token and Origin. Each of these is refused:
  another host, no session, an organizer session, the admin API key, an owner API key of either scope, a missing or wrong
  CSRF token.
- AC-5 Every save, removal, test and chain change is one audit row: actor, provider or task, outcome. Never a value.
- AC-6 `PUT /v1/owner/models/functions/:task` saves a chain of 1 to 4 `{runner, model}` entries for an editable task and
  refuses: an unknown or non-editable task, an unknown runner, a forbidden model, a duplicate entry, a fifth entry. It needs a session or
  an act-scoped key; a read-scoped key is refused.
- AC-7 The relay serves a task from its saved chain: the first entry answers; on a quota limit the next entry is asked, in
  order; any other failure of an entry is returned as it is; when the last entry is quota-limited that is the result. The
  result says a fallback was used.
- AC-8 The Telegram `/model` command still works. It sets the first entry and clears the fallbacks, as before.
- AC-9 `DELETE /v1/owner/models/functions/:task` returns the task to the environment's binding, fallback included.
- AC-10 A credential saved for a provider is used by the relay within 30 seconds in place of the environment's, and a
  removed one falls back to the environment's. A relay with no credential key configured behaves exactly as today.
- AC-11 The page never puts a credential in the DOM after saving, uses a password field that the browser does not
  autofill, and asks before removing.
- AC-12 A new companion profile is rendered with the default chain named above.

How the build answers three things the criteria leave open: a saved chain with an entry the relay cannot build (no
credential for its runner) is not put in force at all, the task stays on the environment's binding, and the page says so
once the relay has had two polls to pick it up; the saved-credential check reads only the provider's status code, never a
body; a test of a saved key is limited to one per provider per ten seconds, and saving to six per provider per minute.

From the boundary review (2026-12-19), now part of the contract: a credential the owner removes is not sent again, even
when nothing is left to build a binding from (the task then answers "not configured" until a credential is saved or set);
the Codex isolation check covers a Codex entry anywhere in a chain, not only first; a Hermes entry names a profile by a
plain name, never a path; the group judge takes one fallback, not three, because it waits for its first entry and one
more; an entry that is out of credit ("credit balance is too low") counts as a limit, so the chain moves on; any variant of a router that picks the model itself is refused; a saved value is removed from
a failed call's error text before it can be logged; what the relay reports is shown only where it is shaped like a
runner and a model.

## Contracts

**Configuration.** `MODEL_CREDENTIAL_KEY_REF`, a secret reference to 32 random bytes written base64 (the photo-library
key's format), in the environment of the API and of the relay; both must resolve the same key. Unset: no credential is
stored or read, and the chain routes still work. A reference that does not resolve to a key is also "off", said once in
the log without the value. Environment and not the architecture profile, as the model runner's own settings are: an older
release refuses a profile key it does not know, so a profile key would have to be removed before a rollback.

**Migration** `20261219100000_owner_model_settings.sql`, `-- rollback: compatible`:

- `model_provider_credentials (provider PK, kind, sealed, hint, changed_by, changed_at)`; `provider` and `kind` from
  closed lists; `hint` at most four characters.
- `model_runtime_reports (reporter PK, report jsonb, reported_at)`: what the relay last said about itself, once per
  poll: per provider, whether it holds a credential and from where; per task, the binding in force. The API holds neither
  the relay's environment nor its logins, so the page reads them here. Never a credential.
- `model_task_settings` and `model_task_setting_history` gain `fallbacks jsonb NOT NULL DEFAULT '[]'`. One store, not two:
  the chain is the existing binding plus its fallbacks, so `/model`, the 30-second poll and the history keep working.

**Routes** (all under the existing host gate and `guard`):

| Route | Need |
|---|---|
| `GET /v1/owner/models/providers` · `GET /v1/owner/models/functions` | read |
| `PUT` · `DELETE /v1/owner/models/providers/:provider/credential` · `POST …/:provider/test` | session, mutation |
| `PUT` · `DELETE /v1/owner/models/functions/:task` | act, mutation |

New audit actions: `owner.read.models`, `owner.model_credential.set`, `.removed`, `.tested`, `owner.model_chain.set`,
`.cleared`.

**Files expected to change:** `control-plane/db/migrations/` (one new), `control-plane/api/src/`: `owner-routes.ts`,
`owner-auth.ts` (audit union), `config.ts`, `model-task-settings.ts`, `model-runner.ts` (chain of quota hops; an
environment overlay for credentials), `relay/server.ts`, new `model-credentials.ts` and `owner-models.ts`;
`web/src/owner/` (new `ModelsPage.tsx`, client, styles); `profile-templates/familytrip-companion/` (default chain);
`control-plane/deployment/` compose and example env (the two variables passed through, no value).

## How a change reaches each consumer

| Consumer | Chain | Credential |
|---|---|---|
| Relay | Read from the database every 30 s; no restart | Unsealed in the relay's memory on the same poll; handed to a model child process through its allow-listed environment only, never on a command line |
| Interview MCP sidecar, plan review (API process) | Environment, as today | Environment, as today |
| Companions and other Hermes profiles | Not from this page yet (D2). Today: the profile's own `config.yaml`, which a rollout does not overwrite | Hermes' own credential store on the host, as today |

Switching the credential store on is an environment change (`MODEL_CREDENTIAL_KEY_REF` and its key), so the API and the
relay are recreated once, as for any environment or profile change. After that nothing on this page needs a restart.

## Non-goals

Per-trip and per-user bindings, strategy profiles, limits, `@latest` (the rest of S3). Writing Hermes profiles or Hermes'
credential store (D2). A device-login flow in the browser. A live model catalogue: runners and models are a suggested
list plus free text, validated by shape.

## Test plan

- Database suites in an own `cptest_<name>` database: the AC-4 refusal matrix through `app.inject`; the secrecy sweep of
  AC-1 over response bodies, `audit_events`, both tables and captured log lines, with a marker credential; seal and unseal;
  chain validation; the `/model` command after the migration.
- Unit: the chain runner per AC-7, each failure kind; the credential overlay per AC-10.
- Web: the page with a stubbed `fetch` (AC-11).
- Template tests for AC-12.
- Boundary review with live request and response for AC-1 and AC-4.
