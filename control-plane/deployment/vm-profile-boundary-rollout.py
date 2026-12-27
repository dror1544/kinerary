#!/usr/bin/env python3
"""Turn the Hermes profile boundary's working directory on for the profiles that already exist, one at a time.

An image that carries patches 0007 to 0010 keeps each profile's file tools inside that profile. A relative path then
works only when the profile's `terminal.cwd` is `${HERMES_HOME}`. The templates give it to new profiles; this gives it
to existing ones, restarts each gateway, and proves from its log that it runs in the `profile` state.

  sudo control-plane/deployment/vm-profile-boundary-rollout.py                        # what it would do; changes nothing
  sudo control-plane/deployment/vm-profile-boundary-rollout.py --execute --profile P  # one profile (repeat --profile)
  sudo control-plane/deployment/vm-profile-boundary-rollout.py --execute              # every running gateway

It refuses unless the RUNNING container's patch manifest names 0007, 0008, 0009 and 0010. Then, for each profile, with
the interview's profile last:

  1. refuse if a turn is in flight;
  2. copy config.yaml aside (same owner and mode, in a directory only root can read);
  3. `config set terminal.cwd '${HERMES_HOME}'`, read it back, and refuse to restart if any other key changed;
  4. check for a turn in flight again, then restart that one gateway (s6-svc -r);
  5. run the runbook's boundary check: up for 60 s, and this start's own log line says `profile`.

The first failure stops the run. Running it again is safe: a profile that is already set is only checked, and is
restarted only if its gateway started before its config.yaml was last written. The undo of each profile is printed and
kept beside the copy. Going back to an older image: undo every profile FIRST (docs/control-plane-vm-deployment.md).

Exit: 0 done (or a dry run with nothing in the way), 1 refused or failed, 2 usage.
"""
from __future__ import annotations

import argparse
import datetime as dt
import importlib.util
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import List, NamedTuple, Optional, Sequence

_SPEC = importlib.util.spec_from_file_location("vm_release", Path(__file__).resolve().parent / "vm-release.py")
assert _SPEC and _SPEC.loader
vr = importlib.util.module_from_spec(_SPEC)
sys.modules.setdefault("vm_release", vr)
_SPEC.loader.exec_module(vr)
Refused = vr.Refused

KEY = "terminal.cwd"
WANTED = "${HERMES_HOME}"
NEEDED_PATCHES = ("0007-", "0008-", "0009-", "0010-")
MANIFEST = "/opt/hermes/.kinerary-patches"
PYTHON_IN_IMAGE = "/opt/hermes/.venv/bin/python"
PROFILES_IN_CONTAINER = "/opt/data/profiles"
#: Copies of config.yaml hold credentials: outside every profile and outside the Hermes data, readable by root only.
ASIDE_DIR = vr.STATE_DIR / "profile-cwd"
MIN_UP_SECONDS = 60
UP_DEADLINE_SECONDS = 300
POLL_SECONDS = float(os.environ.get("KINERARY_BOUNDARY_POLL_SECONDS", "5"))

# Runs inside the container, as its `hermes` user. stdin: the config.yaml as it was before, or nothing. Prints one JSON
# line: what terminal.cwd is in the file (raw, never expanded), what it was, and the NAMES of the other keys that
# differ. No other value leaves it.
CONFIG_PY = '''
import json, sys, yaml
def load(text):
    data = yaml.safe_load(text)
    if data is None: return {}
    if not isinstance(data, dict): raise SystemExit("config.yaml is not a mapping")
    return data
def cwd(data):
    block = data.get("terminal")
    if isinstance(block, dict) and "cwd" in block: return {"set": True, "value": block["cwd"]}
    return {"set": False, "value": None}
def rest(data):
    data = dict(data)
    block = data.get("terminal")
    if isinstance(block, dict): block = {k: v for k, v in block.items() if k != "cwd"}
    if block: data["terminal"] = block
    else: data.pop("terminal", None)
    return data
def differ(a, b, path=""):
    if isinstance(a, dict) and isinstance(b, dict):
        out = []
        for key in sorted(set(a) | set(b), key=str):
            name = path + "." + str(key) if path else str(key)
            if key not in a or key not in b: out.append(name)
            else: out += differ(a[key], b[key], name)
        return out
    same = json.dumps(a, sort_keys=True, default=repr) == json.dumps(b, sort_keys=True, default=repr)
    return [] if same else [path]
now = load(open(sys.argv[1], encoding="utf-8").read())
old = sys.stdin.read()
out = {"now": cwd(now), "before": None, "changed": []}
if old:
    old = load(old)
    out["before"], out["changed"] = cwd(old), differ(rest(old), rest(now))
print(json.dumps(out))
'''

# Turns in flight: the count of unexpired leases in the profile's session store, the test companion-refresh-prompts.sh
# uses. A profile that has never had a conversation has no store, and so no turn.
LEASES_PY = '''
import os, sqlite3, sys, time
path = sys.argv[1]
if not os.path.exists(path):
    print(0); raise SystemExit(0)
db = sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=30)
print(db.execute("SELECT COUNT(*) FROM session_turn_leases WHERE CAST(expires_at AS REAL) > ?", (time.time(),)).fetchone()[0])
'''

# The runbook's check, word for word (tests/scripts/test_vm_profile_boundary_rollout.py compares the two).
CHECK_SH = r'''name=$1; home=$2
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
'''


class Config(NamedTuple):
    cwd_set: bool
    cwd: object
    before_set: Optional[bool]      # None: nothing to compare with
    before: object
    changed: List[str]              # names of keys other than terminal.cwd that differ


def missing_patches(manifest: str) -> List[str]:
    """Which of the four patches a manifest (`<sha256>  <file>` per line) does not name."""
    names = [parts[1] for parts in (line.split() for line in manifest.splitlines()) if len(parts) == 2]
    return [p.rstrip("-") for p in NEEDED_PATCHES if not any(n.startswith(p) and n.endswith(".patch") for n in names)]


def in_order(profiles: Sequence[str]) -> List[str]:
    """Once each, in the order given, the interview's profile last."""
    unique = list(dict.fromkeys(profiles))
    return [p for p in unique if p != vr.INTERVIEW_PROFILE] + [p for p in unique if p == vr.INTERVIEW_PROFILE]


def up_seconds(svstat: str) -> Optional[int]:
    words = svstat.split(") ", 1)
    if not svstat.startswith("up (") or len(words) != 2:
        return None
    seconds = words[1].split()
    return int(seconds[0]) if len(seconds) > 1 and seconds[0].isdigit() and seconds[1].startswith("seconds") else None


class Rollout:
    def __init__(self, report: "vr.Report", execute: bool):
        self.r, self.execute = report, execute
        self.cp = vr.ControlPlane(report, dry_run=not execute)
        self.sh = self.cp.sh

    # -------------------------------------------------------------- reading --
    def image(self) -> None:
        got = self.sh.read(["docker", "exec", vr.HERMES_CONTAINER, "cat", MANIFEST], timeout=30)
        if got.returncode != 0:
            raise Refused(f"the running {vr.HERMES_CONTAINER} container carries no patch manifest: it was not built by "
                          "build-hermes-image.sh. Upgrade the image first")
        missing = missing_patches(got.stdout.decode(errors="replace"))
        if missing:
            raise Refused(f"the running image lacks patch {', '.join(missing)}: terminal.cwd is never set on an image "
                          "without all of 0007 to 0010")
        self.r.ok("the running image carries patches 0007, 0008, 0009 and 0010")

    def choose(self, wanted: Sequence[str]) -> List[str]:
        # running_gateways() reads the retired trips leniently (an unreachable database is "none retired"); here that
        # would rewrite a retired profile, so the database has to answer first.
        self.cp.psql("SELECT 1")
        found = self.cp.running_gateways()
        if found.error:
            raise Refused(found.error)
        why = dict(found.skipped)
        for profile in found.not_running:
            why.setdefault(profile, "expected, and it has no running gateway")
        bad = [f"{p} ({why.get(p, 'no such gateway')})" for p in dict.fromkeys(wanted) if p not in found.running]
        if bad:
            raise Refused(f"not a running gateway this can work on: {', '.join(bad)}")
        for profile, reason in sorted(why.items()):
            self.r.note(f"{profile}: skipped, {reason}")
        chosen = in_order(wanted or found.running)
        if not chosen:
            raise Refused("no running gateway to work on")
        self.r.line(f"  order: {', '.join(chosen)}")
        for profile in chosen:
            if profile not in found.expected:
                self.r.note(f"{profile}: running, and neither the interview's profile nor a live trip's companion")
        for profile in found.running:
            if profile not in chosen:
                self.r.note(f"{profile}: skipped, not named with --profile")
        return chosen

    def config_path(self, profile: str) -> Path:
        return vr.HERMES_DATA / "profiles" / profile / "config.yaml"

    def in_container(self, profile: str, script: str, name: str, stdin: bytes = b"") -> str:
        got = self.sh.read(["docker", "exec", "-i", "-u", "hermes", vr.HERMES_CONTAINER, PYTHON_IN_IMAGE, "-I", "-c", script,
                            f"{PROFILES_IN_CONTAINER}/{profile}/{name}"], input=stdin, timeout=90)
        if got.returncode != 0:
            # Its error text can quote the file it failed on, so an exception's bare name is all that is repeated.
            kinds = re.findall(r"^((?:\w+\.)*\w+(?:Error|Exception))(?=:|$)", got.stderr.decode(errors="replace"), re.M)
            raise Refused(f"{profile}: could not read {name} in the container ({kinds[-1] if kinds else 'exit ' + str(got.returncode)})")
        return got.stdout.decode(errors="replace")

    def config(self, profile: str, before: Optional[Path] = None) -> Config:
        text = before.read_bytes() if before else b""
        if before and not text.strip():
            raise Refused(f"{profile}: the copy {before} is empty, so nothing can be compared with it")
        got = json.loads(self.in_container(profile, CONFIG_PY, "config.yaml", text))
        was = got["before"] or {"set": None, "value": None}
        return Config(got["now"]["set"], got["now"]["value"], was["set"], was["value"], got["changed"])

    def turns(self, profile: str) -> int:
        return int(self.in_container(profile, LEASES_PY, "state.db").strip())

    def refuse_a_turn(self, profile: str, when: str) -> None:
        busy = self.turns(profile)
        if busy:
            what = "an interview turn is" if profile == vr.INTERVIEW_PROFILE else "a turn is"
            raise Refused(f"{profile}: {what} running ({busy}) {when}. Run this again when it has finished")

    def refuse_a_value_with_no_undo(self, profile: str, now: Config) -> None:
        """`config set` can put back a text. A list, a mapping, a number or a truth value it cannot, not faithfully."""
        if now.cwd_set and now.cwd is not None and not isinstance(now.cwd, str):
            raise Refused(f"{profile}: {KEY} is not a text ({type(now.cwd).__name__}), so it could not be put back. Nothing was "
                          "changed here: look at the file first")

    def note_unloaded_edits(self, profile: str) -> None:
        if self.started_before_its_config(profile):
            self.r.note(f"{profile}: config.yaml was written after its gateway started, so a restart also applies whatever that edit was")

    def up(self, profile: str) -> Optional[int]:
        return up_seconds(self.sh.text(["docker", "exec", vr.HERMES_CONTAINER, "/command/s6-svstat",
                                        f"{vr.S6_SCANDIR}/{vr.GATEWAY_SLOT_PREFIX}{profile}"], timeout=30).strip())

    def started_before_its_config(self, profile: str) -> bool:
        """Is the running gateway older than its config.yaml? A tie, or a gateway that is not up, counts as older."""
        up = self.up(profile)
        return up is None or time.time() - up <= self.config_path(profile).stat().st_mtime + 1

    # ------------------------------------------------------------- changing --
    def undo_text(self, profile: str, was_set: bool, was: object) -> str:
        # Absent before means REMOVE the key: an empty value is not the same as none. `cwd:` with nothing after it was none.
        change = ["set", KEY, str(was)] if was_set and was is not None else ["unset", KEY]
        docker = ["docker", "exec", vr.HERMES_CONTAINER]
        return (shlex.join([*docker, "hermes", "-p", profile, "config", *change]) + "\n"
                + shlex.join([*docker, "/command/s6-svc", "-r", f"{vr.S6_SCANDIR}/{vr.GATEWAY_SLOT_PREFIX}{profile}"]))

    def pending(self, profile: str) -> Path:
        """The copy of a config.yaml this tool may have written and has not yet compared."""
        return ASIDE_DIR / f"{profile}.pending.yaml"

    def undo_file(self, profile: str) -> Path:
        return ASIDE_DIR / f"{profile}.undo.txt"

    def archive(self, profile: str) -> Path:
        kept = ASIDE_DIR / f"{profile}.{dt.datetime.now(dt.timezone.utc):%Y%m%dT%H%M%S%f}.yaml"
        os.replace(self.pending(profile), kept)
        return kept

    def copy_aside(self, profile: str) -> Path:
        ASIDE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(ASIDE_DIR, 0o700)
        source, copy = self.config_path(profile), self.pending(profile)
        if copy.exists():
            self.archive(profile)
        temporary = copy.with_suffix(".tmp")
        shutil.copy2(source, temporary)
        st = source.stat()
        os.chown(temporary, st.st_uid, st.st_gid)
        os.replace(temporary, copy)
        return copy

    def compare(self, profile: str) -> None:
        """What was written is terminal.cwd and nothing else, or no restart."""
        copy = self.pending(profile)
        got = self.config(profile, before=copy)
        back = f"To put the old file back: cp -p {shlex.quote(str(copy))} {shlex.quote(str(self.config_path(profile)))}"
        if got.changed:
            raise Refused(f"{profile}: more than {KEY} changed in config.yaml ({', '.join(got.changed)}). Its gateway was NOT "
                          f"restarted. {back}")
        if got.cwd != WANTED:
            raise Refused(f"{profile}: {KEY} does not read back as the literal {WANTED}. Its gateway was NOT restarted. {back}")
        old, new = copy.stat(), self.config_path(profile).stat()
        if (old.st_uid, old.st_gid, old.st_mode) != (new.st_uid, new.st_gid, new.st_mode):
            raise Refused(f"{profile}: the owner or mode of config.yaml changed. Its gateway was NOT restarted. {back}")
        # The undo is known only now, and only from the copy. If the file was already set then, an earlier undo stands.
        if not (got.before_set and got.before == WANTED):
            self.undo_file(profile).write_text(self.undo_text(profile, bool(got.before_set), got.before) + "\n")
            os.chmod(self.undo_file(profile), 0o600)
        self.r.ok(f"{profile}: only {KEY} changed; the copy is {self.archive(profile)}")

    def write(self, profile: str) -> None:
        self.refuse_a_turn(profile, "before the change")
        self.copy_aside(profile)
        done = self.sh.act(["docker", "exec", vr.HERMES_CONTAINER, "hermes", "-p", profile, "config", "set", KEY, WANTED],
                           describe=f"{profile}: config set {KEY} '{WANTED}'", timeout=120, check=False)
        if done.returncode != 0:
            raise Refused(f"{profile}: `config set` exited {done.returncode}. Its gateway was NOT restarted; the copy is {self.pending(profile)}")
        self.compare(profile)

    def restart(self, profile: str) -> None:
        self.refuse_a_turn(profile, "just before the restart (its config is written, its gateway is not restarted)")
        asked = time.time()
        if not self.cp.restart_gateway(profile):
            raise Refused(f"{profile}: the supervisor did not take the restart")
        self.wait_up(profile, since=asked)

    def wait_up(self, profile: str, since: Optional[float] = None) -> None:
        deadline = time.monotonic() + UP_DEADLINE_SECONDS
        while True:
            up = self.up(profile)
            if up is not None and up >= MIN_UP_SECONDS and (since is None or time.time() - up >= since - 1):
                return
            if time.monotonic() >= deadline:
                raise Refused(f"{profile}: its gateway was not up for {MIN_UP_SECONDS} s within {UP_DEADLINE_SECONDS} s"
                              + (" of the restart" if since else ""))
            time.sleep(POLL_SECONDS)

    def check(self, profile: str) -> None:
        got = self.sh.read(["docker", "exec", "-i", vr.HERMES_CONTAINER, "sh", "-s", profile, f"{PROFILES_IN_CONTAINER}/{profile}"],
                           input=CHECK_SH.encode(), timeout=60)
        said = got.stdout.decode(errors="replace").strip()
        if got.returncode != 0 or not said.startswith("OK: "):
            raise Refused(f"{profile}: the boundary check failed: {said or 'it said nothing'}")
        self.r.ok(f"{profile}: {said[4:]}")

    def one(self, profile: str) -> None:
        now = self.config(profile)
        if now.cwd == WANTED:
            if self.pending(profile).exists():      # an earlier run stopped between the write and the comparison
                self.compare(profile)
            self.r.ok(f"{profile}: {KEY} is already set")
        else:
            self.refuse_a_value_with_no_undo(profile, now)
            self.note_unloaded_edits(profile)
            self.write(profile)
        if self.started_before_its_config(profile):
            self.restart(profile)
        else:
            self.wait_up(profile)
        self.check(profile)
        self.r.note(f"{profile}: relative read not checked (this tool sends no message and reads nothing as the companion)")

    # ------------------------------------------------------------- the runs --
    def plan(self, profiles: Sequence[str]) -> None:
        for number, profile in enumerate(profiles, 1):
            now, busy = self.config(profile), self.turns(profile)
            if now.cwd == WANTED:
                compare = "compare it with the copy an earlier run left, " if self.pending(profile).exists() else ""
                does = ("already set; would " + compare
                        + ("restart (the gateway is older than its config) and check" if self.started_before_its_config(profile) else "only check"))
            else:
                does = f"would set {KEY} (now {'set to ' + repr(now.cwd) if now.cwd_set else 'absent'}), restart and check"
            self.r.line(f"  {number}. {profile}: {does}" + (f"; {busy} turn(s) running now, it would refuse" if busy else ""))
            self.note_unloaded_edits(profile)
            try:
                self.refuse_a_value_with_no_undo(profile, now)
            except Refused as refusal:
                self.r.note(f"it would refuse: {refusal}")

    def undo(self, profiles: Sequence[str]) -> None:
        self.r.head("Undo, one profile at a time, when no turn is running")
        for profile in profiles:
            path = self.undo_file(profile)
            self.r.line(f"# {profile}")
            self.r.line(path.read_text().rstrip() if path.exists() else f"# this tool did not set {KEY} here, so it has no undo")

    def run(self, wanted: Sequence[str]) -> int:
        self.r.head("The image")
        blocked: Optional[str] = None
        try:
            self.image()
        except Refused as refusal:
            if self.execute:
                raise
            blocked = str(refusal)          # a dry run still shows the profiles
            self.r.fail(blocked)
        self.r.head("The profiles")
        profiles = self.choose(wanted)
        if not self.execute:
            self.plan(profiles)
            self.r.line()
            self.r.line("Nothing was changed. --execute does it.")
            return 1 if blocked else 0
        done: List[str] = []
        try:
            for profile in profiles:
                self.r.head(profile)
                self.one(profile)
                done.append(profile)
        finally:
            touched = [p for p in profiles if p in done or self.undo_file(p).exists()]
            if touched:
                self.undo(touched)
            left = [p for p in profiles if p not in done]
            self.r.line()
            self.r.line(f"done: {', '.join(done) or 'none'}" + (f"; NOT done: {', '.join(left)}" if left else ""))
        self.r.line("Now run: sudo kinerary-cp-release verify   (each restarted gateway has its tools back)")
        return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    how = parser.add_mutually_exclusive_group()
    how.add_argument("--execute", action="store_true", help="change things (the default only says what it would do)")
    how.add_argument("--dry-run", action="store_true", help="the default")
    parser.add_argument("--profile", action="append", default=[], metavar="P", help="only this profile; repeat for more")
    args = parser.parse_args(argv)
    if vr.ON_THE_VM and os.geteuid() != 0:
        print("vm-profile-boundary-rollout runs as root (sudo)", file=sys.stderr)
        return 2
    report = vr.Report()
    try:
        rollout = Rollout(report, args.execute)
        if not args.execute:
            return rollout.run(args.profile)
        with vr.lock(), vr.GatewayLock(rollout.cp):     # no upgrade and no reconcile sweep moves a gateway meanwhile
            return rollout.run(args.profile)
    except Refused as refusal:
        report.fail(str(refusal))
        return 1
    except (OSError, subprocess.TimeoutExpired, ValueError) as error:
        report.fail(f"stopped: {type(error).__name__}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
