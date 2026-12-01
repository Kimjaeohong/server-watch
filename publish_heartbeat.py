"""Publish a one-file heartbeat without exposing the checkout or the state cache."""
from datetime import datetime, timezone
import json
import os
import re
import subprocess

REF = "refs/heads/watch-heartbeat"


def git(*args, data=None):
    payload = data.encode("utf-8") if data is not None else None
    return subprocess.run(["git", *args], input=payload, stdout=subprocess.PIPE,
                          check=True).stdout.decode("utf-8").strip()


def main():
    env = os.environ
    if (env.get("GITHUB_EVENT_NAME") not in ("schedule", "workflow_dispatch")
            or env.get("GITHUB_REF") != "refs/heads/main" or env.get("WATCH_TEST") != "false"):
        raise SystemExit("Not a real main-branch check.")
    run, attempt = env["GITHUB_RUN_ID"], env["GITHUB_RUN_ATTEMPT"]
    if not re.fullmatch(r"[1-9][0-9]{0,19}", run) or not re.fullmatch(r"[1-9][0-9]{0,8}", attempt):
        raise SystemExit("Invalid attempt identity.")
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    receipt = json.dumps(dict(schema=1, completed_at=stamp, run_id=run, run_attempt=attempt))
    parents = []
    if git("ls-remote", "--heads", "origin", REF):
        git("fetch", "--no-tags", "--depth=1", "origin", REF)
        parents = ["-p", git("rev-parse", "FETCH_HEAD")]
    # Independent of HEAD and the index. A racing push fails instead of overwriting.
    blob = git("hash-object", "-w", "--stdin", data=receipt + "\n")
    tree = git("mktree", data=f"100644 blob {blob}\theartbeat.json\n")
    commit = git("-c", "user.name=github-actions[bot]", "-c",
                 "user.email=41898282+github-actions[bot]@users.noreply.github.com",
                 "commit-tree", tree, *parents, "-m", f"Watch {run}:{attempt}")
    git("push", "origin", f"{commit}:{REF}")
    print(receipt)


if __name__ == "__main__":
    main()
