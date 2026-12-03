# Google이 시작하는 외부 서버 감시

독립형 Google Apps Script의 `checkExternalWatch` 5분 트리거 **하나**가 동작합니다. 공개 완료 파일을 매 주기 한 번 읽고, `WATCH_GITHUB_PAT` 설정 뒤에는 10분 구간당 최대 한 번 `watch.yml`을 `main`에서 실제 모드로 요청합니다. 트리거 지연·정지 시 누락된 구간을 몰아서 호출하지 않습니다. 점검은 GitHub에서 수행하며 서버 응답·Telegram 경보·캐시 규칙은 그대로입니다.

## 설정과 전환

1. 기존 프로젝트에 [Code.gs](Code.gs)를 저장합니다. 최초 설치만 `installExternalWatch`를 실행합니다. 동일 프로젝트 업데이트에는 재설치나 웹 앱 배포가 필요 없습니다. 기존 `WATCH_BOT_TOKEN`, `WATCH_CHAT_ID`를 유지합니다.
2. 사용자가 GitHub에서 만료일이 있는 **fine-grained PAT**를 만듭니다. Resource owner: Kimjaeohong, Only select repositories: **server-watch만**, Repository permissions: **Actions: Read and write** 및 기본 Metadata read. Contents 쓰기, 조직 권한, 다른 저장소는 선택하지 않습니다. 이 권한은 해당 저장소의 Actions를 관리할 수 있으므로 Apps Script 편집자도 제한합니다.
3. Apps Script → 프로젝트 설정 → 스크립트 속성 → `WATCH_GITHUB_PAT`에 직접 넣습니다. 코드·채팅·로그에는 넣지 않습니다. 토큰이 없으면 처음에는 기존 읽기 전용 모드로 남습니다. 한 번 활성화한 뒤에는 토큰을 빼도 임의 실행을 정상으로 인정하지 않습니다.
4. 실제 자동 요청의 `lastRequest.id`와 `lastMatched.id` 및 해당 요청의 `attempt`, `lastProof`를 [공개 완료 기록](https://raw.githubusercontent.com/Kimjaeohong/server-watch/watch-heartbeat/heartbeat.json) 및 Actions 실행과 대조합니다. Actions에서 같은 `Google watch <slot>` 실행이 하나인지 확인합니다. 첫 대조가 끝나면 저장소 Actions **변수** `WATCH_GOOGLE_PRIMARY=true`로 설정해 GitHub 예약 실행의 실제 점검을 건너뜁니다. 수동 실행은 그대로 가능합니다.
5. 긴급 복귀는 이 변수를 먼저 false로 바꿔 GitHub 예약을 복구하고 Google 프로젝트를 이전 읽기 전용 코드로 복원합니다. 토큰 삭제만으로는 읽기 전용 모드로 자동 복귀하지 않습니다. 토큰 교체는 같은 속성 하나만 갱신합니다.

## 중복 방지와 알림

- 잠금 안에서 구간을 영구 기록한 **다음** GitHub로 POST합니다. 같은 구간의 POST를 반복하지 않습니다. 401/403/404/422 등 명시적인 요청 오류는 기존대로 알립니다.
- 실행 번호를 못 받으면 즉시 알리지 않습니다. 최소 5분 뒤 첫 트리거에서 해당 워크플로·브랜치·이벤트의 GitHub 실행 목록을 읽어 정확한 구간 이름을 찾습니다. 있으면 조용히 완료 기록을 기다리고, 목록이 온전하고 해당 실행이 없을 때만 구간 시각과 함께 한 번 알립니다. 조회 오류·불완전한 목록·모호한 매치는 누락으로 단정하지 않고 30분 이내의 다음 트리거에서 다시 확인합니다. 서버에는 추가 요청을 보내지 않습니다. 최근 대조 결과는 `externalWatchStatus`의 `lastRecheck`에서 확인합니다.
- 실제 예약 및 수동 실행(시험 모드 제외)만 완료를 발행합니다. 파일에는 최근 기록 최대 8개도 포함됩니다. Google은 요청한 ID의 최초 시도와 30분 이내 완료 시각만 인정합니다. 다른 실행이나 오래된 파일은 누락 시간을 연장하지 않습니다. 요청이 접수됐다는 사실은 서버 정상이나 완료를 뜻하지 않습니다.
- 정상 시 Telegram 정기 메시지는 없습니다. 30분간 완료 기록 미확인 또는 특정 요청 미확인은 서버 장애와 구분합니다. Google 자체가 꺼지면 이 경로의 요청·알림 모두 멈출 수 있습니다.
- 검증: `node --test google/watchdog.test.cjs`, `python -B -m unittest discover`. 운영 점검은 `externalWatchStatus`로 숫자·시각·상태만 읽습니다. 토큰이나 인증 헤더는 출력하지 않습니다.
