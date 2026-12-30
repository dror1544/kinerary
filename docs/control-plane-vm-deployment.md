# The control plane on Proxmox — VM `kinerary-cp`

**Status (2026-09-11):** running, on an empty database, in parallel with the
Mac stack. Not yet the production control plane — see [Cutover](#cutover-phase-b).
Built by session `kinerary-53`; decisions and evidence are in the session plan,
this page is the durable part.

VM 110 `kinerary-cp` runs the whole Kinerary runtime under Docker Compose:
PostgreSQL, migrations, API, provisioning worker, the relay (the router), the
interview MCP sidecar, and Hermes. It is a stepping stone: when the k3s track
(`future/k3s-home-deployment-sprint-plan.md` D1) builds `kinerary-prod`, workloads
move there and this VM is destroyed.

## Why the Mac is no longer needed

Every Mac dependency traced to one fact — Hermes was a macOS arm64 venv — and
three things had to sit next to it: the interview sidecar (it shelled out to
`hermes`), the relay (its `bind_host` is schema-pinned to loopback because the
socket sends as the bot, and its clients are Hermes gateways), and companion
installation (the worker SSHed back to the Mac). With Hermes in a container on
the same VM, all three are loopback-local, with no schema change.

The Mac keeps a separate, general-purpose Hermes (`elulhome`, personal
profiles). It has no Kinerary role and shares no credential with the VM.

## Host

| | |
|---|---|
| VMID / name | `110` / `kinerary-cp`, `onboot=1` |
| Size | 4 vCPU, 10 GB (TrueNAS VM 103 was trimmed 16→10 GB to make room), 80 GB on `nvme-thin` |
| OS | Debian 13 genericcloud + cloud-init, Docker 29 / Compose v5 |
| Address | `192.168.0.45/24`, gw `.1`, DNS `.41` + `1.1.1.1` |
| SSH | `debian@192.168.0.45` with `~/.ssh/id_ed25519_kinerary_cp` (Mac) |

Only SSH is reachable from the LAN. Everything Kinerary listens on loopback:

| Port | Service | Why loopback |
|---|---|---|
| 4310 | api | same posture as the Mac; reach it with `ssh -L 14310:127.0.0.1:4310` |
| 4311 | interview-mcp | `interview-mcp.ts` binds 127.0.0.1 unconditionally |
| 4312 | relay | `relay.bind_host` is schema-pinned to loopback (`config.ts`) |
| 5433 | postgres | the relay (host networking) reads the DB directly; nothing off-box does |

The relay, sidecar and Hermes use **host networking** so they share the VM's
loopback; postgres/api/worker stay on compose networks.

### This VM does not inherit the trips' NFS mount, and never will

A trip's site is an **LXC container**. Proxmox mounts the TrueNAS export once on
the **host** (`/mnt/pve/truenas-nfs/…`), and every trip container receives it as
an `mp0` mountpoint — see `provisioning/adapters.py:97-99`. A trip therefore has
document storage without doing anything, which is why trip sites can serve
documents today.

`kinerary-cp` is a **full VM**. A VM has its own kernel and its own mount table,
so it inherits nothing from the Proxmox host's. It needs its **own NFS client
mount of the same export**.

That is a difference in the class of guest, not a misconfiguration somebody once
made. Every future control-plane VM will need this, and a rebuilt one will need
it again. So it is automated rather than written down as steps:

```bash
DOCUMENT_STORE_NFS_SOURCE=<host>:/<export> \
DOCUMENT_STORE_MOUNT=/srv/kinerary-nfs \
DOCUMENT_STORE_ENV_FILE=/opt/kinerary-deploy/vm.env \
sudo -E scripts/bootstrap-document-store.sh            # --check first; it changes nothing
```

The script installs the NFS client, writes one `/etc/fstab` line so the mount
survives a reboot, mounts it, creates the `.kinerary-document-store` marker on
the real volume, and then verifies the host against **the same contract the
product enforces at runtime** — `check_document_store()` in
`control_plane_worker/document_handoff.py` and `checkDocumentStore` in
`document-store.ts`: configured → exists → is a directory → carries the marker →
writable → on a mount of its own. It is idempotent, and it refuses rather than
guessing any address.

**Why the marker matters.** Its only job is to be *absent* when the export is not
mounted. Without it a service starting against an empty local directory would
quietly write a family's documents to a filesystem the next redeploy discards.
`DOCUMENT_STORE_REQUIRED=1` turns that into a loud failure instead, differently for
the two services (#733):

- **Worker.** It refuses to **start** when the store is not the mounted volume (no
  marker, or the folder under an unmounted share is absent): one `error:` line naming
  the path and a non-zero exit, so Docker's restart policy retries until the share is
  there, as a trip container does without its `TRIP.txt`. Unset and not required
  (no share, Mac dev) is unchanged.
- **Relay.** It does **not** exit, because the family chats must keep working through
  a NAS outage. It logs `relay.document_store_not_ready` at error level at start, and
  **before every document write** re-runs the full store check; without the marker
  the write is refused (`document.store_failed`, reason `STORE_NOT_READY`), nothing is
  written, and the person is told the file was read but could not be stored right now.
  The relay has no health route, so there is no `document_store: mounted|missing`
  field; the log line and `verify` are the surface.
- **Relay, a share that mounts after it started (#753).** Docker binds the store
  with `rprivate` propagation, so a relay started before the share mounted stays on
  the empty directory underneath and never sees it; only a new container start
  re-resolves the bind. So when the start check failed and `DOCUMENT_STORE_REQUIRED=1`
  (only this VM's compose sets it), the relay watches the marker, and if it is still
  missing after **10 minutes** (`RELAY_STORE_SELF_RESTART_AFTER_MINUTES`; `0` switches
  it off) **and the chats are quiet** (no update, judge call, gateway action or
  document reading open, no turn waiting on its companion's reply (for up to 10
  minutes, however long the companion thinks), and nothing seen for a minute), it logs
  `relay.document_store_self_restart` at error level and exits **75**; `restart:
  unless-stopped` starts it again. A NAS that stays down is not a loop: the last exit
  is kept in a file in the container's writable layer (`RELAY_STORE_SELF_HEAL_STATE`,
  default `<tmp>/kinerary-relay-store-self-heal.json`, which a restart keeps and a
  recreate resets), and the next exit waits **60 minutes**
  (`RELAY_STORE_SELF_RESTART_BACKOFF_MINUTES`), then 2, 4 and 6 hours, until the store
  is seen ready. It never exits for a check that hangs, for `NOT_WRITABLE`,
  `NOT_A_MOUNT` or `NOT_A_DIRECTORY`, or if it cannot read or write that file (it says
  so at error level instead). A relay whose store is ready at start arms nothing. The
  two settings reach the container only if `compose.vm.yml` passes them; unset, the
  defaults above apply. Exit code 75 in `docker inspect` / `docker ps` means this; the
  orderly shutdown it starts waits up to 10 seconds for work that began in the last
  moment, and has a 25-second deadline after which the process exits 75 anyway. While
  the relay is down and its companions' gateways reconnect (seconds), a message that
  arrives is not forwarded (`relay.inbound_undelivered`; an organizer is told the companion is not ready, `COMPANION_PENDING`); the
  relay does not hold it.
- **`kinerary-cp-release verify`** reads the marker from inside both containers
  (`docstore:relay`, `docstore:worker`): a late mount shows as a failed line, not
  silence. A share that was already unmounted before an upgrade is reported as
  pre-existing and does not fail it; one the restart lost does.

**Who creates the marker, and when.** Only `scripts/bootstrap-document-store.sh`,
after it has confirmed the share is mounted (`is_mounted`), by `touch`ing
`<root>/.kinerary-document-store/.kinerary-document-store` once on the real volume;
`--check` and the release tool's `verify` only read. The name is
`.kinerary-document-store` (it was never `.kinerary-store`: renaming it would fail
the running VM's startup check at its next restart), and a test pins the copies in
the relay, the worker, the script and the release tool together.

As of 2026-09-19 this VM has none of it — no `nfs-common`, no fstab entry, no
mount, and no `KINERARY_NFS_ROOT` in `vm.env`. Document intake cannot deploy here
until the above has run.

## Layout

| Path | Owner / mode | What |
|---|---|---|
| `/opt/kinerary` | debian | clone of `feat/interview-interpret` via a **read-only** deploy key (GitHub key id `162968294`) |
| `/opt/kinerary/control-plane/deployment/.local-secrets/` | debian 0700 | compose secrets (below) |
| `/opt/kinerary-deploy` | root 0750 | deploy root, rsynced from the Mac's `~/kinerary-deploy` (its `trips/` are untracked there) |
| `/opt/kinerary-deploy/vm.env` | root 0600 | VM-only overrides, loaded after `provisioning.env` |
| `/opt/hermes-data` | 10000 0700 | Hermes `HERMES_HOME` (the container's `/opt/data`) |
| `/opt/hermes-src` | root | `git archive` of the Hermes fork at `HERMES_REV` |
| `/opt/agent-auth/` | root 0711 | `claude.env` (0600, `CLAUDE_CODE_OAUTH_TOKEN`), `codex/` (`CODEX_HOME`) |
| `/root/.ssh/` | root | Proxmox + RPi4 keys (worker), pinned `known_hosts`, `id_ed25519_kinerary_companion_vm`, `known_hosts_companion_vm` |
| `/home/hermes` | hermes | companion host user — see [Companion host](#companion-host) |

## Running it

Always from `control-plane/deployment/`, always with both env files, in this
order (later wins):

```bash
C="sudo docker compose -f compose.vm.yml \
  --env-file /opt/kinerary-deploy/provisioning.env \
  --env-file /opt/kinerary-deploy/vm.env"
$C up -d --wait
$C ps
curl -s http://127.0.0.1:4310/readyz
```

With WhatsApp switched on (`WHATSAPP_BRIDGE_ENABLED=1`, see [WhatsApp](#whatsapp-optional)) `$C` must also
carry `-f compose.vm.whatsapp.yml`, or a recreated relay loses its WhatsApp secrets.

Images are built on the VM and pinned by revision in `vm.env`
(`KINERARY_REV`, `HERMES_REV`) — no dev `dist/` overlays, unlike
`compose.local.yml`. **Change the version only with `kinerary-cp-release`**
(see [Upgrades and rollback](#upgrades-and-rollback)): it builds the images,
takes a dump and a snapshot first, records where it came from, and knows the
way back. The checkout is a detached HEAD at the running revision, tagged
`deployed/<rev>`.

`agent-runtime` is the api image plus the `claude` and `codex` CLIs the relay
(interpret) and sidecar (extract) shell out to through `model-runner.ts`,
**pinned to the versions the Mac runs** (npm's `stable` tag for claude). Bump
them together with the Mac, never one side alone: on 2026-09-11 an older CLI
with the same model id returned no proposal for a one-word answer the Mac read
correctly 4 times out of 4, and the interview stalled.

**Effort is explicit here, and inherited on the Mac.** Every `claude -p` on the
Mac loads Dror's personal `~/.claude/settings.json`, which sets
`effortLevel: xhigh` — so the Mac's interpretation runs at extra-high effort by
accident of a coding-session preference. At the default effort the VM mapped
answers to the wrong question (a one-word assistant name to nothing; "Dror, the
family's dad" to `travelers` instead of `organizer_identity`), and the
interview stalled. The relay and sidecar therefore get
`CLAUDE_CONFIG_DIR=/home/node/.claude-config` holding only
`{"effortLevel": "xhigh"}` (`/opt/agent-auth/claude-config/`). Measured: 7.8 s
per interpret call at default effort, 15.2 s with it (Mac: 13.1 s), and the
mapping matched the Mac's.

The relay's credential is `CLAUDE_CODE_OAUTH_TOKEN`. The nested CLI gets an
allow-listed environment (`claudeChildEnv` over `structuringChildEnv` in
`model-runner.ts`; see "Environment of every model child" in
`docs/document-intake-operations.md`), which carries that token and
`CLAUDE_CONFIG_DIR` but none of a calling Claude Code session's other
`CLAUDE_CODE_*` variables — on the Mac the CLI uses the keychain, here the token
is its only credential, and losing it made every interpret call `FAILED`.

### Checks that actually answer the question

- **API:** `readyz` → `"status":"ready"` with the expected `schema_migrations`.
- **Telegram Mini App** (only if `web.telegram_bot_token_secret_ref` is set):
  `readyz` carries `telegram_mini_app: {configured, enabled, has_main_web_app}`.
  `enabled: true` means `getMe` on that token names the bot the profile says it is.
  `has_main_web_app: false` is the one-time BotFather step not done yet — the
  "Open trip" button and `/app` link would open nothing (set it:
  [Telegram Mini App](telegram-mini-app.md#one-time-setup-the-bots-main-mini-app));
  `null` means Telegram has not said yet, which is not "no". None of these makes
  the API not-ready. The boot log carries the same finding as
  `mini_app.main_web_app_missing`.
  The **relay** checks the same thing for itself (`relay.trip_app_ready` or
  `relay.trip_app_not_ready` in its log): the Open trip button, `/app` and its menu entry
  stay off until it is ready.
- **Relay:** `$C logs relay` shows `relay.bot_identity` naming the bot you
  expect, `relay.ready … polling:true`, and **no** `409`/`Conflict` — a 409
  means a second `getUpdates` loop exists somewhere on the same token.
- **Relay env:** `INTERPRET_PATH_DEFAULT=1`, `INTERPRET_RUNNER`,
  `EXTRACT_RUNNER` set *inside* the container (compose fails `up` without
  them, on purpose).
  The interview reader's backup (`INTERPRET_FALLBACK_RUNNER`, `_MODEL`, `_TIMEOUT_MS`;
  `docs/specs/sprint-10/x-interview-reader-faults.md`) is the same shape and the same
  trap: it must be listed in the relay block to arrive, it is used once and only when the
  primary answers RATE_LIMITED (a quota, or the claude CLI's "Credit balance is too low"),
  and no model is chosen for you - a runner named without a model is not wired and the
  relay logs `model_runner.interpret_fallback_unusable`. Check with `$C exec relay printenv
  | grep INTERPRET_FALLBACK` after the relay is recreated (a restart does not re-read the env); a
  hop logs `model_runner.quota_fallback` and the call's result carries `usedFallback`. A `/model interpret` override
  replaces the whole binding and so has no backup.
  The document-reading fallback (`EXTRACT_FALLBACK_*`, and the per-task
  `EXTRACT_INTAKE_FALLBACK_*` / `EXTRACT_ITINERARY_FALLBACK_*`: runner, model,
  timeout) must be listed in `compose.vm.yml`'s relay block to reach it; a value
  in `vm.env` alone is inert. Check with `$C exec relay printenv | grep
  EXTRACT_.*FALLBACK` after the relay is recreated (a restart does not re-read
  the env).
- **Gateway tools:** the same check as `interview-stack-deploy/deploy.sh` —
  extract the `*_for_chat` tool names from `interview-mcp.ts` and find each in
  the gateway's own `MCP server 'interview' … registered N tool(s):` line in
  `/opt/hermes-data/profiles/trip-intake/logs/agent.log`.
- **Reboot:** the full stack and the trip-intake gateway return unattended
  (~30 s measured).

## Credentials

Values never go in this file or in logs. Where each lives:

| Credential | Where | Notes |
|---|---|---|
| Postgres password, DB URLs | `.local-secrets/` | `control_plane_database_url_host` = same URL via `127.0.0.1:5433`, for the relay |
| Bot token | `.local-secrets/telegram_creds` | **`@Kinerary_bot`** since 2026-09-13; the Mac's relay moved to `@Tripinterviewer_bot` — see below. Also mounted as `trip_bot_creds` (one bot, two roles) |
| Signup: approval key, webhook secret, super-admin chat id | `.local-secrets/` | the relay mounts these too: its bot is also the signup bot, so it subsumes the approval poller |
| Relay↔gateway secret | `.local-secrets/relay_gateway_secret` | same value in `trip-intake/.env` |
| Chat-routing key, interview MCP key, interview agent key | `vm.env` | **VM-only**, generated on the VM, not shared with the Mac |
| Claude | `/opt/agent-auth/claude.env` | `claude setup-token` (subscription), long-lived |
| OpenRouter (the interview) | `/opt/agent-auth/openrouter.env` | the same API key Hermes holds — safe to share, unlike OAuth |
| Codex (CLI, the interview) | `/opt/agent-auth/codex/` | its own device login: `vm-interview-runner.sh login codex` |
| Hermes providers | `/opt/hermes-data/auth.json` | `hermes auth add` inside the container: `openai-codex` and `anthropic` as OAuth (subscription logins), `openrouter` and `ollama-cloud` as API keys |
| Proxmox, NPM, Cloudflare | `provisioning.env` | unchanged from the Mac |

**Never copy a rotating OAuth credential** (codex `auth.json`) between the Mac
and the VM: its refresh tokens are single-use, and two holders lock each other
out (`refresh_token_reused` is already on record for this account). Each
instance logs in for itself.

## Safety rules while the Mac stack is live

These exist because both stacks share Telegram, Proxmox, NPM, Cloudflare and
the RPi4:

1. **One bot per stack, never shared.** Telegram gives each update to one
   `getUpdates` caller; a second loop steals live interview messages. Since
   2026-09-13 the VM owns `@Kinerary_bot` and the Mac runs on
   `@Tripinterviewer_bot` (until then it was the other way round). To swap,
   stop one relay before the other starts on its token.
2. **Provisioning is off** (`PROVISIONER_COMPUTE_ENABLED=` in `vm.env`). IP
   allocation scans only *this* deploy root's topology files
   (`compute.py _ips_already_claimed`), so the VM cannot see trips the Mac
   creates; both workers edit the same RPi4 `cloudflared` config. A VM
   provisioning run needs a unique slug, the `.95–.99` pool (already in
   `vm.env`; the Mac allocates lowest-first from `.60`), and an agreed window.
3. **`PROVISIONER_VMID_MAP={}` in `vm.env`.** `provisioning.env` maps Mac trips
   onto real containers (201, 202), and with compute off the worker deploys
   straight to a mapped container — an inherited map is a path from this VM
   onto the Mac's trips. `{}`, not blank: the worker rejects blank at start.
4. **Only Kinerary profiles in `/opt/hermes-data`.** The container auto-starts
   any profile whose last recorded state was `running`, and the Mac's other
   profiles poll other live bots directly. Never copy `~/.hermes` wholesale;
   strip `TELEGRAM_BOT_TOKEN` from anything staged.
5. **Never run `scripts/e2e-full-cycle.py` against the VM without its VM switches.** Its
   automated-organizer mode repoints the relay by calling the **Mac's**
   `scripts/relay-restart.sh` unless told otherwise; it now refuses `--auto`
   on a non-Mac stack without `KINERARY_RELAY_RESTART` (see below).
6. **Hermes gets no Docker socket.** It would give the AI runtime root over
   every container here, the control plane included. The terminal toolset
   (k3s ledger C12) stays off for Kinerary profiles.

## End-to-end test on the VM

`scripts/e2e-full-cycle.py`'s automated organizer runs here, on the VM, so
every loopback address is the VM's own. Three switches point it at this stack
and one stops it before anything could provision:

```bash
cd /opt/kinerary
KINERARY_COMPOSE_PROJECT=kinerary-cp \
KINERARY_RELAY_CONTAINER=kinerary-cp-relay-1 \
KINERARY_RELAY_RESTART=/opt/kinerary/control-plane/deployment/vm-relay-restart.sh \
python3 scripts/e2e-full-cycle.py --scenario manual --auto --stop-after confirm
```

`vm-relay-restart.sh` is the VM twin of `scripts/relay-restart.sh`: same
interface, same refusals, checks read off the container. It recreates the relay
to change its environment, which deletes the old container's log — so it
appends the outgoing log to `/var/log/kinerary/relay.log` first. Read that file,
not `docker compose logs`, for anything that happened before the last restart.

Green on 2026-09-11: `--scenario manual` (every answer typed, 13 turns) and
`--scenario japan` (a booking PDF, 10 turns) — intake version written, no plan
and no job created, Proxmox untouched. `multi` not yet run. `--stop-after confirm`
ends the run at the confirmed intake; on this VM the build could not start
anyway, because unsealed releases are off and `provisionOnConfirm` answers
`NO_COMPATIBLE_RELEASE`. `--teardown` needs `KINERARY_TEARDOWN` pointing at
`control-plane/deployment/vm-teardown-trip.sh`. The automated organizer needs the api package's
dev dependencies (`npm ci` in `control-plane/api`) for `tsx`.

## Hermes

Built from the fork's own `Dockerfile` (`kinerary-cp/hermes:$HERMES_REV`),
s6-overlay as PID 1. The main process is `sleep infinity`, **not** the fork's
legacy `gateway run`, which would seed a default gateway; every gateway is an
s6 slot started with `hermes -p <profile> gateway start`, which records the
intent the container reads on the next boot.

The fork's only git remote is upstream `NousResearch/hermes-agent`; its local
commits are on no remote. `/opt/hermes-src` is a history-less snapshot, and it
is kept **pristine**: everything we add to the fork lives as a patch in
`control-plane/deployment/hermes-patches/`, and the build applies them.

**The patch set and the snapshot move together.** The patches in this tree are
rebased onto upstream `4097709b0c` (v0.21.4 line, 2026-10-03). They do **not**
apply to the snapshot the VM runs today (`ab0d984145`): upstream restructured the
code 0001 and 0002 edit, so a build from this tree against `/opt/hermes-src` as it
stands fails with "does not apply cleanly", by design. The VM changes version only
by refreshing `/opt/hermes-src` to `4097709b0c` and bumping `HERMES_REV` through
`kinerary-cp-release` — nothing in this repo does either. Until then a VM image
can only be built from a checkout that predates this rebase, whose set was
written for `ab0d984145`.

**Test a patch set against a new Hermes tree before it touches anything.**
`scripts/hermes-patches.sh check <hermes-tree>` classifies every patch against a
scratch copy — applies, already applied, superseded (upstream fixed it: its own
tests pass without it), or conflict — then runs the tests the patches add or touch
on the patched copy; `apply <hermes-tree>` writes to the tree only when all of that
is clean, all or nothing. It needs `HERMES_PATCH_PYTHON`, an interpreter that can
import Hermes' dependencies plus pytest, and refuses without it. Run `check` on
every upstream update; the image build below still applies the patches itself.

```bash
# 1. Build, from a tree of the revision that carries the patch set. Changes nothing that runs.
git -C /opt/kinerary fetch
git -C /opt/kinerary worktree add --detach /var/tmp/hermes-build-<rev> <rev>
sudo /var/tmp/hermes-build-<rev>/control-plane/deployment/build-hermes-image.sh   # prints the tag; NO --set-rev
# 2. Deploy through the release tool, which recreates Hermes last.
sudo kinerary-cp-release upgrade <rev> --hermes-rev <tag> --dry-run   # <tag> is what follows "kinerary-cp/hermes:"
sudo kinerary-cp-release upgrade <rev> --hermes-rev <tag>             # restarts every gateway
# 3. What is RUNNING carries these patches
control-plane/deployment/hermes-image-check.sh
```

**The release tool never builds the image.** `upgrade --hermes-rev <tag>` refuses
in Prepare when `kinerary-cp/hermes:<tag>` is absent (`vm-release.py:1488-1491`),
recreates Hermes last, after the relay restart (`start_switched`,
`vm-release.py:1239-1254`), and records `hermes_from` and `hermes_to` in its
history (`vm-release.py:1523,1530`), which is how `rollback` flips the tag back
(`vm-release.py:1590-1597`; it fails if the old image is gone, and Hermes images
are never pruned). A person types this: the `trip-monitor` gate accepts only a
hex `--hermes-rev` (`vm-release.py:554`), which a patch-set tag is not.

**Do not use `build-hermes-image.sh --set-rev` on this VM.** It edits
`HERMES_REV` in `vm.env` (`build-hermes-image.sh:141-143`) outside the tool's
history. Run before an upgrade, the upgrade sees no Hermes change
(`vm-release.py:1488`), leaves the container alone, and `verify` fails on the
image tag (`vm-release.py:1317`). Run after a release, a later `rollback` of
that release silently reverts Hermes, because it takes the target from the
history row's `hermes_from` (`vm-release.py:1590`).

**Build from a tree that has the newest patch, never from `/opt/kinerary`
unless it does.** The script reads the patch set from the checkout it lives in
(`build-hermes-image.sh:26-28`) and tags `<base>-p<hash of the set>` (line 111).
Built from a tree lacking the newest patch, it re-tags the previous image and
overwrites the rollback target. Remove the build tree afterwards
(`git -C /opt/kinerary worktree remove /var/tmp/hermes-build-<rev>`).

The script copies the snapshot, applies every patch in order onto the copy
(refusing anything that does not apply cleanly — an already-patched tree means
someone edited `/opt/hermes-src` by hand, and the next `git archive` refresh
would drop it), builds, and then verifies what it built: the manifest must be
in the image and the fork's own tests for the patched files must pass against
it. The tag says what is inside — `<base>-p<hash of the patch set>` — so a
stale image cannot answer to a newer patch set's name, and
`hermes-image-check.sh` reads that manifest back out of the running container.

Patching by hand and remembering to rebuild is what this replaces. On
2026-09-18 `compose.vm.yml` was changed to set a variable that only a patch
makes the runtime read, with nothing in the repo applying that patch: the
deployment would have looked correct and quietly dropped every file a family
sent.

### Which gateways run is the control plane's decision

Issue #349. Nothing used to say which companions are *meant* to be up: each
gateway started from whatever `hermes -p <profile> gateway start` last recorded,
so "stopped on purpose" and "broken" looked the same, and a newer Hermes that
starts named profiles stopped at boot would have made every live trip's
companion a guess. The worker's **gateway reconciler**
(`control-plane/worker/control_plane_worker/gateway_reconcile.py`) decides, from
facts the database already holds, writes the decision to
`control_plane.companion_gateways` (closed-code columns only, history in
`companion_gateway_events`), and — only in `enforce` mode — starts and stops
gateways through the companion forced command. It runs on the provisioner
worker's idle loop (every 5 minutes, and sooner when an organizer's `/switch`
opens a private-chat binding or the relay records a lost turn), needs only the
companion SSH settings (not companion *provisioning*, which stays off on this VM
outside a test run), and has **no HTTP route**.

**The rule**, in the order `decide()` applies it (the interviewer always runs;
a retired trip, a `teardown` pin and an operator pin come first):

1. **CURRENT_TRIP** — the trip is the current trip of any of its organizers (an
   active owner/organizer membership, matched to an open private-chat binding by
   the same sha256 digest the API uses). Runs, until 14 days after it ends.
2. **WARM** — it was an organizer's current trip and they switched away less than
   2 days ago. A `/switch` therefore does not stop the trip it leaves. (Not past
   14 days after its end: an archived trip is archived even if it was just current.)
3. **UNDERWAY** — today is between its start and end dates, whatever the
   organizer is looking at.
4. **REVIVED** — an organizer opened a private-chat binding to it, or a message
   reached it while it was off (the relay's `lost_gateway_unavailable` /
   `lost_companion_unreachable` turn), less than 2 days ago. It runs alongside
   everything else; a revival never stops another trip.
5. **ARCHIVED** — more than 14 days past its end. Stopped.
6. **NOT_CURRENT** — anything else (planned or in its grace but none of the
   above, or undated and not current). Stopped.

A profile can be named by several trips (a slug freed by teardown can be reused
with the same profile name): each trip is decided on its own, the profile **runs
if any of them says run**, and the record keeps which ones justify it
(`justified_by`). Only if every live trip says stop does it stop.

Nothing automatic is stopped within 6 hours of a conversation (`QUIET_WINDOW`; it
only holds, it never starts). A start is never debounced; a stop that a date or a
clock decides (`ARCHIVED`, `NOT_CURRENT`) must be decided on two consecutive
sweeps. Dates come from the deployed config (`trips.plan_snapshot`) first, then
`trips.start_date`/`end_date`. Revival depends on the relay recording assistant
events (`ASSISTANT_EVENTS_ENABLED=1`); the reconciler logs
`gateway_reconcile.wake_signal_blind` once per process when it has seen none in
7 days.

**Modes** (`GATEWAY_RECONCILE_MODE`, default `observe`; an unreadable value stops
the worker at startup rather than falling back):

- `observe` records every decision and every observation and acts on nothing.
  Ship in this mode first and read the fleet monitor's "COMPANION GATEWAYS"
  section for a week: `PENDING_STOP` lists what `enforce` would stop,
  `NOT_CURRENT` lists every trip nobody's chat is on (including a trip whose
  organizer never linked a Telegram identity, which `enforce` would also stop).
  Nothing is `DORMANT` in observe mode - see below - and `DORMANT` is never an alert.
- `enforce` also starts and stops, at most 3 gateways per sweep (a gateway found
  already stopped gets one `stop` so its stop is on record - a real, idempotent
  `hermes gateway stop`, which also writes Hermes's own desired state and still
  stops a gateway whose command line the host could not read), with a backoff
  after a failed attempt (5, 10, 20, 40, 60 minutes) and the sweep abandoned
  after 3 host errors in a row. It never restarts a gateway: a start of a running
  one is `ok` without touching anything. A start can take minutes on the host; if
  a certain stop (a teardown pin, an operator's off) lands while it is in flight,
  the sweep stops the gateway at once afterwards instead of waiting for the next
  sweep.
- `off` is the sweep not existing.

**Operator** (from the worker container, `--database-url-file` and the
`PROVISIONER_COMPANION_SSH_*` settings as for the worker):

```bash
python -m control_plane_worker reconcile-gateways --dry-run                 # what would it start and stop? writes nothing
python -m control_plane_worker reconcile-gateways --once [--mode enforce]   # one sweep now (observe unless told)
python -m control_plane_worker reconcile-gateways --pin <profile> off       # on | off | clear — an override, under the lock
python -m control_plane_worker reconcile-gateways --backfill-markers        # once, before the first enforce
```

**What the host will and will not do.** The forced command
(`scripts/companion-install-host.sh`) answers `companion_gateway_status` (read
only), `companion_gateway_backfill` and `companion_gateway_action` (`start|stop`).
Every request is read up to 64 KiB (more is refused), a profile name is
`[a-z0-9][a-z0-9-]{1,62}`, and a `slug` is absent or a string. Status counts only
this account's processes that are Hermes: the program is `hermes`, or python running
a script named `hermes` (the shape the VM ran under Hermes ab0d98414: `<venv>/bin/python3
<venv>/bin/hermes -p <profile> gateway run --replace`, uid 10000) or a
`-m hermes_cli...` module anywhere in its arguments, or (the shape Hermes
4097709b0 runs, observed 2026-11-26) `<venv>/bin/python -P -c "<launcher>" -p
<profile> gateway run --replace`, where the launcher is Hermes's own one-liner
ending `from hermes_cli.main import main; sys.exit(main())`; `-p NAME`, `--profile NAME`
and `--profile=NAME` all count. Argument text alone does not make a gateway.
A gateway of any other shape reads as stopped (which is why the confirming stop
is a real stop); when a Hermes upgrade changes the command line, a fleet that
reads `stopped` while `kinerary-cp-release verify` counts it running in the
supervisor is this mismatch - `tests/scripts/test_companion_gateway_verbs.py`
holds the captured shapes. It refuses:

- any profile on `scripts/protected-profiles.txt` - ONE list, read by this script
  and by `teardown-trip.py` (which adds only the interviewer, which the
  reconciler manages and never stops). A missing or malformed list refuses
  everything;
- any profile without the **provenance marker** (a file named `kinerary-managed`
  in the profile directory), a profile directory that is a symlink, and a marker
  that is a symlink. A profile this system did not install may carry somebody's
  own bot token and is never started or stopped;
- to stop `trip-intake`; and anything at all on a Mac (launchd is that platform's
  supervisor; the Mac stays observe-only - the backfill too).

**The evidence cannot be minted by a request.** The bridge request writes
`companion-provenance.json` only for a profile that already carries the marker
(a fresh install writes the marker first), so a bridge request naming somebody's
own profile leaves no record for the backfill to trust.

**The marker means "this system installed it", and only two things write it:** a
*fresh* install here (never a retried `ALREADY_PRESENT` one - a profile that was
there before is exactly what it must exclude), and `--backfill-markers`, which
needs host-side evidence: a trip's `companion-provenance.json` (written when the
trip's bridge was wired) naming the profile. It is created exclusively and never
through a symlink. A profile with no such record is `refused`, so a trip whose
bridge was never wired through this system (no provenance record) is refused until
it has been, and `trip-intake`, which has no trip, is marked once by hand
(`echo kinerary-managed > ~/.hermes/profiles/trip-intake/kinerary-managed`).

Before it starts a trip's gateway it checks the `slug` it was given: that trip's
`companion-provenance.json` must name this profile (else `refused`), and then it
brings the trip's `trip-mcp` bridge back if it is not answering - a gateway that
connects first parks the bridge after three failed connects and stays toolless
for the life of the process - and refuses the start if it cannot. **Run
`--backfill-markers` once after the first deploy**: until then `enforce` gets
`refused` for every profile installed before the marker existed, which the fleet
monitor shows as `BROKEN`.

**One lock.** `pg_advisory_lock(hashtext('control_plane.companion_gateways'))`:
a sweep holds it to decide and record and to record each result - **not** while
it waits on the host (a status read can take a minute, an action three), so the
two-minute waits below are never starved - and re-decides a profile under the
lock just before acting on it, dropping the action if a pin landed meanwhile; a
sweep that cannot re-take it within 30 seconds is abandoned.
`scripts/teardown-trip.py` takes it to pin a trip's gateway OFF (`TEARDOWN`) as
its first step after the backup — so the reconciler cannot restart a gateway
between teardown stopping it and the trip being retired - and ends by confirming
the gateway is down (polling, bounded, stopping it again if it is not) and failing
loudly if it is still up. **A pin belongs to its
trip**: it is ignored for any other trip that reuses the profile name, and the
transaction that retires the trip clears it; `--pin <profile> clear` removes a
teardown pin whose trip is gone but refuses one in progress. And
`kinerary-cp-release upgrade`, `rollback` and `restart-bridges` hold it for the
length of the action. A release that cannot get the lock within two minutes
refuses; a database that cannot be reached is noted and the release goes on.

**Dormant companions are not waited for - but dormant is what happened, not what
was decided.** `relay/gateway-wait.ts` (`expectedGatewayProfiles`), the release
tool's `live_companions()` and the fleet monitor's `DORMANT` skip a companion only
when its record says `desired = stopped` **and** `last_action = stop` **and**
`last_result = ok` **and** the host last reported it `stopped` or `absent`: the
reconciler stopped it and the host confirmed. A decision alone is not enough - in
`observe` mode the reconciler decides and never acts, and a gateway that is
running (or crashed later) must stay expected, in `restart-bridges`, in `verify`
and in the relay's startup wait; the monitor shows it as `PENDING_STOP`, or
`STRAY` for a torn-down trip. No row, or no table, means expected up. If any of
the three changes, change all three (a test pins that they agree).

**Mac.** The launchd agent `companion-install-host.sh` writes for a new trip is
now the supervised kind: restart only on failure (`KeepAlive`/`SuccessfulExit`
false), `--external-supervisor`, no `--replace`, and **no fallback starter** —
the detached `gateway run` it used to start when launchd would not take the agent
from an SSH session was the second starter that made Hermes warn "another
profile's standalone gateway owns this host". When launchd did not take it the
install says so and prints the `launchctl bootstrap` line to run from a
Terminal.

**Not here yet.** Stamping `gateway.standalone: true` on every managed profile,
the Hermes-upgrade readiness checks in `kinerary-cp-release`, and the container
rehearsal are the next change. Until that ships, do not move the VM to a Hermes
that folds named profiles into one process.

### Files sent on Telegram: the hand-off folder

A companion gets a file someone sent as a **local path**. Hermes saves it with
`tempfile.mkstemp(prefix="relay_media_")`. The trip-mcp tools
that put a file on the site (`upload_booking_confirmation`, `add_photo`,
`set_participant_avatar`) read "an absolute path on the machine running this MCP
server", and each trip's `mcp.js` runs on the **host** as `hermes`. So
`HERMES_RELAY_MEDIA_DIR` is `/opt/kinerary-inbound`, bind-mounted at that same
path, owned by uid 10000 (the gateways' user in the container and trip-mcp's on
the host), mode 0700. Before this, Hermes saved into its container `/tmp`, and
no file sent on Telegram could reach a site.

That variable is read by Hermes patch `0002-relay-media-dir`, and it replaced a
plain `TMPDIR` on 2026-09-18. `TMPDIR` worked, and took everything else with
it: every temporary file the runtime made — model CLIs, document conversion,
dependencies — landed in a host-persistent folder whose janitor only removes
`relay_media_*`, so they outlived the container that made them, holding
whatever a family had sent. **The compose line and `HERMES_REV` move together**:
an image without patch 0002 ignores the variable and saves into the container's
own `/tmp`, where the host's trip-mcp cannot open the path — the exact failure
the folder exists to prevent, and a silent one.

The `inbound` service creates the folder with that owner before Hermes starts
(Hermes waits for it to be healthy), then runs `inbound-sweep.sh` hourly, which
deletes `relay_media_*` files older than a day. The site keeps what was
uploaded in the trip's own NFS folder, attached to its booking or album. The
hand-off copy exists for the turn that used it.

It is deliberately not the NFS: the VM mounts none, a hung mount would freeze
every companion at once, and the trip folders hold every family's live site
data inside a container all companions share.

After a deploy, check both sides of the path:

```bash
$C ps inbound hermes                               # $C as in "Running it"; inbound healthy, hermes up
sudo stat -c '%U %a %n' /opt/kinerary-inbound      # hermes 700
sudo docker exec -u hermes hermes sh -c 'echo "$HERMES_RELAY_MEDIA_DIR"'   # /opt/kinerary-inbound
control-plane/deployment/hermes-image-check.sh     # ✓ the running image carries patch 0002
```

`tests/scripts/test_inbound_handoff.py` holds the compose file to the same-path
rule, `tests/scripts/test_hermes_patches.py` holds the build to applying every
patch, and `control-plane/api/test/group-document-to-plan.integration.test.ts`
takes a PDF from the family group to a booking a family member downloads.

So a change we make to the fork survives only if it is written down here:
every one lives as a patch in `control-plane/deployment/hermes-patches/`, with
that directory's README carrying the build, test and rollout steps. Re-apply
them after any refresh of the snapshot — `HERMES_REV` is then
`<sha>-p<hash of the patch set>`, and a bare sha means the patches are gone.
Currently carried: `0001-tool-call-payload-key-aliases`, without which a
deferred tool call whose payload the model spelled `parameters` is silently
never invoked; `0002-relay-media-dir` (above); `0003-postgresql-client`,
the `psql` the fleet monitor's MCP shells out to; `0004-relay-only-async-delivery`,
without which a background result or a scheduled message on a relay-only
gateway is never delivered; `0005-read-denylist-conversation-stores`, which
keeps the companion's file tools out of the session database, transcripts, logs,
staged writes and media caches (a private web conversation's words must not
reach the room through them) and leaves `$HERMES_RELAY_MEDIA_DIR` readable by
exact path only; and `0006-spillover-session-scope`, under which a tool result
too large for the context is saved in a directory of the session that made it
and is read, by its exact path, by that session alone (the directory cannot be
searched or listed, and no message can attach it); and `0007-profile-boundary`,
under which each profile's file tools stay inside that profile: they read,
search, list, write and patch nothing under the profiles root outside it and
nothing of the root's own files, and not the profile's own `auth.json`, `.env`
and `config.yaml`; and `0008-search-arguments-are-values`, under which the text of a
search (its pattern, its file filter, its directory) is passed to ripgrep, grep and
find as a value and never read as one of their options; and `0009-requested-profile-must-apply`, under which a
profile that was asked for and cannot be applied stops the start (exit 1, one stderr line) instead of running in the
default home (its refusal line names the exception type, never its message), and each gateway logs
`profile boundary: <state>` once at start (checked after a rollout, below). And `0010-profile-loaded-not-written`, under which a profile's file tools (`write_file`, `patch`,
text-to-speech output, `skill_manage`) do not write what Hermes loads or runs from that profile (`hooks/`, `plugins/`,
`scripts/`, `cron/`, `home/`, `lib/`, `SOUL.md` and the other instruction files, its control files; `write_file` and `patch` also not
`skills/`), and the scheduled-job tool refuses a job that runs a `script`, a script `monitor`, `no_agent` or a `workdir` (a
scheduled message still works); only in the `profile` state, so a gateway that is not started with `-p <name>` has none of it. For `0007` to protect a
profile its gateway must be in the profile state, which it is when started as
`hermes -p <name> gateway run` (the profile argument re-homes the process), and a
relative path must resolve inside the profile, which needs `terminal.cwd:
${HERMES_HOME}` in that profile's `config.yaml`. The templates carry it for new
profiles; a profile that already has a `terminal:` block keeps its own. Existing profiles get it
from `vm-profile-boundary-rollout.py` ("Turn the boundary's working directory on", below), not by hand. After a rollout that carries 0009, run the check below on each profile's gateway. The image running on
2026-09-28 was `ab0d98414-pbf43d580` (the 0001+0002 set, per the regression
plan `docs/test-reports/regression-plan-2026-09-28-saturday-window-monitor-and-hermes-image.md`
section 5); an image built with 0003 has another hash, so until it is deployed
`hermes-image-check.sh` reports the running set as different from the
checkout's (`hermes-image-check.sh:52-55`).

**Turn the boundary's working directory on for the profiles that exist.** Once, after the image that carries 0007 to 0010
is running. Those four ship as one image, and `terminal.cwd` is never set on an image without 0010: the tool reads the
running container's patch manifest and refuses unless it carries all four exactly as this checkout has them
(when their contents differ, run it from the commit the image was built from).

```bash
cd /opt/kinerary
sudo control-plane/deployment/vm-profile-boundary-rollout.py                            # the plan; changes nothing
sudo control-plane/deployment/vm-profile-boundary-rollout.py --execute --profile <name> # a test trip first
sudo control-plane/deployment/vm-profile-boundary-rollout.py --execute                  # every live trip, trip-intake last
sudo kinerary-cp-release verify                                                         # the gateways have their tools back
```

For each running gateway of a trip in use, one at a time: it refuses if a turn is in flight, copies `config.yaml` aside
(under `/var/lib/kinerary-cp-release/profile-cwd/`, root only: it holds credentials), sets the key, refuses to restart if
any other key changed (it names the key, never a value), looks for a turn again, restarts that gateway, and runs the check
below. It stops at the first failure and prints each profile's undo. Running it again is safe and is how to go on: a
profile that is already set is checked, and restarted only if its gateway started before its `config.yaml` was last
written. The second look for a turn and the restart are two steps, so a turn that starts in the moment between them is cut.
A restart also applies any earlier edit of that
`config.yaml` its gateway had not loaded; the plan says which profiles have one. A running gateway that is neither the interview's nor a live trip's is skipped
unless it is named with `--profile`. The plan exits 1 when a run would refuse any profile it lists.
It does not test a relative read: it says so for each profile, and that is tested by a message to a test trip's own bot,
never to a real trip's.

- **Between the image upgrade and this step** a gateway already runs inside its boundary, and a relative path starts at the
  data root, above every profile. A relative read, search or write that names another profile, or the root, is refused; one
  that names the profile's own files from the root (`profiles/<name>/...`) works, and one written from inside the profile
  (`references/x.md`) is refused until the key is set. No relative path reaches another trip's file
  (`tests/scripts/test_hermes_patch_profile_startup.py`,
  `test_between_the_new_image_and_the_key_a_relative_path_never_reaches_another_profile`). That holds for a profile with no
  `terminal.cwd`; one that points somewhere else starts there, under the same rules.
- **Going back to the older image, in this order:** (1) list EVERY profile that has the key, running or not, whoever set it (a run
  that was stopped, and a template, set it too): `sudo sh -c 'grep -HnE "cwd:.*HERMES_HOME" /opt/hermes-data/profiles/*/config.yaml'`.
  (2) For each, while no turn is running, run its undo: the two commands the tool printed, kept since before it wrote the key in
  `/var/lib/kinerary-cp-release/profile-cwd/<name>.undo.txt`. It REMOVES a key that was absent before, and puts back a value
  that was there. A profile with no such file got the key from a template: `docker exec hermes hermes -p <name> config unset
  terminal.cwd`, then restart it. (3) Run (1) again: it prints nothing. (4) Only then go back to the older image. In the other order the older
  image, which lacks 0010, starts with the key set, and a relative `hooks/x.py` written by the companion lands in the profile's
  own `hooks/`, which Hermes runs (same test file,
  `test_the_key_on_an_image_without_the_patches_puts_a_relative_hook_in_the_profile`).

**Check each profile's gateway after a rollout that carries 0009.** Not a bare
`grep 'profile boundary:' gateway.log | tail -1`: a gateway that failed to start writes
nothing, so the previous start's line stays last and passes; and a grep that is not
anchored matches any line that merely contains the words. The check below passes only when
the supervisor says the gateway has been up for at least 60 seconds, the last
`profile boundary:` line is Hermes' own record in full (`<timestamp> INFO[ [<session>]]
gateway.run: profile boundary: <state>`, to the end of the line), it says `profile`, and
its timestamp is not before the moment that process started (and not more than a minute ahead of
the clock). `<name>` is the profile name, `<profile-home>` its folder (`<hermes root>/profiles/<name>`),
`<hermes-container>` the Hermes container. Hermes stamps a log line with its process's local time
(Python's default `logging` clock; nothing at `4097709b0c` sets the process zone, only the separate
`HERMES_TIMEZONE` for message text), so the check assumes that process and `docker exec` see the same
zone: the container's, with no `TZ` in the profile's `.env`. A line stamped in the future (a gateway zone
ahead of the container's) is refused and a zone behind it fails the check, safely; an offset that happens
to equal a stale line's age is not caught.

```bash
docker exec -i <hermes-container> sh -s <name> <profile-home> <<'CHECK'
name=$1; home=$2
up=$(/command/s6-svstat "/run/service/gateway-$name" | sed -n 's/^up ([^)]*) \([0-9][0-9]*\) seconds.*/\1/p')
[ "${up:-0}" -ge 60 ] || { echo "FAIL: gateway-$name is down or has been up for less than 60 s (${up:-not up})"; exit 1; }
now=$(date +%s)
since=$(date -d "@$(( now - up ))" '+%Y-%m-%d %H:%M:%S')
limit=$(date -d "@$(( now + 60 ))" '+%Y-%m-%d %H:%M:%S')
line=$(grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2},[0-9]{3} INFO( \[[^] ]+\])? gateway\.run: profile boundary: (profile|default|none|unknown)$' "$home/logs/gateway.log" | tail -1)
[ -n "$line" ] || { echo "FAIL: no whole 'profile boundary:' line in $home/logs/gateway.log"; exit 1; }
case $line in
  *' gateway.run: profile boundary: profile') ;;
  *) echo "FAIL: this gateway runs without the profile boundary: $line"; exit 1 ;;
esac
printf '%s\n' "$line" | awk -v since="$since" -v limit="$limit" 'substr($0, 1, 19) >= since && substr($0, 1, 19) <= limit { ok = 1 } END { exit !ok }' \
  || { echo "FAIL: the last boundary line is not from this start (it must be between $since and $limit): $line"; exit 1; }
echo "OK: $line"
CHECK
```

`s6-svstat` prints `up (pid N) S seconds` (Hermes' own supervisor wrapper reads the same line,
`hermes_cli/service_manager.py`); the pattern also accepts `(pid N pgid N)`.

Any `FAIL` line means that gateway is not proven to be inside its profile: wait out the
minute and run it again, then read the log. `default` is what a gateway started without a
profile says, and what a plain install says (not `none`: see "0007-profile-boundary" in the
patches' README for the two rare states). The check reads whole log lines, so a log message
with an embedded newline whose second line imitates the record would pass it, and a chat
message that reaches the log can carry such a line. The record must therefore also fall inside
the start window and the service must have been up for a minute: these narrow it to a message
logged in the same seconds as the start, but do not rule it out.

### The fleet monitor — bootstrapped, not assembled

```bash
/opt/kinerary-deploy/bootstrap-monitor.sh            # build it; gateway stays stopped
/opt/kinerary-deploy/bootstrap-monitor.sh --check    # what is missing, changes nothing
/opt/kinerary-deploy/bootstrap-monitor.sh --start-gateway
```

Part of bringing this VM up, not a thing to remember: profile, skill, config,
MCP servers and both schedules, idempotent, so rebuilding the VM is one command
rather than a page of steps. Run it after the stack is up.

**It is split across the two repositories on purpose.** The mechanism is
`scripts/bootstrap-fleet-monitor.sh` in the product repo and names no host,
container, uid or path — it refuses rather than defaulting to somebody's
machine. `kinerary-deploy/bootstrap-monitor.sh` is the half that knows this VM,
and it is private for the same reason `deploy.sh` and `bring-up.sh` are.

It belongs here rather than on the Mac because it watches production, and on
the Mac it watched production *through an SSH tunnel, while the laptop was
awake* — so the fleet went unwatched exactly when nobody was looking.

Three things it decides, each of which has an obvious wrong answer:

- **It reads the database over host-networked loopback** —
  `.local-secrets/control_plane_database_url_host`, the relay's own view, at
  `127.0.0.1:5433`. The fleet MCP can also `docker exec` into postgres, and that
  is the answer to refuse: Hermes gets no Docker socket (safety rule 6). The MCP
  still opens every connection read-only through `PGOPTIONS`.
- **It needs `psql` inside the Hermes container**, because the MCP shells out
  to it and the image is not ours. Without it the MCP reads nothing and reports
  nothing — which looks exactly like a healthy fleet. The image carries it since
  patch `0003-postgresql-client` (PR #293), so it is no longer added by hand:
  an image built without 0003 has none, and `hermes-image-check.sh` fails naming
  that patch (`hermes-image-check.sh:36-66`). Never install it into the running
  container, which loses it on the next recreate. The bootstrap's own proof is
  step 7, the MCP reading the control plane (`bootstrap-fleet-monitor.sh:192-199`).
- **It does not start the gateway.** The monitor has its own bot, and Telegram
  gives each update to one `getUpdates` loop. Stop the Mac's
  (`hermes -p trip-monitor gateway stop`) before `--start-gateway` here.

Three things it does not do or does not know, found in the 2026-09-28
regression plan (`docs/test-reports/regression-plan-2026-09-28-saturday-window-monitor-and-hermes-image.md`,
section 2):

- **The profile blocks the way back.** `rollback --restore-db` refuses when a
  Hermes profile exists that was not in the dump's `profiles.txt`
  (`vm-release.py:1615-1621`), and `vm-restore-snapshot.sh` refuses when a
  profile directory was born after the snapshot (`vm-restore-snapshot.sh:171-177`).
  A bootstrapped `trip-monitor` is such a profile. Bootstrap the monitor only
  after an upgrade has soaked; to go back past it, `hermes profile delete
  trip-monitor` first, then rescan the supervisor
  (`/command/s6-svscanctl -an /run/service`, as in "Tearing a trip down"). Plain
  keep-DB `rollback` is unaffected.
- **The container runs in UTC** (the plan's reading, 2026-09-28; `compose.vm.yml`
  sets no `TZ`). Set the profile's `timezone` (or `HERMES_TIMEZONE`), or the
  digest's `0 9 * * *` (`bootstrap-fleet-monitor.sh:177`) fires at 09:00 UTC. The
  bootstrap sets no timezone.
- **Toolsets and persona.** The profile must have
  `agent.disabled_toolsets: [terminal, code_execution]` (see "trip-monitor
  manages releases too" for why) and the checkout's
  `.agents/skills/trip-fleet-monitor/SOUL.md` installed as the profile SOUL.
  `bootstrap-fleet-monitor.sh` does neither (`hermes profile create` seeds a
  default SOUL, and `install-hermes-skill.sh` manages only the skill; issue #302).
  Until #302 lands the private deployment wrapper does it. Read both back with
  `hermes -p trip-monitor config get agent.disabled_toolsets` and a `diff` of
  the profile's SOUL against the checkout's before `--start-gateway`.

Issue filing is optional and off unless `/opt/kinerary-deploy/issue-target.json`
exists: without it the monitor still watches and still reports to the operator
chat, it just cannot open a GitHub issue. The token is a fine-grained PAT scoped
to Issues on one repository — never the `gh` CLI's login. See the skill's
Install section.

### The fleet monitor's database role

**Why.** Every Hermes profile, the traveller-facing companions included, runs in
the one `hermes` container as uid 10000 over the one data mount
`/opt/hermes-data:/opt/data` (`compose.vm.yml:385-406`), and the fork's image
sets `HERMES_WRITE_SAFE_ROOT=/opt/data` (`Dockerfile:449` at upstream
`4097709b0c`, as carried in `tests/scripts/fixtures/hermes-src/`; it was line 379
at `ab0d984145`), so the monitor's `fleet-stacks.json` sits
where a companion's file tools reach. The URL in it must therefore not be the
relay's read-write login, and the MCP's read-only `PGOPTIONS` is only a session
default an inherited value replaces (`fleet-mcp.mjs:338`; issue #302, regression
plan 2026-09-28 finding 3).

**What it is.** `control-plane/deployment/monitor-db-role.sql` creates
`kinerary_fleet_ro`: `LOGIN NOINHERIT`, no other attribute, no memberships,
connection limit 20, `default_transaction_read_only = on`,
`statement_timeout = 20s`, and `SELECT` on exactly the 117 columns of the 16
relations the fleet MCP reads — column-level, so `trips.companion_intro` (each
site's password), `intake_sessions.answers` and people's names stay unreadable
(the file's header). It also takes `TEMPORARY` on the database from `PUBLIC`,
which affects every role that is neither a superuser nor the database's owner:
read `\du` first. It is not a migration: a role is cluster-wide and carries a
password, and a stack without a monitor needs none (same header).
`tests/scripts/test_monitor_db_role.py` holds the list to what `fleet-mcp.mjs`
queries, and fails when a query needs a column the role lacks or the role holds
one no query needs. Such a change is not live until the role is re-applied here:
until then that tool fails with "permission denied" (`fleet-mcp.mjs:347`), never
an empty answer. One ordering follows from the grant list naming
`control_plane.assistant_events` (migration `20260925143012`, which ships with
Release A): apply the role **after** that migration has run, because the apply
fails on a database that has no such table. Until then the statistics tool's
companion-usage section says "not available — this database has no
assistant_events table yet"; after the migration and before the re-apply it says
"could not be read (permission denied for table assistant_events)", and the rest
of the digest is unaffected either way.

**Applying it.** The mechanism is `scripts/create-monitor-db-role.sh`, which
names no host, container or path and refuses when a value is unset. The values
are this VM's, so they belong in the private `kinerary-deploy`, in a wrapper
that is not in this repository and, as of 2026-09-28, not yet written. What it
sets:

| Variable | This VM | Source |
|---|---|---|
| `PSQL_CMD` | `docker exec -i kinerary-cp-postgres-1 psql -X -U kinerary_control_plane -d kinerary_control_plane` | the name `vm-relay-restart.sh:28` uses; the image's `POSTGRES_USER` (`compose.vm.yml:33`) is a superuser, which the script needs to read `pg_authid` |
| `MONITOR_DB_HOST`, `MONITOR_DB_PORT` | `127.0.0.1`, `5433` | the published loopback port (`compose.vm.yml:42`), which Hermes reaches on the host network (`compose.vm.yml:386`) |
| `MONITOR_DB_NAME` | `kinerary_control_plane` | `compose.vm.yml:32` |
| `MONITOR_DB_URL_FILE` | `/opt/kinerary/control-plane/deployment/.local-secrets/fleet_monitor_database_url` | beside the other compose secrets ([Layout](#layout)), outside `/opt/hermes-data` |
| `MONITOR_DB_URL_OWNER` | `debian` | that directory's owner ([Layout](#layout)); written mode 0600 |

Run it with `sudo`, `--check` first, and only with the owner's yes: creating the
role is a production database write. The script creates or corrects the role,
sets a password only when the role is new or the file does not hold its
password, writes the URL with `umask 077` through a temporary file moved into
place after the transaction commits, and prints the role and the path, never the
URL. The password is 32 bytes from `openssl rand`; PostgreSQL is sent only a
SCRAM verifier computed by the script, so no server log can hold it.

Then point the bootstrap at the file: `FLEET_DB_URL_FILE` is what
`bootstrap-fleet-monitor.sh` reads (`bootstrap-fleet-monitor.sh:72`). It leaves
an existing `fleet-stacks.json` alone (`bootstrap-fleet-monitor.sh:121-122`), so
to move a monitor already bootstrapped with the read-write URL, remove the
profile's `fleet-stacks.json` and run the bootstrap again. Its step 7 reads the
control plane through the MCP with the new URL (`bootstrap-fleet-monitor.sh:193-199`).

**Rotating.** `create-monitor-db-role.sh --rotate` sets a new password and
replaces the file. The profile's `fleet-stacks.json` still holds the old URL, so
remove it and rerun the bootstrap straight after; until then every monitor query
fails authentication. The MCP opens a fresh `psql` for each query
(`fleet-mcp.mjs:328`), so no open session keeps the old password working.

**Verifying.** `create-monitor-db-role.sh --check` changes nothing. It checks the
file (mode 600, owner, and that its user, address and password are the role's,
by recomputing the stored SCRAM verifier) and the role (attributes, settings, no
memberships or owned objects, no `CREATE` or `TEMPORARY`, every column readable
exactly when the list names it, nothing writable, no `SECURITY DEFINER` function
it can call). Then, as the role, inside a transaction that is rolled back and is
not read-only, it tries an `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`,
`CREATE TABLE`, `CREATE TEMPORARY TABLE` and two reads outside the list, and
requires every one to be refused with "permission denied". It exits 1 naming
each difference; a run without `--check` corrects them.

What it does not cover: the URL is still readable by every profile, so a
companion can read what the monitor reads, including the uploaded document text
inside `intake_sessions.source_document` (the MCP reads only its filename and
length, but a column grant cannot narrow a JSON value), companion bug-report
text, and Telegram chat ids. A client can also override `statement_timeout`, so
the connection limit is what bounds load.

## Companion host

The worker installs a trip's companion over SSH to a forced command, as on the
Mac — only the host changed. On the VM:

- host user **`hermes`**, uid/gid 10000 = the container's `hermes`, in the
  `docker` group; `~/.hermes → /opt/hermes-data`,
  `~/kinerary-deploy → /opt/kinerary-deploy`;
- `/usr/local/bin/hermes` (and `~/.local/bin/hermes`) is a wrapper that runs
  the CLI inside the container, so a profile name means the same files on both
  sides. It uses `docker exec -i`, which forwards stdin eagerly — callers that
  must not lose stdin close it (`companion-install-host.sh` reads the whole
  handoff up front, so it is safe);
- `~hermes/.ssh/authorized_keys` pins the worker's **VM-only** key to
  `command="/opt/kinerary/scripts/companion-install-host.sh",restrict`;
- ACLs give `hermes` traverse-only on the deploy root, `setup-mcp.sh`, and
  `trips/` + `logs/` (with default ACLs so files the worker creates later stay
  writable) — and nothing in `provisioning.env`, `vm.env` or other secrets;
- `.local-secrets/architecture.relay-host.json` is a minimal relay block that
  `enroll_relay` reads for the relay URL and secret.

`companion-install-host.sh` starts the gateway through `start_gateway_supervised`
on non-Darwin hosts (stop, then start — the s6 twin of launchd's
bootout-then-bootstrap). `setup-mcp.sh` needed no change.

### Delivering a saved model chain to the companions (owner dashboard F2, off by default)

A companion's model lives in its own profile's `config.yaml` (`model`, `fallback_providers`, `delegation`), and a template change never
reaches a running one. The owner's Models page can save one chain for every companion
(`docs/specs/sprint-10/x-owner-f2-companion-delivery.md`); the rollout's **companion step** is what puts it into a profile, and only
when its own environment says so:

- **`KINERARY_COMPANION_MODEL_DELIVERY=1`** in the environment of `trip-rollout.py execute`, with the other rollout variables.
  Anything else, or unset, is off, and off is the companion step exactly as it was (no new request to the installer, no new SQL).
  On, with no chain saved, the step still writes nothing to the profile; it reads the profile back after the restart and records it.
- On, with a chain saved: after the re-render and before the gateway restart the step sends the host's `companion-install-host.sh`
  a `companion_model_apply` request, which re-checks the chain (a closed provider list, a model id pattern, one to four entries) and
  **refuses a provider the host holds no credential for in Hermes' own store** (`<HOME>/.hermes/auth.json`, presence only). It
  changes the three keys and no others, after copying `config.yaml` to `<HOME>/.hermes/profile-backups/<profile>/model-<stamp>/`
  (the newest three kept). To undo one trip: put that copy back and restart its gateway.
- **The host's script must be this release's** on both sides: the worker's sweep asks the read-only `companion_model_read` on every
  run (an older script refuses it and every profile is stored as `unsupported`, nothing else is affected), and the rollout needs the
  write request on the host that holds the profile.
- A chain written but not confirmed running (a turn in flight declined the restart) is recorded as pending, not delivered. A profile
  edited in place is refused unless the plan says `--overwrite-edited-companion`.
- Provider credentials are not delivered by this: the host's Hermes has to be signed in to each provider in the chain.

### Tearing a trip down from the VM

```bash
control-plane/deployment/vm-teardown-trip.sh --trip <slug|trip_id>            # the plan
control-plane/deployment/vm-teardown-trip.sh --trip <slug|trip_id> --execute  # do it
```

The same `scripts/teardown-trip.py`, run as root with the VM's locations
(`KINERARY_DEPLOY_ROOT`, `KINERARY_HERMES_HOME`, `KINERARY_COMPOSE_PROJECT`,
`KINERARY_HERMES_CONTAINER`). On Linux it finds a companion's gateway as an s6
slot in the Hermes container rather than a launchd agent, confirms the bridge's
listener with `ss` where there is no `lsof`, reads `vm.env` over
`provisioning.env` the way compose does, and after deleting the profile runs
`/command/s6-svscanctl -an /run/service` — Hermes's own delete leaves the
supervisor behind — then fails the run if one survives. The e2e runner uses it
with `KINERARY_TEARDOWN=…/vm-teardown-trip.sh`.

Proven 2026-09-11 on a throwaway trip with a companion installed through the
forced command: backup, gateway uninstalled, bindings closed and slug retired,
profile deleted and stayed gone through the 70 s cron watch, no supervisor left.
The Cloudflare/NPM/LXC and bridge steps were then proven by the first VM
provisioning run (below): LXC, NPM host, DNS record and ingress rule all gone,
the trip-mcp bridge stopped on its port, and the RPi4's cloudflared config
byte-identical to before the run.

### The owner's removal request (trip deletion, off by default)

With the `trip_delete` switch on for a trip, its owner can ask on the dashboard for it to be removed. The API writes a
row in `control_plane.trip_deletion_requests`; the worker runs it through the forced command
`scripts/trip-teardown-host.py` (install: the script's own header). The worker needs `TRIP_TEARDOWN_SSH_HOST`,
`_USER`, `_KEY` and `_KNOWN_HOSTS` (`vm.env.example`), with the key and the pin mounted into its container; no compose
overlay mounts them yet. The key file must give group and others no permission (0600, as for the other mounted
keys): the worker refuses to start otherwise. Unset, a request stays `requested` and the worker says `trip deletion: OFF` at start. Design and
states: `docs/specs/sprint-10/x-trip-delete.md`.

A request in state `close_failed` was given up on (the operator notice names it, the step and the code). Its trip stays
marked, so nothing builds it and no new interview starts for it. Fix the cause, then send it round again; the steps already done are kept:

```sql
UPDATE control_plane.trip_deletion_requests SET state = 'requested', attempts = 0, next_attempt_at = NULL
 WHERE id = 'tdr_…' AND state = 'close_failed';
```

## Organizer portal and runtime gateway (optional)

Two more services, off unless asked for: **`portal`** (the `web/` single-page app
behind nginx, with a same-origin `/v1` proxy to the api) and **`runtime-gateway`**
(`control-plane/runtime-gateway`, the front door that signs a portal member into a
trip site). Both belong to the compose profile `web`. Without
`COMPOSE_PROFILES=web` in `vm.env` neither exists, no env variable below is read
by anything that matters, and `up`, `kinerary-cp-release` and every image are
exactly what they were — `tests/scripts/test_vm_web_profile.py` renders
`compose.vm.yml` both ways and fails if switching the profile on changes anything
but the two services it adds (and the three pass-through variables of the api and
the one of the worker, which are empty until `vm.env` sets them). Nothing about this deployment lives in the repository: origins, secrets
and the interface the ingress reaches are all `vm.env`, and the profile file is
kept in kinerary-deploy.

**Two clocks.** The services, the api's `web` block and the worker's exchange key
are control-plane changes: they reach every trip at the next restart. A trip *site*
is different — the exchange key is written into a site's `.env` when the worker
**builds** it, so a trip built before the key was set cannot be launched from the
portal until its identity sidecar and key are installed (see
`docs/runtime-session-exchange.md`, "Existing runtimes need…"). Set the key before
the trips that should be reachable are built, or install it on the existing ones. Turning
on per-trip keys is a rotation of this key, in the order set out under "Rolling it out" in
`docs/runtime-session-exchange.md`; it is not "copy the current key into the legacy variable".

### What to set (`vm.env`; names only — `vm.env.example` has the commented list)

| Name | What |
|---|---|
| `COMPOSE_PROFILES` | `web` switches the two services on. The release tool reads it from `provisioning.env`/`vm.env` (later wins), so upgrade, verify and rollback follow it |
| `KINERARY_ARCHITECTURE_PROFILE` | absolute path of the architecture profile **with** a `web` block. Unset, the stack mounts the repository's `architecture.local.example.json` as before |
| `PORTAL_ORIGIN`, `RUNTIME_ORIGIN` | the two public `https://` origins, exactly as the profile's `web.public_origin` / `web.runtime_origin` |
| `RUNTIME_EXCHANGE_KEY` | the secret the api (`env://RUNTIME_EXCHANGE_KEY` in the profile) and the gateway share; the worker is handed it as `CONTROL_PLANE_EXCHANGE_KEY`. Every trip site holds it too **until per-trip keys are on**; from then on a trip site holds a key of its own (or, if it has not been re-keyed, the previous value of this one, as `RUNTIME_LEGACY_TRIP_KEY`), and turning them on means **rotating this key** (see the paragraph above) |
| `RUNTIME_TRIP_KEY_MASTER`, `RUNTIME_LEGACY_TRIP_KEY` | optional, off when empty: per-trip keys (`docs/runtime-session-exchange.md`, "Per-trip keys"). The master goes to the gateway and the worker only (the worker reads it as `CONTROL_PLANE_TRIP_KEY_MASTER`); the legacy key, to the gateway only, is the **previous** `RUNTIME_EXCHANGE_KEY`. With the master set the gateway refuses to start if any two of the exchange key, the master and the legacy key are equal, and the worker refuses to start if the master equals the exchange key |
| `TRIP_MCP_BRIDGE`, `TRIP_MCP_SHARED_SITE_URL` | `TRIP_MCP_BRIDGE=shared` puts every trip behind one bridge process (`mcp/README.md`, "Shared mode"). `TRIP_MCP_SHARED_SITE_URL`, `http(s)://<host>:<port>`, is the bridge as a trip **container** reaches it: required with `shared`, refused without it. A new trip's `.env` gets `HERMES_URL=<it>`, and the worker checks from inside the container, after the trip is wired, that the bridge answers there. The bridge must listen on an address containers can reach (`MCP_BIND_HOST`, loopback by default) |
| `RUNTIME_COOKIE_SECRET` | the gateway's cookie-sealing secret: at least 32 random bytes, independent of every other secret |
| `WEB_BIND_IP`, `PORTAL_PORT`, `RUNTIME_GATEWAY_PORT` | where the ingress reaches the two services. Loopback (`127.0.0.1`), `4173` and `4320` unless set — the same posture as `CONTROL_PLANE_BIND_IP` for the api |
| `RUNTIME_PUBLIC_SUFFIXES`, `RUNTIME_SAME_SITE_OK`, `RUNTIME_UPSTREAM_TIMEOUT_MS` | gateway tuning, usually unset (see "Same site" below) |

These are plain `vm.env` variables like `CONTROL_PLANE_OPERATOR_KEY`, not files
under `.local-secrets/`: the api and the gateway each read their secret from the
environment (`env://` in the profile; the gateway has no file option), and a
compose secret that only exists when the profile is on cannot be attached to the
api conditionally. `vm.env` is root 0600, like the other keys in it.

### The api's profile

`compose.vm.yml` mounts one architecture profile into the api, `migrate`, the relay
and `companion-mcp`. To switch the portal on, copy
`control-plane/deployment/architecture.vm-web.example.json` into kinerary-deploy,
replace its placeholder origins, `runtime_upstream_host_suffixes` and
`telegram_bot_username`, and point `KINERARY_ARCHITECTURE_PROFILE` at the copy.
It is the VM's existing example plus a `web` block, and a test keeps the two from
drifting. Notes on what you are filling in:

- `web.runtime_upstream_host_suffixes`: the DNS domain the trips' own hostnames live
  under. A trip's `private_url` is `https://<its hostname>`, and the api refuses a
  route whose host is not that domain or under it (`RUNTIME_ROUTE_INVALID`). The
  gateway fetches those hostnames from inside its container, so they must resolve
  and answer from the VM.
- Secret references in the `web` block: `env://RUNTIME_EXCHANGE_KEY` and
  (optionally) `env://PORTAL_EMAIL_API_KEY` are the
  only `env://` names the api container is given. A bot token for the Mini App is
  `file:///run/secrets/telegram_creds` (already mounted; it is the one bot's token).
  `kinerary-cp-release plan` and `upgrade` refuse a profile that names any other
  `env://` variable, or one that is unset, before anything is switched.
- **The new My trips page** (`web.dashboard_v2`, boolean, default `false`;
  `docs/specs/sprint-9/x-dashboard-user-pages.md` D9). `true` shows the redesigned My trips
  to every account, through `GET /v1/me`'s `ui.dashboardV2`. The trip page has its own
  per-trip switch, `dashboard_v2`, and does not read this key.
  **Rollback trap:** the `web` block is strict, so any release older than the one that
  added this key refuses a profile that names it, even as `false`. The api, relay,
  migration runner and companion MCP then fail to start. Before rolling the VM back
  past that release, remove `dashboard_v2` from the profile first.
- **Sign in with Google** (`web.google_client_id`; owner decision 2026-10-23). The portal
  uses Google Identity Services: the page draws Google's button from a **public** OAuth
  client ID, Google hands back a signed ID token, and `POST /v1/auth/google` verifies it
  (signature, expiry, issuer, and the audience, which must be this client ID). There is
  **no client secret, no env variable and no redirect URI**. It covers the portal only
  (creating trips); trip sites have their own sign-in and are untouched. Steps, once:
  1. In the Google Cloud console, *APIs & Services*, *Credentials*, *Create credentials*,
     *OAuth client ID*, application type **Web application**. (If the project has no
     consent screen yet, create it; the default `openid`, `email` and `profile` scopes
     are all this needs, and publishing status must be *In production* or only listed
     test users can sign in.)
  2. Under **Authorized JavaScript origins** add the portal origin exactly as it is in
     the profile's `web.public_origin`: scheme and host (and port, if any), no path, no
     trailing slash, e.g. `https://<PORTAL_ORIGIN host>`. Add every other origin the
     portal is served from (a staging host, `http://localhost:<port>` for local review).
     Leave **Authorized redirect URIs** empty: nothing redirects.
  3. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) into the profile:
     `"google_client_id": "<id>.apps.googleusercontent.com"`. It is not a secret and is
     served to every visitor by `GET /v1/auth/capabilities`, so it is a plain string in
     the profile, not an `env://` reference and not in `vm.env`.
  4. Roll the api (`kinerary-cp-release upgrade`). Check it: `GET /v1/auth/capabilities`
     answers `"google": true` and `"googleClientId": "…"`. Left out, Google sign-in is
     **off**, the api logs `google_sign_in.disabled` at boot, and sign-in is email and
     password.

  What it does: sign-up and sign-in in one. A Google account whose address Google has
  verified (`email_verified` is exactly `true`) either creates a new organizer account for
  that address or, for an address that already has one (password, invitation or email
  sign-up), attaches the Google identity to it: one address is one user. Every failure
  (garbage, bad signature, wrong audience or issuer, expired, unverified address) is the
  same `401 GOOGLE_SIGN_IN_FAILED`; the api logs `google_sign_in.refused` with a reason
  code only, never the token or the address. A token is also single use and bound to the
  browser that asked: the page first calls `GET /v1/auth/google/nonce` (the api sets a
  five-minute HttpOnly cookie, `kit_gnonce`, and returns only its hash for Google to sign
  into the token), and `POST /v1/auth/google` accepts the token only with that cookie, at
  most five minutes after the api issued it (the issue time is inside the secret the
  token's nonce hashes), and only once: the nonce is spent in the sign-in transaction
  (table `control_plane.google_signin_nonces`; a replay of the identical token and cookie is
  `401 GOOGLE_SIGN_IN_FAILED`, logged with reason `NONCE_REPLAYED`; expired rows are
  deleted by the next sign-in). The cookie is cleared once its nonce has matched, not on a
  refusal that proves nothing about it, so another tab's attempt is not broken. An email
  claim that is not a plain address (a second `@`, whitespace, `<>",`, non-ASCII) is
  refused as `GOOGLE_SIGN_IN_FAILED` (reason `EMAIL_MALFORMED`), and a `@googlemail.com`
  address is the same account as its `@gmail.com` spelling. A token's `azp`, when
  present, must be the client ID.
  Google signs people in only for addresses **Google itself runs** (owner decision
  2026-10-23: "if it is a google account it will do the signing, otherwise regular
  signup"): `@gmail.com` and `@googlemail.com`, or a Workspace address whose token carries an
  `hd` claim equal to the address's domain (exact match, not a suffix). Any other address,
  an `outlook.com` or company address that is merely attached to a Google account, is
  refused with `401 {"error":"GOOGLE_USE_EMAIL_SIGN_UP"}` and the page says "This address
  isn't a Google account", with links to the email sign-up and sign-in. The answer is the
  same whether or not that address already has an account, nothing is written, and the
  api logs `google_sign_in.refused` with reason `EMAIL_NOT_GOOGLE_AUTHORITATIVE` only. It
  is given only for a genuine token bound to the asking browser; anything else is the
  ordinary `GOOGLE_SIGN_IN_FAILED`. The button is not drawn inside the Telegram
  Mini App, because Google's popup cannot open there.
  The previous profile fields `google_client_id_secret_ref` and `google_client_secret_ref`
  are **refused** (the api will not boot with them, and `kinerary-cp-release plan` says
  so first), with a message naming `web.google_client_id`; remove both when you add it.
  The portal's nginx lets `accounts.google.com` scripts, frames and connections through
  on the `/sign-in` and `/sign-up` documents only (`web/nginx.conf`,
  `@google_sign_in_shell`); every other page's policy does not mention Google, and the
  `/mini-app` framing policy is unchanged.
- **Email for the portal's own sign-up and password reset** (`web.email_provider`,
  `web.email_api_key_secret_ref`, `web.email_from`). `email_provider` is `"resend"`
  (POST `https://api.resend.com/emails` with the key as a bearer token; the key
  reference and the sender address are both required) or `"log"` (sends nothing;
  refused in a production profile). Leave all three out and email is **off**: the
  routes `POST /v1/auth/sign-up` and `/v1/auth/password/forgot` answer 503
  `SIGN_UP_UNAVAILABLE`, `GET /v1/auth/capabilities` says `emailSignUp: false`, the
  page says "Sign-up isn't open yet", and the api logs `email_auth.disabled` at
  boot. The links in the messages are built from `web.public_origin`. The address,
  domain and key live in the deployment's profile and secrets, never in this
  repository. **The key goes in `vm.env` as `PORTAL_EMAIL_API_KEY`** and the profile
  names it as `"email_api_key_secret_ref": "env://PORTAL_EMAIL_API_KEY"`:
  `kinerary-cp-release` refuses an `env://` name outside its allow-list
  (`WEB_API_ENV` in `vm-release.py`, mirrored in `compose.vm.yml`), and
  `PORTAL_EMAIL_API_KEY` is on it, so `plan` refuses a profile that names it
  while `vm.env` leaves it empty. The sign-up flow itself: a new organizer gives an
  address only, is emailed a link, and chooses their name and password on the page
  the link opens (opening it spends nothing; the submit does). Neither is asked
  for at sign-up, because anyone can start a sign-up for anyone's address and
  would otherwise know the password or write the name. Only a strict ASCII
  address is accepted (400 `INVALID_EMAIL` otherwise), and sending is bounded by
  persistent budgets, not memory: 5 messages per address per hour and 60 in all per
  minute; past either the request is answered as usual, nothing is sent, and the
  api logs `email_auth.address_send_budget_exhausted` or
  `email_auth.global_send_budget_exhausted`. A reset also revokes the user's
  unredeemed Telegram link tokens and interview links. Like the Mini App fields,
  the profile schema is strict: add these keys only in the same step as an upgrade to a revision that contains this change.
- **Telegram Mini App fields** (`web.telegram_bot_token_secret_ref`,
  `web.telegram_init_data_max_age_seconds`) and **`public_api.trust_proxy`** arrive
  with the Mini App sign-in change (#442, PR #456). The profile schema is strict, so
  a revision from before it **rejects** those keys and the api does not start: add
  them only once the revision you are upgrading to contains that change, and add
  them in the same step as the upgrade (the example file leaves them out for that
  reason).
- **`public_api.trust_proxy`.** Behind the ingress every client reaches the api from
  the portal container's address, so the per-IP sign-in limits
  (`/v1/auth/email-password`, `/v1/auth/password`, `/v1/auth/telegram-mini-app`)
  become one budget for everyone. Set it to the number of proxies between the browser
  and the api that append to `X-Forwarded-For`: the portal's nginx is one, the ingress
  another, and anything in front of the ingress that appends (a CDN, a tunnel daemon)
  one more. A wrong number is worse than none — too high lets a caller choose their
  own address with a header; `docs/telegram-mini-app.md` explains. Count your chain
  once, from the ingress's configuration, rather than from this page.
- `signup.auto_approve` in the example is `true`, as in the profile this VM already
  mounts. That is a decision for the owner to confirm *before* the portal is public
  (it is the front-door admission gate; see the schema comment in
  `control-plane/api/src/config.ts`).

### A separate chat for operator notices

Two kinds of message go to the operator. The **signup approval DM** (Approve / Reject
buttons) goes to `signup.super_admin_chat_id_secret_ref`, a private chat, and stays
there. The **operator notices** (`operator_*`: provisioning approved, complete, failed)
are monitoring; by default they follow the same chat, which is also where the owner
talks to the bot, so they arrive in the middle of whatever is being discussed.
`signup.operator_notices_chat_id_secret_ref` (optional) names a different chat for the
notices only, normally a Telegram group the bot has been added to:

1. Add the bot to a group and note its chat id (negative; for a supergroup it starts
   `-100`, which is the form to use, because Telegram gives a group a new id when it is
   upgraded to a supergroup, and the notices then fail).
2. Put the id in `vm.env` as `CONTROL_PLANE_OPERATOR_CHAT_ID`. The worker already reads
   that variable for the notices it queues (complete, failed); compose now hands it to
   the api and the relay too.
3. In the profile copy, add `"operator_notices_chat_id_secret_ref": "env://CONTROL_PLANE_OPERATOR_CHAT_ID"`
   to the `signup` block.
4. Recreate the api and worker, and restart the relay with `vm-relay-restart.sh`, so each takes the new environment and profile.

What it does: the outbox dispatcher sends every `operator_*` row to that chat instead of
the chat the row was addressed to (the worker queues two of the three notices with its
own environment's chat, so the redirect is made when the row is sent), and the relay
ignores every update from that chat: no reply, no "bind this group" help, no greeting
when the bot is added (a `relay.ops_chat_ignored` debug line, which does not carry the id).
A ref that is named but empty stops the api at boot, and logs
`relay.ops_chat_unresolved` in the relay, rather than quietly sending notices back to the
private chat. A value equal to the super-admin chat is refused
(`operator_notices.same_as_super_admin`) and treated as unset. Unset, nothing changes.
The setting changes where notices are sent, not whether they are queued: the API
queues the "approved" notice only when `super_admin_chat_id_secret_ref` is set.

### Same site

The gateway's per-trip cookie is `SameSite=Strict`, so `PORTAL_ORIGIN` and
`RUNTIME_ORIGIN` must share a registrable domain (`portal.example.com` and
`runtime.example.com`, not two different domains). The gateway refuses to start
otherwise, and the release tool refuses the plan first. Where the shared domain sits
under a public suffix such as `co.uk`, name it in `RUNTIME_PUBLIC_SUFFIXES`;
`RUNTIME_SAME_SITE_OK=1` overrides a wrong guess and is logged loudly — avoid it.

### Ingress

Two hostnames, both HTTPS, terminated at the ingress. The api only *enforces* https
origins when the profile says `"environment": "production"` (`config.ts`), which the
VM's current profile does not — whether to change that is a separate decision, but
session cookies are marked `Secure` only when `web.public_origin` is https
(`portal.ts`), so a public portal needs https regardless:

| Hostname | Forward to |
|---|---|
| the `PORTAL_ORIGIN` host | `WEB_BIND_IP:PORTAL_PORT` (plain HTTP) |
| the `RUNTIME_ORIGIN` host | `WEB_BIND_IP:RUNTIME_GATEWAY_PORT` (plain HTTP) |

`WEB_BIND_IP` has to be an address the ingress can reach; loopback is only right
when the ingress runs on the VM. The runtime hostname carries trip traffic that the
portal's does not — server-sent events, large uploads and streamed downloads — so
its route must not buffer responses, must not cap request bodies below the trip's
own limit and must allow long-lived connections. Do not publish either port beyond
the ingress.

### Order of operations

1. **Prerequisites, outside the VM:** the two DNS names and certificates; the ingress
   routes above (they can exist before anything answers); the Google client if used;
   the Telegram step below if the Mini App is wanted.
2. **kinerary-deploy:** the profile copy, then the `vm.env` values. `COMPOSE_PROFILES`
   goes in **last**. Generate the exchange key and cookie secret there; never paste
   them anywhere else.
3. `sudo kinerary-cp-release plan main` and `upgrade main --dry-run`. With the profile
   on, the plan checks — names only, never values — that every variable above is set,
   that the profile has a `web` block whose origins equal `PORTAL_ORIGIN` /
   `RUNTIME_ORIGIN`, that the two share a site, and that every `env://` reference is
   one the api is given; it lists the two extra images; and the dry run names the extra
   services it would start and check.
4. **Upgrade through the release tool**, in the usual window (the pre-upgrade dump and
   snapshot are unchanged by this). It builds `kinerary-cp/portal:<rev>` and
   `kinerary-cp/runtime-gateway:<rev>` beside the other three, starts them in the same
   `up` as the api, and `--wait` covers their health checks. The api restarts first; the
   portal's nginx re-resolves it (see below), so no portal restart is needed.
5. **Verify.** `sudo kinerary-cp-release verify` adds four lines when the profile is
   on: each container runs on the current revision; `GET /v1/auth/capabilities`
   answers **through the portal's own nginx** (so the proxy and the api behind it in one
   request); the gateway's `/health` answers. Then from outside: the portal origin
   loads, `<PORTAL_ORIGIN>/v1/auth/capabilities` returns JSON, and
   `<RUNTIME_ORIGIN>/health` returns `{"ok":true}`.
6. **Browser acceptance** is `docs/landing-spa-test-runbook.md`'s list, on this
   deployment.

**Telegram, one time** (only for the Mini App, and only once the revision carries
#456). The bot's Mini App has to point at `<PORTAL_ORIGIN>/mini-app`, set by hand in
@BotFather on the bot named in `web.telegram_bot_username` (as of 2026-10: Bot
Settings, then Configure Mini App / Main App; the menus move, so follow BotFather's
own wording). At boot the api calls `getMe` and logs `mini_app.bot_checked` with
`has_main_web_app`; `mini_app.bot_token_mismatch` means the token is not the named
bot's, and the feature stays off.

**The `/v1` proxy** (`web/nginx.conf`, an envsubst template): the portal image takes
`CONTROL_PLANE_API_ORIGIN` (compose sets it to the api's service name on the shared
network) and the container's own DNS server, and resolves the api *as the answer
expires*. A literal `proxy_pass` resolves once at start and keeps the old address
after the api container is recreated — every upgrade does that — answering 502 until
the portal restarts too; measured on 2026-10-20 with a stand-in api (200, then 502
for the literal form and 200 for this one, after the api came back on a new address).
To check a change to the template without a container of your own:

```bash
docker run --rm -e CONTROL_PLANE_API_ORIGIN=http://api:4310 -e NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
  -e 'NGINX_ENVSUBST_FILTER=^(CONTROL_PLANE_API_ORIGIN|NGINX_LOCAL_RESOLVERS)$' \
  -v "$PWD/web/nginx.conf:/etc/nginx/templates/default.conf.template:ro" \
  --entrypoint /docker-entrypoint.sh nginx:stable-alpine nginx -t
```

`tests/scripts/test_vm_web_profile.py` runs exactly this (skipped, saying so, when
docker or the image is absent) and also asserts the asset-cache regex is quoted:
unquoted, nginx reads the `{` of `{8,}` as a block and refuses to start (#441). The
portal image is built from the **repository root** (`docker build -f web/Dockerfile .`),
because the stylesheet imports `shared/brand-tokens.css`.

**Rollback.** `kinerary-cp-release rollback` to a revision that has the portal keeps
the pair on that revision's images (it fails if those images were pruned, like the
others). To a revision from **before** the portal existed it starts none, says so, and
`--remove-orphans` removes the running pair; `COMPOSE_PROFILES=web` can stay in
`vm.env` meanwhile and is ignored by that revision. The api's profile file is a
separate matter: a profile with a `web` block is read by the older api too, which
serves the portal routes it knows.

**Turning it off.** Remove `web` from `COMPOSE_PROFILES` in `vm.env`, then remove the
containers — switching the profile off does not stop a running pair, and `verify`
keeps saying so until they are gone:

```bash
$C --profile web rm -sf portal runtime-gateway
```

Then, if the api should stop serving portal routes, remove
`KINERARY_ARCHITECTURE_PROFILE` (back to the repository example) and recreate the api
(`$C up -d api`, which restarts it — a window, not a reflex), and take the two ingress
routes down. The exchange key already written into trip sites stays; it is inert
without a gateway holding the same key.

## WhatsApp (optional)

WhatsApp through the relay (spec `docs/specs/sprint-9/625-whatsapp-via-relay.md`) needs one more
process on the VM: the **bridge**, a Node sidecar (`control-plane/whatsapp-bridge`) that holds one
logged-in WhatsApp session and answers the relay over loopback HTTP. It is **off unless `vm.env`
turns it on**, and off it asks for nothing: no file, no secret, no variable, no image, no line in
`kinerary-cp-release` output. The relay logs `relay.whatsapp configured:false` and Telegram is
exactly what it was.

**How it is switched on, in three lines.** `WHATSAPP_BRIDGE_ENABLED=1` in `vm.env` makes every
compose command add `compose.vm.whatsapp.yml` to `compose.vm.yml` (the release tool and the scripts
that call compose all take the file set from one place). The overlay adds the `whatsapp-bridge`
service and hands the relay the two secret *files* its `relay.whatsapp` block names. Pair the phone
once, then switch the feature on for a trip with the feature-switch command.

It is an overlay, not a compose profile, on purpose: the relay is always created, and a `file:` secret
whose file is missing stops `up` for the relay, Telegram with it. A profile cannot attach a secret to
the relay conditionally. `tests/scripts/test_vm_whatsapp.py` renders the stack both ways and fails
unless switching the overlay on adds the bridge and the relay's two secrets and changes nothing else.

**Two clocks.** The bridge, the overlay and the relay's profile block are control-plane changes: they
reach every trip at the next restart. Whether a trip may use WhatsApp is a per-trip feature switch
(`whatsapp`), a data change.

### Before the first time

1. The release tool that runs the upgrade is the one *already installed*; it is replaced at the end of
   a successful upgrade. Upgrade to a release that carries this overlay **first**, let it finish (it
   installs the new tool), and only then set `WHATSAPP_BRIDGE_ENABLED`. An older tool would
   not bring the bridge up, and would remove it as an orphan.
2. **A dedicated number with an empty address book.** Pairing hands the linked device the phone's
   address book and history-sync notices. The bridge subscribes to neither and logs neither, but the
   library keeps linked-identity-to-phone mappings in the session directory. Do not use a person's
   number.
3. Choose where the session lives: a **host directory outside every git checkout** (the bridge refuses
   a session inside a work tree, but inside its container it only sees the mount, so the release tool
   and `vm-whatsapp-pair.sh` check the host path), mode `0700`, owned by uid 1000 (the user the bridge
   and the relay run as):

   ```bash
   sudo install -d -m 0700 -o 1000 -g 1000 <session dir>
   ```

   It is the WhatsApp account: anyone who copies it controls the number. Keep it on the VM's own disk:
   it is then **in every VM snapshot** and in any backup of that disk (on the NFS export it would be in
   neither). It is never in an image and never in the repository.

4. **The order, so no step runs against a half-made setup.** Create the session directory and the two
   secret files, add the `relay.whatsapp` block to the profile, and set `WHATSAPP_SESSION_DIR` first; set
   `WHATSAPP_BRIDGE_ENABLED=1` **last**, because from then on every compose command carries the overlay and
   compose refuses to parse without the session path. Then pair, then **recreate the api, then restart
   the relay** (`docker compose <the -f files> up -d --no-deps --force-recreate api`, then
   `vm-relay-restart.sh`), or let the first upgrade after this do both. Each reads the profile once, at
   start: an api started before the block shows no WhatsApp card and answers the WhatsApp routes 404, and
   a relay started before the block and the secrets logs `relay.whatsapp configured:false`. Neither looks
   again on its own. The api goes first because a bad profile then fails the api while Telegram (the
   relay) keeps running. **Before either restart, check the edited profile parses**: invalid JSON stops
   the api, migrate, the relay and companion-mcp at their next start, which may be days later.

### What to set (`vm.env`; names only — `vm.env.example` has the commented list)

| Name | What |
|---|---|
| `WHATSAPP_BRIDGE_ENABLED` | `1` (or `true`, `yes`, `on`) switches the overlay on. Read from `provisioning.env`/`vm.env`, the later wins, so upgrade, verify and rollback follow it. Anything else, or unset, is off |
| `WHATSAPP_SESSION_DIR` | **required when on.** The absolute host path above. Compose refuses to parse without it, and the bridge's mount does not create a missing path |
| `WHATSAPP_BRIDGE_PORT` | the bridge's loopback port, `4340` unless set. Must equal the port in the profile's `bridge_url` |
| `KINERARY_ARCHITECTURE_PROFILE` | the profile that carries the `relay.whatsapp` block (below) |

### The two secrets (files, not variables)

Two files in `.local-secrets/` (next to the other compose secrets, [Layout](#layout)), owned by uid 1000, mode
`0600` (the bridge refuses a secret file readable by group or others):

```bash
cd <deployment dir>/.local-secrets
( umask 077; openssl rand -hex 32 > whatsapp_bridge_secret; openssl rand -hex 32 > whatsapp_sender_id_key )
sudo chown 1000:1000 whatsapp_bridge_secret whatsapp_sender_id_key
```

| File | Read by | What it is |
|---|---|---|
| `whatsapp_bridge_secret` | the bridge and the relay | the bearer secret on every request between them. Both read the same file; at least 32 characters, no whitespace. Rotate it by writing a new value and restarting the bridge **and** the relay; nothing is lost |
| `whatsapp_sender_id_key` | the relay only | the key the opaque sender ids are derived from (HMAC-SHA256, at least 32 bytes). It must differ from the bridge secret (the relay refuses both equal) |

**Generate `whatsapp_sender_id_key` once and never rotate it casually.** Every WhatsApp person id, private
chat alias and group alias is derived from it (`identity.ts`, `whatsappOpaqueId`): a new key gives every
person a new id, so **every WhatsApp private binding and person link is orphaned**: people have to bind
again and the existing rows no longer match anyone. It lives in the VM snapshot and in every backup of
`.local-secrets/`; restore it with the database, never apart from it. Losing the file is the same as
rotating it. (Only the relay reads either secret: the api reads `relay.whatsapp.number` and the code
lifetime for the dashboard and resolves no secret reference, so neither file is mounted in the api.)

### The profile's `relay.whatsapp` block

Added to the architecture profile `KINERARY_ARCHITECTURE_PROFILE` names (the api, `migrate`, the relay and
`companion-mcp` all read that one file). It is not in `architecture.vm-web.example.json`: a test keeps
that file equal to the local example plus its `web` block, and a block that needs a real number does not
belong in a shared example. The placeholder number below is not one:

```json
{
  "relay": {
    "whatsapp": {
      "bridge_url": "http://127.0.0.1:4340",
      "bridge_secret_ref": "file:///run/secrets/whatsapp_bridge_secret",
      "sender_id_secret_ref": "file:///run/secrets/whatsapp_sender_id_key",
      "number": "15555550123"
    }
  }
}
```

Merge it into the profile's existing `relay` object. `number` is the bot's number, digits only, country
code first, no `+`: it is what the dashboard's `wa.me` links open. `code_ttl_seconds` and
`code_attempts_per_hour` are optional. A block the schema refuses, or a secret that does not resolve,
switches **WhatsApp** off and nothing else: the relay logs one `relay.whatsapp_disabled` line naming the
field and the rule (never a value) and serves Telegram as ever.

### Pairing

```bash
sudo KINERARY_PROVISIONING_ENV=<deploy root>/provisioning.env KINERARY_VM_ENV=<deploy root>/vm.env \
  control-plane/deployment/vm-whatsapp-pair.sh
```

From an interactive terminal (the QR is drawn in it). It refuses unless WhatsApp is on and the session
directory is set, outside every checkout and present. It stops the serving bridge if one is running
(two processes on one session log each other out), runs the bridge image once with `--pair-only`, and
starts the serving bridge again afterwards, also after a failed attempt if one was running. On the
phone: WhatsApp > Settings > Linked devices > Link a device, then scan. When it prints `Paired`, the
bridge is up. The first pairing needs no earlier upgrade: `compose run` builds the bridge image from the
checkout if it is not there yet (checked with the overlay, no image, exit 3 on an empty session). A
relay that was already running with the block and the secrets finds the bridge by itself (it retries with a
30-second cap); one started without them (`relay.whatsapp configured:false`) needs the api recreated and
`vm-relay-restart.sh`, or the next upgrade, as in step 4 above.

### Releases and rollbacks

With WhatsApp on, `kinerary-cp-release`:

- **plan / upgrade** build `kinerary-cp/whatsapp-bridge:<rev>` beside the other images (only then:
  a stack that never enabled WhatsApp builds nothing extra), validate the target's overlay with its own
  `compose.vm.yml`, and refuse before anything changes when a secret file is missing, readable by group
  or others, too short or equal to the other, or when the session directory is unset, missing, open to
  others, owned by another uid or inside a git work tree. An unpaired session, or a profile that would leave
  the bridge unused (wrong port, other secret refs, no block), is a warning, not a refusal.
- **bring the bridge up on the new image before the relay restarts**, so the relay meets a bridge that
  is already connecting. The bridge is not in the `--wait` list: an unpaired bridge exits 3 and would fail
  the release. Its restart pauses WhatsApp (messages sent meanwhile are delivered when it reconnects,
  within ten minutes); Telegram is not touched.
- **verify** prints the bridge's `state` (read in-process from `/health` with the secret, which is never
  shown; the bot's number in that answer is dropped before anything is printed), and looks in the relay's
  log for `relay.whatsapp configured:true` and `whatsapp.bridge_state … connected`. **An unpaired,
  logged-out, missing or unreachable bridge is a `WARNING` line, never a failed check:** a failed verify
  rolls the release back, and WhatsApp being down must not take Telegram with it.
- **rollback** brings the bridge to the target revision's image like any other service. A revision that
  was never built with WhatsApp on has no bridge image: it is built from that revision's source before
  the switch (and if that fails, rollback goes on and says so). Rolling back to a version from before the
  overlay removes the bridge as an orphan: the overlay is left out of every compose command, which is
  what the file-set rule above is for.
- **dry-run** prints a line for each of these actions.

The restart policy is `unless-stopped`, so the bridge comes back after a VM reboot or a Docker daemon
restart. It cannot loop against WhatsApp: an **unpaired** session exits 3 before the WhatsApp library is
even loaded, so its restarts stay on the VM and Docker backs them off (verify says `unpaired` until
`vm-whatsapp-pair.sh` runs); a **logged-out** or **replaced** session does not exit at all (the process
stays up and says so on `/health`; it never retries). `docker compose <the -f files> stop whatsapp-bridge`
keeps it down until `up -d --no-deps whatsapp-bridge` starts it again.

Every command that can recreate the relay or run `up --remove-orphans` must use the same file set. The
release tool and these scripts do: `vm-relay-restart.sh`, `vm-interview-runner.sh`, `vm-manual-test.sh`,
`vm-whatsapp-pair.sh` (all through `vm-compose-files.sh`). **A hand-typed `docker compose -f compose.vm.yml …`
must add `-f compose.vm.whatsapp.yml` while WhatsApp is on** (the `$C` definition near the top of this
runbook does not; `docs/e2e-full-test.md` reads the file set from `vm-compose-files.sh`): a relay recreated without it has no WhatsApp
secrets and logs `relay.whatsapp_disabled` with nothing else wrong, and an `up --remove-orphans` without it
removes the bridge.

### The first switch

The relay serves WhatsApp to a trip only when the trip's `whatsapp` switch is on (a switch nobody recognises
is off). With the feature-switch command (`docs/specs/sprint-9/567-feature-switches.md`), from
`control-plane/api` with the database URL set as for the other operator commands:

```bash
npm run feature -- show --trip <slug>
npm run feature -- set whatsapp on --trip <slug>            # a trip before ready_private
npm run feature -- set whatsapp on --trip <slug> --live     # a trip in use: a deploy
```

Start with a test trip. `--all` and `--new-trips` reach every family's trip and are the owner's call.

### Checking it

```bash
sudo kinerary-cp-release verify            # the bridge's state, the relay's two lines; WARNING lines are WhatsApp-only
sudo docker logs <relay container> 2>&1 | grep -E 'relay.whatsapp|whatsapp.bridge_state'
sudo docker compose <the -f files> --env-file <provisioning.env> --env-file <vm.env> ps whatsapp-bridge
```

`relay.whatsapp configured:true`, then `whatsapp.bridge_state` `connected`. `relay.whatsapp_disabled` names
the field that kept it off. A bridge log line carries states, codes and counts only (no id, number, name or
message text).

### Turning it off

1. Switch the feature off for the trips that have it (`npm run feature -- set whatsapp off --trip <slug>`).
   Nothing else is needed to stop WhatsApp reaching a trip.
2. To remove the feature from the stack: delete the `relay.whatsapp` block from the profile, set
   `WHATSAPP_BRIDGE_ENABLED=` (empty) in `vm.env`, restart the relay (`vm-relay-restart.sh`), and remove
   the bridge: `docker compose <the -f files, with the overlay> rm -sf whatsapp-bridge` *before* the flag is
   taken out, or the next `up --remove-orphans` removes it as an orphan. The next upgrade stops building
   the image.
3. To unlink the number: remove the device on the phone (Settings > Linked devices), then
   `vm-whatsapp-pair.sh unlink` (stops and removes the bridge, empties the session directory). The bridge has
   no logout command on purpose: a number that logs out and in is how it gets flagged. The two secret files can
   stay (generate `whatsapp_sender_id_key` once, never again, if the feature may come back) or be deleted with
   the feature for good.

## Web chat (optional, off by default)

The trip site's live group chat reaches the relay through the runtime gateway
(`docs/specs/sprint-9/x-web-group-chat.md`). The relay starts its web loop only when the architecture profile carries a
`relay.web_chat` block, and the block needs one secret:

1. Put a key of at least 32 bytes in `vm.env` as `WEB_ROOM_ID_SECRET` (`openssl rand -hex 32`). Set it once: rotating it
   orphans every room binding. Compose passes it to the relay container (`compose.vm.yml`).
2. Add `"web_chat": { "room_id_secret_ref": "env://WEB_ROOM_ID_SECRET" }` under `relay` in the profile, then restart the relay
   (`vm-relay-restart.sh`). The code that understands the block must already be on the VM: an older relay refuses the key.
3. Roll the trip's site, bridge and companion prompt, then switch `web_chat` on for that trip.

Way back: switch `web_chat` off for the trip, rewrite its features block. To roll the VM back, remove the `relay.web_chat`
block first. An empty `WEB_ROOM_ID_SECRET` with no block changes nothing.

## Owner dashboard (optional, off unless configured)

The owner (super admin) signs in on a host of its own, with a password and a code from an authenticator app, and sees every
account with its trips, active trips and last activity; `/v1/owner/*` offers the same reads to a script with an owner API key
(`docs/specs/sprint-10/x-owner-dashboard.md`, slice S1). It is a separate credential from an organizer's: an owner is not a
`users` row, and neither side's session or key opens the other's routes. Read routes serve counts, ids, states and timestamps,
never message text.

1. **Give the portal container the owner host.** The portal image carries a second nginx server block of its own for the owner
   host (`web/nginx.owner.conf`, rendered next to `web/nginx.conf`), chosen by the container's `OWNER_HOST` variable. On that host
   it serves **only** `/owner` (the page), the hashed files under `/assets/`, and `/v1/owner/` proxied to the api; every other
   path, the organizer app and the rest of `/v1/` included, answers 404, under a strict policy of its own (scripts from this origin
   only, no framing, no other site named). The organizer server is unchanged and still answers every other host. `OWNER_HOST`
   defaults to `owner.invalid` (no request carries it), so **until the portal service is given `OWNER_HOST: <owner host>` in its
   `environment:` the owner block matches nobody**; the host name comes from the deployment, as `CONTROL_PLANE_API_ORIGIN` does.
   Then point the ingress for `<owner host>` at the portal like any other host. The page is at `https://<owner host>/owner`; nothing
   links to it. Check it from outside with `curl -s -o /dev/null -w '%{http_code}' -H 'Host: <owner host>' http://<portal>/trips`
   (404) against `.../owner` (200).
   **The api and the portal image ship together.** The owner block of the portal's nginx adds a request header
   (`X-Kinerary-Owner-Vhost: 1`) and the organizer block blanks any client-sent copy; the api answers `/v1/owner/*` only for the
   owner host **and** that header, and as an unknown path otherwise. So an api profile that names the owner origin while the portal's
   `OWNER_HOST` is still `owner.invalid` serves nothing on the organizer site (the header never arrives), and a new api behind an
   **older** portal image (no header) answers 404 on every `/v1/owner/` call, so `/owner` loads and then shows the not-found page. If
   that happens after an upgrade, check that the portal image is the one released with the api.
2. **Tell the api the host.** Add an `owner` block at the top level of the architecture profile and restart the api:
   `"owner": { "origin": "https://<owner host>" }` (optional `"session_ttl_seconds"`, 900 to 43200, default 7200). The origin
   is the one value that decides which `Host` the owner routes answer on, which `Origin` a sign-in or a change may carry, and
   the cookie's `Secure` flag. **Without the block, every `/v1/owner/*` route answers 404, like any unknown path.**
   A block the schema refuses (a typo, an `http` origin that is not localhost, the same origin as `web.public_origin`) is set
   aside whole: the api boots, the owner dashboard stays off, and the boot log carries one `owner.disabled` line with the field
   and the rule, never the value. Write the origin without a port (the default 443): the portal's nginx forwards `Host` without
   one, and the api compares the whole header, so an origin with a port would never match behind it.
   **The owner block also needs `public_api.trust_proxy`** (the proxy's address or CIDR, or a hop count): the sign-in limit is per
   client address, and without it every caller behind the portal shares one budget. With an `owner` block and no `trust_proxy` the
   dashboard is switched off the same way (one `owner.disabled` line, field `public_api.trust_proxy`, and every `/v1/owner/*`
   route answers 404), so set it in the same edit. The list must cover every hop between the client and the api (an ingress in
   front of the portal included): the boot check only catches "unset", not a list that is too short.
3. **Create the first owner** with the command in the api image, the password piped in on stdin (never an argument):
   `printf '%s\n' "$OWNER_PASSWORD" | docker compose -f compose.vm.yml exec -T api node dist/owner-cli.js create --username <name>`
   (12 characters at least; the command finds the database through the profile the api container already mounts, as the server does).
   It prints no secret except a **one-time enrolment code**: shown once, stored only as a digest, valid 24 hours.
   `list`, `disable`, `enable`, `unlock` (end a lockout now), `set-password` and `reset-2fa` (the authenticator and every recovery
   code are lost: forgets them, ends every session, revokes every API key and prints a new one-time enrolment code) take the same
   shape. In a checkout, `npm run owner -- <command>` does the same through `tsx`.
   `disable` **revokes** every session and API key of the account, for good: `enable` turns the account back on but brings none of
   them back (the owner signs in again and makes new keys). `set-password --username <name>` reads the new password from stdin
   (`printf '%s\n' "$NEW_PASSWORD" | ... owner-cli.js set-password --username <name>`; never an argument, and a `--password`
   argument is ignored), ends every session and revokes every API key, and leaves the authenticator, the recovery codes and any
   lockout as they are; it is audited as `owner.password_set` with no password in the row.
4. **Enrol at the first sign-in.** Open `/owner` and choose **First time here? Set up your authenticator** (sign-in itself never
   says whether an account has an authenticator: a right password on an account without one is refused with the same 401 as a
   wrong password, and counts as a failed attempt). Enter the user name, the password and the enrolment code from step 3
   (a password alone cannot start or confirm enrolment; without the code it is refused as a wrong password is), then the page shows a QR code
   (and the key, to type by hand) and, after the first code is proved, ten one-time recovery codes. They are shown once, and
   the enrolment code is spent. Do this straight after step 3.
5. **Keys for scripts**: on the API keys page, make a key named for its use, scope `read` or `act`. It is shown once. Use it as
   `Authorization: Bearer kok_...`. Making and revoking keys is for a person at the page; a key cannot do it to itself.

6. **Cost (slice S2): switch the ledger on, then price the models.** The **Cost** page and `GET /v1/owner/usage` and
   `/v1/owner/prices` (read scope) show calls, tokens and dollars by trip, service, user, model and day, over a period. They read
   the usage ledger (`model_usage_events`), which the **relay and the api each fill only when their environment has
   `USAGE_LEDGER_ENABLED=1`** (exactly `1`; unset or anything else is off). Each process logs one `usage_ledger.enabled` or
   `usage_ledger.disabled` line at start; **off is the default**, so shipping this release changes nothing until the variable is
   set on both. The ledger holds counts, closed words and ids, never a prompt, an answer or a message, and a call that carries no
   trip is shown as "unattributed". It records what the control plane's own runners call (interpret, extract, vision, the
   group judge, plan review, native names), the interview sidecar's extraction (it reports to the api over its own session, so the
   sidecar also needs `USAGE_LEDGER_ENABLED=1`; service `interview`), and the companions (service `companion`, below). The Hermes
   one-shots (extraction fallback, venue-link, consular and destination-info searches) are recorded as calls with **no token counts**,
   so their cost reads **unknown**; the boot line says so. **Companions:** the worker reads each trip profile's Hermes token counters
   (`session_model_usage` in its `state.db`, numbers only) every `COMPANION_USAGE_MINUTES` (default 5) over the existing companion SSH
   forced command, and writes the difference since the last read as one row with `calls` = the calls it stands for. It needs
   `USAGE_LEDGER_ENABLED=1` on the worker and the companion SSH settings, and **the host's `companion-install-host.sh` updated to this
   release** (the new read-only `companion_usage_read` request; an older host refuses it and the worker logs `companion_usage.host_failed`).
   The host reads only profiles that carry the `kinerary-managed` marker (like every other companion action; an unmarked one is `refused`, so run the gateway marker backfill first where it applies), and refuses outright if the protected-profiles list is empty. The interview sidecar's reports (`POST /v1/interview/:id/model-usage`) are bounded: a count over its limit is 400, a session may send 20 per 10 minutes (then 429), and they use a write queue of their own. A profile the host cannot read in full (`unsupported`, `unreadable`, `refused`) is logged and contributes nothing, never zero. A
   companion row has no user (a conversation is not one person's). Export: `GET /v1/owner/usage.csv` (read scope) or the page's
   Download CSV button; a TOTAL row closes the file and an unpriced cost is an empty cell.
   Cost needs a price per model: `owner-cli.js price-set --provider <runner> --model <id> --input <usd>
   --output <usd> [--from YYYY-MM-DD]` (dollars per million tokens, provider is the runner kind: claude, codex, openrouter,
   hermes) and `price-list`. A price change adds a dated row and never rewrites what an earlier call cost; a model with no price,
   and a call that reported no token counts, shows its cost as **unknown**, never as 0, and the page names the models to price.
   The same is available as `POST /v1/owner/prices` (an `act` key, or the owner's session with its CSRF token; a `read` key
   is refused 403) with a body of `provider`, `model`, `input`, `output` (decimal strings) and an optional `from` date. It only
   ever adds a row: the same instant twice is a 409 and changes nothing. The Cost page has a form for it.
   **A price cannot start in the past** (the route answers 400 `PRICE_IN_PAST` for a `from` earlier than now, with a minute of
   clock slack; no `from` means now): cost is computed from the price in force at each call's own time, so a backdated price would
   reprice calls already recorded. The operator command refuses the same, and only `price-set ... --backdate` does it on purpose
   (it prints `BACKDATED` and the audit row says so). Dates are real days in 2000 to 2100.
   **The ledger cannot starve the relay.** Its writes share the relay's database pool, so they run at most two at a time, each in
   a transaction with a 2-second lock and statement timeout, queue up to 100, and drop what does not fit; one
   `usage_ledger.dropped` line with the count is logged when the queue empties, and `usage_ledger.write_failed` carries the
   SQLSTATE of a write that timed out. A dropped call has no ledger row, so a total can be low after such a line.

   - **What the totals leave out** is on the same page, under **Coverage** (`GET /v1/owner/usage/coverage`): each trip whose
     companion the worker's sweep could not read, with the reason, and the calls that have no cost, by why. "Refused" means
     the profile was not installed by this control plane (it lacks the managed marker); "not checked for a while" means the
     worker is not sweeping or cannot reach the companion host.
   - **Hermes one-shot calls** (the document fallback, the web searches) are recorded with no token counts unless
     `HERMES_ONESHOT_USAGE=1` is set for the api, the relay and the interview service. It needs a Hermes that knows
     `chat --format stream-json`; an older one is detected on the first call and that process stays on the old format.
     Their rows are recorded under the provider `hermes` with the model the profile is set to, so a price for them is entered
     as `hermes` / that model, not under the model's own provider. Before relying on those costs, compare the recorded model
     with the profile's agent log on one real call: a call a fallback inside Hermes answered is booked under the first model.

7. **Announcements to users** (optional; `docs/specs/sprint-10/x-owner-dashboard.md`, S6). The page and `/v1/owner/announcements/*` exist
   with the owner block, but a channel sends only when its settings are in the profile, and each one that is missing is said once in the
   boot log. Add an `announcements` object inside the `owner` block:
   - `unsubscribe_secret_ref`: a secret reference (`env://`, `file://` or `vault://`) for the key that signs the unsubscribe link in every
     announcement email. Without it there is **no email channel** (a bulk mail is never sent without its link), and `web.email_provider`
     must be a real one, not `log`. The link points at `web.public_origin` (`/v1/news/unsubscribe`, which the portal's nginx already
     proxies under `/v1/`); changing the key retires every link already mailed.
   - `address_key_secret_ref`: the key organizers' email addresses are **stored under, encrypted** (AES-256-GCM). Make it 32 random bytes
     written base64 (`openssl rand -base64 32`), the same format as `photo_library.credential_key_secret_ref`. **Without it nothing is
     stored** (boot log: `organizer_address.off`) and announcement email reaches nobody. Addresses are captured only for accounts that
     organize a trip, at their next email or Google sign-in, and removed with the account. A changed key makes earlier addresses
     unreadable until each organizer signs in again; keep the old key until they have.
   - `test_email` and `test_telegram_chat_id` (digits only, a private chat): the owner's **own** destinations for "send test to me".
     The request never names where a test goes; unset, the test is refused (409).
   Telegram messages go out through the same bot as the trip groups, so a Telegram announcement needs no setting beyond the bot. Messages
   leave only in each trip's local 09:00 to 20:00, which the api reads through the runtime gateway (`web.runtime_exchange_key_secret_ref`);
   without it announcements queue and expire after seven days.
   **Way back:** an api from before this release refuses a profile whose `owner` block has an `announcements` key (the block is set
   aside whole), so remove `owner.announcements` before rolling back to a release without it (migrations `20261205120000` and
   `20261205130000` are `rollback: compatible`).

A successful sign-in ends that owner's other sessions. Five wrong attempts lock an account for 15 minutes, and each client address has its own budget of 20 sign-in requests a minute
(without `public_api.trust_proxy`, every client behind the portal shares the proxy's address, and so one budget; the api therefore
refuses to run the owner routes without it, see step 2). Sign-in, a lockout, a failed sign-in and every key made or revoked are
written to `audit_events` (action `owner.*`; the actor is an owner id, never a user name or any secret).

**Way back.** A feature switch is not the mechanism here: take the `owner` block out of the profile and restart the api, and the
routes are gone (404). The four `owner_*` tables stay, harmless (migrations `20261204100000` and `20261204140000` are `rollback: compatible`).
The ledger is switched off by unsetting `USAGE_LEDGER_ENABLED` and restarting; `model_usage_events` and `model_prices` stay, harmless
(migrations `20261205100000` and `20261205150000` are `rollback: compatible`).

**Strategy profiles and limits (F4).** Off unless the relay has `STRATEGY_PROFILES_ENABLED=1` (exactly `1`). On, the relay reads the
owner's profiles every 30 seconds, serves a profile's chain, and checks usage limits against the ledger before a call starts, so it
also needs `USAGE_LEDGER_ENABLED=1` on the relay; without it the pages say limits are not enforced. The pages work while it is off.
Way back: unset it and restart the relay; the tables of migration `20261223200000` (`rollback: compatible`) stay, harmless.
**Before rolling the VM back to a release without the owner dashboard, remove the `owner` block first**: the profile's top level
is strict, so an older api refuses a profile that carries it (the set-aside only protects this release from a bad block).

8. **Models** (optional; `docs/specs/sprint-10/x-owner-model-settings.md`). The **Models** page and `/v1/owner/models/*` exist as soon
   as the owner surface does. Out of the box it lists every place a model is chosen and lets the owner set a fallback chain per
   relay task; a saved chain reaches the relay within 30 seconds, with no restart, and the Telegram `/model` command keeps working.
   - **Saving provider keys on the page is off until the deployment names a key to seal them under.** Generate one once
     (`openssl rand -base64 32`), set `MODEL_CREDENTIAL_KEY_REF` (usually `env://MODEL_CREDENTIAL_KEY`) and the key itself in the
     deployment's env file, and recreate the **api and the relay** once: both must hold the same key. Without it the page says so,
     saving answers 503 and stores nothing, and the credentials in the env files serve exactly as before.
   - A key saved on the page **wins over** the env file's for the relay's Claude and OpenRouter runners; removing it on the page
     falls back to the env file's. The key is handed to a model child process as an environment variable of that one child.
   - **Losing the sealing key** loses nothing but the saved copies: the relay logs `model_credentials.unreadable` per provider and
     uses the env file's credential; save each key again on the page.
   - **Codex** is status only: its login rotates and cannot be pasted. Sign in with the interview runner's own login command.
   - **Companions** are listed with where their model is set and what last served them; changing a running companion from the
     page is not built. A new companion starts on the template's chain; an existing profile keeps its own `model` block.
   - **Before a rollback** to a release without this page nothing needs removing: the two variables are simply unread, and the
     migration is `compatible`.

### Owner dashboard: every page, what turns it on, and what it shows while it is off

This is the whole map, so a second deployment can switch every page on without reading code. Steps 1 to 8 above say how; this
section says **which** variable or profile block, **on which process**, and **what the page shows until then**. A check
(`control-plane/api/test/owner-runbook.test.ts`) fails when a switch the code reads is missing from the table below, or when a switch's
row does not name the process that reads it.

**A variable reaches a process only if that process's compose service names it.** The on/off switches (every `*_ENABLED` below, and `HERMES_ONESHOT_USAGE`) are read as exactly `1`: `"true"`, `"yes"` and the unset variable are all off (`ASSISTANT_EVENTS_ENABLED` alone also ignores surrounding spaces). `MODEL_CREDENTIAL_KEY_REF` is not an on/off switch but a secret reference naming the sealing key, and `KINERARY_COMPANION_MODEL_DELIVERY` is read in the rollout command's environment. Most processes say once at start whether a switch is on. After setting one, confirm the
process really has it (`docker compose ... exec <service> printenv <NAME>` prints it, or prints nothing), and add a
`NAME: ${NAME:-}` line to that service's `environment:` when the compose file does not already forward it. A variable set in the
env file but not forwarded is off, and nothing says so but the process's own start-up line.

**The switches.** Unset is off for all of them.

| Switch | Set on | What it does | Needs |
|---|---|---|---|
| profile `owner` block (`owner.origin`) and `public_api.trust_proxy` | the api's architecture profile; `OWNER_HOST` on the portal container | Mounts `/v1/owner/*` and the sign-in, accounts, trips, keys and Announcements pages. Absent: every owner route answers 404. | steps 1 to 5 |
| `USAGE_LEDGER_ENABLED` | the api, the relay, the worker and the interview service | Fills the usage ledger the Cost page, Coverage, the Helpfulness backup-model line, Profiles' limits and Alerts read. | the worker also needs the companion SSH settings (`COMPANION_USAGE_MINUTES` sets its pace) |
| `HERMES_ONESHOT_USAGE` | the api, the relay and the interview service | Records the Hermes one-shot calls with token counts instead of as "unknown". | a Hermes that knows `chat --format stream-json` |
| `OWNER_LIVE_ENABLED` | the api and the relay | Mounts the Live page's routes and makes the relay write the heartbeat the page's health facts read. | `ASSISTANT_EVENTS_ENABLED` on the relay, for the messages |
| `ASSISTANT_EVENTS_ENABLED` | the relay | Records assistant events (counts and closed words, never text): the Live page's messages and the Helpfulness scorecards. | |
| `MODEL_CREDENTIAL_KEY_REF` | the api and the relay (the same key on both) | The key provider credentials saved on the Models page are sealed under. | step 8; also needed by the daily provider check |
| `KINERARY_COMPANION_MODEL_DELIVERY` | the environment of the rollout command (`trip-rollout.py execute`), not a container | The companion step writes the saved model chain into a companion's profile. | a chain saved on the Models page |
| `STRATEGY_PROFILES_ENABLED` | the relay | The relay serves strategy profiles and checks usage limits before a call. | `USAGE_LEDGER_ENABLED` on the relay, or nothing is counted |
| `OWNER_PROVIDER_CHECKS_ENABLED` | the api | A daily check of each saved provider key (a status code, never the response). | `MODEL_CREDENTIAL_KEY_REF` |
| `OWNER_ALERTS_ENABLED` | the api | Evaluates the budget alerts and queues one notice per alert. | `USAGE_LEDGER_ENABLED`; a chat for the notice (the operator notices chat, else the owner's private chat), or the alert is written and not sent |
| `OWNER_OPERATIONS_ENABLED` | the api | Mounts `/v1/owner/ops/*`: retry, suspend, resume, one trip's feature switch, sign-up decisions. | |
| `OWNER_PASSWORD_RESET_ENABLED` | the api | Mounts `POST /v1/owner/accounts/:id/password-reset` and shows the button on an account's page. | `web.email_provider` (a real one: a log-only mailer counts as none, except on a development stack) and `owner.announcements.address_key_secret_ref` |

**The pages.**

| Page | Turned on by | What it shows while that is off |
|---|---|---|
| Sign in, API keys | the `owner` block | Without the block the host answers 404 and `/owner` shows its not-found page. |
| Accounts, Trips | the `owner` block | Always on with the block. An account's page offers **Send a password reset** only with `OWNER_PASSWORD_RESET_ENABLED` and a readable address (see below). |
| Cost, Coverage | `USAGE_LEDGER_ENABLED` | "Nothing has been recorded yet", with the variable named; Coverage says no companion has been checked. Prices can still be set. |
| Alerts (on Cost) | `OWNER_ALERTS_ENABLED` | "Alerts are off on this server. Nothing is checked or sent." Thresholds can still be saved. |
| Live | `OWNER_LIVE_ENABLED` | "The live view is off on this server", and the routes answer 404. Messages need `ASSISTANT_EVENTS_ENABLED` too. |
| Announcements | the `owner.announcements` block (step 7) | The page works; each channel without its settings says so, and a send that cannot work is refused 409, never queued. |
| Flights | the flight provider keys on the api | "The flight service is not running", with the reason. |
| Models (keys) | `MODEL_CREDENTIAL_KEY_REF` | The chain editor works; saving a key answers 503 and says so. |
| Models (companions) | `KINERARY_COMPANION_MODEL_DELIVERY` | The saved chain is kept; nothing is written to a companion's profile. |
| Models (provider status) | `OWNER_PROVIDER_CHECKS_ENABLED` | The ledger's last-24-hours facts and the last check made by hand; no daily check runs. |
| Profiles, and limits on an account | `STRATEGY_PROFILES_ENABLED` | "Limits are saved but not enforced: the switch is off on the relay." |
| Helpfulness | `ASSISTANT_EVENTS_ENABLED` | "No messages to the assistant were recorded in this period." |
| Operations, and a trip's operations | `OWNER_OPERATIONS_ENABLED` | "Operations are switched off on this server"; a trip's page draws no operations section. |

**Send a password reset (F8).** With `OWNER_PASSWORD_RESET_ENABLED=1`, a signed-in owner (a session; **no API key of any scope**) can send a
person the same email the person gets from "Forgot password". It is the portal's own function, so the mail, the one-hour link, and the
per-address and global send limits are the self-service ones; the link's base is `web.public_origin`, never anything from the owner's
request. The owner never sees an address, a link or a password, and the audit row (`owner.accounts.password_reset`) holds the account id and
an outcome word. One reset per account per 15 minutes from this page, counted from the audit table, so it survives a restart. **It can send
only to an account whose address this deployment can read**: the control plane keeps an address only as a digest, except an organizer's,
stored encrypted under `owner.announcements.address_key_secret_ref` and captured at the organizer's next sign-in. Anyone else, and any
organizer who has not signed in since that key was set, answers 409 `NO_EMAIL_SIGN_IN` and the page offers no button. With no mailer or no
key the route answers 503 and the boot log says which. The mail is in English.

**The shared admin key (`CONTROL_PLANE_ADMIN_KEY`) and the operator key.** Both are compared in constant time. After ten wrong keys from
one client address inside a minute, that address's wrong keys are answered 429 `RATE_LIMITED` for the rest of the minute. **The right
key is never refused**, so nobody who shares an address with the administrator can lock them out; a right key, or no key at all,
never counts as a wrong one. That makes the key's length the real protection: **each key must be long and random (32 characters or
more)**, and the api says so at start when one is shorter. The counters live in the api's memory and a restart clears them. The `/admin` page and the shared
key remain until the owner decides to retire them; until then, **take `/v1/admin/` and `/internal/operator/` off any host the public can
reach**: which paths a public host forwards is the ingress's configuration, and neither the key nor the limit is a reason to leave
them open. The `/admin` page reaches `/v1/admin/` through the same host it is served from, so once those paths are off a public host the page works only from the private side. Check from outside that those paths answer 404 on the public host, and from the private side that they still answer 401 with no key.

## Upgrades and rollback

One VM, a snapshot before every upgrade, three ways back. A second standby VM
was considered and rejected (2026-09-16): the host has ~6 GB free and this VM
holds 10 GB with ballooning off, every trip container calls this VM's IP for
its AI features (`HERMES_URL=http://<this VM>:<3000+vmid>`), and single-use
OAuth refresh tokens cannot live on two machines.

```bash
sudo kinerary-cp-release status                       # what runs, history, snapshots, pool, requests
sudo kinerary-cp-release plan main                    # commits, new migrations, rollback verdict
sudo kinerary-cp-release upgrade main --dry-run       # every guard for real; changes nothing
sudo kinerary-cp-release upgrade main
sudo kinerary-cp-release rollback [--restore-db] [--dry-run]
sudo kinerary-cp-release verify
sudo kinerary-cp-release prune --dry-run
```

**The snapshot is a deployment setting** (owner decision, 2026-12-04):
`KINERARY_RELEASE_SNAPSHOT` in `vm.env`. Unset or `on` keeps everything below
as written. `off` skips the Proxmox snapshot, the host's preflight with its
disk worst-case check, and the pruning of older release snapshots; the
`pg_dump` is still taken, and `plan`, `upgrade --dry-run` and `upgrade` each
say `snapshot: off (KINERARY_RELEASE_SNAPSHOT)`, with the upgrade's history row
recording `off` in place of a snapshot name. Any other value (`false`, `0`, a
typo) is **refused** before anything is fetched: it fails closed to "keep the
snapshot", never to off. What switching it off costs: the third way back
(`vm-restore-snapshot.sh`, the whole VM) does not exist for an upgrade made
with it off. `rollback` is unchanged: `--keep-db` keeps the database, and
`--restore-db` restores the pre-upgrade dump, which is a dump, not a snapshot,
so it is still there; a rollback of such an upgrade says so in its output.

**An upgrade**, in order:
1. **Prepare.** Build the images (api, worker, agent-runtime; plus portal and
   runtime-gateway when the [`web` profile](#organizer-portal-and-runtime-gateway-optional)
   is on) in a throwaway worktree, before the snapshot,
   so builds don't grow it. Validate the target's `compose.vm.yml` against this
   VM's env and secrets. Check storage.
2. **Guards.** No provisioning job in flight, no interview mid-turn, and the
   Proxmox snapshot preflight.
3. **Safety point.** `pg_dump`, restored at once into a scratch database to
   prove it restores; the per-table counts are read from that copy, so they
   describe the dump rather than the live database a moment later. Then a
   snapshot of this VM.
4. **Switch.** A `switching` history row first, so a run that dies mid-switch
   still leaves its way back on record. Checkout, then `vm.env`, then `migrate`.
   If migrate fails, the checkout and `vm.env` go back, no container was
   touched, and the row says `migrate-failed` (earlier migrations may have
   committed: `rollback --restore-db`). Then api, worker and the sidecars; the
   relay through `vm-relay-restart.sh`; Hermes only if its revision changed. A
   service that does not come up records `switch-failed`, and `rollback` still
   finds its dump and snapshot.
5. **Verify.** readyz, migrations, image tags, relay bot/polling/no 409,
   trip-intake's `*_for_chat` tools, Hermes credentials, and every live trip's
   companion connection and trip-mcp bridge — and, with the `web` profile on, the
   portal and gateway containers, the portal's `/v1` proxy and the gateway's `/health`.
   Dror gets the result on Telegram.

**Where the release notices go.** The release tool reads the same
`CONTROL_PLANE_OPERATOR_CHAT_ID` from `vm.env` as the control plane (see
[A separate chat for operator notices](#a-separate-chat-for-operator-notices)), so no second
setting exists; the same bot token sends to it. With it set, the informational notices
("upgraded ... verify passed", "rolled back", a request locked after wrong codes, a gate
run finished) go to that chat and no longer land in the owner's private chat with the bot.
A failure ("upgraded but VERIFY FAILED", a rollback whose verify failed, a gate run that
failed) goes to the operator chat **and** the private chat, because it is the one not to
miss. If the operator chat cannot be reached (the bot is not in the group) the notice goes
to the private chat instead and the run's output says so; a value that is empty, not a
chat id, or the private chat itself means the private chat, as before the setting existed.
The message that carries a gate request's **one-time approval code always stays on the
private chat**, whatever is configured: a group other people or agents can read must never
hold it (the control plane keeps its approval DM there for the same reason). `--dry-run`
says which kind of chat it would use, never the id. It takes effect at the next run of the
tool; nothing is restarted.

**A trip marked `TRIP_MCP_BRIDGE_FAILED` is not skipped by any of this**
(issue #193): `restart-bridges`, `verify`'s bridge check and the relay's
post-restart wait all still include it, because that mark is exactly what
the operator's own repair path — `setup-mcp.sh --restart-only` (see "A
Mac-provisioned companion that cannot read its own trip", staging only) or
its VM equivalent — exists to fix. Fixing the bridge does not clear the
mark by itself, though: the repair step to reach for is
`python -m control_plane_worker provision --reconcile-companion <trip_id>`
(the flag belongs to the `provision` subcommand; run it in the worker
container, whose environment carries the database URL, deploy root and VM map)
— it writes `reachability` back to `reachable` (`provisioner.py`'s
`reconcile_companion` via `_attach_companion`), and it is the one place that
does so *only after confirming the bridge it just wired is actually healthy*,
never unconditionally. Run it after the bridge repair, or the trip stays flagged
unreachable — and reported as such by the fleet monitor — even though
nothing is wrong with it any more. (`switch-trip-chat.py` also writes
`reachability = 'reachable'` when it rebinds a chat to an installed
companion, but with no bridge-health check at all — it is not a substitute
for this step, and clearing a genuinely-broken bridge's mark that way is a
known gap, tracked separately as #287.)

**What trips notice.** Websites: nothing. The bot pauses for the relay
restart. Since the relay waits for the live trips' companions to reconnect
before polling (`RELAY_GATEWAY_WAIT_SECONDS`, default 40), messages sent in the
window wait at Telegram rather than getting "try again". Companions and site AI
features restart only when `HERMES_REV` changes, and **that is not queued**: the
wait above belongs to a relay restart, and nothing holds updates back while
Hermes is recreated. On the 2026-09-18 recreate the Japan companion's gateway log runs from SIGTERM at
20:26:00.575 to "relay connected" at 20:26:17.009, about 16 s (measured for the
2026-09-28 regression plan). A message addressed to a companion in that window
gets the generic companion-unavailable reply and the turn is lost, and a turn
in flight is killed: Docker's default 10 s stop grace applies, since
`compose.vm.yml` sets no `stop_grace_period`, and companion turns have taken
20-42 s. The release tool's guard checks interview turns (`cmd_upgrade` calls
`guard_interview`, `vm-release.py:850-859,1499`), not companion turns, and the relay has
none either, so before a Hermes recreate check for a live companion
conversation yourself: each live companion's `gateway.log`, last 15 minutes,
for `inbound message` or `response ready`. Wait it out. If a turn is lost
anyway the relay logs `trip_bot.update_shape`; the organizer resends, nothing
is replayed.

**Three ways back:**

| | When | Cost |
|---|---|---|
| `rollback` | every migration since is `-- rollback: compatible` | ~1 min bot pause, no data lost |
| `rollback --restore-db` | a migration is breaking, or data went wrong | DB writes since the dump; **refused** if a trip reached `provisioning` or later, a job ran, or a Hermes profile appeared since |
| `control-plane/deployment/vm-restore-snapshot.sh` (from the Mac) | Docker, OS or Hermes image damage | everything on the VM since the snapshot; refused on the same condition, and refused when that condition cannot be checked unless `--accept-unverified` and the snapshot name is typed |

`--restore-db` never drops the live database on a hope. The dump is restored
into a new database (one transaction, stopping at the first error — a failing
`pg_restore` is a failure) while services keep running, and every table's
count must match the dump's. Only then are the database's clients stopped, the
live database backed up (the exact state being discarded), and the restored
copy renamed into place. The replaced database is kept as
`kinerary_control_plane_pre_rollback_<stamp>`; `prune` drops all but the
newest. If anything before the swap fails — a refusal, a command past its
timeout, a full disk, Ctrl-C — the copy is dropped and the clients come back on
the untouched database before the failure is reported; if they cannot be
started, the message says so and gives the commands.

**Everything a rollback changes is undoable until the target's containers
start.** That is the one point of no return: before it (a missing image, a
failed migrate, Ctrl-C) each thing it already changed is put back, newest
first, and the previous version comes back up on it.

- The replaced database is renamed back, the restored copy is kept as
  `kinerary_control_plane_restore_failed_<stamp>` for `prune`, and the clients
  start again. Nothing is lost: they have been stopped since the pre-rollback
  backup.
- With `--restore-hermes`, the `hermes-data` moved to
  `hermes-data.before-rollback-<stamp>` goes back and Hermes starts on it.
  Nothing is lost there either: Hermes has been stopped since the move, and
  what is discarded came out of a backup that is still on disk. This one
  applies to a code-only rollback too, where no database was touched.

A step that cannot finish does not stop the others; they are all attempted and
then reported together, each with the commands to finish it by hand. After the
containers start the target is running, so an older database or profile
directory underneath it would strand it: that failure rolls forward, and
`verify` says what to fix. A row is written to the history
*before* the switch starts, so a run that is killed mid-rollback still leaves
one; `status` points at it and at the database set aside.

Every new migration declares `-- rollback: compatible — <why>` or
`-- rollback: breaking — <what>`, enforced by
`control-plane/api/test/migration-rollback.test.ts`. The tool treats an
undeclared one as breaking.

**Ordering on the Mac stack.** On the VM the tool migrates before it restarts
the relay (step 4). By hand, do the same: a relay started against a schema
without a table it reads fails on every message that reads it. For typed
interview changes (PR #199, `20260925180000_intake_pending_changes.sql`) that is
`42P01` on every typed interview message. Rebuild and start the API first, then
restart the relay.

**Rolling back past PR #199.** The migration is `compatible`, so the database
is kept, and the old relay never reads `intake_pending_changes`. A `pending`
change is then orphaned unseen, and the old Confirm does not check for one, so
an organizer who confirms loses a waiting change without being told. Before
rolling back, count them:
`SELECT count(*) FROM control_plane.intake_pending_changes WHERE status='pending'`,
and tell any organizer who has one (cancelling drafts is a write and needs
approval). Rolling forward again is harmless. Source: the regression plan
`docs/test-reports/regression-plan-2026-09-26-pr199-round3.md` §3, whose reading
of the VM release order was carried from an earlier pass, not re-read.

After the first real interview on a build that has #199, grep the relay log for
`interview.change_floor_taken_back`, `interview.change_dropped_unshowable` and
`trip_bot.floor_lost`.

**A chat whose Telegram sends keep failing can refuse a relay restart (PR #234,
issue #225).** A router step Telegram will not take (a rate limit over the cap, a
5xx, a timeout) is retried by the relay itself, and while it is being retried the
chat is `awaiting = 'machine'`, which is exactly what `vm-relay-restart.sh` and
`kinerary-cp-release`'s interview guard refuse on. The refusal runs from the
first failure until the eighth (a retry episode) and then clears at once: giving
up, or a permanent refusal (a 400), leaves the turn with the organizer, so there
is no five-minute tail. **Derived from the code, not measured:** about 265 s, and
278 s as a safe ceiling (the regression plan
`docs/test-reports/regression-plan-2026-09-26-pr234-relay-send-hardening.md`,
§4 of its round 2, has the arithmetic; not repeated here).

- `kinerary-cp-release upgrade` checks the guard at step 2 while the **old**
  relay, which has no retry machinery, still runs; it then restarts the relay
  with `--force-live`. So Release A itself is unaffected by this. What can meet
  it is a relay-only restart after Release A, `vm-interview-runner.sh`, the next
  upgrade, or a rollback of Release A.
- Checklist line: on a refusal saying "an interview is mid-turn (chat X)", wait 5
  minutes and re-run `--dry-run`. If it is still refused after two re-runs,
  `grep -E 'step_send_(failed|abandoned)'` on the relay log. Repeated failures
  mean Telegram is failing that chat and a restart will not fix it: postpone. Use
  `--force-live` only after the organizer has been told.
- The retry record lives in the relay process, so a restart forgets it: a
  refused summary is not re-sent after a restart until the organizer writes.

**After a build that has #230 and #234, grep the relay log** (in addition to the
three names above) for: `telegram_api.rate_limited`, `telegram_api.call_timed_out`,
`trip_bot.step_send_failed` (carries `permanent` and `skipped`),
`trip_bot.step_send_abandoned`, `trip_bot.step_retry_failed`,
`stalled_turn_recovery_failed`, `interview.change_floor_taken_back` (carries
`reply`), `interview.change_displaced_moved` (carries `during_send`),
`interview.change_show_failed` (carries `permanent`) and `trip_bot.floor_lost`;
and Hermes' own log for `trying plain-text fallback` and `relay outbound timed
out`. Relay log lines carry **no timestamp**, so use `docker logs -t` on the
running container **before the next restart**: `vm-relay-restart.sh` appends the
outgoing relay's log to `/var/log/kinerary/relay.log` with `docker logs` and no
`-t` (read in the script), so the timestamps are gone once it is archived. A
healthy first interview shows none of the failure names; `"skipped":true` on a
healthy bot would mean a 400 on a document disagreement's own text. What the
retries do, and why the classification is the way it is, is in
`docs/sprint6-tracks.md` decision 40, not here.

A code-only rollback keeps the newer database, and old code tolerates it only
because the migrations said so. It also means **the newest `available` site
release may be newer than the rolled-back worker**; the tool warns when that
is the case.

### Taking back one change without the rest of the release

`rollback` returns to the previous release whole. When one change in a release
misbehaves and the rest must stay (during a freeze, say), ship a release that
is the running commit minus that change instead:

```bash
# on a workstation, from the commit the VM runs (`status` names it)
git switch -c release/revert-<topic> <running commit>
git revert -m 1 <the change's merge commit>     # -m 1 for a merge; drop it for a plain commit
git push -u origin release/revert-<topic>
# on the VM
sudo kinerary-cp-release plan origin/release/revert-<topic>
sudo kinerary-cp-release upgrade origin/release/revert-<topic> --dry-run
sudo kinerary-cp-release upgrade origin/release/revert-<topic>
```

It is an ordinary upgrade: snapshot, dump, the way back recorded. The revert
must not remove a migration the database already has; `upgrade` refuses that
as a downgrade, so a change that carries a migration is taken back with
`rollback`, never this way. `release/**` survives merges (the ruleset), so the
branch stays as the record of what ran. Merge the same revert into `main`
afterwards, or the next upgrade from `main` brings the change back.

### Snapshots: never on NFS, never stuck, never filling the pool

The only failed snapshot-class task on this host was the 2026-09-13 vzdump
into an NFS share. Nothing here uses vzdump, vmstate or NFS. Snapshots are
thin volumes in the VM's own thin pool, and dumps go to `/var/backups/kinerary-cp` on
this VM's own ext4. The tool refuses to write a backup anywhere that is not a
local filesystem.

`proxmox-snapshot-runner.sh` is streamed over ssh to the Proxmox host and runs
there. A snapshot of a running VM freezes the guest's filesystems first, and a
guest cannot thaw itself. So the 120 s limit, the thaw, the unlock (only once
no task holds the VM) and the removal of a half-made snapshot all happen on
the host, and the upgrade stops before switching anything.

A snapshot is refused when any of these hold:
- a disk isn't on `lvmthin`;
- the VM is locked;
- any vzdump, snapshot, clone or migrate task is running on the node;
- the guest agent does not answer, or the guest is already frozen;
- the node's task list or the VM's snapshot list could not be read: a query
  that failed is not an empty answer, and reading one as "nothing running" or
  "no snapshots" is how a snapshot starts under a vzdump, or with the pool's
  worst case counted as zero;
- the guest has a network filesystem mounted;
- the shared pool (other guests live there too) is at ≥ 70% data or ≥ 50%
  of its metadata volume;
- the VG has < 10 G for metadata autoextend;
- the pool could not absorb every snapshot of the VM (hand-made ones
  included) diverging completely, plus 50 G.

| Limit | Value |
|---|---|
| release snapshots (`pre-*`) | ≤ 2; an upgrade keeps the newest and adds one; `prune` deletes those older than 14 days, never the newest; hand-made snapshots are never touched |
| backup dirs | newest 10 and ≤ 5 GB; refuse with < 10 GB free on `/` |
| images | `prune` keeps the last 5 history revisions and the running one; Hermes images are never pruned |
| build cache | `docker builder prune --keep-storage 5GB` |

### Whole-VM restore credentials

A snapshot holds old single-use refresh tokens, and one refresh with them locks
the account. So `vm-restore-snapshot.sh`:

1. stops Hermes, the relay and the interview sidecar on the live VM **before**
   reading anything — a refresh between the read and the shutdown would make
   the bytes read stale;
2. reads the live `auth.json` files through the guest agent into memory (their
   contents are never printed);
3. rolls back, boots the VM with its network link **down**, and stops those
   three again;
4. writes each live credential back — or removes the snapshot's copy where the
   live VM had none — and only then brings the link up.

Each credential is *captured*, *absent* or *unknown*, and unknown (the read
failed) is never treated as absent. Without `--accept-unverified` an unknown
credential, or services that would not stop, end the restore before the VM is
touched, with the stopped services started again. With it, the restore goes
ahead and the services that need that credential stay stopped; a broken Docker
is a reason to restore, so it cannot be a reason to refuse.

A write counts only when the guest's own exit code (from `qm guest exec`'s
JSON, not ssh's status) is 0 and the file's hash inside the VM matches. Each
service starts only if its credential is exactly what the live VM had — Hermes
on its providers' file, the relay and sidecar on the interview's codex login —
and the script exits non-zero when anything stayed stopped, with the login
steps. It then restarts every trip's bridge and companion (a reboot does not)
and runs `verify`.

### trip-monitor manages releases too

`.agents/skills/control-plane-release/` gives the `trip-monitor` Hermes profile
status, plan and dry-run, plus **request**. It never gets **approve**.

- **The gate.** Its key is authorized only as the `cprelease` user with a
  forced command (`kinerary-cp-release-gate`). That wrapper passes validated
  tokens to `kinerary-cp-release gate` through one sudoers line.
- **The code.** A request sends Dror a one-time code through the trip bot
  (sendMessage only; the relay keeps getUpdates). The agent only forwards what
  Dror types. The VM checks a salted digest, locks after 3 wrong codes, expires
  after 10 minutes, and runs exactly the frozen action under
  `systemd-run --unit kinerary-cp-release-r-N`.
- **Refused through the gate:** `--force-live`, `--keep-db`,
  `--restore-hermes`, non-`main` commits, `install` and the whole-VM restore.
- **Audit.** `/var/log/kinerary/release-gate.log` records every call and never
  a code.
- **No shell for trip-monitor.** Its `disabled_toolsets` must include
  `terminal` and `code_execution`; otherwise it could reach the VM with the
  fleet key (`debian`, which has sudo) and skip the gate.

## Where a trip's data lives, and what that name means

Each trip has a directory on the TrueNAS share, bind-mounted into its
container: the site's SQLite database, uploaded photos, booking confirmations.
It outlives the container by design — a redeploy replaces the code, never the
family's data.

**New trips are named by trip id on both sides of the NFS mount** — the host
directory (`/mnt/pve/truenas-nfs/trip_<id>`) and the path the container sees it
at (`/nfs/trip_<id>`, mp0). Neither reads as a slug in `pct config` any more; a
`TRIP.txt` written into the directory at create time names the slug, so the
share still stays browsable. The slug survives in exactly one other place —
the container's own filesystem, where `deploy.sh` puts the git-tracked
`trips/<slug>/` content (`TRIP_DIR=/opt/kinerary/trips/<slug>`) — because that
one is not NFS, and is not reused the way a slug's NFS directory would be.

The reason is that a slug is not an identity. It comes from the organizer's
answers, and teardown deliberately frees it (`retired-<slug>-<date>`) so the
name can be used again. Two safeguards used to stand between a reused slug and
the previous family's data: teardown renaming the directory, and a first
provision wiping it. Both are mechanisms that have to work; an id cannot
collide in the first place.

**An existing trip keeps its directory, forever.** The path is recorded in that
trip's `topology.yaml` when it is first provisioned, and every later
provision — an upgrade, a redeploy, a retry — reads that file. Nothing
recomputes a name for a trip that already has one, and
`test_a_trip_that_already_has_a_topology_keeps_its_data_dir` is there to keep
it that way: recomputing would point a running family's site at an empty
directory, and it would come back with no participants, no photos, and a login
nobody has.

So **upgrading software on a live site changes nothing about this** — deploys
send code, and the mount comes from the topology.

**Uploaded documents live one level inside the same NFS directory, in a
`documents` subdirectory — not the trip id or slug directly.** The worker's
`ShellDeployAdapter._trip_nfs_documents_dir` (`control-plane/worker/control_plane_worker/provisioner.py`)
reads the directory name `topology.yaml` actually recorded for this trip —
trip-id-shaped for a trip provisioned after PR #89, slug-shaped for one
provisioned before it — via `_trip_nfs_dirname`, then joins `documents` onto
it: `<nfs_host_dir>/documents`. It never derives the name from `trip_id`
itself, for the same reason the directory above does not: `trip_id` is known
on every deploy, but the directory is only trip-id-shaped for a topology built
after that change. If the worker cannot see that directory on its own
filesystem, it logs a warning and falls back to publishing documents into the
deploy directory instead (`documents_dir` under `TRIP_DIR`) — slower, and not
hardlinked, but not silently missing.

### Renaming an existing trip's directory (optional, deliberate)

Only worth doing to retire the old naming; nothing requires it. The trip must
be down for the move, because the container holds its database open and NFS
turns deletions-in-use into `.nfs*` placeholders:

```bash
# on the Proxmox host, with the trip's vmid and its new id-shaped name
pct stop <vmid>
mv /mnt/pve/truenas-nfs/<slug> /mnt/pve/truenas-nfs/trip_<id>
pct set <vmid> --mp0 /mnt/pve/truenas-nfs/trip_<id>,mp=/nfs/trip_<id>
pct start <vmid>
```

Then update both `nfs_host_dir` and `nfs_mount_path` in
`~/kinerary-deploy/trips/<slug>/topology.yaml` to match, or the next provision
will recreate the old directory and serve an empty site. Verify before walking
away: the site answers, and its bookings and participants are still there.

## Boot order on the Proxmox host

Set 2026-09-13, after a host reboot brought back only the guests with `onboot`
and left the family's site down:

| Guest | onboot | startup | why |
|---|---|---|---|
| VM 103 TrueNAS | 1 | `order=1,up=120` | serves the NFS mount every trip container needs; 120s before the next starts |
| VM 110 kinerary-cp | 1 | `order=2` | control plane, relay, Hermes |
| trip containers | 1 | `order=3` | set at creation by `provisioning/adapters.py` |

`scripts/trip-autostart.py --trip <slug> [--on|--off]` shows or changes one trip
(run with `sudo KINERARY_DEPLOY_ROOT=/opt/kinerary-deploy` here). `--on` first asks
the control-plane database whether the trip is marked for deletion, and refuses a
marked trip and an unanswered question; here it also needs
`KINERARY_COMPOSE_PROJECT=kinerary-cp`, as `vm-teardown-trip.sh` sets it. Two things do
NOT come back on their own after a VM reboot and still need a hand: each trip's
trip-mcp bridge (`setup-mcp.sh --restart-only --trip-dir <trip dir>` as `hermes`),
and the companion gateway's parked trip-mcp connection (restart the gateway after
the bridge). Never write a vzdump to `truenas-nfs`: TrueNAS runs on this same host,
and on 2026-09-13 a container dump into it froze TrueNAS, every NFS mount and the
control-plane VM until the host was rebooted.

## Provisioning from the VM

Off by default while the Mac stack is live. Three `vm.env` flags switch it on
for a run, and back off afterwards:

```bash
sudo sed -i -e 's/^PROVISIONER_COMPUTE_ENABLED=.*/PROVISIONER_COMPUTE_ENABLED=1/' \
            -e 's/^PROVISIONER_COMPANION_PROFILE_ENABLED=.*/PROVISIONER_COMPANION_PROFILE_ENABLED=1/' \
            -e 's/^PROVISIONER_MCP_BRIDGE_ENABLED=.*/PROVISIONER_MCP_BRIDGE_ENABLED=1/' /opt/kinerary-deploy/vm.env
$C up -d --wait worker     # and the reverse (compute blank, the other two 0) when done
```

The planner here selects only a **sealed** release (`manifest.files` present;
unsealed is off), so build and promote one from a committed revision first —
`npm run release -- build`, then `promote <id> --to verified` and
`--to available`, with `CONTROL_PLANE_DATABASE_URL_FILE` pointing at
`.local-secrets/control_plane_database_url_host`. The worker re-verifies that
release's tree with git as root against `/repo`, which the operator owns;
`release_source._git` therefore passes `safe.directory` for exactly that path
(git refuses it otherwise — "detected dubious ownership").

First full cycle, 2026-09-11 (A6): `vm-e2e.sh --scenario manual --auto
--teardown` — interview, confirm, provisioning job succeeded from sealed
`release_8b41451f…`, site up, both phases on it, companion rendered and running
under exact relay routing, trip-mcp enabled and answering, then torn down from
the VM with every step green and the infrastructure back to its baseline.

**The slug comes from the interview, not `--trip-name`.** The `manual`
scenario produced `portugal-lisbon-and-porto-2026` — the same slug the Mac's
run of that scenario produces. A VM run and a Mac run of the same scenario
would fight over one hostname, NPM host and ingress rule: never overlap them.

## Inviting an organizer

Only a person who already has an account can mint their own interview link, so
onboarding somebody new used to mean signing up on their behalf and keeping a
password they never chose. `kinerary-invite` (`control-plane/deployment/vm-invite.py`)
calls the control plane's operator route instead:

```bash
kinerary-invite preview someone@example.com                              # reads, changes nothing
kinerary-invite create someone@example.com --language he --invited-by dror
```

It prints the link and a message to forward, and sends nothing itself. Three
outcomes, decided by what the address already has: a first trip, a fresh link
for a draft they never started (no second trip), or a second trip for someone
whose first was built — who then meets a shorter opening in the interview.

Set `CONTROL_PLANE_OPERATOR_KEY` in `vm.env` **and restart the API**: without
it the routes are not mounted at all, and a key on one side only reads as a
401. The fleet monitor reaches the same tool through the `cpinvite` forced
command — install and rules in `.agents/skills/organizer-invites/SKILL.md`.

An invited account holds a credential nobody knows (it is not password-less),
and since 2026-10-23 its owner can set a real password with the portal's
"Forgot password" link (`POST /v1/auth/password/forgot`, then `/reset-password`),
provided the `web` block configures email (below). Without email those routes
answer 503 `SIGN_UP_UNAVAILABLE`, and an invited organizer still reaches the
trip through Telegram or Google on the same verified address.

## Manual test

A person's end-to-end run on the VM — the gate for declaring Sprint 5 done.

**Step 0, once:** give Hermes on the VM its provider logins (see Credentials).
A companion answers through `openai-codex` first, falling back to Anthropic,
OpenRouter and Ollama; with no credential it cannot answer at all.

```bash
ssh -i ~/.ssh/id_ed25519_kinerary_cp debian@192.168.0.45
/opt/kinerary/control-plane/deployment/vm-manual-test.sh --check   # preconditions; changes nothing
/opt/kinerary/control-plane/deployment/vm-manual-test.sh           # the test
```

It refuses unless the control plane is ready, the relay is on
`@Kinerary_bot` (`KINERARY_VM_BOT` overrides), Hermes has a credential, no job is in flight and a
sealed release is available. Then it switches provisioning on — and back off on
every exit, Ctrl-C included — signs a new organizer up, prints a `t.me` link,
waits while you do the interview and confirm, and verifies the build, the site
and its content, the companion and its trip-mcp. The trip is left running: open
the printed site URL, talk to the companion from the same chat, and remove it
with the printed `vm-teardown-trip.sh` command when done.

**The trip is yours to choose.** The default scenario is `own`: answer about a
trip you actually mean to take, in any language. Nothing in the runner knows the
destination, so the content check reads the intake you confirmed back out of
`intake_versions` and asserts against the config the container is serving — your
destination is on the site, your dates are its dates, every stop you named has a
phase. Passing lines say only that something matched, never what it was; a
failure prints the values, because a mismatch cannot be diagnosed without them.
`--trip-name "Greece 2026"` sets the name the signup form would have carried
(the default placeholder is `My trip`).

The named scenarios are the other case — `japan`, `multi` and `manual` are
fixtures in `control-plane/api/test/fixtures/make_documents.py`, with answers
and documents written down so runs can be compared and so a place named in a
PDF can be asserted by name on the phase page. Pick one only if you intend to
answer as it says; `--scenario japan` gives you a booking PDF to send.

Don't finish an interview on the Mac stack during the test, and don't answer
with a destination a live Mac trip already has — the slug comes from your
answers, and the two stacks share Proxmox, NPM, Cloudflare and the RPi4.

## Interview models — default and fallback

The interview's two model tasks run through `model-runner.ts`: **interpret** in
the relay, **extract** in the sidecar. The default is Claude Code
(`claude-sonnet-5`); two fallbacks are wired, each with its own credential:

| Runner | Credential on the VM | Default model |
|---|---|---|
| `claude` | `CLAUDE_CODE_OAUTH_TOKEN` — `claude setup-token`, in `/opt/agent-auth/claude.env` | `claude-sonnet-5` |
| `codex` | its own device login in `/opt/agent-auth/codex` (`CODEX_HOME`) | `gpt-5.6-luna` |
| `openrouter` | `OPENROUTER_API_KEY` — the same key Hermes holds, `/opt/agent-auth/openrouter.env` | model-runner's per-task default |

**There is no automatic fallback, on purpose.** model-runner retries the same
pinned model and then gives up: on 2026-09-07 a fallback chain swapped models
mid-interview and it finished in the wrong language. Falling back is a
deployment decision, and it is one command:

```bash
control-plane/deployment/vm-interview-runner.sh status
control-plane/deployment/vm-interview-runner.sh login codex   # once — the interview's own codex login
control-plane/deployment/vm-interview-runner.sh probe codex   # one real call; changes nothing
control-plane/deployment/vm-interview-runner.sh codex         # switch both tasks
control-plane/deployment/vm-interview-runner.sh claude        # back to the default
```

A switch sets runner **and** model for both tasks (a codex runner asked for
`claude-sonnet-5` would fail), refuses a runner with no credential or one that
fails a real call through `runner-probe.mjs`, and restarts the relay through
`vm-relay-restart.sh`, which refuses while an interview is mid-turn. Proven on
2026-09-12 with a claude → openrouter → claude round trip read back from inside
the restarted relay.

Only the OpenRouter key is shared with Hermes: an API key has no rotating state.
Codex and Anthropic OAuth refresh tokens are single-use, so the interview and
Hermes each log in separately — two holders of one would lock each other out.
The explicit `xhigh` effort (`CLAUDE_CONFIG_DIR`) applies to the claude runner
only; effort for the others is part of the parked model optimisation below.

## Later: model and effort per task (parked by Dror, 2026-09-11)

Today both interview tasks — **interpret** (reading a typed answer) and
**extract** (reading an uploaded document) — run `claude-sonnet-5` through the
Claude Code CLI at effort `xhigh`: explicit on this VM, inherited from a
personal setting on the Mac. `model-runner.ts` can already route each task to
`codex` (`gpt-5.6-luna`), `openrouter` (default `minimax/minimax-m3`) or a
`hermes` profile.

Choosing deliberately is future optimisation, and it needs testing, not
opinion. This VM is the bench for it: the automated organizer runs here without
touching the Mac, and `interview_interpretations` already records every call's
outcome and duration. Measure per task, per candidate model and effort:
question-mapping accuracy (the two misreads above are the regression cases),
latency, and cost. Make effort an explicit per-task setting at the same time,
so the Mac stops depending on a coding-session preference.

## Cutover (Phase B)

Not done. Gates, in order:

1. The VM's branch must carry every migration the Mac's database has applied —
   today the Mac has `0050_telegram_organizer_links.sql`, which PR #47 renamed
   `0052_telegram_organizer_links.sql`. The VM's branch needs the 0052 file.
   The Mac's leftover `0050_…` row names a file that no longer exists and is not
   a gap to close: the renamed file is safe to re-run, and does exactly that on
   the Mac.
2. No interview mid-turn (`intake_sessions.awaiting = 'machine'`).
3. Stop the Mac's relay, sidecar, trip-intake gateway and compose stack — only
   one `getUpdates` loop may own `@Kinerary_bot`.
4. Fresh `pg_dump -Fc` from the Mac, restore on the VM, compare row counts.
5. Swap the VM's `telegram_creds` to `@Kinerary_bot`, restart the relay.
6. `/opt/kinerary-deploy` becomes the single copy of per-trip state: give it a
   backup target first.
7. Retire the Mac worker's `PROVISIONER_LXC_IP_POOL` (or make the two pools
   disjoint) before both stacks can provision in parallel: each allocator only
   scans its own deploy root's topology files, so neither sees the other's IPs.

The Mac's compose volume and Hermes profiles stay intact as the rollback.
