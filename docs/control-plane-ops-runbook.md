# Control-plane runbook — failed provisioning, stale lease, cleanup, upgrade, rollback

Sprint 6's build list calls for this runbook and never got one — the
topics below exist scattered across code comments, `CLAUDE.md` and other
docs; this is the single page that names which one to read for which
symptom. Each section says only what is not already written better
elsewhere, and points at the real thing instead of duplicating it.

## A code fix that tests clean but the running stack doesn't see

Found live, 2026-10-05: `CLAUDE.md`'s "the directory decides the branch"
warning covers bringing the local stack up from the wrong checkout. It does
not say the sharper thing — **a single-service `docker compose up -d
<service>` does not fix that either, even run from the right directory,
even after a real config change forces a recreate.** Once a Compose
project's bind-mount source is pinned (by whoever first brought it up —
another session, an earlier you), later single-service
`up` calls against the same project name keep it. `src` compiling clean,
`tsc --noEmit` passing, and unit tests passing via `tsx` all say nothing
about this — none of them touch the running container. The only tell is
`docker inspect <container> --format '{{range .Mounts}}{{.Source}} ->
{{.Destination}}{{"\n"}}{{end}}'` actually showing the path you expect.
Fix: bring the **whole** stack up fresh, from the checkout you mean, the
way `CLAUDE.md`'s "the containers mount a checkout" section already says —
`WORKER_REPO_ROOT_HOST=$PWD BUILDX_CONFIG=~/.docker/buildx-local docker
compose -f control-plane/deployment/compose.local.yml up -d --build
--wait` — not a targeted `up -d api`.

## A change that reaches a trip in pieces — the order to refresh them

Some changes ship in more than one place, and each place has its own refresh. The
stop-editing release (Sprint 6, PRs #360–#364) is the worked example: a new site
payload, new tools on the companion's bridge, new instructions for the companion, a
new monitor alert, and changes to the relay and the worker. Each step depends on the
one before it — the bridge's tools call routes only the new site serves, and the
companion's instructions name tools only the new bridge offers — so refresh them in
this order, per trip:

1. **Site payload** (`server/`, `site/`, the built Modern bundle). It reaches a trip
   only when **that trip is redeployed**; promoting a release to `available` changes
   only trips built or rebuilt afterwards. Nothing changes for a trip until then.
2. **MCP bridge** (`mcp/mcp.js`, a process per trip):
   the deployment's `setup-mcp.sh --restart-only --trip-dir <the trip's deploy directory>`
   (it lives with the deployment's own scripts, not in this repository), then confirm
   the bridge's `GET /health` (it answers "can you reach your trip", not "are you
   listening"). On macOS staging run it from a Terminal that has the Local Network
   permission — a bridge started over SSH serves loopback but cannot reach its trip
   (`CLAUDE.md`, "A Mac-provisioned companion that cannot read its own trip").
3. **Companion profile** (`profile-templates/familytrip-companion/`: SOUL, skills,
   scripts such as the KML export). A live conversation keeps the system prompt Hermes
   saved on its first turn, so new instructions reach a family group only after
   `scripts/companion-refresh-prompts.sh <profile>` clears it and restarts the gateway.
   Run the refresh from the same checkout as the install: it checks that the gateway armed
   the private-conversation guard of the version that checkout vendors, so a refresh from an
   older or newer checkout reports `not_armed` (exit 7) for a guard that is running. Exit 7
   means the gateway restarted and the guard is **not confirmed running with this checkout's
   version**; exit 5, that a bridge tool is missing; exit 8, that this checkout's guard has no
   readable version (nothing was touched); exit 9, that the log's size could not be read (the
   prompts were cleared, the gateway was not restarted). The verdict names the guard:
   `REFRESHED <profile> prompts=N tools=N guard=<version>`, or `guard=not-checked` when this
   checkout's plugin list does not name it. **Private conversations (`web_chat_private`) go on
   for a trip only after a refresh of its companion ended `REFRESHED ... guard=<version>`**
   (a rollout refuses anything else), never on a successful install alone: an install ends
   `INSTALLED`, or `ALREADY_PRESENT` over an existing profile, with a
   `WARN PRIVATE_GUARD_INACTIVE` line when the guard did not take. A rollout whose steps leave
   out the companion (`site,bridge` only) does not look at the guard at all. `trip-rollout.py`
   and `companion-refresh-prompts.sh` are updated together: the rollout reads the `guard=` the
   refresh prints, and refuses a verdict without it.
   **Before each release**, on a machine with Hermes installed, run
   `python3 -m unittest tests/scripts/test_private_guard_real_gateway.py`: it starts real
   gateways and is the only test that shows the check passes on a real one. CI skips it
   (no Hermes there).

Each of the following is its own step, in whatever order suits, and none is implied by
the three above:

- **Fleet-monitor skill** (a new alert, a changed query):
  `scripts/install-hermes-skill.sh trip-fleet-monitor <profile>`; `--check` reports
  drift, and `--capture` first if the profile was edited in place. Until it is
  installed the monitor does not see the change.
- **Relay** (interview changes, such as how a typed answer is read or what a re-ask
  says): restart it — `scripts/relay-restart.sh` for the local stack,
  `control-plane/deployment/vm-relay-restart.sh` on the VM.
- **Worker** (trip identity, verification evidence): restart it. Identity changes
  (name, slug, home photo) affect **new trips only**.

Each of these touches a running trip or service, so each is a deploy under hard rule 2
of `CLAUDE.md`: ask before running it.

## Failed provisioning

Start from the evidence, not the guess:

```sql
SELECT check_name, outcome, observed_at
FROM control_plane.verification_evidence
WHERE trip_id = '<trip_id>'
ORDER BY observed_at DESC;
```

Six rows per attempt (`release_compatibility`, `runtime_health`,
`rendered_data`, `mcp_isolation`, `messaging_binding`, `backup_checkpoint`).
The first three are hard-gated — any `failed` among them is why
`ready_private` was refused; the job's own traceback
(`docker logs <worker container>`, or the VM's worker log) ends in
`VerificationFailed: verification gate failed: <which ones>`.

**`runtime_health` and/or `rendered_data` failing on a site that looks fine
by hand is not necessarily a slow site.** `deploy.sh`'s own health check
reaches the container by a more direct path (SSH/localhost) than the
verification gate's HTTP probe, which goes through the real
Cloudflare → NPM → LXC chain — so the gate can fail even though `deploy()`
already returned successfully. Two distinct causes produce the identical
symptom, and telling them apart matters:

- **Genuine propagation lag** (a brand-new DNS record or cert). The gate
  retries (`VERIFICATION_RETRY_ATTEMPTS = 6`, `VERIFICATION_RETRY_DELAY_S =
  10.0` in `provisioner.py`, added 2026-10-03 after this exact failure) —
  about a minute of grace before it gives up. If it still fails after that,
  move to the next cause.
- **A blocked request, not a slow one.** Found live on 2026-10-03: the
  check's HTTP client sent no `User-Agent`, and Cloudflare's Browser
  Integrity Check rejects Python's default one outright (`error code: 1010`
  in the response body) on every attempt, with no improvement no matter how
  long it waits — that is the tell. Confirm by hand against any
  Cloudflare-proxied trip hostname:
  ```
  curl -s https://<any-trip-hostname>/api/health   # a bare request
  ```
  A `1010` body means the WAF, not the trip. `default_http_get` in
  `verification.py` now sends a real `User-Agent`, which is what fixed this
  instance — but the same signature (identical failure, repeated, no decay
  over multiple job attempts spanning minutes) means "something between the
  check and the site," not "give it longer."

## Stale worker lease

A worker claims a job with a 900-second lease (`provisioner.py`'s
`LEASE_SECONDS`) and renews it on a heartbeat while it runs. If the worker
process dies mid-job, the lease simply stops being renewed.

**Recovery is automatic**, not a manual step: `job-queue.ts`'s
`recoverStaleLeases` runs on its own timer in the API process
(`server.ts`, every 2 minutes, unconditional) and re-queues any job whose
lease has expired — up to `max_attempts`, after which the job moves to
`failed` with `safe_error_code = 'LEASE_EXHAUSTED'` and its approval is
consumed (the organizer would need to re-approve, same as any other
exhausted retry). **This was not true before 2026-10-04**: the function
existed, was unit-tested, and both its own comments and `provisioner.py`'s
called it "the real safety net" — but nothing outside a test ever called
it, so a dead worker's job stayed `leased` forever. Confirm it is running
on a given deployment: `job_queue.stale_leases_recovered` (only logged when
it actually finds one) or its absence under `job_queue.stale_lease_*` in
the API's stderr. To see a job currently stuck in `leased`, `/v1/admin/jobs`
(the super-admin dashboard) shows its state and lease expiry directly.

## Failed activation

Not built, and not a gap to fill under this heading — the whole activation
design (`activation_approved`/`active`) is superseded pending scoping
(`docs/onboarding-mvp-sprint-plan.md`, "Activation is superseded pending
scoping," 2026-09-05). There is no activation runbook because there is no
activation to run.

## Cleanup

`scripts/teardown-trip.py` — read its own module docstring first; it is
the order a real failure found necessary (backup, then allowlist-before-
profile-delete specifically, then infra, then database, then deploy dir,
then profile), not an arbitrary list. `CLAUDE.md`'s "Tearing down a test
trip" section has the day-to-day commands. Nothing here duplicates it.

## Upgrade rehearsal and rollback

`kinerary-cp-release upgrade|rollback`, always `--dry-run` first — full
runbook in `docs/control-plane-vm-deployment.md`, "Upgrades and rollback."
Not duplicated here. The one rule worth repeating because getting it wrong
is silent and destructive: every migration must start with
`-- rollback: compatible|breaking — <why>`; a missing header reads as
`breaking` and a rollback then **discards the database** instead of keeping
it (`docs/migrations.md`).
