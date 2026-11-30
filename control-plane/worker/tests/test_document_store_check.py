"""The worker refuses an ephemeral document store, exactly as the relay does."""

import contextlib
import io
import os
import tempfile
import unittest
from unittest import mock

from control_plane_worker.document_handoff import (
    DOCUMENT_STORE_MARKER,
    _mount_point_for,
    check_document_store,
    resolve_document_store,
)


def _mountinfo(points):
    return "\n".join(f"{20 + i} 1 0:{i} / {p} rw,relatime - fs src rw" for i, p in enumerate(points))


class MountPointTests(unittest.TestCase):
    def test_longest_containing_mount_with_escapes(self):
        info = _mountinfo(["/", "/srv/kinerary-nfs", "/srv", "/mnt/with\\040space"])
        self.assertEqual(_mount_point_for("/srv/kinerary-nfs/.kinerary-document-store", info), "/srv/kinerary-nfs")
        self.assertEqual(_mount_point_for("/srv/other", info), "/srv")
        self.assertEqual(_mount_point_for("/opt/app", info), "/")
        self.assertEqual(_mount_point_for("/mnt/with space/x", info), "/mnt/with space")
        self.assertEqual(_mount_point_for("/srvx/y", info), "/")


class CheckDocumentStoreTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="worker-store-check-")
        self.addCleanup(lambda: os.chmod(self.dir, 0o755) if os.path.isdir(self.dir) else None)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.dir, ignore_errors=True)

    def _write_mountinfo(self, points):
        path = os.path.join(tempfile.mkdtemp(prefix="mountinfo-"), "mountinfo")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(_mountinfo(points))
        return path

    def test_each_failure_is_named(self):
        self.assertEqual(check_document_store(None)[1], "NOT_CONFIGURED")
        self.assertEqual(check_document_store(os.path.join(self.dir, "missing"))[1], "MISSING")
        not_dir = os.path.join(self.dir, "file")
        open(not_dir, "w").close()
        self.assertEqual(check_document_store(not_dir)[1], "NOT_A_DIRECTORY")
        self.assertEqual(check_document_store(self.dir, mountinfo_path="/nonexistent")[1], "NO_MARKER")

    def test_root_filesystem_refused_and_mounted_volume_accepted(self):
        open(os.path.join(self.dir, DOCUMENT_STORE_MARKER), "w").close()
        on_root = check_document_store(self.dir, mountinfo_path=self._write_mountinfo(["/"]))
        self.assertEqual(on_root[:2], (False, "NOT_A_MOUNT"))
        resolved = os.path.realpath(self.dir)
        mounted = check_document_store(self.dir, mountinfo_path=self._write_mountinfo(["/", resolved]))
        self.assertEqual(mounted, (True, "OK", resolved))
        self.assertTrue(check_document_store(self.dir, mountinfo_path="/nonexistent")[0], "no /proc: marker and write decide")

    @unittest.skipIf(hasattr(os, "getuid") and os.getuid() == 0, "root can write a read-only directory")
    def test_unwritable_refused(self):
        open(os.path.join(self.dir, DOCUMENT_STORE_MARKER), "w").close()
        os.chmod(self.dir, 0o555)
        self.assertEqual(check_document_store(self.dir, mountinfo_path="/nonexistent")[1], "NOT_WRITABLE")
        os.chmod(self.dir, 0o755)


class ResolveDocumentStoreTests(unittest.TestCase):
    """#733: what the worker decides about the store, before it does anything else."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="worker-store-resolve-")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.dir, ignore_errors=True))

    def test_not_configured_and_not_required_is_unchanged(self):
        self.assertEqual(resolve_document_store({}), "")

    def test_required_but_unset_refuses(self):
        with self.assertRaisesRegex(ValueError, "NOT_CONFIGURED"):
            resolve_document_store({"DOCUMENT_STORE_REQUIRED": "1"})

    def test_empty_store_directory_refuses_naming_the_path(self):
        env = {"DOCUMENT_STORE_DIR": self.dir, "DOCUMENT_STORE_REQUIRED": "1"}
        with self.assertRaises(ValueError) as caught:
            resolve_document_store(env, mountinfo_path="/nonexistent")
        self.assertIn("NO_MARKER", str(caught.exception))
        self.assertIn(os.path.realpath(self.dir), str(caught.exception))

    def test_empty_bind_root_refuses_naming_the_store_path(self):
        """The worker binds the share's ROOT: unmounted, the root is empty and the store folder under it is absent."""
        store = os.path.join(self.dir, ".kinerary-document-store")
        env = {"DOCUMENT_STORE_DIR": store, "DOCUMENT_STORE_REQUIRED": "1"}
        with self.assertRaises(ValueError) as caught:
            resolve_document_store(env, mountinfo_path="/nonexistent")
        self.assertIn("MISSING", str(caught.exception))
        self.assertIn(os.path.realpath(self.dir), str(caught.exception))

    def test_a_marked_store_is_used(self):
        store = os.path.join(self.dir, ".kinerary-document-store")
        os.mkdir(store)
        open(os.path.join(store, DOCUMENT_STORE_MARKER), "w").close()
        env = {"DOCUMENT_STORE_DIR": store, "DOCUMENT_STORE_REQUIRED": "1"}
        self.assertEqual(resolve_document_store(env, mountinfo_path="/nonexistent"), store)

    def test_an_optional_store_that_is_not_ready_is_simply_not_used(self):
        self.assertEqual(
            resolve_document_store({"DOCUMENT_STORE_DIR": self.dir}, mountinfo_path="/nonexistent"), ""
        )


class WorkerStartRefusesTests(unittest.TestCase):
    """AC-5: starting the worker (`provision`) with the bind pointing at an empty directory is a refusal."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="worker-start-")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.dir, ignore_errors=True))

    def _start(self, env):
        from control_plane_worker.__main__ import main
        argv = ["provision", "--database-url-file", os.path.join(self.dir, "no-such-database-url"),
                "--deploy-root", self.dir, "--vmid-map", "{}"]
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=False), contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as caught:
                main(argv)
        return caught.exception.code, stderr.getvalue()

    def test_empty_store_dir_refuses_before_the_database_is_touched(self):
        code, err = self._start({"DOCUMENT_STORE_DIR": self.dir, "DOCUMENT_STORE_REQUIRED": "1"})
        self.assertNotEqual(code, 0, "a non-zero exit is what makes Docker's restart policy retry")
        self.assertIn("document store not ready (NO_MARKER)", err)
        self.assertIn(os.path.realpath(self.dir), err, "the log line names the path")
        self.assertNotIn("no-such-database-url", err, "the refusal came first, not the secret read")

    def test_empty_bind_root_refuses(self):
        store = os.path.join(self.dir, ".kinerary-document-store")
        code, err = self._start({"DOCUMENT_STORE_DIR": store, "DOCUMENT_STORE_REQUIRED": "1"})
        self.assertNotEqual(code, 0)
        self.assertIn("document store not ready (MISSING)", err)

    def test_without_a_required_store_the_start_goes_on_past_the_check(self):
        """Unchanged where no share is configured: the start reaches the next thing it needs (the database secret)."""
        code, err = self._start({"DOCUMENT_STORE_DIR": "", "DOCUMENT_STORE_REQUIRED": ""})
        self.assertNotIn("document store not ready", err)


if __name__ == "__main__":
    unittest.main()
