"""Pause every reading worker on open or during a save, then change a file."""
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "build/mdbase-local"


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux threads and statx")
class ParallelReads(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.probe = ROOT / "build/group-barrier.so"
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC", "-pthread",
                        "-shared", "-o", cls.probe, ROOT / "bindings/host/test/group_barrier.c",
                        "-ldl"], check=True)

    def exercise(self, workers, change, *, skip=0, tail=None, budget=None, opening=False):
        with tempfile.TemporaryDirectory(dir=os.getenv("MDBASE_TEST_DIR", ROOT / "build")) as tmp:
            root = Path(tmp).resolve()
            (root / "mdbase.yaml").write_text('spec_version: "0.3.0"\n')
            notes = root / "notes"
            notes.mkdir()
            count = skip + (tail or (640 if workers == 2 else 1152))
            data = [f"probe:{i:04d}\n".encode() for i in range(count)]
            for i, content in enumerate(data):
                (notes / f"{i}.md").write_bytes(content)
            marker = root / ".mdbase-blood-txn"
            command = [EXE, "-C", root, "--apply", "apply", json.dumps(
                {"ops": [{"op": "create", "path": "New.md", "body": "saved\n"}]})]
            # Each worker sends its own TID and the index it just read.
            # Use packets so one worker can't absorb another's reply.
            parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            with parent, child:
                parent.settimeout(15)
                env = dict(os.environ, LD_PRELOAD=str(self.probe), BLOOD_THREADS=str(budget or workers),
                           MDBASE_BARRIER_SKIP=str(skip),
                           MDBASE_BARRIER_MARKER=str(root if opening else marker), MDBASE_BARRIER_FD=str(child.fileno()),
                           MDBASE_BARRIER_N=str(workers))
                with subprocess.Popen(command, pass_fds=[child.fileno()], env=env,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                    child.close()
                    try:
                        waiting = [struct.unpack("=II", parent.recv(8)) for _ in range(workers)]
                        self.assertEqual(marker.is_dir(), not opening)
                        self.assertEqual(len({tid for tid, _ in waiting}), workers)
                        self.assertEqual(len({i for _, i in waiting}), workers)
                        # All selected reads are waiting on the name check.
                        _, idx = waiting[-1]
                        target = notes / f"{idx}.md"
                        if change == "rewrite":
                            before = target.stat()
                            target.write_bytes(b"other:1234\n")
                            os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
                        elif change == "replace":
                            replacement = root / "replacement"
                            replacement.write_bytes(data[idx])
                            replacement.replace(target)
                        elif change == "grow":
                            target.write_bytes(b"longer than expected\n")
                        elif change == "unlink":
                            target.unlink()
                        elif change == "symlink":
                            external = root / "redirect"
                            external.write_bytes(data[idx])
                            target.unlink()
                            target.symlink_to(external)
                        for _ in waiting:
                            parent.sendall(b"X")
                        out, err = proc.communicate(timeout=20)
                    finally:
                        if proc.poll() is None:
                            proc.kill()
                            proc.wait()
            if change == "none":
                self.assertEqual(proc.returncode, 0, (out, err))
                self.assertIn("ok", json.loads(out))
            else:
                self.assertEqual(proc.returncode, 1, (out, err))
                self.assertEqual(json.loads(out)["error"]["code"], "conflict", out)
            self.assertEqual((root / "New.md").exists(), change == "none")
            checked = subprocess.run([EXE, "-C", root, "status"], capture_output=True, timeout=20)
            self.assertEqual(checked.returncode, 0, checked)
            self.assertFalse(marker.exists())
            self.assertEqual((root / "New.md").exists(), change == "none")
            if change == "unlink":
                self.assertFalse(target.exists())
            else:
                self.assertEqual(target.is_symlink(), change == "symlink")
                self.assertEqual(target.read_bytes(), {"rewrite": b"other:1234\n", "grow": b"longer than expected\n"}
                                 .get(change, data[idx]))

    def test_overlapping_readers(self):
        for workers in (2, 4):
            for change in ("none", "rewrite", "grow", "replace", "unlink", "symlink"):
                with self.subTest(workers=workers, change=change):
                    self.exercise(workers, change)

    def test_cold_readers(self):
        # A two-thread budget still reads the cold folder serially.
        for budget, workers in ((2, 1), (4, 4)):
            for change in ("none", "rewrite", "grow", "replace", "unlink", "symlink"):
                with self.subTest(budget=budget, change=change):
                    self.exercise(workers, change, budget=budget, opening=True)

    def test_opening_tails(self):
        # Fill one group. The final one can have a smaller worker count.
        for tail, readers in ((64, 4), (63, 1), (1, 1)):
            with self.subTest(tail=tail):
                self.exercise(readers, "rewrite", skip=1024, tail=tail, budget=4, opening=True)

    def test_late_batches(self):
        # Reuse the four-reader process with a second batch that needs
        # four, two or one readers respectively.
        for tail, readers in ((1024, 4), (65, 2), (1, 1)):
            with self.subTest(tail=tail):
                self.exercise(readers, "rewrite", skip=4096, tail=tail, budget=4)


if __name__ == "__main__":
    unittest.main()
