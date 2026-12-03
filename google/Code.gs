// Standalone Google Apps Script (V8).
const EXPIRY_MS = 30 * 60 * 1000;
const RECEIPT_URL = 'https://raw.githubusercontent.com/Kimjaeohong/server-watch/watch-heartbeat/heartbeat.json';
const STATE_KEY = 'WATCHDOG_STATE_V1';
const SLOT_MS = 10 * 60 * 1000;
const RECHECK_MS = 5 * 60 * 1000;
const DISPATCH_URL = 'https://api.github.com/repos/Kimjaeohong/server-watch/actions/workflows/watch.yml/dispatches';

function installExternalWatch() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new Error('Watchdog busy. Retry installation.');
  try {
    const props = PropertiesService.getScriptProperties();
    telegramConfig_(props);
    if (!props.getProperty(STATE_KEY)) saveState_(props, initialState_(Date.now()));
    if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'checkExternalWatch')) {
      ScriptApp.newTrigger('checkExternalWatch').timeBased().everyMinutes(5).create();
    }
  } finally {
    lock.releaseLock();
  }
}

function checkExternalWatch() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const previous = readState_(props);
    const now = Date.now();
    const observation = poll_(now);
    const token = props.getProperty('WATCH_GITHUB_PAT');
    // Before provisioning, keep the existing read-only monitor. Never silently
    // go back to trusting unrelated runs if an active token is removed.
    const primary = Boolean(token || previous.dispatch);
    const proof = primary ? dispatchTick_(props, previous, observation, now, token) : observation.proof;
    const next = evaluate_(previous, now, proof, observation.api);
    const notice = notice_(next);
    // Keep observation and incident time even if the notification fails.
    saveState_(props, next);
    if (notice) {
      sendNotice_(props, noticeText_(notice, next));
      next.announced = notice === 'missing';
      saveState_(props, next);
    }
    if (primary) reportDispatch_(props, next);
  } finally {
    lock.releaseLock();
  }
}

// Safe to run from the editor: no fetch, chat identifier or credentials.
function externalWatchStatus() {
  const props = PropertiesService.getScriptProperties();
  const s = readState_(props);
  console.log(JSON.stringify({baseline: new Date(s.baseline).toISOString(),
    lastProof: s.proof && new Date(s.proof.at).toISOString(), attempt: s.proof && s.proof.key,
    api: s.api, missingSince: s.since && new Date(s.since).toISOString(),
    missingNoticeConfirmed: s.announced, dispatchStatus: s.dispatch ? s.dispatch.status :
      (props.getProperty('WATCH_GITHUB_PAT') ? 'waiting_for_first_tick' : 'waiting_for_token'),
    lastRequest: s.dispatch && s.dispatch.request, lastMatched: s.dispatch && s.dispatch.matched,
    pendingCount: s.dispatch && s.dispatch.pending.length, lastTimeout: s.dispatch && s.dispatch.timeout,
    uncertainCount: s.dispatch ? (s.dispatch.uncertain || []).length : 0,
    lastRecheck: s.dispatch && s.dispatch.lastRecheck}));
}

function readState_(props) {
  const raw = props.getProperty(STATE_KEY);
  if (!raw) throw new Error('Run installExternalWatch first.');
  try {
    const s = JSON.parse(raw);
    if (Number.isFinite(s.baseline) && typeof s.announced === 'boolean' &&
        (s.since === null || Number.isFinite(s.since)) &&
        (s.proof === null || (Number.isFinite(s.proof.at) && /^\d+:\d+$/.test(s.proof.key)))) return s;
  } catch (_) {}
  throw new Error('Unreadable watchdog state. Check Script Properties.');
}

function saveState_(props, state) {
  props.setProperty(STATE_KEY, JSON.stringify(state));
}

function initialState_(now) {
  return {baseline: now, proof: null, since: null, announced: false,
    api: 'waiting'};
}

function receiptProof_(r, now) {
  if (!r || r.schema !== 1 || typeof r.run_id !== 'string' || typeof r.run_attempt !== 'string' ||
      !/^[1-9]\d{0,19}$/.test(r.run_id) || !/^[1-9]\d{0,8}$/.test(r.run_attempt) ||
      typeof r.completed_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.completed_at))
    throw new Error('Invalid receipt.');
  const at = Date.parse(r.completed_at);
  if (!Number.isFinite(at) || at > now || new Date(at).toISOString() !== r.completed_at.replace('Z', '.000Z'))
    throw new Error('Invalid completion time.');
  return {key: r.run_id + ':' + r.run_attempt, at: at};
}

function evaluate_(previous, now, candidate, api) {
  const next = Object.assign({}, previous, {api: api});
  const last = previous.proof;
  if (candidate && candidate.at >= previous.baseline && candidate.at <= now &&
      now - candidate.at < EXPIRY_MS && (!last || (candidate.key !== last.key && candidate.at > last.at)) &&
      (previous.since === null || candidate.at > previous.since)) {
    next.proof = candidate;
    next.since = null;
  }
  const anchor = next.proof ? next.proof.at : next.baseline;
  if (next.since === null && now - anchor >= EXPIRY_MS) next.since = now;
  return next;
}

function notice_(state) {
  if (state.since !== null) return state.announced ? null : 'missing';
  return state.announced ? 'recovered' : null;
}

function poll_(now) {
  const result = api => ({api: api, proof: null});
  try {
    // Cache per five-minute window. The fetch time is never proof of completion.
    const url = RECEIPT_URL + '?slot=' + Math.floor(now / 300000);
    const response = UrlFetchApp.fetch(url, {method: 'get', muteHttpExceptions: true, followRedirects: false});
    const code = response.getResponseCode();
    if (code === 404) return result('no_record');
    if (code === 429) return result('quota');
    if (code !== 200) return result('unavailable');
    const body = JSON.parse(response.getContentText());
    const proof = receiptProof_(body, now);
    const recent = Array.isArray(body.recent) ? body.recent.slice(0, 8).map(r => receiptProof_(r, now)) : [];
    return {api: 'ok', proof: proof, proofs: [proof].concat(recent)};
  } catch (e) {
    return result(/quota|too many times|daily limit/i.test(String(e)) ? 'quota' : 'unavailable');
  }
}

function dispatchTick_(props, state, observation, now, token) {
  const d = state.dispatch || (state.dispatch = {slot: -1, pending: [], status: 'waiting'});
  if (!d.uncertain) d.uncertain = [];
  for (const req of d.uncertain.slice()) {
    req.absent = false; // Notifications must use this tick's successful read, not a cached absence.
    if (now - req.at >= EXPIRY_MS) {
      d.uncertain = d.uncertain.filter(v => v !== req);
      continue; // No trustworthy retrospective verdict; keep the independent 30-minute alarm.
    }
    if (now - req.at < RECHECK_MS || !token) continue;
    const outcome = lookupSlot_(token, req, now);
    d.lastRecheck = {slot:req.slot, at:now, result:outcome.result};
    req.absent = outcome.result === 'absent';
    if (outcome.result === 'found') {
      const recovered = {slot:req.slot, at:req.at, id:outcome.id};
      d.pending.push(recovered);
      if (!d.request || req.slot >= d.request.slot) d.request = recovered;
      if (req.slot === d.slot) d.status = 'accepted';
      d.uncertain = d.uncertain.filter(v => v !== req);
    }
  }
  let newest = null;
  for (const req of d.pending.slice()) {
    const hit = (observation.proofs || []).find(p => p.key === req.id + ':1' &&
      p.at >= Math.floor(req.at / 1000) * 1000 && p.at < req.at + EXPIRY_MS);
    if (hit) {
      d.pending = d.pending.filter(v => v !== req);
      if (!d.matched || hit.at > d.matched.completedAt) {
        d.matched = {id: req.id, slot: req.slot, requestedAt: req.at, completedAt: hit.at};
      }
      if (!newest || hit.at > newest.at) newest = hit;
    } else if (now - req.at >= EXPIRY_MS) {
      d.pending = d.pending.filter(v => v !== req);
      d.timeout = {id: req.id, slot: req.slot, at: now};
    }
  }
  const slot = Math.floor(now / SLOT_MS);
  if (slot <= d.slot) return newest;
  d.slot = slot;
  d.status = 'unknown_response';
  const reserved = {slot:slot, at:now};
  if (token) d.uncertain.push(reserved);
  // Reserve durably BEFORE the POST: a timeout/crash cannot produce a second POST this slot.
  saveState_(props, state);
  if (!token) { d.status = 'missing_token'; return newest; }
  const res = requestRun_(token, slot);
  d.status = res.status;
  if (res.status !== 'unknown_response') d.uncertain = d.uncertain.filter(v => v !== reserved);
  if (res.id) {
    d.request = {id: res.id, at: now, slot: slot};
    d.pending.push(d.request);
  }
  saveState_(props, state);
  return newest;
}

function lookupSlot_(token, req, now) {
  const unknown = {result:'unverified'};
  try {
    const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const range = iso(req.slot * SLOT_MS) + '..' + iso(now);
    const url = DISPATCH_URL.replace(/\/dispatches$/, '/runs') +
      '?branch=main&event=workflow_dispatch&per_page=100&created=' + encodeURIComponent(range);
    const r = UrlFetchApp.fetch(url, {method:'get', followRedirects:false, muteHttpExceptions:true,
      headers:{Accept:'application/vnd.github+json', Authorization:'Bearer ' + token,
        'X-GitHub-Api-Version':'2026-03-10'}});
    if (r.getResponseCode() !== 200) return unknown;
    const body = JSON.parse(r.getContentText()), runs = body.workflow_runs;
    if (!Array.isArray(runs) || body.total_count !== runs.length ||
        !runs.every(v => v && v.event === 'workflow_dispatch' && v.head_branch === 'main' &&
          typeof v.display_title === 'string' && Number.isSafeInteger(v.id) && v.id > 0 &&
          Number.isFinite(Date.parse(v.created_at)))) return unknown;
    const hits = runs.filter(v => v.display_title === 'Google watch ' + req.slot);
    if (!hits.length) return {result:'absent'};
    if (hits.length !== 1 || Date.parse(hits[0].created_at) < Math.floor(req.at/1000)*1000 ||
        Date.parse(hits[0].created_at) > now) return unknown;
    return {result:'found', id:String(hits[0].id)};
  } catch (_) { return unknown; }
}

function requestRun_(token, slot) {
  try {
    const r = UrlFetchApp.fetch(DISPATCH_URL, {method:'post', followRedirects:false, muteHttpExceptions:true,
      contentType:'application/json', headers:{Accept:'application/vnd.github+json',
        Authorization:'Bearer ' + token, 'X-GitHub-Api-Version':'2026-03-10'},
      payload: JSON.stringify({ref:'main', inputs:{test:false, google_slot:String(slot)}})});
    const code = r.getResponseCode();
    if (code !== 200) return {status: code === 204 || code === 408 || code >= 500 ? 'unknown_response' : 'http_' + code};
    const id = JSON.parse(r.getContentText()).workflow_run_id;
    return Number.isSafeInteger(id) && id > 0 ? {status:'accepted', id:String(id)} : {status:'unknown_response'};
  } catch (_) {
    // The response could be lost after acceptance. Never log raw errors, headers, or payloads.
    return {status:'unknown_response'};
  }
}

function reportDispatch_(props, state) {
  const d = state.dispatch;
  const errors = {http_401:'토큰 인증 실패 또는 만료', http_403:'권한 또는 호출 한도 확인 필요',
    http_404:'저장소·워크플로 또는 접근 권한 확인 필요', http_422:'실행 입력 또는 브랜치 오류',
    missing_token:'토큰 속성 없음'};
  const err = d.status !== 'accepted' && d.status !== 'unknown_response' ? d.status : null;
  if (err && d.warned !== err) {
    sendNotice_(props, '[외부 감시 요청 · Google] ' + (errors[err] || '요청 실패') + ' (' + err + ')');
    d.warned = err;
  } else if (!err) {
    d.warned = null;
  }
  for (const req of d.uncertain.filter(v => v.absent)) {
    if (!state.announced) {
      const kst = new Date(req.slot * SLOT_MS + 9*60*60*1000).toISOString().slice(0,16).replace('T',' ');
      sendNotice_(props, '[외부 감시 점검 · Google] ' + kst + ' KST 시작 구간: 10분 점검 1회 누락. ' +
        '재조회 시 해당 GitHub 실행이 없었습니다. 서버 장애를 뜻하지 않습니다.');
    }
    d.uncertain = d.uncertain.filter(v => v !== req);
    saveState_(props, state);
  }
  if (d.timeout && d.timeout.at !== d.timeoutNotified) {
    // The main incident alert already covers a sustained outage.
    if (!state.announced) sendNotice_(props, '[외부 감시 요청 · Google] 30분 안에 완료를 확인하지 못한 실행: ' + d.timeout.id);
    d.timeoutNotified = d.timeout.at;
  }
  saveState_(props, state);
}

function telegramConfig_(props) {
  const token = props.getProperty('WATCH_BOT_TOKEN') || '';
  const chat = props.getProperty('WATCH_CHAT_ID') || '';
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || !/^-?[1-9]\d*$/.test(chat)) {
    throw new Error('Check WATCH_BOT_TOKEN and numeric WATCH_CHAT_ID in Script Properties.');
  }
  return {token: token, chat: chat};
}

function sendNotice_(props, text) {
  const cfg = telegramConfig_(props);
  // UrlFetch exceptions may contain the bot token in the URL. Never rethrow the original.
  try {
    const resp = UrlFetchApp.fetch('https://api.telegram.org/bot' + cfg.token + '/sendMessage',
      {method: 'post', contentType: 'application/json', muteHttpExceptions: true, followRedirects: false,
        payload: JSON.stringify({chat_id: cfg.chat, text: text})});
    if (resp.getResponseCode() === 200) {
      const body = JSON.parse(resp.getContentText());
      const msg = body.result;
      if (body.ok === true && msg && Number.isSafeInteger(msg.message_id) && msg.message_id > 0 &&
          msg.chat && String(msg.chat.id) === cfg.chat) return;
    }
  } catch (_) {}
  throw new Error('Telegram delivery not confirmed.');
}

function noticeText_(notice, state) {
  const tag = '[외부 감시 점검 · Google]\n';
  if (notice === 'recovered') {
    return tag + '외부 감시 복구: 새 실제 점검의 완료를 확인했습니다.\n완료: ' +
      new Date(state.proof.at).toISOString() + ' (UTC)';
  }
  const reasons = {ok: '새로 완료된 점검 기록이 없습니다.', no_record: '공개 완료 기록 파일을 찾을 수 없습니다.',
    quota: '조회 한도로 완료 기록을 확인할 수 없습니다.', unavailable: '완료 기록을 읽거나 검증할 수 없습니다.'};
  return tag + '외부 감시 누락: 30분 동안 유효한 완료 증거를 확인하지 못했습니다.\n' +
    reasons[state.api] + '\nOracle 서버 상태는 알 수 없습니다.';
}
