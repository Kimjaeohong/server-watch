// Standalone Google Apps Script (V8).
const EXPIRY_MS = 30 * 60 * 1000;
const RECEIPT_URL = 'https://raw.githubusercontent.com/Kimjaeohong/server-watch/watch-heartbeat/heartbeat.json';
const STATE_KEY = 'WATCHDOG_STATE_V1';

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
    const observation = poll_(Date.now());
    const next = evaluate_(previous, Date.now(), observation.proof, observation.api);
    const notice = notice_(next);
    // Keep observation and incident time even if the notification fails.
    saveState_(props, next);
    if (notice) {
      sendNotice_(props, noticeText_(notice, next));
      next.announced = notice === 'missing';
      saveState_(props, next);
    }
  } finally {
    lock.releaseLock();
  }
}

// Safe to run from the editor: no fetch, chat identifier or credentials.
function externalWatchStatus() {
  const s = readState_(PropertiesService.getScriptProperties());
  console.log(JSON.stringify({baseline: new Date(s.baseline).toISOString(),
    lastProof: s.proof && new Date(s.proof.at).toISOString(), attempt: s.proof && s.proof.key,
    api: s.api, missingSince: s.since && new Date(s.since).toISOString(),
    missingNoticeConfirmed: s.announced}));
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
    return {api: 'ok', proof: receiptProof_(JSON.parse(response.getContentText()), now)};
  } catch (e) {
    return result(/quota|too many times|daily limit/i.test(String(e)) ? 'quota' : 'unavailable');
  }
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
