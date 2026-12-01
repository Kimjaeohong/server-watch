# 외부 감시 자체를 점검하는 Google 타이머

GitHub의 실제 서버 점검과 상태 처리가 성공하면 `main`의 `watch.yml`이 [별도 브랜치의 heartbeat.json](https://raw.githubusercontent.com/Kimjaeohong/server-watch/watch-heartbeat/heartbeat.json)을 갱신합니다. 예약 또는 시험이 아닌 수동 실행만 기록합니다. 파일은 형식 버전, UTC 완료 시각, 실행 번호, 시도 번호뿐입니다. 서버 주소·응답 여부·텔레그램 정보는 공개하지 않습니다. 이 기록은 감시가 돌았다는 뜻이지 서버가 정상이라는 뜻은 아닙니다.

## 설치 및 업데이트

1. Google 독립형 Apps Script(V8)에 [Code.gs](Code.gs)를 넣고 저장합니다. GitHub 커밋만으로 Google 프로젝트가 업데이트되지는 않습니다.
2. 최초 설치 시 스크립트 속성에 `WATCH_BOT_TOKEN`과 숫자형 `WATCH_CHAT_ID`를 저장하고 `installExternalWatch`를 한 번 실행해 승인합니다. 웹 앱 배포나 GitHub 토큰은 필요 없습니다.
3. 업데이트는 같은 프로젝트의 기존 소스만 교체합니다. 기존 5분 트리거, 속성, 알림 이력, 마지막 확인 시각은 유지합니다. 다른 계정에서 중복 설치하지 마세요.

## 동작 및 검증

- 5분마다 공개 파일만 한 번 읽습니다(정상 일정 기준 하루 288회). Actions API, jobs 목록, Oracle 조회는 하지 않습니다. 5분 단위 URL을 사용해 이전 주기의 캐시를 재사용하지 않습니다.
- 누락 기준은 마지막으로 인정한 완료 시각(아직 없으면 설치 시각)부터 30분입니다. 조회 자체의 성공이나 동일 기록은 시간을 연장하지 않습니다. 미래·손상된 기록은 무효입니다. 알림 후에는 누락 판정 뒤에 완료된 새 기록으로만 복구됩니다.
- Telegram은 상태 전환 시에만 보냅니다. 파일 미생성, 조회 한도, 읽기·검증 실패는 서버 장애와 구분합니다. Telegram이 수락한 메시지 번호와 대상 채팅을 확인하며, 전송 실패는 다음 주기에 재시도합니다.
- 운영 대조: `External watch completed` 단계가 출력한 JSON의 `completed_at`, `run_id:run_attempt`를 파일 및 `externalWatchStatus` 로그의 `lastProof`, `attempt`와 비교합니다. 상태 조회 함수는 읽기 전용입니다.
- 로컬 테스트: `node --test google/watchdog.test.cjs`, `python -B -m unittest discover`. 유료 API나 상시 구동 PC는 필요하지 않습니다. Google 트리거, GitHub 호스팅, Telegram 자체 장애까지 전달을 보장하지는 않습니다.
