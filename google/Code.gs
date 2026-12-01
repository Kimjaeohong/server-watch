// Standalone Google Apps Script (V8).
const EXPIRY_MS = 30 * 60 * 1000;
const GH_ACTIONS = 'https://api.github.com/repos/Kimjaeohong/server-watch/actions/';
const STATE_KEY = 'WATCHDOG_STATE_V1';
const RUN_PAGE = 30;
const JOB_READS = 2;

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
    const observation = poll_(previous, Date.now());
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
    if (Number.isFinite(s.baseline) && typeof s.announced === 'boolean' && s.seen &&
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
    api: 'waiting', seen: {}, retryAt: 0};
}

function eligibleRun_(r) {
  return r.path === '.github/workflows/watch.yml' && r.head_branch === 'main' &&
    (r.event === 'schedule' || r.event === 'workflow_dispatch') && r.status === 'completed' &&
    Number.isSafeInteger(r.id) && r.id > 0 && Number.isSafeInteger(r.run_attempt) && r.run_attempt > 0;
}

function runKey_(r) { return r.id + ':' + r.run_attempt; }

function markerProof_(run, jobs) {
  for (const job of jobs) {
    if (job.name !== 'watch' || job.run_id !== run.id ||
        (job.run_attempt != null && job.run_attempt !== run.run_attempt)) continue;
    for (const step of job.steps) {
      if (step.name !== 'External watch completed' || step.status !== 'completed' ||
          step.conclusion !== 'success' || typeof step.completed_at !== 'string') continue;
      const at = Date.parse(step.completed_at);
      if (Number.isFinite(at)) return {key: runKey_(run), at: at};
    }
  }
  return null;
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

function poll_(state, now) {
  if (now < state.retryAt) return {api: 'quota', proof: null};
  state.retryAt = 0;
  try {
    const list = github_('workflows/watch.yml/runs?branch=main&status=completed&per_page=' + RUN_PAGE, now);
    if (!Array.isArray(list.workflow_runs) || !Number.isInteger(list.total_count)) throw new Error();
    const floor = Math.max(now - EXPIRY_MS, state.baseline, state.proof ? state.proof.at : 0);
    const runs = list.workflow_runs.filter(eligibleRun_).map(r => {
      const updated = Date.parse(r.updated_at);
      if (!Number.isFinite(updated)) throw new Error();
      return {run: r, key: runKey_(r), updated: updated};
    }).filter(r => r.updated >= floor).sort((a, b) => b.updated - a.updated);

    const prior = state.seen;
    state.seen = {};
    for (const r of runs) {
      if (prior[r.key] === r.updated) state.seen[r.key] = r.updated;
    }
    let reads = 0;
    // A burst may exceed the page or read budget. Do not call that a clean negative.
    let incomplete = list.total_count > RUN_PAGE && list.workflow_runs.length === RUN_PAGE &&
      list.workflow_runs.every(r => Date.parse(r.created_at) >= floor);
    for (const r of runs) {
      if (state.seen[r.key] === r.updated || (state.proof && state.proof.key === r.key)) continue;
      if (reads++ >= JOB_READS) { incomplete = true; break; }
      const result = github_('runs/' + r.run.id + '/attempts/' + r.run.run_attempt + '/jobs?per_page=100', now);
      if (!Array.isArray(result.jobs) || !Number.isInteger(result.total_count)) throw new Error();
      const p = markerProof_(r.run, result.jobs);
      if (!result.jobs.length || (!p && result.total_count > result.jobs.length) || (p && p.at > now)) {
        incomplete = true;
        continue;
      }
      state.seen[r.key] = r.updated;
      if (p && p.at >= floor && (!state.since || p.at > state.since)) return {api: 'ok', proof: p};
    }
    return {api: incomplete ? 'incomplete' : 'ok', proof: null};
  } catch (err) {
    if (err && err.quotaUntil) {
      state.retryAt = err.quotaUntil;
      return {api: 'quota', proof: null};
    }
    return {api: 'unavailable', proof: null};
  }
}

function github_(path, now) {
  let resp;
  try {
    resp = UrlFetchApp.fetch(GH_ACTIONS + path, {method: 'get', muteHttpExceptions: true,
      followRedirects: false, headers: {Accept: 'application/vnd.github+json'}});
  } catch (e) {
    if (/quota|too many times|daily limit/i.test(String(e))) throw {quotaUntil: now + 15 * 60000};
    throw new Error('GitHub fetch unavailable.');
  }
  const code = resp.getResponseCode();
  if (code === 200) return JSON.parse(resp.getContentText());
  const h = {};
  const raw = resp.getAllHeaders();
  Object.keys(raw).forEach(k => { h[k.toLowerCase()] = String(raw[k]); });
  if (code === 429 || (code === 403 && (h['x-ratelimit-remaining'] === '0' ||
      h['retry-after'] || /rate limit/i.test(resp.getContentText())))) {
    const retry = Number(h['retry-after']) * 1000 + now;
    const reset = Number(h['x-ratelimit-reset']) * 1000;
    const until = Math.max(retry || 0, reset || 0);
    throw {quotaUntil: Number.isFinite(until) && until > now ? until : now + 15 * 60000};
  }
  throw new Error('GitHub API unavailable.');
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
  const reasons = {ok: '최근 실제 점검 완료 기록이 없습니다.', quota: 'API 호출 한도로 확인할 수 없습니다.',
    unavailable: 'GitHub API를 조회할 수 없습니다.', incomplete: '조회 범위 내에서 확인을 끝내지 못했습니다.'};
  return tag + '외부 감시 누락: 30분 동안 유효한 완료 증거를 확인하지 못했습니다.\n' +
    reasons[state.api] + '\nOracle 서버 상태는 알 수 없습니다.';
}
