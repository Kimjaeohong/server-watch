"""Probe two SSH banners from GitHub; alert per host without joining distant observations."""
import json
import os
import socket
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

KST = timezone(timedelta(hours=9))
STATE = Path("state/state.json")
NEED_RUNS = 2
MAX_GAP = timedelta(minutes=30)
REALERT = timedelta(hours=6)
TAG = "[ARM 감시 · 외부(GitHub)]"
NAMES = {"HOST_A": "trader-arm2", "HOST_B": "예전 서버(감시 담당)"}


def send(text: str) -> bool:
    token, chat = os.environ.get("WATCH_BOT_TOKEN", ""), os.environ.get("WATCH_CHAT_ID", "")
    if not token or not chat:
        print("telegram not configured")
        return False
    data = urllib.parse.urlencode({"chat_id": chat, "text": text}).encode()
    try:
        with urllib.request.urlopen(f"https://api.telegram.org/bot{token}/sendMessage", data=data, timeout=20) as resp:
            return bool(json.load(resp).get("ok"))
    except Exception as exc:  # noqa: BLE001 - never print the URL (it holds the token)
        print(f"telegram send failed: {type(exc).__name__}")
        return False


def answers(host: str) -> bool:
    for attempt in range(3):
        try:
            with socket.create_connection((host, 22), timeout=10) as sock:
                sock.settimeout(10)
                if sock.recv(8).startswith(b"SSH-"):
                    return True
        except OSError:
            pass
        if attempt < 2:
            time.sleep(10)
    return False


def record(path, now, up, run_id, notify):
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        state = {}
    legacy = state.pop("problem", None)
    problems = state.get("problems", {}) if not legacy else {k: dict(legacy) for k in NAMES}
    before = {k: dict(v) for k, v in problems.items()}
    last = datetime.fromisoformat(state["checked_at"]) if state.get("checked_at") else None
    fresh = last is not None and timedelta(0) <= now - last < MAX_GAP
    same_run = bool(run_id and run_id == state.get("run_id"))
    counts = state.get("misses", {}) if fresh else {}
    counts = {k: 0 if up[k] else min(NEED_RUNS, counts.get(k, 0) + int(not same_run))
              for k in NAMES}
    stamp = now.strftime("%m-%d %H:%M")
    lines = []
    for key in NAMES:
        if up[key] and key in problems:
            prior = problems.pop(key)
            lines.append(f"복구: {NAMES[key]} SSH 응답 ({prior['since']}부터 {stamp}까지)")

    confirmed = [k for k in NAMES if not up[k] and (counts[k] >= NEED_RUNS or k in problems)]
    overdue = [k for k in confirmed if k not in problems or
               now - datetime.fromisoformat(problems[k]["last_alert"]) >= REALERT]
    if overdue:
        if len(confirmed) == len(NAMES):
            lines.append("긴급: 두 서버 모두 SSH 무응답 (" + ", ".join(NAMES.values()) + ")")
            alerted = confirmed
        else:
            alerted = overdue
            for key in alerted:
                prefix = "다시 알림" if key in problems else "문제"
                lines.append(f"{prefix}: {NAMES[key]} SSH 무응답")
        for key in alerted:
            incident = problems.setdefault(key, {"since": stamp})
            incident["last_alert"] = now.isoformat()

    week = now.strftime("%G-W%V")
    weekly = all(up.values()) and now.isoweekday() == 1 and now.hour >= 9 and state.get("last_weekly") != week
    if weekly:
        lines.append("외부 감시 정상 · 두 서버 모두 SSH 응답")
    delivered = not lines or notify(TAG + "\n" + "\n".join(lines))
    if weekly and delivered:
        state["last_weekly"] = week
    state.pop("down_runs", None)
    state.update(checked_at=now.isoformat(timespec="seconds"), run_id=run_id,
                 misses=counts, problems=problems if delivered else before)
    path.parent.mkdir(exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)
    print(json.dumps({"answered": up, "misses": counts, "alerts": len(lines),
                      "delivery_ok": delivered}))
    return 0 if delivered else 1


def main() -> int:
    if os.environ.get("WATCH_MODE") == "--test":
        return 0 if send(f"{TAG}\n시험 알림입니다. 실제 서버의 장애·복구 상태는 바꾸지 않습니다.") else 1
    if not all(os.environ.get(k, "").strip() for k in (*NAMES, "WATCH_BOT_TOKEN", "WATCH_CHAT_ID")):
        print("incomplete watch configuration")
        return 1
    up = {k: answers(os.environ[k]) for k in NAMES}
    return record(STATE, datetime.now(KST), up, os.environ.get("GITHUB_RUN_ID", ""), send)


if __name__ == "__main__":
    raise SystemExit(main())
