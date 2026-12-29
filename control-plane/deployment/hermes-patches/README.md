# Hermes patches

Changes we carry on the Hermes fork the VM runs. They live here because they
live nowhere else: `/opt/hermes-src` on `kinerary-cp` is a history-less
`git archive` of the fork at `HERMES_REV`, and the fork's local commits are on
no remote (`docs/control-plane-vm-deployment.md` → Hermes). A patch that is
only in the image is one rebuild away from gone.

Adding a patch file here is the whole act of carrying it — nothing else needs
editing. `control-plane/deployment/build-hermes-image.sh` globs this directory,
applies every patch in name order onto a **copy** of the snapshot, builds, and
verifies what it built: the manifest is inside the image and the fork's own
tests for the patched files pass against it.

## Which Hermes this set applies to

**The set in this tree is rebased onto upstream `4097709b0c` (the v0.21.4 line,
2026-10-03). It does NOT apply to the VM's current snapshot, `ab0d984145`
(2026-08-24).** Upstream restructured the code 0001 and 0002 edit, so a build
from this tree against `/opt/hermes-src` as it stands fails with "does not
apply cleanly" — by design: a patch that lands on the wrong code is worse than
no image. The repo and the VM move together: refresh `/opt/hermes-src` to
`4097709b0c`, bump `HERMES_REV` through `kinerary-cp-release`, and only then
build from this tree. Nothing in this directory does either, and until it is
done a VM image can only be built from a checkout that predates the rebase.

### Test a new Hermes tree before applying anything

Every upstream update can fix a patch (then it is dead weight), move the code
it edits (then it conflicts) or leave it alone. `scripts/hermes-patches.sh`
answers which, without writing to the tree:

```bash
export HERMES_PATCH_PYTHON=<an interpreter that can import Hermes' dependencies and pytest>
scripts/hermes-patches.sh check <hermes-tree>   # classify, test in a copy, change nothing
scripts/hermes-patches.sh apply <hermes-tree>   # check, then write — all or nothing
```

Per patch, in name order, against a scratch copy the earlier patches are
already in: `APPLIES` (forward dry-run clean at `--fuzz=0`), `ALREADY-APPLIED`
(reverse dry-run clean; idempotent, not an error), `SUPERSEDED` (the patch's own
test files, with its source hunks left out, already pass — upstream fixed it;
reported, never applied, exit 1 so a person decides) or `CONFLICT`. Then the
test files the patches add or touch run on the fully patched copy; one failure
refuses. `apply` writes only when every patch is `APPLIES` or `ALREADY-APPLIED`
and the tests pass, and is all-or-nothing: before the first write it copies
every file the patches touch (bytes, mode, and whether it existed) into its temp
directory, and any unsuccessful exit after that — a patch that fails or dies
halfway, a failed final comparison with the tested copy, INT, TERM or HUP —
restores the tree from those copies, deleting what the patches created, before
the temp directory goes. Restoration ignores further signals and stops a still
running `patch` first; if it cannot finish it keeps the temp directory and names
it. It stamps no manifest — that file is the image build's. The interpreter
comes from `HERMES_PATCH_PYTHON` only; unset, the tool refuses (the path is per
machine, and this repo names no machine). Exit codes: 0 ready, 1 not ready,
2 could not start, 128+N when stopped by signal N.
`tests/scripts/test_hermes_patches_tool.py` drives it against a fixture tree:
one test per classification, and for the write phase a stand-in `patch` that
dies halfway and one that blocks mid-write while signals arrive.

The apply logic is not shared with `build-hermes-image.sh`: that script writes a
`.kinerary-patches` manifest into the tree and refuses a tree that already
carries a patch, which is its contract with the image tag and
`hermes-image-check.sh`. The tool uses the same flags and order instead, and a
test holds the two to the same resulting tree.

```bash
ssh debian@192.168.0.45
# Build from a tree of the revision that carries the newest patch, WITHOUT --set-rev.
git -C /opt/kinerary fetch
git -C /opt/kinerary worktree add --detach /var/tmp/hermes-build-<rev> <rev>
sudo /var/tmp/hermes-build-<rev>/control-plane/deployment/build-hermes-image.sh   # prints the tag
# Deploy through the release tool: it recreates Hermes last, every companion gateway restarts.
sudo kinerary-cp-release upgrade <rev> --hermes-rev <tag> --dry-run
sudo kinerary-cp-release upgrade <rev> --hermes-rev <tag>
sudo /opt/kinerary/control-plane/deployment/hermes-image-check.sh
```

The release tool never builds the image. `upgrade --hermes-rev <tag>` refuses in
Prepare when `kinerary-cp/hermes:<tag>` is absent (`vm-release.py:1488-1491`),
recreates Hermes after the relay restart (`vm-release.py:1239-1254`) and records
`hermes_from` / `hermes_to`, which is how `rollback` flips the tag back
(`vm-release.py:1523,1530,1590-1597`).

`--set-rev` writes `HERMES_REV` into `vm.env` outside that history
(`build-hermes-image.sh:141-143`). Before an upgrade, the upgrade then sees no
Hermes change and `verify` fails the image check; after a release, a later
`rollback` of it silently reverts Hermes. It is for a VM without the release
tool. The runbook's "Hermes" section
(`docs/control-plane-vm-deployment.md`) has the full reasoning.

Never build from `/opt/kinerary` when its `hermes-patches/` lacks the newest
patch: the script reads the patch set from the checkout it lives in
(`build-hermes-image.sh:26-28`) and the tag is `<base>-p<hash of the patch set>`,
so a build from an older tree re-tags the previous image and destroys the
rollback target.

`/opt/hermes-src` stays pristine: a tree that is already patched is refused,
because the next `git archive` refresh would drop hand edits silently. The tag
is `<base>-p<hash of the patch set>`, so a stale image cannot answer to a newer
patch set's name, and the check reads the manifest back out of whatever is
running — the question the compose file cannot answer.

Do the deploy when no conversation is live: a Hermes recreate is not queued at
Telegram (about 16 s with no companion, an in-flight turn killed), and nothing
guards companion turns — see "What trips notice" in the runbook.

## 0001-tool-call-payload-key-aliases

`tool_call`, the shim that invokes a deferred tool once Tool Search has hidden
it, read the payload from `arguments` and only `arguments`. `gpt-5.6-terra`
spells that key `parameters` roughly half the time. Those calls did not fail
loudly: they arrived empty, the probe-validator refused them as missing every
required field and handed back the schema, and the model re-sent the same
spelling on the next batch.

Live on 2026-09-18 a companion asked to rewrite a trip's itinerary issued 93
dispatches — 44 spelled `arguments` and ran, 49 spelled `parameters` and were
discarded. Half the trip never reached the site, and the agent reported the
update as complete. The organizer saw a website that had not changed.

The patch reads the payload from the first of `arguments`, `parameters`,
`args`, `input` that carries content, keeping `arguments` authoritative when
more than one is present, and names the key it actually read in parse errors.

"Carries content" parses a JSON string before judging it, because emptiness
has more than one spelling: `"{ }"` and `"{\n}"` are as empty as `"{}"`, and a
first cut of this patch compared the raw string against a literal `"{}"` — so
a runtime that pretty-prints an empty `arguments` beside a populated
`parameters` still lost the call, in exactly the way the patch exists to
prevent. Unparseable is deliberately NOT empty: a mangled payload belongs in
an error naming the key it was sent under, not silently replaced by an alias.

**Where it lives at `4097709b0c`.** Upstream replaced the single-entry shim
with `normalize_tool_call_entries` in `tools/tool_search_validation.py`, which
turns the single `{name, arguments}` shape and the batch `calls[]` shape into
one list of entries. The rebased patch fixes it there, so it covers **both
shapes**: the single shape now hands the whole dict to the per-entry read
instead of rebuilding `{name, arguments}` (which dropped the alias before it
could be read), and each batch entry resolves its own payload key. Before the
rebase the patch edited the resolver in `tools/tool_search.py` and covered the
single shape only; at `ab0d984145` the patch did not touch a batch shape.

Tests: `TestRegression_PayloadKeyAliases` in `tests/tools/test_tool_search.py`
— the alias survives the probe-validator, dispatches end to end, covers
`args`/`input` and JSON-string payloads, keeps `arguments` winning when both
carry content, reads the alias through nine spellings of empty, and resolves a
batch entry's alias and names its key when malformed. At `4097709b0c`, 16 of
them fail on stock Hermes and all pass patched (64 tests in the file; 76 with
0002's file, checked 2026-10-03 by `scripts/hermes-patches.sh check`).

The build script and the image check (`build-hermes-image.sh`,
`hermes-image-check.sh`) are in this tree now, and so is
`0002-relay-media-dir`. The hand-built `kinerary-cp/hermes:ab0d98414-toolcall-alias2`
this patch was first carried in was the practice the script exists to end; the
image running on 2026-09-28 is `ab0d98414-pbf43d580`, built by the script from
0001 and 0002 (regression plan
`docs/test-reports/regression-plan-2026-09-28-saturday-window-monitor-and-hermes-image.md`,
section 5).

## 0002-relay-media-dir

`RelayMediaClient.download` saves a Telegram attachment with
`tempfile.mkstemp`, so it landed in the container's own `/tmp`, where the
host's trip-mcp — which runs outside the container, as the same uid — cannot
open the path it is handed. Nothing failed: a family's file went where the
site could not read it. The patch makes `download` save into
`$HERMES_RELAY_MEDIA_DIR` when that names a directory (`media_dir()`, exported
from the module); unset, or not a directory, it falls back to the default temp
dir with a warning, because a misconfiguration must not drop a family's file.

It is one variable for one purpose on purpose. Pointing `TMPDIR` at that
directory worked and took everything else with it — model CLIs, document
conversion, dependencies — into a host-persistent folder whose janitor removes
only `relay_media_*` (runbook, "Inbound files"). The compose line and the image
move together: an image without this patch ignores the variable silently.

**At `4097709b0c`.** Same file as before, `gateway/relay/media.py`; the module
and its test file were rearranged around the edit (`media_dir()` now follows
`media_base_url`, where it used to precede it), so the patch was regenerated
against it. The behaviour and the variable are
unchanged.

Tests: `tests/gateway/relay/test_relay_media.py` — the file lands in the named
dir, falls back when unset or not a directory, and an unrelated temp file does
not follow the variable. At `4097709b0c` the named-dir test fails on stock and
all 12 pass patched.

## 0003-postgresql-client

The fleet monitor reads the control-plane database through an MCP that shells
out to `psql`, and it runs inside the Hermes container. Stock Hermes ships no
`psql`, so `bootstrap-monitor.sh` refuses on the VM — deliberately, because a
monitor that cannot reach the database reports nothing, which reads exactly
like a healthy fleet. The image is not ours to install into: a package put into
the running container is lost on the next recreate, so the only place it can
live is the image, and the only way to change the image is a patch here.

The patch adds `postgresql-client` to the **runtime** stage's existing
`apt-get install -y --no-install-recommends …` line — not the `sqlite_build`
stage's, which is discarded — and keeps `--no-install-recommends`. It is one
edited line, not a new `RUN` layer, so the image gains the package without
another apt cache-and-cleanup cycle.

**Which line at `4097709b0c`.** The runtime stage is now named `runtime_base`
(the second `FROM debian:`), and the Dockerfile has three `apt-get install`
lines. The patch edits the first list in `runtime_base` (`Dockerfile:76-78`:
`ca-certificates … docker-cli xz-utils`), appended after `xz-utils`. Not the
`sqlite_build` stage's line (discarded). Not the one under
`if [ "$HERMES_BOT_DESKTOP" = "1" ]` (~line 94): that installs only for the
opt-in desktop variant, which the VM does not build, so `psql` would be missing
from the image that runs. Not the second package list of the same `RUN`
(the Chromium shared libraries): it is the same command, but that list is
documented as exactly the `ldd` set of the pinned browser, and a database
client does not belong in it. The later stages (`python_deps`, `runtime`) are
built `FROM` `runtime_base`, so they inherit the package. Debian 13 (trixie) ships client 17, which
talks to older servers fine.

Like any patch, it changes the patch-set hash and therefore the image tag
(`<base>-p<hash>`), so the running image cannot pass for the new set until it
is rebuilt. Deploying it recreates the `hermes` container, which restarts every
companion gateway: do it when no conversation is live.
`hermes-image-check.sh` now asks the running container (or the named image) for
`psql` after the manifest check and fails, naming this patch, when it is absent.

Tests: `tests/scripts/test_hermes_patches.py` applies the Dockerfile patches at
fuzz 0 to a verbatim copy of the pristine Dockerfile
(`tests/scripts/fixtures/hermes-src/Dockerfile`, now the one at upstream
`4097709b0c`, 2026-10-03; until then the VM's `/opt/hermes-src` copy read on
2026-09-28), asserts `postgresql-client` lands in the
runtime stage and not the `sqlite_build` stage, and drives the image check with
a stand-in `docker` that has and lacks `psql`. The image itself was not built by
this change; the VM builds it.

## 0004-relay-only-async-delivery

On a gateway whose only messaging adapter is the relay, a background result
never reached the chat, and a cron job aimed at Telegram never ran. Nothing
said so: the delegation row sat at `delivery_state='pending'`,
`delivery_attempts=0` (never claimed, so nothing to log), and the cron job
recorded `[blocked_config] delivery platform 'telegram' has no gateway
credentials configured (not connected)`.

**Root cause, one fact and two consequences.** A Kinerary companion dials the
relay with no `GATEWAY_RELAY_PLATFORMS`, so its transport's identity set is the
generic `("relay", "")`. The connector nevertheless stamps inbound events with
the real platform (`telegram`; WhatsApp chats arrive as `telegram` with
`wa_<hash>@g` / `@p` ids), and its handshake descriptor says `telegram`. So
`RelayAdapter.fronts_platform("telegram")` was False, and every consumer of
`resolve_delivery_transport` found no transport for the platform the chats
actually carry:

1. **Async-delegation completions.** `_completion_delivery_ready` returned False
   before claiming the row; the watcher requeued it every tick, forever. Only a
   source that came from a live inbound event escaped, because it carries
   `delivered_via_upstream_relay=True` and `_resolve_injection_adapter` honours
   that marker. The marker is wire-invisible (not in `to_dict`/`from_dict`), so a
   source read back from `sessions.json` after any gateway restart, or rebuilt
   from the session key, has lost it.
2. **Cron.** `_resolve_target_transport` (live lane, `deliver: origin` and
   `telegram:<id>`) fell through to "platform 'telegram' not configured/enabled",
   and the preflight (`_preflight_check_delivery`, explicit `telegram:<id>` only;
   `origin` is never preflighted) asked `relay_fronted_platforms()`, which reads
   the same empty env.

**The patch, three edits and no new configuration:**

- `RelayAdapter.descriptor_fronted_platform()` / `fronts_platform`: when the
  gateway dialled only the generic identity, the platform named by the
  connector's negotiated descriptor counts as fronted. An explicit
  `GATEWAY_RELAY_PLATFORMS` set is never widened; before the handshake the
  placeholder says `relay` and nothing is fronted yet.
- `gateway.relay.relay_fronted_platforms()` also asks the live relay adapter
  (only when the process has already imported `gateway.run` and has a runner: the
  function is cold and read-only by contract, `test_cold_opt_out.py`), so the in-process scheduler's
  preflight and its fire-time routing agree. A standalone process (CLI, worker)
  has no live adapter; its answer is unchanged.
- `_inject_watch_notification` stamps `delivered_via_upstream_relay=True` on the
  synthetic event's source (a copy; the stored origin is untouched) when the
  adapter it hands the event to is the relay. Without it the wake is admitted
  but `_delivery_adapter_for(source)` returns no adapter for the turn's sends.

**Consequences to know about.** `fronts_platform` is also read by `/sethome`
(a relay-delivered source for a fronted platform may now set a home, where it
was refused as "unauthenticated") and by the egress guard behind `send_message`
(telegram is now a relay-routed platform there, so the attestation check
applies to a `send_message` target where before it did not). Both are the
documented behaviour for a fronted platform; neither was reachable on a
relay-only companion.

**Not fixed here.** A job run by `hermes cron run` from a shell has no live
adapter, so its preflight still cannot learn that the relay carries telegram;
the gateway's own scheduler (the one that fires scheduled jobs) can.

Tests: `tests/gateway/test_relay_only_async_delegation_delivery.py`. A real
`RelayAdapter` with the generic identity, a runner whose only adapter it is,
and real durable ledger rows: a Telegram DM and a WhatsApp group, with the
origin live and restored, reach `delivered` with the wake handed to the relay
and `_delivery_adapter_for` resolving it; an unfronted platform is not taken;
an explicit identity set is not widened; the cron preflight passes
`telegram:<id>`/`origin` and still blocks `discord`; `_deliver_result` with a
running loop sends over the relay for `origin` and `telegram:<id>`. On stock
`4097709b0c` 12 of the 21 tests fail (the live-origin cases pass there, which
is what separates "never claimed" from a delivery that works); all pass
patched.

## 0005-read-denylist-conversation-stores

**The finding (2026-12-25, #915, `BASE_REV` `4097709b0c`).** A companion serves a
trip's room and the private conversations of single members as sessions of one
profile (web chat, `conv-<id>` threads). What a session said is kept in plain
files under the profile's `HERMES_HOME`, and the companion's `file` toolset
(`read_file`, `search_files`) was never told they are not for it: `read_file`
read rows out of `state.db` through its SQLite extractor, `search_files` listed
and grepped `cache/images`, `cache/documents` and any text under the profile
directory (the denylist, `agent/file_safety.py` `get_read_block_error`, held only
credentials and `skills/.hub`). So a traveller in the room could ask for what a
private conversation said, and the companion could read it back. The SOUL rule
and the guard plugin keep a private conversation's words from being *sent*
elsewhere; this closes the road around them.

**The rule, for the active `HERMES_HOME`, the Hermes root and every sibling
profile (`<root>/profiles/<name>/…`), resolved the way the existing denylist
resolves (symlinks, `..`, cwd-relative):**

- *Read-denied, listed-denied, grep-denied* (`get_read_block_error`): the session
  database and everything named `state.db*` at the top of a home (`-wal`, `-shm`,
  `-journal`, the `.zeroed-…/.notadb-…​.bak` quarantine copies, the desktop
  updater's `.pre-update-emergency-…` copy); `state-snapshots/` and `backups/`
  (each holds a full `state.db` copy); `sessions/` (request dumps, the
  transcript index); `logs/` (`run_turn.py` logs the first 80 characters of every
  inbound message); `pending/` (write-approval drafts of memory and of
  `skill_manage`, written from conversation text); and the media caches, both the
  new `cache/{images,audio,videos,documents,screenshots}` and the legacy
  `{image,audio,video,document}_cache`, `browser_screenshots`, and the WhatsApp
  Cloud adapter's `platforms/whatsapp_cloud/media`, and `state/rich_sent_index.json`
  (what a native Telegram/WhatsApp adapter remembers of the messages it sent and
  received). The list was checked against four of Hermes' own writers, not only
  read off the source: the test drives the session database, the logger, the
  cache helpers and write-approval staging with a canary and requires every
  file that ends up holding it to be read-blocked; it was then compared with the
  entry names of two real companion profiles on the Mac (2026-12-25). A real
  turn was not driven, so a writer that only a full turn reaches is not proven.
- *Exact path only* (`get_search_root_block_error`, `is_listing_denied`): the
  relay hand-off directory `$HERMES_RELAY_MEDIA_DIR`, `cache/scratch` (where
  Hermes points `TMPDIR`, i.e. where a relay attachment lands when no hand-off
  directory is set) and `cache/generated`. A file there is read by its exact path; the directory cannot be searched, listed or
  asked for "similar names" (`_suggest_similar_files`, `_path_not_found_result`).
- *A search whose root is a store, lies inside one or is a parent of one* (the
  profile directory, the Hermes root, `/`, `<root>/profiles`) is **refused**, not
  filtered. The existing filter on a search's results stays (and is the second
  line), but a filtered search still leaks through `total_count`, the truncation
  flag, the "N result(s) omitted" line and the zero-match "similar paths" hint,
  which together are an oracle on what the hidden files say. A search of
  `skills/`, `memories/` or any folder the companion was told about is unchanged.
  The rule also runs on each part of a multi-root `path` ("a b" or "a,b", which
  `_try_multi_path_search` splits when the whole string is not a path), which would
  otherwise reach the hand-off directory with no result filter behind it. **The
  refusal names the profile's `skills/` and `memories/`**: Hermes' default working
  directory for a messaging gateway is the process home (`/opt/data` in the image,
  an ancestor of every profile), so a default-path `search_files` (path `.`) is now
  refused with that message instead of walking the data root. Whether a companion's
  working directory is that root was not confirmed (the VM was not touched).
- *`patch`* returns a diff of the file it edits and did not call the read denylist;
  it now refuses a conversation store (`get_conversation_store_error`). With
  `HERMES_WRITE_SAFE_ROOT` set, as the installer sets it on a companion, the write
  guard already stops a patch outside the sandbox directory; the new check is what
  stops it on a profile without one (the test runs both).
- *`MEDIA:<path>`* delivery posts any existing file outside its denylist to the chat
  by default, and `logs/agent.log` is a fixed name: `logs`, `pending`, `backups`,
  `state-snapshots` and `state/rich_sent_index.json` join its credential list
  (`gateway/platforms/base.py` `_ROOT_CREDENTIAL_PATHS`), which already held
  `sessions` and `state.db*`. Upstream left logs deliverable on purpose; a
  companion in a family chat should not. The media caches are not added there:
  their names are random and `cache/images` etc. are allowlisted ahead of the list.

**Why the hand-off directory is in it, and why only by name.** Patch 0002 saves a
relay attachment with `tempfile.mkstemp(prefix="relay_media_", dir=media_dir())`,
so on the VM every attachment — a private conversation's too, and every other
companion's — lands in `/opt/kinerary-inbound`, **not** in `cache/`. Denying
`cache/images` alone would have left the actual road open. The turn's own file
has to stay readable (the companion reads the booking it was just sent by the path
in the message), so the directory is unlistable rather than unreadable: names are
`relay_media_<8 random characters>` and are known only from the transcripts, which
are now unreadable. That the VM's companions save into `/opt/kinerary-inbound` is read
from `compose.vm.yml` and the runbook, not observed on the VM. Not covered: with no
`HERMES_RELAY_MEDIA_DIR` the file falls back to `$TMPDIR`, which Hermes points at
`cache/scratch` (covered) unless something else sets it; the rule relies on the
same random names throughout.

**Vision, the decision.** `vision_analyze`, the gateway's own pre-analysis of an
inbound image (`_enrich_message_with_vision`), native pixel attachment
(`image_routing._file_to_data_url`) and transcription all end in
`raise_if_read_blocked` / `get_read_block_error`; the model's tool and the gateway
call the same function, so one rule serves both. What this means for each way an
image reaches a turn: a **relay** attachment (the only adapter a Kinerary
companion has) is at `$HERMES_RELAY_MEDIA_DIR/relay_media_*` and is opened
exactly as before — in `text` mode the gateway pre-analyses that path, in
`native` mode it attaches the pixels, and `vision_analyze` on the path in the
message works; the real-Hermes test opens such an image through
`resolve_image_source` and `_file_to_data_url`. What **stops** working is opening
by path anything sitting in a media cache: an image or voice note a *native*
platform adapter cached under `cache/images` or `cache/audio` (a Kinerary
companion has none), an image an MCP tool returned (`cache_image_from_bytes`; trip-mcp returns
no image content blocks today, checked by grep of `mcp/mcp.js`), and, under a non-local terminal backend, the host-read of the inbound-image cache
(`tools/image_source.py` `_MEDIA_CACHE_SUBDIRS`). The narrowest alternative —
"exact path only" for the caches too, as for the hand-off directory — would keep
those working and rely on `img_<12 hex>` names being unguessable; it was not taken
because the brief asks for the caches to be on the read denylist and nothing on a
companion needs them. Moving a media cache to the exact-path class is one tuple
(`_ENUMERATION_ONLY_DIRS`).

**Not covered (a rule is not a boundary).** The companion has no shell
(`terminal`, `code_execution` are in `disabled_toolsets`); a profile that enables
one can read anything, as the denylist's own comment says. `memories/` is the
`memory` tool's store, which the companion reads by design; keeping a private
conversation's words out of it is the guard plugin's side. `cache/web`,
`cache/delegation` and the exec spill are not conversation stores and stay
readable by exact path (the model is told to `read_file` them); patch 0006 makes them
unlistable and unsearchable. `cron/output/` (what a
scheduled job answered) is the room's own; a private conversation cannot create a
job (the guard plugin). The native Telegram/WhatsApp adapters' own session
directories (`whatsapp/`, `platforms/whatsapp/session`) are not listed; a
Kinerary companion has no native adapter. `MEDIA:` can still post a file from a
media cache or the hand-off directory whose exact name the model knows, which
only a transcript, now unreadable, would have told it. On a case-insensitive
filesystem (macOS) a differently-cased spelling of a store resolves to itself
and is not matched, as with the existing credential names; the VM is Linux.
Upstream tests that searched *at* a home or read from `cache/images` were
re-rooted in this patch (`tests/agent/test_file_safety_credentials.py`,
`tests/tools/test_file_tools.py`, `tests/tools/test_image_source.py`, one line
each).

**Edits in the Hermes tree:** `agent/file_safety.py` (the lists, the
`get_read_block_error` branch, `get_search_root_block_error`,
`get_conversation_store_error`, `is_listing_denied`), `tools/file_tools.py`
(`search_tool` asks the root rule, `patch_tool` the store rule),
`tools/file_operations.py` and `tools/file_operations_search.py` (no neighbour
names for a denied directory; the root rule on each part of a multi-root path),
`gateway/platforms/base.py` (the media-delivery credential list).

Tests: `tests/agent/test_file_safety_conversation_stores.py` (inside the patch) —
every store in every profile, symlink/`..`/relative spellings, the search-root
rule, the real `search_tool` through a real local environment in every output
mode and `target="files"` with the canary asserted absent from the whole JSON, the
exact-path rule, the vision and native-pixel paths, and the real-writers scan.
At `4097709b0c` 125 of its 141 tests fail on stock and all pass patched;
the file's own check ran 2026-12-25 with `scripts/hermes-patches.sh check` (all five
patches `APPLIES`, 324 tests pass, 3 skipped). `tests/scripts/test_hermes_patch_read_denylist.py`
drives the same findings through Hermes' own interpreter against a `git archive` of
`BASE_REV` and asserts the Mac checkout was only read.

## 0006-spillover-session-scope

**What it does.** A tool result too large for the context is saved to
`$HERMES_HOME/cache/spillover/` and the model is told to page through it with
`read_file`. Every session of a profile (the trip's room, each private
conversation) used to save into, and could read from, that one flat directory. Now
a tool result is readable only by the session that saved it:

- **Layout.** The writer (`tools/tool_result_storage.py` `_write_to_spillover`, the one
  place every spill passes through: `maybe_persist_tool_result`, the multimodal text
  parts, the turn-budget path and the Codex retry) saves under
  `cache/spillover/<scope>/<file>`, where `<scope>` is `s-` plus the first 32 hex digits of
  the SHA-256 of the **session key** (`agent.file_safety.spillover_scope_of_key`). The
  file name is what it was (`<tool call id>.txt`, or `budget_<n>.txt` when the call has no
  id): two sessions that both name a result `budget_0` no longer overwrite each other.
  The pruning (`cleanup_spillover_cache`) walks the session directories, removes expired
  files, and then the empty directories. `get_spillover_dir()` is now the current session's
  directory; `get_spillover_root()` is the base.
- **Reading.** `get_read_block_error` allows a path in `cache/spillover` only when it is
  `<this profile's home>/cache/spillover/<the reader's scope>/<file>`, one level deep. The
  directory itself, another scope, a file beside the scope directories (the flat layout
  older than this patch), a sibling profile's spillover and the Hermes root's are refused.
  `read_file`, `search_files` on the file's exact path, `patch` (which returns a diff),
  vision and transcription all ask the same function.
- **Searching and listing.** `cache/spillover` joins the "exact path only" class of patch 0005
  (`_ENUMERATION_ONLY_DIRS`): a search rooted at it, inside it or above it (the profile,
  `cache/`, the Hermes root) is refused in every output mode and for `target="files"`
  with any glob, and a missing file in it suggests no neighbour names. So a session can
  read its own result by the path it was told, and nothing can enumerate any.
- **`@file:` / `@folder:`** in a message (`agent/context_references.py`
  `_ensure_reference_path_allowed`, the one place both go through) into `cache/spillover`
  is refused for everybody, the session that saved the file included: the model reads its
  own result with `read_file`; a person's message does not put one in front of it.
- **`MEDIA:`** delivery: `cache/spillover` joins `_ROOT_CREDENTIAL_PATHS`, so a saved result
  is never posted to a chat.

**The identity, and why it is the session key.** The identity is the gateway **session key**
(`<ns>:<platform>:<chat type>[:<chat>][:<thread>][:<user>]`): what Hermes keys a conversation on.
For the web chat the relay's thread (`room`, `conv-<id>`) is part of it. A **compaction** mints a
new session ID under the same key (`agent/conversation_compression.py` rebinds `HERMES_SESSION_ID`
to the child), so a session that has compacted still reads what it saved before; a session
ID would not survive it. A `/new` also mints a new session ID under the same key: same chat, same
thread, same people, so it reads the earlier results of that conversation (it knows none of the
paths unless the earlier turns say so). Opening a **different** conversation (a new private
conversation is a new `conv-<id>` thread, hence a new key) starts with nothing. The key is
read from the task-local context variable the gateway binds for each turn
(`HERMES_SESSION_KEY`, `gateway.session_context._SESSION_KEY`, copied into the worker threads that run tools), and
from nowhere else: `get_session_env` falls back to `os.environ`, and `HERMES_SESSION_ID` is
written to `os.environ` process-wide, so a thread that had lost its context would otherwise pass
for whichever session set the variable last. An unbound, cleared (`""`) or blank value is **unknown**.

**It fails closed, both ways.** With the session unknown, every spillover read is refused, and
the writer **writes nothing** and returns the bounded inline truncation the tool result had before
spillover existed (a warning is logged): nobody could read that file back. An error while deciding
is a refusal. The consequence for a caller with no session context is that a very large result is
truncated, not saved: Hermes' own cron runs (they clear the session variables) and the CLI.
A companion on the VM runs as a gateway, where every turn binds its key.

**The same kind of change, for what else every session shares.** `cache/web` (the full text of
every page `web_extract` fetched and of every browser snapshot), `cache/delegation` (subagent
summaries and their live logs) and `cache/exec` (`execute_code` stdout) are written by name or
by hash into one directory per profile and the model is told the exact path. They join the
"exact path only" class: readable by the path the tool printed, not listable, not searchable
(`_ENUMERATION_ONLY_DIRS`; 0005 listed `cache/web` among the directories a search may be
rooted at, and its test is adjusted). `cache/web/extract-index.json` (the URL, title and time of
every page any session fetched, under a name every deployment shares) and the `*.cache.md`
reuse copies beside it, which the cache reads itself and the model is never told, are read-denied.
These are not scoped per session: the web cache is shared by design, and a name that
nobody was told is the protection, as for the hand-off directory in 0005.

**Not covered.** `terminal`, `process_manage` and `execute_code` are in `disabled_toolsets` on a
companion; a profile that enables one can read anything, as the denylist's own comment says, and
under a remote terminal backend the whole `cache/spillover` tree is bind-mounted read-only into the
sandbox. The scope is the conversation, not the person: everybody in the room shares the
room's key. A file the model *writes* into another scope directory is not stopped by this patch (the
write guard decides that). A result saved by a release before this patch sits flat in the directory
and is refused to every session until it expires (24 hours). `HERMES_WRITE_SAFE_ROOT` is not
involved: the patch's tests pass with it set to `/opt/data` (the image's value) and unset.

**Edits in the Hermes tree:** `agent/file_safety.py` (`spillover_scope_of_key`,
`current_spillover_scope`, the read branch, the enumeration list, `is_spillover_path`),
`tools/tool_result_storage.py` (the writer, `get_spillover_dir`/`get_spillover_root`, the prune),
`agent/context_references.py` (the reference refusal), `gateway/platforms/base.py` (the media
credential list). Tests the patch carries: `tests/agent/test_spillover_session_scope.py` (the room,
`conv-7` and `conv-8` against each other by exact path, search, list, `patch`, `@file:`, `MEDIA:`;
the `budget_<n>` name; compaction, `/new` and a different conversation; no session, a cleared
one, an environment variable in its place, a thread that lost the context; the prune) and one-line
adjustments to `tests/tools/test_tool_result_storage.py`,
`tests/agent/test_multimodal_tool_result_spill.py`,
`tests/agent/test_codex_request_transport_diagnostics.py` (they now run as a bound session) and
`tests/agent/test_file_safety_conversation_stores.py` (`cache/web` is no longer a place a search may
be rooted). `tests/scripts/test_hermes_patch_spillover_scope.py` drives the same findings through
Hermes' own interpreter against a `git archive` of `BASE_REV`, on the stock tree (they reproduce)
and the patched one (none does).

## 0007-profile-boundary

**What it does.** Every companion on the VM is a Hermes profile under `<root>/profiles/<name>`, and all profiles run
as one OS user over one data mount, so the model-facing file tools could name anything under the Hermes root: another
profile's `SOUL.md`, `config.yaml`, `memories/`, `references/`, `cron/jobs.json` or `auth.json`, and the root's own
files. Each profile's file tools now stay inside that profile:

- **Refused outside the profile** (for reading, searching, listing, writing, patching, `@file:`, `@folder:`,
  `MEDIA:` delivery, vision and transcription): any path under the Hermes root that is not under the active
  profile. That is a sibling profile (a missing file in it too, so the answer does not tell whether it exists),
  the `profiles/` directory, and the root's own files and directories. Read from the code that builds a path under the
  root at `4097709b0c` and from the entry names (names only) of a Mac root on 2026-12-26 (the VM's data directory was not
  listed), the root holds, besides `profiles/`: `auth.json`, `auth.lock`, `config.yaml`, `.env` and their `.bak` copies, `SOUL.md`, `active_profile`,
  `gateway_state.json`, `channel_directory.json`, `processes.json`, `kanban/` (boards, attachments), `skills/`,
  `memories/`, `cron/`, `logs/`, `sessions/`, `state.db*`, `checkpoints/`, `cache/` (including `cache/uv`,
  `cache/partials`), `tools/`, `bin/`, `runtime/`, `runtimes/`, `plugins/`, `models/`, `locks/`, `shared/`,
  `scripts/`, `hooks/`, `.deleted/`, `desktop-ssh/`, `desktop-installed-apps.json`, and, on a Mac install, the
  checkout `hermes-agent/`. Containment decides, not a list: whatever else lives there is refused the same way.
- **Refused inside the profile:** its own `auth.json`, `auth.lock`, `.env` and `config.yaml`, and the copies an editor
  or upgrade leaves beside them (`config.yaml.bak-…`, `.env.bak`, `auth.json.old`; not `.example`), for reading and
  for writing. Its `references/`, `skills/`, `memories/`, `SOUL.md`, `cron/`, and the rest of the profile are as before for reading; for writing, patch 0010 then refuses what Hermes loads or runs from the profile (`skills/`, `SOUL.md` and `cron/` among it).
- **Kept working:** a file in the relay hand-off directory by its exact path (`HERMES_RELAY_MEDIA_DIR`, patch 0002;
  on the VM it is outside the Hermes root; one that sits in the root but outside every profile is exempt too, and is
  still not listable, patch 0005), the own-session spillover read of 0006, and everything Hermes does itself.

**How the current profile is determined.** `agent.file_safety._profile_scope()`, per call and never cached, from the two
values the other guards already use: the active home (`_hermes_home_path()`: the per-turn override of a multiplexed
gateway, else `HERMES_HOME`) and the root (`hermes_constants.get_default_hermes_root()`, which maps
`<root>/profiles/<name>` to `<root>` and any other `HERMES_HOME` to itself). Four states:

| State | Test | Boundary |
|---|---|---|
| profile | home is `<root>/profiles/<one name>` | applies |
| default | home **is** the root (the default profile, the CLI) | none; the root is not a profile |
| none | any other home, and `<root>/profiles` does not exist | none. Rare: at `4097709b0c` Hermes' root resolver makes any `HERMES_HOME` outside the platform default home (`~/.hermes`) its own root, so **a plain install, and an unset `HERMES_HOME`, are `default`**; `none` is only a home nested inside the platform default home that is neither that root nor a profile (checked on the real resolver, 2026-12-26) |
| unknown | any other home while `<root>/profiles` exists, or home or root cannot be resolved | everything under the root (and under a `profiles/..` parent of the home, and the home) is refused |

"A profile" versus "the root running as the default profile" is read from that mapping, not guessed from a name: at
`4097709b0c` `get_default_hermes_root` returns `HERMES_HOME` itself unless its parent directory is named `profiles`.
That also means the `unknown` state cannot be reached through `HERMES_HOME` alone; it is what a context override that
disagrees with the process environment, a home nested deeper than a profile, or a symlink loop looks like, and it
refuses rather than guesses. Places are compared by spelling and by the identity (device, inode) of an existing
ancestor, so on a case-insensitive filesystem (macOS) `DATA` and `data` are one place; a symlink, `..`, a relative
path (resolved against the working directory the tool resolves it against) and a link inside the profile that leaves
it all land on the real target before the check.

**How a gateway gets into the profile state.** On the VM a companion's gateway is one process per profile, started as
`hermes -p <name> gateway run --replace` with the working directory and `HOME` set to the data directory and `HERMES_HOME`
set to that same directory: the root, not the profile. `hermes_cli.main` re-homes the process for `-p` the moment it is
imported (`_apply_profile_override` sets `HERMES_HOME=<root>/profiles/<name>` and strips the flag, before any tool or
config loads), so the file tools see the `profile` state. `tests/scripts/test_hermes_patch_profile_startup.py` starts
Hermes that way with the real `hermes_cli.main` (import, argument parsing, the `gateway run` dispatch) in a scratch data
root, stops where the gateway would connect to a platform, and asserts: with `-p alsace` the home is
`<root>/profiles/alsace` and the state is `profile`; without `-p`, from the same environment, the home is the root and the
state is `default`, where the boundary does nothing (the control: a start that does not name a profile is not protected). A
profile that cannot be resolved because it does not exist (or was deleted) makes Hermes exit. An unexpected error while
resolving used to print `Warning: profile override failed (...), using default` and run in the `default` state; patch 0009
turns that into a refusal (below).

**Where it is asked, and where it is not.** One function, `get_profile_boundary_error(path, verb=…, listing=…)`, behind
`_profile_boundary_reason`:

| Surface | Choke point |
|---|---|
| `read_file`, `@file:`, `MEDIA:` and vision/transcription of a path, image-generation inputs | `get_read_block_error`, after the existing credential and store rules (so their messages are unchanged) |
| `search_files` (content, files, any glob, any root, each part of a multi-root path) | `get_search_root_block_error` refuses a root that is outside the profile; the result filter asks `get_read_block_error` for every hit; `is_listing_denied` keeps a missing file from suggesting neighbours |
| `write_file`, `patch` (replace and V4A: Update, Add, Delete, Move, both ends), text-to-speech output | `_classify_write_denial`, new verdict `profile`, for the target and, for a delete or move, the directory entry too |
| `patch`'s diff of the file it edits | `get_conversation_store_error`, which `patch` asks for every path it names |
| `@folder:` | `_ensure_reference_path_allowed` asks with `listing=True`, which also refuses a directory that contains the root |
| `MEDIA:` delivery | `validate_media_delivery_path`, before its allowlist (which trusts every profile's `cache/images` and friends) |
| `skill_manage` (create, edit, patch, write_file, remove_file, delete) | it does its own writes and never called the write check: `_profile_boundary_guard` on the skill directory and the target |
| `session_search(profile=…)` | `_resolve_profile_db` refuses another profile's `state.db` |

Hermes' own reads and writes never call these functions: config loading, the memory tool's store, the skill loader,
the session store, cron's store. The in-patch test drives each of them with the question recorded and asserts it was
not asked. A recording check that does hear the model-facing tools is asserted beside it.

**The three read denials for every home** (profile or not): `processes.json` at the top of a home,
`verification_evidence.db` with its `-wal`/`-shm`/`-journal` sidecars (matched by prefix, as `state.db*` is), and
`checkpoints/`; also in the `MEDIA:` credential list. They are in the hard conversation-store class of 0005 (not
read, not listed, not searched).

**Why `config.yaml` and `auth.json` are now write-denied.** Upstream freed them on purpose (#45947: "the user may ask
to edit them"). On a companion nobody asks a trip's model to edit them, and a companion that can rewrite its own
`config.yaml` can change its approval mode and the toolsets it has switched off. Four upstream tests asserted the old behaviour and are
adjusted in this patch: `tests/tools/test_cross_profile_guard.py` (three: a cross-profile write, patch and V4A patch
"succeed, guard retired" — they now assert the refusal, and that `cross_profile=True`, a mirror-guard bypass, does not
lift the boundary) and `tests/agent/test_file_safety_write_credentials.py` (the control files are writable only when
the home is not a profile).

**Tests the patch carries:** `tests/agent/test_profile_boundary.py`, run with `HERMES_WRITE_SAFE_ROOT` unset and set to
the data root: every foreign path of every kind in several spellings by `read_file`, `search_files` (three output
modes, `target="files"` with ten globs and relative roots), `write_file`, `patch` (replace and V4A add, delete, move), delete and
move, `skill_manage` through a link, `@file:`, `@folder:`, `MEDIA:` (strict mode too), vision, `session_search`; own
secrets and their copies; own files, an inbound attachment, own-session spillover; the four states; a case-differing spelling;
the new denials in a profile, a default and a plain home; and Hermes' own loads. At `4097709b0c` 81 of its 91 tests fail
(77 fail, 4 error) on a tree with 0001–0006 and all 91 pass patched. `tests/scripts/test_hermes_patch_profile_boundary.py` drives the same
findings through Hermes' own interpreter against a `git archive` of `BASE_REV` for a profile, a default profile and a plain
home, on the stock tree (they reproduce) and the patched one (none does), and asserts the Mac checkout was only read. `tests/scripts/test_hermes_patch_profile_startup.py` starts Hermes the way the VM starts a gateway (see "How a gateway gets into the profile state" and "The working directory") and asserts the state, the working directory and the relative calls, and the routed expansion on the stock tree (literal) and the patched one.

**The working directory.** A relative path (`references/notes.md`) is resolved by `read_file`, `search_files`,
`write_file` and `patch` against the working directory of the task's terminal environment. The key is `terminal.cwd` of the
profile's `config.yaml`: the gateway copies it into `TERMINAL_CWD` when it loads (`gateway/run.py`,
`_bridge_terminal_config_to_env`), `terminal_tool._get_env_config` reads it, and `tools/file_tools._get_file_ops` hands it to
the file operations and `_resolve_path_for_task`. The gateway registers no per-task override of it (only ACP, the TUI and
the batch runner do). Unset, or `.` / `auto`, it is the directory the gateway was started in: on the VM the data directory,
which is the ROOT of every profile, so a relative path names the root's file and this patch refuses it. Measured on the
VM on 2026-12-26 from stored tool calls: the interviewer's file tools used relative paths 69 times, one trip companion
twice, the others none.

Each template therefore sets `terminal.cwd: ${HERMES_HOME}`, Hermes' own reference to the active home, which names no path
of any deployment: `profile-templates/familytrip-companion` (every companion), `profile-templates/trip-intake-interviewer`
and `.agents/skills/trip-intake-interviewer/config.yaml.template` (the file the live interviewer profile is reconciled
from by hand). `kinerary-extract` is given none on purpose: it is a one-shot call with no tools (its README and
`itinerary-extract.ts`), and its installer turns every overlay scalar into a `config set` shell line, where `${HERMES_HOME}`
would be expanded by the installing shell. Two spellings of the same thing are expanded in two places:

- a gateway started with `-p <name>` expands `${HERMES_HOME}` when it loads the config, from the process environment, which
  `-p` has just set to that profile's folder;
- a turn a MULTIPLEXED gateway routes to another profile builds that profile's terminal policy from the raw file
  (`tools.terminal_scope.build_profile_terminal_scope`), which expanded nothing: the working directory of such a turn was the
  literal text `${HERMES_HOME}`. This patch expands `${HERMES_HOME}` and `${env:HERMES_HOME}` there to the home the policy is
  built for, in `tools/terminal_scope.py`. The interviewer's overlay turns `multiplex_profiles` on; a turn routed that way
  had a working directory that does not exist.

`tests/scripts/test_hermes_patch_profile_startup.py` proves it on the real startup path with the value read out of each
RENDERED template: a relative read, search (content and file names), write and patch land inside the profile and succeed,
a `../../SOUL.md` is refused, and the same calls without the key are refused (the control).

What the templates do NOT do: a profile that already has a top-level `terminal:` block keeps it (the installer's
`merge_overlay` fills gaps and never replaces a block), and an existing profile is not re-rendered by a release. For those,
`control-plane/deployment/vm-profile-boundary-rollout.py` sets it, one profile at a time (docs/control-plane-vm-deployment.md,
"Turn the boundary's working directory on"). An interviewer installed with `--workspace` (its INSTALL.md) is given that folder as
`terminal.cwd` by the installer's own `config set`, which runs after the overlay is copied and wins; if that folder sits
under the Hermes root but outside the profile, this patch refuses a relative path into it.

**Not covered.** `terminal`, `process_manage` and `execute_code` (disabled on a companion) read anything the OS user can,
as the denylist's own comment says. Hard links and bind mounts to a refused file made outside Hermes. `cronjob`'s
`workdir` and `script` arguments (a job's working directory, run by the scheduler, not a read by the model; the model-facing tool refuses them since patch 0010).
`kanban_*` attachments and `browser_*` / `computer_use` (disabled on a companion: `terminal`, `code_execution`,
`computer_use`, `browser`, `connections`, `delegation` are in its `disabled_toolsets`). `web_extract` accepts only
http(s). A non-local terminal backend's `fetch_remote_media` fallback for `MEDIA:` reads a sandbox, not this host. The
`skill_manage` "not found" message still names the *other profiles* a skill of that name exists in (names only). A
relative path is checked against the working directory the tool resolves it with (see **The working directory**, above).
A profile that was asked for and cannot be applied no longer starts in the `default` state, and every gateway logs its
boundary state at start: patch 0009, below.
A profile whose context override is lost inside a worker thread falls to the process home, which is the
`default` state when that is the root; the patch cannot tell it from the default profile.

**Edits in the Hermes tree:** `agent/file_safety.py` (the boundary section, the three read denials, the write verdict),
`agent/context_references.py`, `gateway/platforms/base.py` (the delivery check; the credential list),
`tools/skill_manager_tool.py`, `tools/session_search_tool.py`, `tools/terminal_scope.py` (`${HERMES_HOME}` for a routed
profile), and the tests above plus `tests/tools/test_terminal_scope_profile_home.py` (stock fails 3 of its 4; patched passes 4).

## 0008-search-arguments-are-values

**What it does.** `search_files` builds a command line for ripgrep, grep or find out of text a model supplies: the
pattern, the file filter and the directory. ripgrep and grep read an argument that begins with `-` as an option
wherever it stands, so what the model typed could be an option of the search program:

- a pattern `--pre=<program>` made ripgrep RUN that program on every file it read (the test uses a scratch program that
  creates a marker file);
- `-f<file>` loaded the search patterns from a file, `--files` turned a content search into a listing, and, on grep, any
  `-x` or `--word` was an option or an error;
- a directory named `-dash` was read as options by ripgrep and by `find`, and its parent by `ls`.

Search arguments are now passed as values, in every backend and every output mode:

| Argument | Before | Now |
|---|---|---|
| pattern (ripgrep, grep, `find -exec grep`, and the zero-match hint) | positional | `--regexp='<pattern>'`, the value attached to its option |
| file filter | `--glob <v>` / `-g <v>` / `--include <v>`: two words | `--glob='<v>'` / `--include='<v>'`: one word |
| path (ripgrep, grep, the `find -exec grep` files) | positional | after `--` |
| a directory for `find`, `ls`, `test` (no `--`) | as typed | `./` in front when it begins with `-` or is `!`, `(`, `)` or `,` |

**Backends covered:** ripgrep through the native, shell-less transport and through the backend shell (`HERMES_NATIVE_FILE_READ=0`
and every non-local backend); the grep fallback; the grep fallback for a root under a dot-directory, which runs
`find -exec grep`; the file-name search with ripgrep (`--files`) and with `find`; the zero-match hint (ripgrep, three
probes); and the not-found hint (`test -d`, `ls -1`) and the existence probe. A search with `target="files"` was already
safe in ripgrep (its glob always starts with `*`, its roots follow `--`) and in `find` (`-name` takes a value, a root
starting with `-` already got `./`); they now use the same attached form, and the tests hold both. There is no
Python fallback in the search tool: the only engines are ripgrep, grep and find.

**Why a separate patch.** 0007 is the profile boundary and edits the path rules; this one edits only
`tools/file_operations_search.py`, is independent of any profile, and is the kind of change upstream may supersede on
its own; keeping it apart lets `scripts/hermes-patches.sh check` report that on its own. Order does not matter to the code,
but it is applied after 0005, which edits the same file.

**Tests the patch carries:** `tests/tools/test_search_arguments_are_values.py`, 56 cases with ripgrep installed (27 pass and 29
are skipped without it): for each backend a canary `--pre` program that creates a marker file when it runs, a pattern file
whose word appears in a scratch file, `--files` and `-f flag` as text to find, file filters `--hidden`, `--no-ignore`, `-r`,
`--include=*` and `--pre=<program>`, a relative directory `-dash`, a missing root whose parent is `-nope`, all three output
modes, and the shape of the command built. At `4097709b0c` with 0001-0007, 25 of the 56 fail (ripgrep installed) and
all pass patched. `tests/scripts/test_hermes_patch_search_arguments.py` runs the same file in Hermes' own interpreter against
a `git archive` of `BASE_REV` for both trees and asserts which cases fail on the stock one.

**Not covered.** The shell transport of the other file operations (`read_file`: `cat`, `head -c`; the "similar names" listing of
a missing file: `ls -1`; the atomic writer: `mkdir -p`, `mv -f`) quotes its path operands but does not put `--` or `./` in
front of them. The file tools resolve a path to an absolute one before most of those run on a local host, which starts with
`/`; whether a name that begins with `-` can reach them unresolved on another backend was not examined. They are not the
search tool and are not changed here. A pattern is
still a regular expression for ripgrep and an extended regular expression for grep: that is the tool's contract, not an
option. GNU grep and GNU find (what a Linux image has) were not exercised on the machine this patch was written on; BSD
grep and BSD find were. The options used (`--regexp=`, `--include=`, `--`) are ones GNU grep documents as well.

**Edits in the Hermes tree:** `tools/file_operations_search.py` (`_as_path_operand`, `_value_option`, and the builders of
`_search_with_rg`, `_zero_match_probe`, `_search_files_rg`, `_grep_cmd`, `_search_with_grep`, `_search_with_grep_pruned`,
`_search_files` (find), `_path_not_found_result`, `_path_exists_probe`) and the test above.

## 0009-requested-profile-must-apply

**What it does.** 0007's boundary does nothing in the `default` state, and `hermes_cli.main._apply_profile_override()`
fell into that state on an unexpected error while applying a profile that was asked for (`Warning: profile override failed
(...), using default`, then the start went on in the root). Two changes:

- **A requested profile that cannot be applied stops the start.** Hermes exits 1 with one stderr line,
  `Error: profile '<name>' could not be applied (<ExceptionType>); not starting in the default home`,
  before anything else loads. It names the exception type and nothing of its message (a message can carry a path, or a
  line of a file that was being read); the in-patch tests and the repo-side test plant text in the message and assert it
  is absent. A profile that does not exist already exited 1 with its own message and still does (exit code
  1 on both, which a supervisor reads as a failed start, not as `GATEWAY_FATAL_CONFIG_EXIT_CODE` 78).
- **Each gateway logs its boundary state once, at start**: `profile boundary: profile`, `default`, `none` or `unknown`, the
  state 0007's `_profile_scope()` computes, as an INFO record of the logger `gateway.run` (the module logger of
  `gateway/run.py`, under the `gateway` prefix of `hermes_logging`'s gateway component), so it lands in the profile's own
  `logs/gateway.log`. Real line: `2026-12-26 13:49:37,895 INFO gateway.run: profile boundary: profile`. It names no path, no
  profile name and no secret. A state that cannot be computed is logged as `unknown`, never skipped. **What each word
  means in practice:** `profile` is a gateway started for a profile; `default` is the root running as the default
  profile **and a plain install** (a `HERMES_HOME` outside the platform default home, or none: Hermes' root resolver makes
  it its own root, measured on the real resolver and the real `start_gateway` on 2026-12-26; this was first written, in the
  table of 0007 above, as `none`, which it is not); `none` is only a home nested inside the platform default home that is
  neither its root nor a profile, with no `profiles/`; `unknown` is the same home with a `profiles/` directory, or a home that
  cannot be resolved. Only `profile` is a gateway inside a boundary.

**Every way a profile is requested at `4097709b0c`, and how each is treated.** Read from `hermes_cli/main.py`, `_parser.py`,
`gateway/run.py`, `hermes_cli/profiles.py` and the callers that spawn `hermes`:

| Request | Applied by | A failure to apply it now |
|---|---|---|
| `-p <name>`, `--profile <name>`, `--profile=<name>` before or after the subcommand, `-p default` | `_apply_profile_override` | exit 1, the line above |
| the sticky `active_profile` file (read only when no flag was given, the process is not a supervised child and not an s6 `gateway run`) | the same function | exit 1, the same line, **except** `hermes profile list`, `hermes profile use default` and an `uninstall` that keeps data: they keep the old warning and run in the default home (that is their purpose when the sticky profile is gone) |
| `HERMES_HOME` already `<root>/profiles/<name>` with no flag | nothing: the function trusts it and returns | not an application, nothing to fail |
| `HERMES_PROFILE`, `HERMES_PROFILE_NAME` | read only for a display name and for secret scoping, never to choose a home | not a request |
| `python -m gateway.run` | takes no profile argument, only `HERMES_HOME` | not a request; it reaches `start_gateway`, which logs the line |
| children Hermes spawns (cron's `-p default`, the kanban dispatcher's `-p <profile>`, `hermes -p <name> gateway restart`) | `hermes_cli.main` again | as the first row |

The recovery exception is the old behaviour kept, not a new hole: the same three commands are the only ones the existing
missing-sticky-profile refusal lets through.

**What the old fallback did in practice (measured, `tests/scripts/test_hermes_patch_profile_requested.py`).** With a flag in
`argv` the fallback returned before it stripped the flag, so argparse then rejected `-p alsace` / `--profile=alsace`
(exit 2, "'alsace' is not a `hermes` command"), after the warning: a stop, by accident, with a message that does not say
why. The sticky form has no flag in `argv` and ran on in the default home. So the silent case on a gateway that follows
the sticky profile (not a supervised slot, which ignores it) is the second one; the first now stops on purpose, in one
line, with the real reason.

**Unchanged, and tested on the stock tree and the patched one side by side:** a valid `-p` (the home is the profile, the
flag is stripped); a start with no profile requested, whatever the resolver does; `hermes profile list`, also with a sticky
profile that cannot be applied; and the two shapes of a cron child (`-p default` in the root, and `HERMES_HOME` pinned to a
profile with no flag). The CLI logs no boundary line: only `start_gateway` does, after `_start_gateway_configure_logging`
and before the runner is built.

**Not covered.** A gateway that attaches to a host gateway, or that finds another instance running, returns before the
line is logged: it is not the process that serves. A multiplexed gateway reports the state of its own process home, not of
the profiles it routes turns to. An unreadable sticky `active_profile` (invalid bytes, permission) is skipped before any
application, as before, so the gateway follows no profile and logs `default`. A `-p` value that cannot be a profile name
(`a:b`, or after the subcommand) is not scanned as a profile; argparse then rejects it (checked on 2026-12-26), so nothing
starts. Nothing watches the log line: reading it is a rollout step, and `grep 'profile boundary:' gateway.log | tail -1` is
not that step: a gateway that failed to start writes nothing, so the previous start's line stays last and passes, and an
unanchored grep also matches any line that merely contains the words. The runbook's check (`docs/control-plane-vm-deployment.md`,
"Check each profile's gateway after a rollout that carries 0009") passes only for a gateway the supervisor says has been up
at least 60 seconds, whose last whole line `<timestamp> INFO[ [<session>]] gateway.run: profile boundary: profile` is not
older than that process; `tests/scripts/test_hermes_patch_profile_requested.py` runs the runbook's own block against
stubbed supervisor and clock and against lines the real gateway wrote. Exit 1 under a
supervisor restarts the slot like any failed start; the patch does not choose 78.

**Tests the patch carries:** `tests/hermes_cli/test_requested_profile_must_apply.py` (the refusal for each flag form and for
`-p default`, the exact one stderr line with the exception type and no word of a multi-line message that carries a path, the
sticky form, the recovery commands, a valid profile, no request, a missing profile) and `tests/gateway/test_profile_boundary_log.py`
(the four states, no path or name in the line, a plain install and an unset `HERMES_HOME` logging `default` through the real
root resolver, the logger under the gateway component, an uncomputable state, and `start_gateway` logging it once between the
logging setup and the runner). 22 cases in all. At `4097709b0c` with 0001-0008, 16 of the 22 fail and all pass patched; the
six that pass on both are the unchanged cases. `tests/scripts/test_hermes_patch_profile_requested.py` starts the real
`hermes_cli.main` the VM's way, against a `git archive` of `BASE_REV` for the stock tree (0001-0008) and the patched one, with a
forced failure inside the profile override, and asserts the exit, the stderr line, that the gateway is never reached and nothing
is created, the line in `gateway.log` once with `profile` for `-p` and `default` without, and the unchanged cases.

**Edits in the Hermes tree:** `hermes_cli/main.py` (`_apply_profile_override`'s last `except`, `_is_recovery_command_quietly`),
`gateway/run.py` (`_log_profile_boundary_state`, called from `start_gateway`), and the two tests above.

## 0010-profile-loaded-not-written

**What it does.** After 0007 a profile's `write_file`, `patch`, text-to-speech output and `skill_manage` still write anywhere
inside their own profile, and several parts of a profile are read **by Hermes** as code, as commands, as configuration or as
instructions. What the model writes there outlives the conversation, reaches every session of the profile (a private
conversation's too) and runs outside the file-tool boundary (the gateway imports it, the scheduler runs it, the process loads
it). In the `profile` state those writes are refused: `write_file`, `patch` (replace and V4A add, update, delete, move, at both
ends), text-to-speech `output_path` and the file actions of `skill_manage` (an agent-instruction file such as
`references/AGENTS.md` inside a skill, and a path that resolves to one of the places below; `skills/` itself stays its own,
behind its approval gate). A link OUT of a skill is already refused upstream at `4097709b0c`: a linked file inside a skill fails
`skill_manage`'s own "escapes" check, and a skill folder that is itself a link is not found (`_iter_skill_dirs` uses `rglob`,
which does not follow a linked folder); the driver pins both. The refusal is a new write verdict, `profile_loaded` (`agent/file_safety.py` `_profile_loaded_reason`,
`get_profile_loaded_error`), asked from `_classify_write_denial` for the target and, for a delete or move, the directory entry
too; reading is unchanged. In `skills/`, only `write_file` and `patch` are refused. The scheduled-job tool's model-facing handler
refuses `script`, the script form of `monitor` (and the legacy `monitor_script`), `no_agent` and `workdir` on create and update
(`tools/cronjob_tools.py` `_profile_cron_refusal`): a scheduled message (a prompt, a schedule, a delivery target, skills, a URL
`monitor`) works as before, and an empty value (clear) is accepted. `cronjob()` itself, which `hermes cron` calls for the operator,
is not changed.

**What is refused, with where Hermes reads it** (all at `4097709b0c`; "top" = directly under the profile's home, any depth below it
for a folder):

| Name | Hermes reads it as | Code |
|---|---|---|
| `hooks/` | code: `hooks/<name>/handler.py` is executed when the gateway starts | `gateway/hooks.py:25,36,59-65` |
| `plugins/` | code: every plugin found is imported (`HERMES_ENABLE_PROJECT_PLUGINS` adds `<cwd>/.hermes/plugins`) | `hermes_cli/plugins_discovery.py:209-215` |
| `.hermes/`, `.cursor/` | project-local plugins and configuration; `.cursor/rules/*.mdc` is injected into the system prompt | `plugins_discovery.py:213`, `agent/prompt_builder.py:1744` |
| `scripts/` | commands: what a cron `script`/`monitor` runs (relative paths resolve here) | `tools/cronjob_tools.py:1032-1034`, `cron/scheduler_script.py:136,313-318` |
| `cron/` | the scheduler's `jobs.json` (each job's prompt, script, working directory) and its output | `cron/jobs.py:85-110` |
| `home/` | commands: the HOME of subprocesses in a container (`.bashrc`, `.gitconfig`, `.ssh/config`, `.npmrc`) | `hermes_constants.py:695-718` |
| `lib/` | native code: `lib/libfts5_cjk.so` is loaded into the process with `load_extension`, with `sessions.cjk_fts` on by default. Upstream already refuses to overwrite an EXISTING binary with text; the finding is creating one where there is none | `hermes_state_fts.py:101-125` |
| `lsp/` | language servers installed here and started | `agent/lsp/install.py:89`, `servers.py:320,367` |
| `bin/`, `node/`, `node_modules/` | executables on the PATH | `tools/environments/local.py:656`, `hermes_cli/gateway.py:3112` |
| `mcp-installs/` | MCP servers cloned here and bootstrapped | `hermes_cli/mcp_catalog.py:401,416` |
| `plugin-data/` | the data directories of plugins and of their MCP servers | `hermes_cli/plugins.py:1574` |
| `pending/` | the write-approval store: a forged staged record is approved on its summary (already read-denied by 0005) | `tools/write_approval.py:65,74` |
| `runtime/` | records of running sidecars (`photon-sidecar.json`) | `plugins/platforms/photon/adapter.py:105` |
| `photon/` | the iMessage adapter's sidecar, mirrored here and run by the gateway | `plugins/platforms/photon/sidecar_paths.py:73` |
| `pending_messages/` | messages the gateway saved at shutdown; at start each file is replayed into the session database with the session and the role it names. Hermes' own flush still writes it | `gateway/shutdown_flush.py:34-43,209-300` |
| `skill-bundles/` | skill bundles (each names skills loaded together as instructions); refused like `skills/`. Only the operator's `hermes bundles` writes it | `agent/skill_bundles.py:27-30`, `hermes_cli/bundles.py` |
| `platforms/pairing/` | the people approved to talk to the bot, at the newer location (`platforms/` itself stays writable: adapter session data). Upstream protects only the older `pairing/` | `gateway/pairing.py:59,299-301,339` |
| `processes.json` (and names starting with it) | the background processes the gateway restarts at start, with their commands and working directories (already read-denied by 0007; now not written either) | `gateway/run_startup.py:1096-1124`, `tools/process_registry.py:42-51` |
| `.container-mode` | container-mode settings read at every start | `hermes_cli/config.py:404-418`, `_startup_fast.py:149` |
| `.op.env` | the 1Password bootstrap file; its token is loaded into the environment at start | `hermes_cli/env_loader.py:200-204,511-514` |
| `mcp.json` | an MCP declaration. **Not read from a profile's top at `4097709b0c`**: only inside a plugin's folder (`hermes_cli/agent_plugins.py:383`); refused because the brief names it and a profile bundle carries one (`hermes_cli/profile_cmd.py:62`) | |
| `gateway_state.json` | the gateway's runtime state and the profiles it serves | `gateway/status.py:34`, `run_profile_reconcile.py:5` |
| `gateway.json` | the legacy gateway configuration layer | `gateway/config_loader.py:23-24` |
| `profile.yaml` | the profile's metadata (display name, Bot Mode) | `tools/bot_mode_probe.py:118,149` |
| `webhook_subscriptions.json` | webhook routes with their prompts and per-route toolsets (also read-denied upstream) | `gateway/platforms/webhook.py:63,357` |
| `shell-hooks-allowlist.json` | the record of shell hooks a person approved | `agent/shell_hooks.py:39,492` |
| `relay-plugins.toml` | the relay plugin configuration | `agent/relay_runtime.py:1327` |
| `channel_aliases.json`, `channel_directory.json` | the table that resolves a chat name to the chat a message is sent to | `gateway/channel_directory.py:27,41` |
| `honcho.json`, `mem0.json` | a memory provider's endpoints (read only when config.yaml names the provider) | `plugins/memory/honcho`, `mem0` |
| `.skills_prompt_snapshot.json` | the skills index put into the system prompt | `agent/prompt_builder.py` (`clear_skills_system_prompt_cache`) |
| `.update_*`, `.restart_*` | notices the gateway sends to a chat at start | `gateway/run_notifications.py:525`, `run_startup.py:1468` |
| `SOUL.md`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `.cursorrules`, `.hermes.md`, `HERMES.md` | instructions: `SOUL.md` and the context file found at the working directory (the profile's home, `terminal.cwd`) become the system prompt of every session; the same names in a folder the agent works in are appended to its tool results. **At any depth**, case-insensitive | `agent/prompt_builder.py:1626-1651,1830-1855`, `agent/subdirectory_hints.py:20` |
| `skills/` | instructions (a `SKILL.md`), and `!`cmd`` in one runs when `skills.inline_shell` is on (off by default). **`write_file` and `patch` only**; see below | `agent/skill_preprocessing.py:18,110` |

Case is folded (`Hooks/`, `soul.MD`), a link inside the profile that leads to one of them is followed (the check runs on the
resolved path, like 0007), and a folder or file that does not exist yet is refused the same.

**Checked and not refused** (read, and what it is): `references/` and `memories/` (as the brief says; `memories/` is the memory
tool's store, and what the guard plugin does with the memory tool is its own rule), `write-sandbox/` (the companion's
`HERMES_WRITE_SAFE_ROOT`, set by the installer), `cache/` (`cache/plugin_toolset_keys.json` is a start-up hint holding names of
plugin toolsets, `hermes_cli/plugins.py:1867`; the other caches are data), `logs/`, `sessions/`, `state.db*`, `mcp-tokens/`,
`pairing/` (the older location), `vault/`, `browser-profile/` (already refused by upstream's protected sub-paths; the newer
`platforms/pairing/` is not among them and is refused above), `platforms/` other than `pairing/`, `skins/` and `dashboard-themes/`
(display only), `models*.json` and `context_length_cache.yaml` (caches of model facts), `sticker_cache.json` and the other adapters' state files, `tools/blueprints.py` (a skill's blueprint becomes a cron job
when a person installs the skill; not a model call), `enabled_toolsets` on a job (cannot widen past `config.yaml`'s
`disabled_toolsets`, `cron/scheduler.py:447-505`), `model`/`provider`/`base_url`/`interpreter` of a job (the handler does not
forward them to the model, `tools/cronjob_tools.py:1157-1163`), a URL `monitor` (a fetch, not a command). `sitecustomize`, `venv/`
and a `profile.yaml`-style hook have no reader at `4097709b0c` (grep); a `sitecustomize.py` would only matter on `sys.path`,
which the profile's home is not.

**`skills/`: `write_file` and `patch` had no approval gate.** `skill_manage`'s gate is `skills.write_approval` in `config.yaml`
(`tools/write_approval.py:44-52,201-216`; the companion template sets it, `profile-templates/familytrip-companion/templates/config.overlay.yaml.tpl:196`), applied in
`tools/skill_manager_tool.py:640-673` only. `write_file`/`patch` never call it, and neither does anything else in the file tools:
at `4097709b0c` `skills/` is not among upstream's protected sub-paths, so on a profile without `HERMES_WRITE_SAFE_ROOT` or with
the data root as the sandbox, `write_file skills/<name>/SKILL.md` wrote a skill with no gate and no scan (the companion's own
sandbox, `<profile>/write-sandbox`, already stopped it: the template says so). They are refused now and `skill_manage` keeps
writing (the test creates a skill, adds a file, and with the gate on stages into `pending/skills/`). The curator
(`enabled_toolsets=["skills"]`, `agent/curator.py:1116`) and Hermes' background review (`["memory","skills"]`,
`agent/background_review.py:1118`) have no file toolset, so they write only through `skill_manage`.

**`SOUL.md`: nothing legitimate writes it through the file tools.** `grep` of `BASE_REV` for `SOUL.md` finds Python writers
(`hermes_cli/setup_profile.py:88`, `web_routers/profiles.py:1012`, `container_boot.py`, the config migrations) that do not go
through `write_file`/`patch`, and documentation that tells a CLI user to edit it. In this repository `companion-install-host.sh`
renders it, and no template, skill or relay flow asks the model to write it (grep for `write_file` in `profile-templates/` and
`.agents/skills/`: only comments). Upstream's own gate for instruction files (`tools/file_tools_write_guards.py:117-122,178-228`,
approval even under `--yolo`) **exempts the Hermes home**, so inside a profile nothing gated it and `.hermes.md`/`HERMES.md`
are not in its list at all.

**The default home and plain installs: not refused, on purpose.** The rule is for the `profile` state only (`unknown` already
refuses everything under the root, 0007). The CLI user on their own machine legitimately asks the agent to edit `hooks/`,
`plugins/`, `SOUL.md`, `config.yaml` (upstream freed the control files for that reason, #45947, quoted in 0007), and the
default state has no boundary to extend: 0007 does nothing there, and patch 0009's log line (`profile boundary: default`) is how
an operator sees that a gateway is not inside one. A deployment's companions must therefore run as profiles
(`hermes -p <name> gateway run`); one that does not is the `default` state with none of 0007's or this patch's protection. The
test runs a default home, a plain install and `unknown` against the same writes.

**Hermes' own writes are unaffected, and the test shows it.** Only the model-facing tools ask `_classify_write_denial`;
`tests/agent/test_profile_loaded_not_written.py` wires every function of the check to a recorder, shows the recorder hears
`write_file`, then drives, in a profile: the scheduler's `create_job`/`save_jobs` (`cron/jobs.json`), the gateway's
`write_runtime_status` (`gateway_state.json`), the memory store (`memories/`), the write-approval staging (`pending/skills/`,
both directly and through `skill_manage` with the gate on), the hook registry loading `hooks/<name>/handler.py`, plugin scanning
and an installer-style copy into `plugins/`, and asserts the recorder heard nothing. Plugin installation itself
(`hermes_cli/plugins_cmd_install.py`, `plugins_transaction.py`) and the curator write with plain file operations; the installer was
not run end to end (it clones from a remote).

**Not covered (a rule is not a boundary).** The companion has no shell (`terminal`, `execute_code`), and a profile that enables one
reaches everything. `memories/` and `references/` stay writable: the memory store is injected into the prompt, so it is the same
class as the instruction files, and the brief keeps it. A hard link made outside Hermes, a mount, and a name this list does not
carry (a future Hermes) are not stopped: the list is of what `4097709b0c` reads, found by reading it, and an upgrade needs the
sweep again (`grep -rn 'get_hermes_home() */' agent tools gateway cron hermes_cli plugins`). The log line check of patch 0009
is how an operator knows a gateway is in the `profile` state at all. A model can still ask for a job that sends a message: it
cannot make one run code.

**Tests the patch carries:** `tests/agent/test_profile_loaded_not_written.py` (92 cases, run with `HERMES_WRITE_SAFE_ROOT` unset,
set to the data root, and set to the profile's own `write-sandbox` as the newer companions' `.env` spells it; with that spelling
the only place the file tools write is the sandbox, and this patch's refusal is still the one a loaded place gets): every place above refused by `write_file` (existing and new), `patch` (replace, V4A add, update,
delete, move, both ends), delete and move of the entries, text-to-speech output, `skill_manage` through a link; the spellings
(`..`, a link, case, relative); what stays allowed; the scheduled-job handler (a message works; `script`, `monitor`, `no_agent` and
`workdir` are refused on create and update, `cronjob()` is not); the default, plain and `unknown` states; and Hermes' own writers.
It also adjusts four assertions of earlier patches' tests that expected the profile's own `SOUL.md`, `cron/` and `skills/` to be
writable by the file tools (`tests/agent/test_profile_boundary.py`, two; `tests/agent/test_file_safety_write_credentials.py`,
one: a top-level `webhook_subscriptions.json`). At `4097709b0c` with 0001-0009, 64 of its 92 fail, 6 error and 22 pass (the
allowed places); all pass patched. `tests/scripts/test_hermes_patch_profile_loaded.py` drives the real tools through Hermes'
own interpreter against a `git archive` of `BASE_REV`, stock (0001-0009) and patched, in a profile with `HERMES_WRITE_SAFE_ROOT`
unset, set to the data root and set to the profile's own `write-sandbox`, the default home and a plain install. On the stock tree every place in the table is written by
`write_file` (two are read-denied upstream, so they cannot be read first and overwritten), `patch` V4A adds a hook and moves a
file into `plugins/`, `skill_manage` writes `AGENTS.md` into a skill and a `script` job is created; patched, each is refused and
unchanged, the profile's own places, a scheduled message and a URL monitor still work, and the default home and plain install
behave as stock. Hermes' own writers are checked by what they wrote (the gateway's state merges into `gateway_state.json`, so its
`pid` and `gateway_state` are read, not the file's existence). It also shows the Mac's Hermes checkout was only read.

**Edits in the Hermes tree:** `agent/file_safety.py` (the lists, `_profile_loaded_reason`, `get_profile_loaded_error`,
`get_profile_run_error`, the `profile_loaded` verdict and its message), `tools/skill_manager_tool.py` (`_profile_boundary_guard`),
`tools/cronjob_tools.py` (`_profile_cron_refusal`, called from `_cronjob_handler`), and the tests above.

