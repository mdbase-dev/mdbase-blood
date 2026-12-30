"""Hold the production reader between the data and metadata checks."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "build/mdbase-local"


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux pread and statx")
class ConcurrentReads(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = tempfile.TemporaryDirectory(dir=ROOT / "build")
        cls.addClassCleanup(work.cleanup)
        cls.probe = Path(work.name) / "barrier.so"
        subprocess.run([os.getenv("CC", "cc"), "-std=c11", "-Wall", "-Werror", "-fPIC",
                        "-shared", "-o", cls.probe, ROOT / "bindings/host/test/read_barrier.c",
                        "-ldl"], check=True)

    def exercise(self, phase, change):
        with tempfile.TemporaryDirectory(dir=os.getenv("MDBASE_TEST_DIR", ROOT / "build")) as tmp:
            root = Path(tmp).resolve()
            (root / "mdbase.yaml").write_text('spec_version: "0.3.0"\n')
            sibling = root / "notes"
            sibling.mkdir()
            target = sibling / "Other.md"
            original = b"keep\n"
            target.write_bytes(original)
            command = [EXE, "-C", root, "--apply", "apply", json.dumps(
                {"ops": [{"op": "create", "path": "New.md", "body": "saved\n"}]})]
            # Only the child sees LD_PRELOAD. The barrier identifies the file
            # by its device and inode, irrespective of enumeration order.
            parent, child = socket.socketpair()
            with parent, child:
                parent.settimeout(15)
                env = dict(os.environ, LD_PRELOAD=str(self.probe), MDBASE_TEST_FILE=str(target),
                           MDBASE_TEST_CHANNEL=str(child.fileno()))
                with subprocess.Popen(command, pass_fds=[child.fileno()], env=env,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                    child.close()
                    try:
                        self.assertEqual(parent.recv(1), b"R")
                        if phase == "publish":
                            parent.sendall(b"C")  # let the initial observation succeed
                            self.assertEqual(parent.recv(1), b"R")
                            self.assertTrue((root / ".mdbase-blood-txn").is_dir())
                        # The comparison buffer already contains "keep\n".
                        if change == "rewrite":
                            target.write_bytes(b"edit\n")
                            # Ensure distinct times on coarse-resolution filesystems.
                            os.utime(target, (1, 1))
                        elif change == "grow":
                            target.write_bytes(b"extra\n")
                        elif change == "replace":
                            replacement = root / "replacement"
                            replacement.write_bytes(original)
                            replacement.replace(target)
                        elif change == "unlink":
                            target.unlink()
                        elif change == "symlink":
                            outside = root / "redirect"
                            outside.write_bytes(original)
                            target.unlink()
                            target.symlink_to(outside)
                        parent.sendall(b"X")
                        out, err = proc.communicate(timeout=15)
                    finally:
                        if proc.poll() is None:
                            proc.kill()
                            proc.wait()
            self.assertEqual(proc.returncode, 1, (phase, change, out, err))
            self.assertEqual(json.loads(out)["error"]["code"], "conflict", out)
            self.assertFalse((root / "New.md").exists())
            if change == "unlink":
                self.assertFalse(target.exists())
            else:
                self.assertEqual(target.is_symlink(), change == "symlink")
                self.assertEqual(target.read_bytes(), {"rewrite": b"edit\n", "grow": b"extra\n"}.get(change, original))
            # Reopening must not publish a journal left by the failed save.
            result = subprocess.run([EXE, "-C", root, "status"], capture_output=True, timeout=15)
            self.assertEqual(result.returncode, 0, result)
            self.assertFalse((root / "New.md").exists())
            self.assertFalse((root / ".mdbase-blood-txn").exists())

    def test_changed_under_read(self):
        for phase in ("open", "publish"):
            for change in ("rewrite", "grow", "replace", "unlink", "symlink"):
                with self.subTest(phase=phase, change=change):
                    self.exercise(phase, change)


if __name__ == "__main__":
    unittest.main()
