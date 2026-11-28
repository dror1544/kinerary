# session-reset-policy: Hermes plugin (vendored)

Hermes stopped rotating a conversation on a timer (revision 4097709b0c reads nothing under
`session_reset`). This plugin, the community catalog's `hermes-session-reset-policy`, restores it:
on the first inbound message past the idle window or the daily hour it calls the session store's
own `reset_session()`, the path `/new` uses. Nothing is posted to the chat. Spec:
`docs/specs/sprint-8/493-companion-session-reset.md`.

## This repo is the source of truth

The code that runs in every companion gateway is the code in this directory, at the commit `PIN`
names (MIT licence, `LICENSE`). The installer (`enable_hermes_plugins` in
`scripts/companion-install-host.sh`) copies `__init__.py`, `plugin.yaml` and `LICENSE` into the
profile's own `plugins/hermes-session-reset-policy/`, after checking them against `PIN`'s digest, and
enables the plugin by name. It makes no network fetch. `PIN`, this file and the tests are not copied.

## What differs from upstream

One change (LOCAL PATCH 1, commented at the place): `_read_session_reset_policy` reads the ambient
config when the ambient Hermes home already is the profile. Without it the plugin does nothing in
this deployment's topology (one gateway per companion, the relay stamping `source.profile`): it is
enabled, Hermes stops warning, and no conversation ever resets.
`tests/scripts/test_session_reset_plugin.py` shows both shapes against Hermes' real session store.

## Changing it

Any edit changes the digest. Repeat the source review the spec requires (no network, no writes
outside the session store, no tool registration, no message text in a log; the static checks in the
test hold the first three and the last), then:

```bash
python3 - <<'PY'
import hashlib, pathlib
d = pathlib.Path(".agents/hermes-plugins/session-reset-policy")
h = hashlib.sha256()
for n in ("__init__.py", "plugin.yaml", "LICENSE"):
    h.update(n.encode() + b"\0"); h.update((d / n).read_bytes() + b"\0")
print(h.hexdigest())
PY
```

and put the result in `PIN`'s `files_sha256`. To move to a newer upstream commit, fetch that exact
sha, redo the review, re-apply LOCAL PATCH 1 unless upstream has fixed it, and update `sha` and `version`.
