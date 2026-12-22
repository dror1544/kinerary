"""scripts/companion-install-host.sh: `companion_model_read` and `companion_model_apply` (owner dashboard F2).

docs/specs/sprint-10/x-owner-f2-companion-delivery.md, Behaviour 4 and 5 and acceptance criteria AC-2 to AC-5.

A companion's model lives in its profile's config.yaml. The read tells the control plane what a profile holds; the apply writes
the chain the owner saved, and nothing else. What these tests are about is what must NOT happen: a file changed when the request
is refused (byte for byte), a key other than the three changed, a credential value reaching any output, a write on the worker's
key (no release tree), a backup retention that deletes the re-render's backups, and a gateway touched. They run the real script
in a sandboxed HOME against real YAML files.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "companion-install-host.sh"
RENDER = REPO / "profile-templates" / "familytrip-companion" / "render_profile.py"

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trusted_python  # noqa: E402  (the interpreter the host script agrees to run)

# A value that must never appear in any output: it sits where a credential sits.
CANARY = "CANARY-sk-live-do-not-print-0123456789"
NO_CHAIN = {"chain": [], "delegation": None}
RERENDER_STAMP = "20260101T000000000000Z"

TEMPLATE_LIKE = {
    "model": {"default": "claude-sonnet-5-5", "provider": "anthropic"},
    "fallback_providers": [
        {"provider": "openai-codex", "model": "gpt-6-luna"},
        {"provider": "openrouter", "model": "anthropic/claude-haiku-5.5"},
    ],
    "agent": {"max_turns": 40},
    "display": {"tool_progress": "off"},
    "delegation": {"model": "gpt-6.2-astra", "provider": "openai-codex"},
    "mcp_servers": {"trip-mcp": {"transport": "sse", "url": "http://x.invalid/sse"}},
    "context_file_max_chars": 120000,
}


# Built at run time: a literal in this shape is (rightly) refused by the host's push protection.
KEYLIKE = "sk-" + "or-v1-" + "0123456789abcdef" * 4


def entry(provider: str, model: str) -> dict:
    return {"provider": provider, "model": model}


WANTED = {
    "chain": [entry("anthropic", "claude-sonnet-5-5"), entry("openrouter", "anthropic/claude-haiku-5.5")],
    "delegation": None,
}


class Host(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.trust_env = trusted_python.install(self.home)
        self.bin = self.home / "bin"
        self.bin.mkdir()
        self.calls = self.home / "platform.calls"
        for tool in ("hermes", "launchctl", "systemctl"):
            self._exe(self.bin / tool, f'#!/bin/sh\necho "{tool} $*" >> "{self.calls}"\nexit 0\n')
        self.hermes = self.home / ".hermes"
        self.profiles = self.hermes / "profiles"
        self.profiles.mkdir(parents=True)
        self.tree = self.home / "release-tree"
        self.tree.mkdir()
        self.sign_in("anthropic", "openai-codex", "openrouter")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    @staticmethod
    def _exe(path: Path, body: str) -> None:
        path.write_text(body)
        path.chmod(path.stat().st_mode | stat.S_IXUSR)

    def sign_in(self, *providers: str) -> None:
        """Hermes' own store: a pool per provider, each entry a credential (here a canary: it must never be printed)."""
        pool = {p: [{"id": "abc123", "label": "key", "access_token": CANARY}] for p in providers}
        (self.hermes / "auth.json").write_text(json.dumps({"version": 1, "credential_pool": pool, "active_provider": "anthropic"}))

    def profile(self, name: str, config: dict | str | None = None, *, marked: bool = True, mode: int = 0o644) -> Path:
        directory = self.profiles / name
        directory.mkdir(parents=True)
        if marked:
            (directory / "kinerary-managed").write_text("")
        if config is not None:
            path = directory / "config.yaml"
            path.write_text(config if isinstance(config, str) else yaml.safe_dump(config, sort_keys=False))
            path.chmod(mode)
        return directory

    def send(self, request: dict, *, tree: bool = True, env: dict | None = None) -> subprocess.CompletedProcess:
        full = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin"}
        if tree:
            full["KINERARY_RELEASE_TREE"] = str(self.tree)
        full.update(env or {})
        return subprocess.run(["bash", str(SCRIPT)], input=json.dumps(request), capture_output=True, text=True, env=full, timeout=60)

    @staticmethod
    def read_request(*names: str, **over) -> dict:
        return {"record_type": "companion_model_read", "schema_version": 1, "profiles": list(names), **over}

    @staticmethod
    def apply_request(name: str, wanted: dict | None = None, **over) -> dict:
        return {"record_type": "companion_model_apply", "schema_version": 1, "profile": {"name": name},
                "wanted": WANTED if wanted is None else wanted, **over}

    def config_bytes(self, name: str) -> bytes:
        return (self.profiles / name / "config.yaml").read_bytes()

    def config(self, name: str) -> dict:
        return yaml.safe_load(self.config_bytes(name))

    def backups(self, name: str) -> list[Path]:
        root = self.hermes / "profile-backups" / name
        return sorted(root.iterdir()) if root.exists() else []

    def assertNoPlatformCall(self) -> None:  # noqa: N802 - unittest style
        self.assertFalse(self.calls.exists() and self.calls.read_text(), "no gateway, hermes or launchd command was run")

    def assertNoCanary(self, result: subprocess.CompletedProcess) -> None:  # noqa: N802
        self.assertNotIn(CANARY, result.stdout + result.stderr)


def model_lines(result: subprocess.CompletedProcess) -> dict[str, tuple[str, dict]]:
    out = {}
    for line in result.stdout.splitlines():
        m = re.fullmatch(r"MODEL ([a-z0-9-]+) (ok|absent|refused|unsupported|unreadable) (\{.*\})", line)
        if m:
            out[m.group(1)] = (m.group(2), json.loads(m.group(3)))
    return out


# ── companion_model_read ───────────────────────────────────────────────────────

class Read(Host):
    def test_a_profile_is_read_as_provider_and_model_names_with_a_closing_count(self) -> None:
        self.profile("alsace-companion", TEMPLATE_LIKE)
        result = self.send(self.read_request("alsace-companion"), tree=False)   # AC-5: the read needs no release tree
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[-1], "MODEL_READ 1")
        self.assertEqual(lines[0], 'MODEL alsace-companion ok ' + json.dumps({
            "chain": [entry("anthropic", "claude-sonnet-5-5"), entry("openai-codex", "gpt-6-luna"), entry("openrouter", "anthropic/claude-haiku-5.5")],
            "delegation": entry("openai-codex", "gpt-6.2-astra")}, separators=(",", ":")))
        self.assertNoPlatformCall()

    def test_the_shapes_seen_in_the_wild_are_read_and_a_credential_in_the_profile_never_leaves_it(self) -> None:
        self.profile("stray-base-url", {
            "model": {"default": "claude-sonnet-5-5", "provider": "anthropic", "base_url": "https://chatgpt.invalid/backend-api/codex"},
            "fallback_providers": None, "delegation": None})
        self.profile("outside-write-list", {
            "model": {"default": "glm-4.6", "provider": "ollama-cloud"}, "fallback_providers": [{"provider": "zai", "model": "glm-4.5"}]})
        self.profile("big-delegation", {
            "model": {"default": "m1", "provider": "openrouter"},
            "delegation": {"model": "", "provider": "", "base_url": "https://x.invalid", "api_key": CANARY, "api_mode": "chat",
                           "max_iterations": 50, "child_timeout_seconds": 600}})
        self.profile("big-delegation-set", {
            "model": {"default": "m1", "provider": "openrouter"},
            "delegation": {"model": "gpt-6.2-astra", "provider": "openai-codex", "base_url": "", "api_key": CANARY, "max_iterations": 50}})
        names = ["stray-base-url", "outside-write-list", "big-delegation", "big-delegation-set"]
        result = self.send(self.read_request(*names), tree=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNoCanary(result)
        got = model_lines(result)
        self.assertEqual(got["stray-base-url"], ("ok", {"chain": [entry("anthropic", "claude-sonnet-5-5")], "delegation": None}))
        self.assertEqual(got["outside-write-list"], ("ok", {"chain": [entry("ollama-cloud", "glm-4.6"), entry("zai", "glm-4.5")], "delegation": None}),
                         "the READ accepts a provider the WRITE would refuse")
        self.assertEqual(got["big-delegation"], ("ok", {"chain": [entry("openrouter", "m1")], "delegation": None}))
        self.assertEqual(got["big-delegation-set"][1]["delegation"], entry("openai-codex", "gpt-6.2-astra"))
        self.assertNotIn("base_url", result.stdout)
        self.assertNotIn("api_key", result.stdout)

    def test_what_cannot_be_read_says_why_in_a_closed_word_and_never_reads_it_as_a_chain(self) -> None:
        self.profile("unmarked", TEMPLATE_LIKE, marked=False)
        self.profile("protected-name-is-refused-too", TEMPLATE_LIKE)
        self.profile("familytrip", TEMPLATE_LIKE)   # on scripts/protected-profiles.txt
        self.profile("no-config")
        self.profile("not-yaml", "model: [unclosed\n" + CANARY + ": {\n")
        self.profile("a-list", "- one\n- two\n")
        self.profile("no-model", {"agent": {"max_turns": 5}})
        self.profile("one-word-model", "model: anthropic/claude-sonnet-5-5\n")
        self.profile("nine-fallbacks", {"model": {"default": "m", "provider": "anthropic"},
                                       "fallback_providers": [entry("openrouter", f"m{i}") for i in range(9)]})
        self.profile("eight-fallbacks", {"model": {"default": "m", "provider": "anthropic"},
                                        "fallback_providers": [entry("openrouter", f"m{i}") for i in range(8)]})
        self.profile("bad-entry", {"model": {"default": "m", "provider": "anthropic"},
                                  "fallback_providers": [entry("openrouter", "good"), {"provider": "openrouter", "model": "two words"}, "text"]})
        self.profile("bad-provider-case", {"model": {"default": "m", "provider": "Anthropic"}})
        self.profile("half-delegation", {"model": {"default": "m", "provider": "anthropic"}, "delegation": {"model": "x", "provider": ""}})
        names = ["unmarked", "familytrip", "no-config", "not-yaml", "a-list", "no-model", "one-word-model", "nine-fallbacks", "eight-fallbacks",
                 "bad-entry", "bad-provider-case", "half-delegation", "not-installed"]
        result = self.send(self.read_request(*names), tree=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNoCanary(result)
        got = {k: v[0] for k, v in model_lines(result).items()}
        self.assertEqual(got, {
            "unmarked": "refused", "familytrip": "refused", "no-config": "absent", "not-yaml": "unreadable", "a-list": "unreadable",
            "no-model": "unsupported", "one-word-model": "unsupported", "nine-fallbacks": "unreadable", "eight-fallbacks": "ok",
            "bad-entry": "unreadable", "bad-provider-case": "unreadable", "half-delegation": "unreadable", "not-installed": "absent"})
        model = model_lines(result)
        self.assertEqual(model["bad-entry"][1]["chain"], [entry("anthropic", "m"), entry("openrouter", "good")],
                         "an entry that fails its shape is dropped, the status says so")
        for refused in ("unmarked", "familytrip", "no-config", "not-yaml", "no-model"):
            self.assertEqual(model[refused][1], NO_CHAIN)
        self.assertEqual(result.stdout.splitlines()[-1], f"MODEL_READ {len(names)}")
        self.assertNoPlatformCall()

    def test_a_key_that_sits_where_a_model_name_belongs_is_not_read_out(self) -> None:
        """Boundary review L-2: the worker's key can use the read, so a credential-shaped string in a model field stays on the host."""
        for where, config in {
            "the model": {"model": {"default": KEYLIKE, "provider": "openrouter"}},
            "a fallback": {"model": {"default": "m", "provider": "openrouter"}, "fallback_providers": [{"provider": "openrouter", "model": KEYLIKE}]},
            "the delegation": {"model": {"default": "m", "provider": "openrouter"}, "delegation": {"provider": "openrouter", "model": KEYLIKE}},
        }.items():
            with self.subTest(where):
                name = "key-" + where.split()[-1]
                self.profile(name, config)
                result = self.send(self.read_request(name), tree=False)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn(KEYLIKE, result.stdout + result.stderr)
                self.assertEqual(model_lines(result)[name][0], "unreadable")

    def test_a_symlinked_config_or_profile_is_not_followed(self) -> None:
        elsewhere = self.home / "elsewhere.yaml"
        elsewhere.write_text(yaml.safe_dump(TEMPLATE_LIKE))
        linked = self.profile("linked-config")
        (linked / "config.yaml").symlink_to(elsewhere)
        real = self.profile("real-dir", TEMPLATE_LIKE)
        (self.profiles / "linked-dir").symlink_to(real)
        got = {k: v[0] for k, v in model_lines(self.send(self.read_request("linked-config", "linked-dir"), tree=False)).items()}
        self.assertEqual(got, {"linked-config": "unreadable", "linked-dir": "refused"})

    def test_a_host_with_no_trusted_python_answers_unsupported_for_every_profile_and_says_so(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        result = self.send(self.read_request("a-one", "b-two"), tree=False, env={"KINERARY_YAML_PYTHON": str(self.home / "nope")})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual({k: v[0] for k, v in model_lines(result).items()}, {"a-one": "unsupported", "b-two": "unsupported"})
        self.assertIn("no trusted python", result.stderr)
        self.assertEqual(result.stdout.splitlines()[-1], "MODEL_READ 2")

    def test_an_unsafe_request_is_refused_before_anything_is_read(self) -> None:
        self.profile("ok-one", TEMPLATE_LIKE)
        bad = {
            "no names": self.read_request(),
            "a path": self.read_request("../etc"),
            "an upper-case name": self.read_request("Ok-One"),
            "the same name twice": self.read_request("ok-one", "ok-one"),
            "a name that is a number": self.read_request(5),
            "201 names": self.read_request(*[f"p-{i:03d}" for i in range(201)]),
            "another schema": self.read_request("ok-one", schema_version=2),
            "a bool as the version": self.read_request("ok-one", schema_version=True),
            "profiles is a string": {"record_type": "companion_model_read", "schema_version": 1, "profiles": "ok-one"},
        }
        for label, request in bad.items():
            with self.subTest(label):
                result = self.send(request, tree=False)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertEqual(result.stdout, "")
        self.assertNoPlatformCall()

    def test_the_read_does_not_install_or_start_anything_whatever_the_name_is(self) -> None:
        # An undispatched request kind would fall through to the install path, which merges an overlay and starts a gateway.
        self.profile("ok-one", TEMPLATE_LIKE)
        before = self.config_bytes("ok-one")
        self.send(self.read_request("ok-one"), tree=False)
        self.assertEqual(before, self.config_bytes("ok-one"))
        self.assertEqual(sorted(p.name for p in (self.profiles / "ok-one").iterdir()), ["config.yaml", "kinerary-managed"])
        self.assertNoPlatformCall()


# ── companion_model_apply ──────────────────────────────────────────────────────

class Apply(Host):
    def verdict(self, result: subprocess.CompletedProcess, name: str) -> str:
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        last = result.stdout.splitlines()[-1]
        m = re.fullmatch(rf"MODEL_APPLY {name} (applied|unchanged|refused_provider_not_signed_in|refused_invalid)", last)
        self.assertIsNotNone(m, last)
        return m.group(1)

    def test_AC3_exactly_three_keys_change_every_other_key_keeps_value_and_order_and_a_copy_is_kept(self) -> None:
        directory = self.profile("alsace-companion", TEMPLATE_LIKE, mode=0o640)
        before_bytes = self.config_bytes("alsace-companion")
        before = yaml.safe_load(before_bytes)
        wanted = {"chain": [entry("openai-codex", "gpt-6-luna"), entry("anthropic", "claude-sonnet-5-5"), entry("openrouter", "vendor/model-x:free")],
                  "delegation": entry("anthropic", "claude-haiku-5-5")}
        result = self.send(self.apply_request("alsace-companion", wanted))
        self.assertEqual(self.verdict(result, "alsace-companion"), "applied")
        after = self.config("alsace-companion")
        self.assertEqual(after["model"], {"default": "gpt-6-luna", "provider": "openai-codex"})
        self.assertEqual(after["fallback_providers"], [entry("anthropic", "claude-sonnet-5-5"), entry("openrouter", "vendor/model-x:free")])
        self.assertEqual(after["delegation"], {"model": "claude-haiku-5-5", "provider": "anthropic"})
        three = ("model", "fallback_providers", "delegation")
        self.assertEqual([k for k in after if k not in three], [k for k in before if k not in three], "the other keys keep their order")
        self.assertEqual({k: v for k, v in after.items() if k not in three}, {k: v for k, v in before.items() if k not in three})
        self.assertEqual(list(after), list(before), "the three keys keep their place too")
        self.assertEqual(stat.S_IMODE((directory / "config.yaml").stat().st_mode), 0o640, "the file's mode is kept")
        [backup] = self.backups("alsace-companion")
        self.assertRegex(backup.name, r"^model-[0-9]{8}T[0-9]{12}Z$")
        self.assertEqual((backup / "config.yaml").read_bytes(), before_bytes, "the copy is the file as it was")
        self.assertEqual(stat.S_IMODE((backup / "config.yaml").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o700)
        self.assertEqual(sorted(p.name for p in directory.iterdir()), ["config.yaml", "kinerary-managed"], "no temp file is left beside it")
        self.assertNoCanary(result)
        self.assertNoPlatformCall()

    def test_the_old_model_block_is_replaced_not_merged_a_stray_base_url_goes(self) -> None:
        config = {"agent": {"x": 1}, "model": {"default": "claude-sonnet-5-5", "provider": "anthropic", "base_url": "https://chatgpt.invalid/codex",
                                               "api_mode": "codex_responses"}, "fallback_providers": None}
        self.profile("stray", config)
        self.assertEqual(self.verdict(self.send(self.apply_request("stray")), "stray"), "applied")
        after = self.config("stray")
        self.assertEqual(after["model"], {"default": "claude-sonnet-5-5", "provider": "anthropic"})
        self.assertEqual(after["fallback_providers"], [entry("openrouter", "anthropic/claude-haiku-5.5")])

    def test_one_entry_removes_fallback_providers_and_an_absent_key_is_appended_last(self) -> None:
        self.profile("single", TEMPLATE_LIKE)
        self.profile("bare", {"agent": {"x": 1}})
        one = {"chain": [entry("anthropic", "claude-sonnet-5-5")], "delegation": None}
        self.assertEqual(self.verdict(self.send(self.apply_request("single", one)), "single"), "applied")
        self.assertNotIn("fallback_providers", self.config("single"))
        self.assertEqual(self.verdict(self.send(self.apply_request("bare")), "bare"), "applied")
        self.assertEqual(list(self.config("bare")), ["agent", "model", "fallback_providers"])

    def test_the_delegation_block_keeps_its_limits_and_only_the_three_old_provider_keys_are_emptied_where_present(self) -> None:
        block = {"model": "old", "provider": "openrouter", "base_url": "https://old.invalid", "api_key": CANARY, "api_mode": "chat",
                 "max_iterations": 50, "child_timeout_seconds": 600, "inherit_mcp_toolsets": True}
        self.profile("big", {"model": {"default": "m", "provider": "anthropic"}, "delegation": block})
        self.profile("small", {"model": {"default": "m", "provider": "anthropic"}, "delegation": {"model": "old", "provider": "openrouter", "max_iterations": 9}})
        self.profile("nulls", {"model": {"default": "m", "provider": "anthropic"}, "delegation": None})
        wanted = {"chain": [entry("anthropic", "m")], "delegation": entry("openai-codex", "gpt-6.2-astra")}
        results = {n: self.send(self.apply_request(n, wanted)) for n in ("big", "small", "nulls")}
        for n, r in results.items():
            self.assertEqual(self.verdict(r, n), "applied")
            self.assertNoCanary(r)
        self.assertEqual(self.config("big")["delegation"], {
            "model": "gpt-6.2-astra", "provider": "openai-codex", "base_url": "", "api_key": "", "api_mode": "",
            "max_iterations": 50, "child_timeout_seconds": 600, "inherit_mcp_toolsets": True})
        self.assertEqual(self.config("small")["delegation"], {"model": "gpt-6.2-astra", "provider": "openai-codex", "max_iterations": 9},
                         "a key that was absent is not added")
        self.assertEqual(self.config("nulls")["delegation"], {"model": "gpt-6.2-astra", "provider": "openai-codex"})

    def test_no_saved_delegation_leaves_the_delegation_block_untouched(self) -> None:
        block = {"model": "old", "provider": "openrouter", "base_url": "https://old.invalid", "api_key": CANARY}
        self.profile("keeps", {"model": {"default": "m", "provider": "openrouter"}, "delegation": block})
        self.assertEqual(self.verdict(self.send(self.apply_request("keeps")), "keeps"), "applied")
        self.assertEqual(self.config("keeps")["delegation"], block)

    def test_a_profile_that_already_holds_the_wanted_values_is_not_written_and_not_copied(self) -> None:
        self.profile("again", TEMPLATE_LIKE)
        first = self.send(self.apply_request("again"))
        self.assertEqual(self.verdict(first, "again"), "applied")
        written = self.config_bytes("again")
        mtime = (self.profiles / "again" / "config.yaml").stat().st_mtime_ns
        second = self.send(self.apply_request("again"))
        self.assertEqual(self.verdict(second, "again"), "unchanged")
        self.assertEqual(self.config_bytes("again"), written)
        self.assertEqual((self.profiles / "again" / "config.yaml").stat().st_mtime_ns, mtime, "not even rewritten")
        self.assertEqual(len(self.backups("again")), 1, "no second copy")

    def test_a_null_or_empty_fallback_list_is_already_no_fallback(self) -> None:
        for n, value in (("null-fallback", None), ("empty-fallback", [])):
            self.profile(n, {"model": {"default": "m", "provider": "anthropic"}, "fallback_providers": value})
            before = self.config_bytes(n)
            self.assertEqual(self.verdict(self.send(self.apply_request(n, {"chain": [entry("anthropic", "m")], "delegation": None})), n), "unchanged")
            self.assertEqual(self.config_bytes(n), before)

    # -- AC-5: the worker's key cannot write

    def test_AC5_without_the_release_tree_it_is_refused_and_the_file_is_byte_identical(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        for label, env in {"unset": {}, "empty": {"KINERARY_RELEASE_TREE": ""}, "relative": {"KINERARY_RELEASE_TREE": "tree"},
                           "not a directory": {"KINERARY_RELEASE_TREE": str(self.home / "nope")}}.items():
            with self.subTest(label):
                result = self.send(self.apply_request("a-one"), tree=False, env=env)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertNotIn("MODEL_APPLY", result.stdout)
        self.assertEqual(self.config_bytes("a-one"), before)
        self.assertEqual(self.backups("a-one"), [])

    def test_a_tree_that_is_a_symlink_is_not_a_release_tree(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        link = self.home / "link-to-tree"
        link.symlink_to(self.tree)
        result = self.send(self.apply_request("a-one"), env={"KINERARY_RELEASE_TREE": str(link)})
        self.assertEqual(result.returncode, 2)

    # -- AC-4: the installer checks the chain itself

    def test_AC4_a_chain_that_is_not_one_is_refused_invalid_with_the_file_byte_identical(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        ok = entry("anthropic", "claude-sonnet-5-5")
        bad = {
            "a provider outside the list": {"chain": [entry("ollama-cloud", "m")], "delegation": None},
            "a provider in capitals": {"chain": [entry("Anthropic", "m")], "delegation": None},
            "a model that starts with a dot": {"chain": [entry("anthropic", ".m")], "delegation": None},
            "a model with a space": {"chain": [entry("anthropic", "two words")], "delegation": None},
            "a model with a newline": {"chain": [entry("anthropic", "m\nmodel: x")], "delegation": None},
            "a model with a tab": {"chain": [entry("anthropic", "m\tx")], "delegation": None},
            "a model with a shell character": {"chain": [entry("anthropic", "m;rm -rf")], "delegation": None},
            "a model with a non-ASCII digit": {"chain": [entry("anthropic", "m\u0663")], "delegation": None},
            "a model 101 characters long": {"chain": [entry("anthropic", "m" * 101)], "delegation": None},
            "an empty model": {"chain": [entry("anthropic", "")], "delegation": None},
            "a model that is a number": {"chain": [{"provider": "anthropic", "model": 5}], "delegation": None},
            "no entries": {"chain": [], "delegation": None},
            "five entries": {"chain": [entry("anthropic", f"m{i}") for i in range(5)], "delegation": None},
            "the same entry twice": {"chain": [ok, dict(ok)], "delegation": None},
            "an entry with an extra key": {"chain": [{**ok, "base_url": "https://x.invalid"}], "delegation": None},
            "an entry with a missing key": {"chain": [{"provider": "anthropic"}], "delegation": None},
            "an entry that is a string": {"chain": ["anthropic/m"], "delegation": None},
            "a chain that is not a list": {"chain": ok, "delegation": None},
            "a delegation outside the list": {"chain": [ok], "delegation": entry("zai", "m")},
            "a delegation with a bad model": {"chain": [ok], "delegation": entry("anthropic", "a b")},
            "a delegation that is a list": {"chain": [ok], "delegation": [ok]},
            "an unknown key beside the chain": {"chain": [ok], "delegation": None, "base_url": "https://x.invalid"},
            "no chain": {"delegation": None},
            "wanted that is not an object": ["chain"],
        }
        for label, wanted in bad.items():
            with self.subTest(label):
                result = self.send(self.apply_request("a-one", wanted))
                self.assertEqual(self.verdict(result, "a-one"), "refused_invalid")
                self.assertEqual(self.config_bytes("a-one"), before)
        self.assertEqual(self.backups("a-one"), [])
        missing = self.send({"record_type": "companion_model_apply", "schema_version": 1, "profile": {"name": "a-one"}})
        self.assertEqual(self.verdict(missing, "a-one"), "refused_invalid")
        self.assertEqual(self.config_bytes("a-one"), before)
        self.assertNoPlatformCall()

    def test_AC4_a_provider_with_no_credential_on_the_host_is_refused_whatever_the_database_says(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        for label, setup in {
            "no auth.json": lambda: (self.hermes / "auth.json").unlink(),
            "unparseable auth.json": lambda: (self.hermes / "auth.json").write_text("{not json " + CANARY),
            "an empty pool for one provider": lambda: (self.hermes / "auth.json").write_text(json.dumps(
                {"credential_pool": {"anthropic": [{"t": CANARY}], "openrouter": []}})),
            "a provider key with no list": lambda: (self.hermes / "auth.json").write_text(json.dumps(
                {"credential_pool": {"anthropic": [{"t": CANARY}], "openrouter": {"t": CANARY}}})),
            "no credential_pool": lambda: (self.hermes / "auth.json").write_text(json.dumps({"providers": {"anthropic": {"t": CANARY}, "openrouter": {}}})),
            "the pool is a list": lambda: (self.hermes / "auth.json").write_text(json.dumps({"credential_pool": ["anthropic", "openrouter"]})),
            "auth.json is a link": lambda: ((self.hermes / "auth.json").unlink(), (self.hermes / "auth.json").symlink_to(self.home / "other.json")),
        }.items():
            with self.subTest(label):
                self.sign_in("anthropic", "openrouter")
                (self.home / "other.json").write_text(json.dumps({"credential_pool": {"anthropic": [1], "openrouter": [1]}}))
                setup()
                result = self.send(self.apply_request("a-one"))
                self.assertEqual(self.verdict(result, "a-one"), "refused_provider_not_signed_in")
                self.assertNoCanary(result)
                self.assertEqual(self.config_bytes("a-one"), before)
        self.assertEqual(self.backups("a-one"), [])

    def test_AC4_every_provider_named_must_be_signed_in_the_delegations_too(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        self.sign_in("anthropic", "openrouter")      # not openai-codex
        wanted = {"chain": [entry("anthropic", "m")], "delegation": entry("openai-codex", "gpt-6.2-astra")}
        self.assertEqual(self.verdict(self.send(self.apply_request("a-one", wanted)), "a-one"), "refused_provider_not_signed_in")
        self.assertEqual(self.config_bytes("a-one"), before)
        wanted = {"chain": [entry("anthropic", "m"), entry("openai-codex", "gpt-6-luna")], "delegation": None}
        self.assertEqual(self.verdict(self.send(self.apply_request("a-one", wanted)), "a-one"), "refused_provider_not_signed_in")
        self.assertEqual(self.config_bytes("a-one"), before)

    def test_a_profile_it_may_not_write_is_refused_before_anything_is_read(self) -> None:
        directory = self.profile("unmarked", TEMPLATE_LIKE, marked=False)
        self.profile("familytrip", TEMPLATE_LIKE)       # on the protected list
        real = self.profile("real-dir", TEMPLATE_LIKE)
        (self.profiles / "linked-dir").symlink_to(real)
        for name in ("unmarked", "familytrip", "linked-dir", "not-installed"):
            with self.subTest(name):
                result = self.send(self.apply_request(name))
                self.assertEqual(result.returncode, 2, result.stdout)
                self.assertNotIn("MODEL_APPLY", result.stdout)
        for name in ("unmarked", "familytrip", "real-dir"):
            self.assertEqual(self.config_bytes(name), yaml.safe_dump(TEMPLATE_LIKE, sort_keys=False).encode())
        self.assertEqual(self.backups("unmarked"), [])
        self.assertTrue(directory.exists())

    def test_a_key_shaped_string_is_never_a_model_name_to_write(self) -> None:
        self.profile("alsace-companion", TEMPLATE_LIKE)
        before = self.config_bytes("alsace-companion")
        for model in (KEYLIKE, "openrouter/" + KEYLIKE, "ghp_abcdefghij", "a" * 40):
            with self.subTest(model[:12]):
                result = self.send(self.apply_request("alsace-companion", {"chain": [entry("openrouter", model)], "delegation": None}))
                self.assertEqual(self.verdict(result, "alsace-companion"), "refused_invalid")
                self.assertNotIn(model, result.stdout + result.stderr)
                self.assertEqual(self.config_bytes("alsace-companion"), before)

    def test_an_emptied_protected_list_refuses_every_apply(self) -> None:
        """Boundary review L-3: with no entries the list protects nothing, so nothing is written (the read refuses the same way)."""
        repo = self.home / "repo-copy"
        (repo / "scripts").mkdir(parents=True)
        script = repo / "scripts" / "companion-install-host.sh"
        script.write_bytes(SCRIPT.read_bytes())
        (repo / "scripts" / "protected-profiles.txt").write_text("# emptied\n")
        renderer = Path("profile-templates") / "familytrip-companion" / "render_profile.py"     # the script checks it is there
        (repo / renderer).parent.mkdir(parents=True)
        (repo / renderer).write_bytes((REPO / renderer).read_bytes())
        self.profile("familytrip", TEMPLATE_LIKE)
        before = self.config_bytes("familytrip")
        full = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "KINERARY_RELEASE_TREE": str(self.tree)}
        result = subprocess.run(["bash", str(script)], input=json.dumps(self.apply_request("familytrip")), capture_output=True, text=True,
                                env=full, timeout=60)
        self.assertEqual(result.returncode, 2, result.stdout)
        self.assertIn("has no entries", result.stderr)
        self.assertNotIn("MODEL_APPLY", result.stdout)
        self.assertEqual(self.config_bytes("familytrip"), before)

    def test_a_config_it_cannot_safely_rewrite_is_refused_invalid_and_left_alone(self) -> None:
        self.profile("no-config")
        self.profile("not-yaml", "model: [unclosed\n" + CANARY + ": {\n")
        self.profile("a-list", "- one\n- two\n")
        linked = self.profile("linked-config")
        (linked / "config.yaml").symlink_to(self.home / "elsewhere.yaml")
        (self.home / "elsewhere.yaml").write_text(yaml.safe_dump(TEMPLATE_LIKE))
        self.profile("huge", "# " + "x" * (1024 * 1024 + 10) + "\nmodel: {default: m, provider: anthropic}\n")
        for name in ("no-config", "not-yaml", "a-list", "linked-config", "huge"):
            with self.subTest(name):
                path = self.profiles / name / "config.yaml"
                before = path.read_bytes() if path.exists() else None
                result = self.send(self.apply_request(name))
                self.assertEqual(self.verdict(result, name), "refused_invalid")
                self.assertNoCanary(result)
                self.assertEqual(path.read_bytes() if path.exists() else None, before)
                self.assertEqual(self.backups(name), [])
        self.assertEqual((self.home / "elsewhere.yaml").read_text(), yaml.safe_dump(TEMPLATE_LIKE), "a link's target is never written")

    def test_a_backup_directory_that_is_a_link_stops_the_write(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        elsewhere = self.home / "elsewhere"
        elsewhere.mkdir()
        (self.hermes / "profile-backups").mkdir()
        (self.hermes / "profile-backups" / "a-one").symlink_to(elsewhere)
        result = self.send(self.apply_request("a-one"))
        self.assertEqual(self.verdict(result, "a-one"), "refused_invalid")
        self.assertEqual(self.config_bytes("a-one"), before)
        self.assertEqual(list(elsewhere.iterdir()), [], "nothing was copied through the link")

    def test_a_host_with_no_trusted_python_writes_nothing_and_says_so(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        result = self.send(self.apply_request("a-one"), env={"KINERARY_YAML_PYTHON": str(self.home / "nope")})
        self.assertEqual(result.returncode, 2)
        self.assertIn("no trusted python", result.stderr)
        self.assertEqual(self.config_bytes("a-one"), before)
        self.assertEqual(self.backups("a-one"), [])

    def test_an_unsafe_envelope_is_refused_like_every_other_request(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        before = self.config_bytes("a-one")
        for label, request in {
            "a path for a name": self.apply_request("../a-one"),
            "no profile": {"record_type": "companion_model_apply", "schema_version": 1, "wanted": WANTED},
            "another schema": self.apply_request("a-one", schema_version=2),
        }.items():
            with self.subTest(label):
                self.assertEqual(self.send(request).returncode, 2)
        self.assertEqual(self.config_bytes("a-one"), before)

    def test_no_credential_value_reaches_any_output_whatever_the_verdict(self) -> None:
        self.profile("a-one", {"model": {"default": "m", "provider": "anthropic"}, "delegation": {"api_key": CANARY, "base_url": CANARY}})
        for request in (self.apply_request("a-one"), self.apply_request("a-one", {"chain": [], "delegation": None}),
                        self.apply_request("a-one", {"chain": [entry("anthropic", "m")], "delegation": entry("openrouter", "n")})):
            self.assertNoCanary(self.send(request))
        self.assertNoCanary(self.send(self.read_request("a-one"), tree=False))

    # -- the backups

    def test_the_newest_three_model_copies_are_kept_and_nothing_else_in_the_directory_is_touched(self) -> None:
        self.profile("a-one", TEMPLATE_LIKE)
        root = self.hermes / "profile-backups" / "a-one"
        root.mkdir(parents=True)
        # What the re-render keeps there (a bare UTC stamp), a stranger and a link: none of them is a `model-<stamp>` directory.
        for name in (RERENDER_STAMP, "20260102T000000000000Z", "20260103T000000000000Z", "20260104T000000000000Z", "model-not-a-stamp", "notes"):
            (root / name).mkdir()
            (root / name / "SOUL.md").write_text("kept")
        (root / "model-20200101T000000000000Z").symlink_to(self.home)
        models = [entry("anthropic", f"m{i}") for i in range(6)]
        for i, m in enumerate(models):
            self.assertEqual(self.verdict(self.send(self.apply_request("a-one", {"chain": [m], "delegation": None})), "a-one"), "applied")
        mine = [p.name for p in root.iterdir() if re.fullmatch(r"model-[0-9]{8}T[0-9]{12}Z", p.name) and not p.is_symlink()]
        self.assertEqual(len(mine), 3, mine)
        self.assertEqual(sorted(mine), sorted(mine))
        newest = sorted(mine)
        # The newest copy holds the file as it was BEFORE the last apply: model m4.
        self.assertEqual(yaml.safe_load((root / newest[-1] / "config.yaml").read_text())["model"]["default"], "m4")
        for name in (RERENDER_STAMP, "20260102T000000000000Z", "20260103T000000000000Z", "20260104T000000000000Z", "model-not-a-stamp", "notes"):
            self.assertTrue((root / name / "SOUL.md").is_file(), f"{name} was deleted")
        self.assertTrue((root / "model-20200101T000000000000Z").is_symlink() and self.home.exists(), "a link is never followed or deleted")

    def test_the_rerenders_own_retention_never_deletes_a_model_copy(self) -> None:
        spec = importlib.util.spec_from_file_location("render_profile_under_test", RENDER)
        render = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(render)
        parent = self.hermes / "profile-backups" / "a-one"
        parent.mkdir(parents=True)
        for name in ("model-20260101T000000000000Z", "model-20260102T000000000000Z", "model-20260103T000000000000Z", "model-20260104T000000000000Z"):
            (parent / name).mkdir()
        for i in range(5):
            (parent / f"2026020{i + 1}T000000000000Z").mkdir()
        render.prune_backups(parent)
        self.assertEqual(sorted(p.name for p in parent.iterdir() if p.name.startswith("model-")),
                         ["model-20260101T000000000000Z", "model-20260102T000000000000Z", "model-20260103T000000000000Z", "model-20260104T000000000000Z"])
        self.assertEqual(len([p for p in parent.iterdir() if not p.name.startswith("model-")]), 3, "and it still keeps its own three")


if __name__ == "__main__":
    unittest.main()
