const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, 'Code.gs'), 'utf8');
function script(globals = {}) {
  const ctx = vm.createContext(globals);
  vm.runInContext(source, ctx);
  return ctx;
}

const t = Date.parse('2026-12-02T03:00:00Z');
const min = 60000;
const iso = ms => new Date(ms).toISOString();
const receipt = (ms, patch = {}) => ({schema: 1, completed_at: iso(ms).replace('.000Z','Z'), run_id: '17', run_attempt: '1', ...patch});
const proof = ms => ({key: '17:1', at: ms});

test('invalid receipts cannot create proof', () => {
  const s = script();
  for (const patch of [{schema: 2}, {run_id: 17}, {run_attempt: '0'}, {completed_at: null},
    {completed_at: '2026-02-31T00:00:00Z'}, {completed_at: iso(t + min).replace('.000Z','Z')}]) {
    assert.throws(() => s.receiptProof_(receipt(t, patch), t));
  }
});

test('startup baseline survives empty polls; deadline is exactly 30 minutes', () => {
  const s = script();
  let st = s.initialState_(t);
  st = s.evaluate_(st, t + 29 * min, proof(t - min), 'ok');
  assert.equal(st.proof, null);
  assert.equal(s.notice_(st), null);
  st = s.evaluate_(st, t + 30 * min - 1, null, 'unavailable');
  assert.equal(st.since, null);
  st = s.evaluate_(st, t + 30 * min, null, 'quota');
  assert.equal(st.since, t + 30 * min);
  assert.equal(st.api, 'quota');
  assert.equal(s.notice_(st), 'missing');
});

test('duplicate receipt, older receipt, future clock and failed reads never buy time', () => {
  const s = script();
  const first = proof(t + min);
  let st = s.evaluate_(s.initialState_(t), t + 2 * min, first, 'ok');
  for (const [p, api] of [[first, 'ok'], [proof(t + 20 * min), 'ok'],
    [{key: '18:1', at: t}, 'ok'], [{key: '19:1', at: t + 25 * min}, 'ok'],
    [null, 'unavailable']]) {
    st = s.evaluate_(st, t + 24 * min, p, api);
    assert.equal(st.proof.at, first.at);
    assert.equal(st.since, null);
  }
  st = s.evaluate_(st, t + 31 * min, first, 'ok');
  assert.equal(s.notice_(st), 'missing');
  assert.equal(st.api, 'ok');
});

test('one incident across cause changes; only fresh post-incident proof can recover it', () => {
  const s = script();
  let st = s.evaluate_(s.initialState_(t), t + 30 * min, null, 'unavailable');
  st = {...st, announced: true}; // accepted Telegram missing notice
  for (const [at, p, api] of [[35, proof(t + 29 * min), 'ok'], [40, null, 'quota'],
    [75, proof(t + 45 * min), 'ok']]) {
    st = s.evaluate_(st, t + at * min, p, api);
    assert.equal(st.since, t + 30 * min);
    assert.equal(s.notice_(st), null);
  }
  st = s.evaluate_(st, t + 80 * min, {key: '20:1', at: t + 79 * min}, 'ok');
  assert.equal(st.since, null);
  assert.equal(s.notice_(st), 'recovered');
  assert.equal(s.notice_({...st, announced: false}), null);
});

const root = 'https://raw.githubusercontent.com/Kimjaeohong/server-watch/watch-heartbeat/heartbeat.json';
function response(body, status = 200, headers = {}) {
  return {getResponseCode: () => status, getContentText: () => JSON.stringify(body),
    getAllHeaders: () => headers};
}
function harness() {
  const data = {WATCH_BOT_TOKEN: '12345:fixture-only', WATCH_CHAT_ID: '-100123'};
  const h = {now: t, busy: false, triggers: [], interval: null, receipt: null,
    reads: [], messages: [], telegram: () => response({ok: true,
      result: {message_id: 1, chat: {id: -100123}}})};
  const props = {getProperty: k => data[k] ?? null,
    setProperty: (k, v) => { data[k] = v; }};
  class Clock extends Date { static now() { return h.now; } }
  const lock = {tryLock: () => !h.busy && (h.busy = true), releaseLock: () => {h.busy = false;}};
  h.s = script({Date: Clock,
    LockService: {getScriptLock: () => lock}, PropertiesService: {getScriptProperties: () => props},
    ScriptApp: {getProjectTriggers: () => h.triggers,
      newTrigger: handler => ({timeBased: () => ({everyMinutes: n => ({create: () => {
        h.interval = n;
        h.triggers.push({getHandlerFunction: () => handler});
      }})})})},
    UrlFetchApp: {fetch(url, options) {
      assert.equal(options.followRedirects, false);
      if (url === 'https://api.telegram.org/bot12345:fixture-only/sendMessage') {
        const body = JSON.parse(options.payload);
        assert.equal(body.chat_id, '-100123');
        h.messages.push(body.text);
        return h.telegram();
      }
      h.reads.push(url);
      assert.equal(url.split('?')[0], root);
      if (h.listError) return h.listError();
      return h.receipt ? response(h.receipt) : response({}, 404);
    }}});
  h.state = () => JSON.parse(data.WATCHDOG_STATE_V1);
  h.tick = n => { h.now = t + n * min; h.s.checkExternalWatch(); };
  h.install = () => h.s.installExternalWatch();
  return h;
}

test('install once, preserve baseline, skip overlapping tick, no installation traffic', () => {
  const h = harness();
  h.install();
  h.now += min;
  h.install();
  assert.equal(h.interval, 5);
  assert.equal(h.triggers.length, 1);
  assert.equal(h.state().baseline, t);
  h.busy = true;
  h.tick(31);
  assert.equal(h.reads.length + h.messages.length, 0);
});

test('one raw GET per tick; legacy API backoff does not suppress the new reader', () => {
  const h = harness(); h.install();
  const old = h.state(); old.retryAt = t + 60 * min;
  h.s.saveState_(h.s.PropertiesService.getScriptProperties(), old);
  h.receipt = receipt(t + min);
  h.tick(5); h.tick(10);
  assert.equal(h.reads.length, 2);
  assert.equal(h.state().proof.at, t + min);
  assert.equal(h.state().proof.key, '17:1');
  h.receipt = receipt(t + 13 * min, {run_attempt:'2'}); h.tick(15);
  assert.equal(h.state().proof.key, '17:2');
  assert.equal(h.state().proof.at, t + 13 * min);
  assert.equal(h.messages.length, 0);
});

test('old or missing files do not reset the clock; only a new receipt resolves an incident', () => {
  const h = harness(); h.install(); h.tick(30);
  assert.equal(h.state().api, 'no_record');
  assert.equal(h.messages.length, 1);
  h.receipt = receipt(t + 26 * min); h.tick(40);
  assert.equal(h.messages.length, 1);
  h.receipt = receipt(t + 41 * min, {run_id:'19'}); h.tick(45); h.tick(50);
  assert.equal(h.messages.length, 2);
  assert.match(h.messages[1], /복구/);
});

test('GitHub HTTP, payload and transport failures are not evidence of missing runs', () => {
  for (const fail of [() => response({}, 503), () => response({}),
    () => {throw new Error('sensitive details');}]) {
    const h = harness();
    h.install();
    h.listError = fail;
    h.tick(30);
    assert.equal(h.state().api, 'unavailable');
    assert.match(h.messages[0], /기록/);
    assert.doesNotMatch(h.messages[0], /sensitive details/);
  }
});

test('failed Telegram acknowledgement is sanitized, unlocked, and retried until accepted', () => {
  for (const fail of [() => response({ok: false}), () => response({ok: true}, 403),
    () => response({ok: true, result: {message_id: 2, chat: {id: -999}}}),
    () => response({ok: true, result: {chat: {id: -100123}}}),
    () => {throw new Error('https://api.telegram.org/bot12345:fixture-only/sendMessage');}]) {
    const h = harness();
    h.install();
    const accept = h.telegram;
    h.telegram = fail;
    assert.throws(() => h.tick(30), /^Error: Telegram delivery not confirmed\.$/);
    assert.equal(h.busy, false);
    assert.equal(h.state().announced, false);
    assert.equal(h.state().since, t + 30 * min);
    h.telegram = accept;
    h.tick(35);
    h.tick(40);
    assert.equal(h.state().announced, true);
    assert.equal(h.messages.length, 2); // one failed attempt, one accepted attempt
  }
});

test('do not retry a failed recovery after its evidence expires', () => {
  const h = harness();
  h.install();
  h.tick(30);
  h.receipt = receipt(t + 34 * min);
  const accept = h.telegram;
  h.telegram = () => response({ok: false});
  assert.throws(() => h.tick(35), /delivery not confirmed/);
  assert.equal(h.state().proof.at, t + 34 * min);
  assert.equal(h.state().announced, true);
  h.telegram = accept;
  h.tick(65);
  assert.equal(h.messages.length, 2);
  assert.equal(h.state().since, t + 65 * min);
  h.receipt = receipt(t + 66 * min, {run_id:'22'});
  h.tick(70);
  h.tick(75);
  assert.equal(h.messages.length, 3);
  assert.match(h.messages[2], /복구/);
});
