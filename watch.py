"""Outside watch: alert on Telegram when BOTH servers stop answering (they sit in the same Oracle region).

Each server already watches the other (arm-watchdog / old-watch-check). This runs on GitHub's machines every
10 minutes and only covers the case where neither can speak: both SSH ports silent on two runs in a row.
Inputs (repository secrets, never printed): HOST_A, HOST_B, WATCH_BOT_TOKEN, WATCH_CHAT_ID.
State (consecutive failures, open problem, weekly OK) lives in state/state.json, carried between runs by actions/cache.
The probe only opens the SSH port and reads its banner; it never logs in.
"""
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
NEED_RUNS = 2                     # two runs in a row (about 20 minutes) before alerting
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


def main() -> int:
    now = datetime.now(KST)
    stamp = now.strftime("%m-%d %H:%M")
    try:
        state = json.loads(STATE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    if "--test" in os.environ.get("WATCH_MODE", ""):
        ok = send(f"{TAG}\n시험 알림입니다. GitHub 컴퓨터가 10분마다 두 서버의 접속 포트를 확인하고, "
                  f"둘 다 {NEED_RUNS}회 연속 응답이 없으면 여기로 알립니다.")
        print("test message sent" if ok else "test message NOT sent")
        return 0 if ok else 1

    up = {key: answers(os.environ.get(key, "")) for key in NAMES if os.environ.get(key)}
    both_down = len(up) == 2 and not any(up.values())
    state["down_runs"] = state.get("down_runs", 0) + 1 if both_down else 0
    lines = []
    problem = state.get("problem")
    if state["down_runs"] >= NEED_RUNS:
        text = "trader-arm2와 예전 서버 모두 접속 포트가 응답하지 않습니다. 두 서버 사이 감시도 멈췄을 수 있습니다."
        if problem is None:
            problem = {"since": stamp, "last_alert": now.isoformat()}
            lines.append(f"문제: {text}")
        elif now - datetime.fromisoformat(problem["last_alert"]) >= REALERT:
            problem["last_alert"] = now.isoformat()
            lines.append(f"다시 알림: {text} ({problem['since']}부터)")
    elif problem is not None and not both_down:
        alive = ", ".join(NAMES[k] for k, v in up.items() if v)
        lines.append(f"복구: {alive} 응답이 다시 들어옵니다 ({problem['since']}부터 {stamp}까지)")
        problem = None
    # once a week (Monday morning KST) a short "still watching" line, so a silent watcher gets noticed
    week = now.strftime("%G-W%V")
    if now.isoweekday() == 1 and now.hour >= 9 and state.get("last_weekly") != week and problem is None and not both_down:
        lines.append("외부 감시 정상 · " + " · ".join(f"{NAMES[k]} {'응답' if v else '무응답'}" for k, v in up.items()))
        state["last_weekly"] = week

    if lines and not send(TAG + "\n" + "\n".join(lines)):
        problem = state.get("problem")  # retry next run
        if "last_weekly" in state and lines[-1].startswith("외부 감시 정상"):
            state.pop("last_weekly")
    state["problem"] = problem
    state["checked_at"] = now.isoformat(timespec="seconds")
    STATE.parent.mkdir(exist_ok=True)
    STATE.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    # no host names or addresses in the log: only which server answered
    print(json.dumps({"answered": {NAMES[k]: v for k, v in up.items()}, "down_runs": state["down_runs"],
                      "problem": problem is not None, "sent": len(lines)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
