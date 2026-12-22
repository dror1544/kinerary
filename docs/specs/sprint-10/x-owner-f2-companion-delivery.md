# Owner dashboard F2: a saved model chain reaches the companions

Status: in build (PR #926). Dror, 2026-12-21: "start F2 after 925 merges" (slice F2 of `x-owner-dashboard-full.md`). Built on the
recommended answers to N1 and D2; N2 is left out (see "Not in this slice") · Issue: (to file) · Track: T-owner · Size: L · Tier: High
Security path: yes (owner routes; the companion host's installer; a Hermes profile name must not leave the control plane) · Migration: yes (compatible) · Live-trip behaviour: a profile is written only when the delivery switch is on AND the owner has saved a chain; the read-only model reading starts with the deploy

## Problem

A companion's model lives in its own Hermes profile (`config.yaml`: `model`, `fallback_providers`, `delegation`).

- The owner's Models page can say which model answers the relay's functionalities. It cannot say which model a
  companion runs, and it cannot change one.
- A template change never reaches a running companion: the installer's overlay merge lets the profile's own top-level
  keys win (`scripts/companion-install-host.sh`, `merge_overlay`), and on a re-render the merge only runs when the render
  changed a file.
- Nothing in the control plane records what a profile is configured to run. The Models page shows the last model that
  *served* a companion call, which is traffic, not configuration.

Correction to the full spec: a new companion does **not** get the host's root profile's model any more. The installer
deletes the seeded `config.yaml` and the template's chain is merged in (`render_profile.py`, `install`).

## Decisions this is built on

| | Decision | Built as | Owner's answer |
|---|---|---|---|
| N1 | May the page start a companion rollout itself? | No. The page saves and shows "pending"; the rollout's companion step delivers, one command per trip. | recommended default, not yet answered |
| D2 | How does a change reach a companion? | The companion step writes only the model keys into the profile, keeps a copy, and the step's own gateway restart makes it live. | recommended default, not yet answered |
| N2 | How do provider keys reach Hermes? | **Not built.** See below. | open |

## Behaviour

1. **Desired state.** The owner saves one chain for all companions (1 to 4 entries, each a Hermes provider and a model)
   and, optionally, one delegation model. Saving restarts nothing. Removing the saved chain returns to "nothing wanted":
   companions keep whatever they run.
2. **Nothing saved means nothing written.** With no saved chain a companion step leaves `config.yaml` byte-identical.
   This is what protects a live companion's hand-set model from being replaced by a default at the first rollout.
3. **Delivery is one part of the companion step**, behind a deployment switch, off by default
   (`KINERARY_COMPANION_MODEL_DELIVERY=1` in the rollout's environment). Off: the step is exactly today's step, and no
   new request reaches the installer. On:
   1. the step reads the desired state from the control plane database;
   2. after the re-render and before the gateway restart, it asks the installer to write the chain;
   3. after the restart it reads the profile back and records what it holds.
4. **The write** changes exactly three top-level keys of `config.yaml` and no other:
   - `model` becomes `{default, provider}` of the first entry. Other keys of the old block (`base_url`, `api_mode`, …)
     go, because they belong to the old provider (a live profile was found with an Anthropic model and a Codex `base_url`);
   - `fallback_providers` becomes the remaining entries as `{provider, model}`, or is removed when there are none;
   - `delegation`, only when a delegation model is saved: its `model` and `provider` are set, `base_url`, `api_key` and
     `api_mode` are emptied where present, every other key of the block (limits, toggles) is kept. No delegation saved:
     the block is not touched.
   `config.yaml` is copied to `~/.hermes/profile-backups/<profile>/model-<stamp>/config.yaml` first (mode 600, the newest
   three such copies kept). A profile that already holds the desired values is not written and not copied.
5. **The installer checks the request itself.** The database is not trusted on the companion host:
   - providers from a closed list: `anthropic`, `openai-codex`, `openrouter`;
   - a model is `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$`; 1 to 4 chain entries; no entry twice;
   - **every provider named must hold a credential in Hermes on that host** (an entry in the credential pool of
     Hermes' own store; presence only, no value is read into a variable that is printed or passed on). A chain naming a
     provider with no credential is refused with nothing written: an unreachable first entry is a failed round trip on
     every turn, and Hermes falls through silently.
   - YAML is read and written with a YAML library by a trusted interpreter (the one `merge_overlay` uses), never by
     text substitution. No trusted interpreter: refused, nothing written.
6. **"Written" is not "in force".** The gateway reads its model at start. When the restart is declined because a turn
   is in flight, the profile is written, the trip is recorded as written and not restarted, and it stays pending.
7. **A refused profile stays pending, with the reason.** When the step's check refuses the profile (edited in place, or
   of unknown provenance) nothing is written, model included, and the reason is recorded for the page. With
   `--overwrite-edited-companion` the step proceeds as today and the model is delivered.
8. **What each companion runs is read from its profile**, not assumed (AC-20), in two places through one read request:
   - the companion step, after its restart;
   - the worker's companion sweep, on each run, for every profile it knows. So a trip that was never rolled shows its
     real model too.
9. **The Models page**, section "Companions":
   - the saved chain and delegation, editable (session or an `act` key, like the other chains), with "Use the
     recommended chain" and "Remove";
   - one line per live trip with a companion: the chain its profile holds, when that was read, and a state:
     `matches`, `pending` (differs, never delivered), `written, restart waiting`, `refused: edited profile`,
     `refused: provider not signed in on the host`, `not read` (with F1's reason);
   - the count of pending trips, and the sentence that delivery is the rollout's companion step. No button restarts
     anything.
10. **A new companion** is installed with the template's chain, as today, and shows as pending when the saved chain
    differs; the first companion step delivers. (The full spec asked for "rendered with the desired chain"; the install
    request is the handoff itself and a renderer refuses a key it does not know, so this needs its own change. Lead's
    choice, flagged.)

## Not in this slice

- **N2, provider keys into Hermes.** Hermes keeps its own credential store on the companion host. Feeding it from the
  sealed store means a host-side script holds the sealed store's key, and the non-interactive form of `hermes auth add`
  is not verified against the pinned Hermes. Behaviour 5's sign-in check is what stands in: a chain cannot be
  delivered to a host where its providers are not signed in.
- Per-trip or per-account chains (F3). A companion restart from the page (N1). Interview, extraction and monitor
  profiles: they keep their own settings.

## Contracts

### Database (migration `20261221100000_companion_model_delivery.sql`, `-- rollback: compatible`)

```
companion_model_desired        one row at most (id boolean PRIMARY KEY DEFAULT true CHECK (id))
  chain       jsonb NOT NULL    [{"provider","model"}, …]  1..4, array, <= 2 KiB
  delegation  jsonb             {"provider","model"} or NULL
  updated_at  timestamptz NOT NULL
  updated_by  text NOT NULL     owner user id or key id, as the audit row names it

companion_model_states         what a profile holds; written by the sweep and by the rollout
  profile     text PRIMARY KEY  same CHECK as companion_usage_reads.profile; never served
  trip_id     text              same CHECK; NULL when no single live trip names the profile
  status      text NOT NULL     'ok' | 'absent' | 'refused' | 'unsupported' | 'unreadable'
  chain       jsonb             as read, shape-checked, NULL unless status = 'ok'
  delegation  jsonb             {"provider","model"} or NULL
  read_at     timestamptz NOT NULL

companion_model_deliveries     the last delivery attempt per profile; written by the rollout only
  profile     text PRIMARY KEY
  trip_id     text NOT NULL
  outcome     text NOT NULL     'applied' | 'unchanged' | 'written_not_restarted' | 'refused_edited'
                                | 'refused_unknown_provenance' | 'refused_provider_not_signed_in' | 'refused_invalid' | 'failed'
  wanted      jsonb NOT NULL    {"chain", "delegation"} the request carried
  at          timestamptz NOT NULL
```

Pending for a trip = a chain is saved AND (no `ok` state, OR the state's chain differs from the saved chain, OR a saved
delegation differs from the state's, OR the last delivery is `written_not_restarted` for the saved values).

### Installer requests (`scripts/companion-install-host.sh`)

Two new kinds in the closed list.

- `companion_model_read`: `{"record_type","schema_version":1,"profiles":[name…]}`, same list rules as
  `companion_usage_read`. Read-only. Answer: one stdout line per profile,
  `MODEL <name> <status> <json>`, json = `{"chain":[…],"delegation":{…}|null}` re-serialised from shape-checked values
  (an entry that fails the shape is dropped and the status is `unreadable`), last line `MODEL_READ <count>`. Open to
  the worker's forced command: it returns provider and model names only.
- `companion_model_apply`: `{"record_type","schema_version":1,"profile":{"name"},"wanted":{"chain":[…],"delegation":{…}|null}}`.
  Refused unless `KINERARY_RELEASE_TREE` is set, like a re-render (so the worker's key cannot use it), unless the
  profile carries the provenance marker, is not a symlink and is not on the deny list. Last stdout line:
  `MODEL_APPLY <name> applied|unchanged|refused_provider_not_signed_in|refused_invalid`. Never restarts anything.
  A chain or a `config.yaml` the installer will not work with is a verdict (exit 0), so the rollout can record why;
  a guard that fails (no release tree, deny list, symlink, no marker, no trusted interpreter) is a refusal with exit 2,
  which the rollout records as `failed`.
- The read accepts any provider shaped `^[a-z0-9][a-z0-9-]{0,39}$` (a profile may run one the owner cannot save) and at
  most eight fallbacks; the write uses the closed list.

### Rollout (`scripts/trip-rollout.py`)

- `KINERARY_COMPANION_MODEL_DELIVERY` (`1` = on; anything else off). Off: no new SQL, no new request.
- On: read `companion_model_desired`; none saved: say so, write nothing to the profile, still read and record the state.
- Shape-check what the database returned before sending it; a row that fails is a failed step, nothing written.
- Order: check, dry run, re-render, **model apply**, refresh (restart), **model read**, record state and delivery.
  Refusals and a declined restart are recorded before the step fails, so the page can say why.
- The profile name goes to the database as a psql variable, like every other value.
- After an `applied` write, any failure of the restart step is recorded as `written_not_restarted`: staying pending is
  the safe direction. A refusal at the apply fails the step after the re-render and before the restart.
- A failed read-back is said loudly and does not fail the step; the delivery is still recorded.

### Owner API (`control-plane/api/src/owner-models.ts`)

- `GET /v1/owner/models/companions` (read): `{desired: {chain, delegation, updatedAt} | null, recommended, providers,
  trips: [{tripId, tripName, state, chain, delegation, readAt, reason}], pending, unassigned}`. No profile name, in any
  field. A stored chain or state that fails the shape check is served as `not read`, never raw.
  A saved chain that fails its own check is said loudly, not served as "nothing saved": `desired` is null,
  `desiredProblem` is `saved_chain_invalid`, and every trip is `refused_invalid` (the rollout fails on the same row).
  `state` is one of `matches`, `pending`, `written_restart_waiting`, `refused_edited`, `refused_unknown_provenance`,
  `refused_provider_not_signed_in`, `refused_invalid`, `failed`, `not_read`, `nothing_wanted`. `reason` is the host's
  closed status word, or `not_checked` (no reading yet) or `saved_chain_invalid`.
- A delivery row counts only when its `wanted` equals the values saved now, so a refusal for an earlier chain does not stick.
- `PUT /v1/owner/models/companions` (act; CSRF and Origin for a session): `{chain, delegation?}`, validated with the same
  closed list and shapes as the installer. `DELETE` (act) removes the saved chain.
- Audit: `owner.models.companions.set` / `.clear`, outcome only, never a value beyond provider and model names. The
  existing save rate limit applies.

### Worker (`control_plane_worker/companion_usage.py`)

The sweep sends `companion_model_read` for the profiles it already resolves and upserts `companion_model_states`
(rows for profiles no longer known are deleted, as `_store_statuses` does). An installer that does not know the request
(an older host) answers with a refusal: every profile is stored as `unsupported`, the sweep's usage reading is unaffected.

## Acceptance criteria

- AC-1 With the switch off, the companion step's requests to the installer and its SQL are identical to main's.
- AC-2 With the switch on and nothing saved, `config.yaml` is byte-identical after the step and a state row is written.
- AC-3 (AC-19) After a delivery, `model`, `fallback_providers` and `delegation` equal the saved values as specified in
  Behaviour 4; every other top-level key parses to the same value and keeps its order; a copy of the previous file exists.
- AC-4 A chain with a provider outside the list, a malformed model, more than four entries or a provider with no
  credential on the host is refused by the installer with `config.yaml` byte-identical, whatever the database says.
- AC-5 `companion_model_apply` without `KINERARY_RELEASE_TREE` is refused; `companion_model_read` is not.
- AC-6 A declined restart records `written_not_restarted` and the page shows the trip as pending.
- AC-7 (AC-20) A trip never rolled shows the chain its profile holds, from the sweep, and `pending` when it differs.
- AC-8 An edited profile is not written and is recorded as `refused_edited`.
- AC-9 The three routes are owner-only (same caller matrix as `/v1/owner/models/functions`); no response of any owner
  route contains a Hermes profile name; PUT and DELETE need `act` and, for a session, CSRF and Origin.
- AC-10 Every save and removal is one audit row.
- AC-11 The Models page shows the saved chain, the per-trip list with its states, and no control that restarts anything.
- AC-12 An older installer (unknown request kind) makes the sweep store `unsupported` and leaves usage reading intact.

## Test plan

- `tests/scripts/test_companion_install_host.py` (or a new file beside it): AC-2 to AC-5, the delegation rules, the
  backup and its retention, idempotence.
- `tests/scripts/test_trip_rollout.py`: AC-1, AC-2, AC-6, AC-8, the order of the step, a malformed database row.
- `control-plane/worker/tests/test_companion_usage.py`: AC-7, AC-12.
- `control-plane/api/test/owner-models-companions-db.test.ts`: AC-9, AC-10, the pending rule, shape-checking stored rows.
- `web/src/owner/ModelsPage.test.tsx`: AC-11.
- Boundary review with live request and response evidence for AC-9. A regression plan before the deploy that turns the
  switch on.

## Rollout of this slice

What a deploy alone starts, and what it does not:

- **Starts with the deploy:** the worker's sweep sends the read-only `companion_model_read` on every run, and the
  installer on the companion host accepts `companion_model_apply` (guarded by the release tree, which only a rollout
  sets). So the check that the host's SSH settings do not let the worker's key set `KINERARY_RELEASE_TREE` belongs
  **before the deploy**, not before the switch.
- **Does not start:** no profile is written. Writing needs the rollout switch AND a saved chain; both ship absent.

 To use it: deploy; let the sweep fill the
states (the page then shows what every companion runs); save a chain; set the switch in the rollout's environment (in
the deployment repo); run the companion step on the staging trip, then one trip, then the rest. To undo one trip: the
copy under `profile-backups/<profile>/model-<stamp>/` and a gateway restart. To stop delivering: remove the saved chain
or unset the switch.
