import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PUBLISHER = Path(__file__).with_name("publish_heartbeat.py").resolve()


class PublicationTest(unittest.TestCase):
    def test_real_main_runs_publish_only_the_receipt_without_touching_main(self):
        with tempfile.TemporaryDirectory() as root:
            def cmd(*args, cwd=root, **kw):
                return subprocess.run(args, cwd=cwd, text=True, capture_output=True,
                                      check=True, **kw).stdout.strip()

            cmd("git", "init", "--bare", "remote.git")
            cmd("git", "init", "-b", "main", "work")
            work = Path(root) / "work"
            def git(*args):
                return cmd("git", *args, cwd=work)

            git("config", "user.name", "test")
            git("config", "user.email", "test@example.invalid")
            git("remote", "add", "origin", str(Path(root) / "remote.git"))
            git("commit", "--allow-empty", "-m", "fixture")
            git("push", "origin", "main")
            original = git("rev-parse", "HEAD")
            (work / "local-only").write_text("never publish")
            env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "schedule",
                   "GITHUB_RUN_ID": "17", "GITHUB_RUN_ATTEMPT": "1", "WATCH_TEST": "false"}

            for altered in [{"GITHUB_REF":"refs/heads/other"}, {"WATCH_TEST":"true"},
                            {"GITHUB_EVENT_NAME":"push"}]:
                p = subprocess.run([sys.executable, str(PUBLISHER)], env={**env, **altered},
                                   cwd=work, capture_output=True)
                self.assertNotEqual(p.returncode, 0)
                self.assertEqual(git("ls-remote", "origin", "refs/heads/watch-heartbeat"), "")
            for attempt in ["1", "2"]:
                log = cmd(sys.executable, str(PUBLISHER), cwd=work,
                          env={**env, "GITHUB_RUN_ATTEMPT":attempt})
                git("fetch", "origin", "refs/heads/watch-heartbeat")
                proof = json.loads(git("show", "FETCH_HEAD:heartbeat.json"))
                self.assertEqual(set(proof), {"schema","completed_at","run_id","run_attempt","recent"})
                self.assertEqual([v["run_attempt"] for v in proof["recent"]], ["1"] if attempt == "2" else [])
                self.assertTrue(all(set(v) == {"schema","completed_at","run_id","run_attempt"} for v in proof["recent"]))
                self.assertEqual(proof["run_id"], "17")
                self.assertEqual(proof["run_attempt"], attempt)
                self.assertEqual(proof["schema"], 1)
                self.assertRegex(proof["completed_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
                self.assertIn(proof["completed_at"], log)
                self.assertEqual(git("ls-tree", "--name-only", "FETCH_HEAD"), "heartbeat.json")
            self.assertEqual(git("rev-list", "--count", "FETCH_HEAD"), "2")
            self.assertTrue(git("ls-remote","origin","refs/heads/main").startswith(original))
            self.assertEqual(git("status","--porcelain"), "?? local-only")
