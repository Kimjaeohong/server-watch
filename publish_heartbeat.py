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
    current = dict(schema=1, completed_at=stamp, run_id=run, run_attempt=attempt)
    recent = []
    parents = []
    if git("ls-remote", "--heads", "origin", REF):
        git("fetch", "--no-tags", "--depth=1", "origin", REF)
        parents = ["-p", git("rev-parse", "FETCH_HEAD")]
        prior = json.loads(git("show", "FETCH_HEAD:heartbeat.json"))
        for item in [prior, *prior.get("recent", [])][:8]:
            if (item.get("schema") == 1 and re.fullmatch(r"[1-9][0-9]{0,19}", str(item.get("run_id", "")))
                    and re.fullmatch(r"[1-9][0-9]{0,8}", str(item.get("run_attempt", "")))
                    and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", str(item.get("completed_at", "")))):
                recent.append({k: item[k] for k in current})
    receipt = json.dumps(dict(current, recent=recent))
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
