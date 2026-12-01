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
const step = (ms, extra) => ({
  name: 'External watch completed', status: 'completed', conclusion: 'success',
  completed_at: iso(ms), ...extra
});
const run = (extra = {}) => ({
  id: 17, run_attempt: 1, path: '.github/workflows/watch.yml',
  head_branch: 'main', event: 'schedule', status: 'completed', updated_at: iso(t + min),
  conclusion: 'success', ...extra
});
const job = (steps, extra) => ({run_id: 17, run_attempt: 1, name: 'watch', steps, ...extra});
const proof = ms => ({key: '17:1', at: ms});

test('only the named completed successful watch step proves a real run', () => {
  const s = script();
  for (const event of ['schedule', 'workflow_dispatch']) {
    assert.equal(s.eligibleRun_(run({event})), true);
  }
  for (const patch of [{head_branch: 'feature'}, {event: 'pull_request'},
    {path: '.github/workflows/other.yml'}, {status: 'queued'}, {id: 0}, {run_attempt: null}]) {
    assert.equal(s.eligibleRun_(run(patch)), false);
  }
  for (const steps of [[], [step(t, {conclusion: 'skipped'})], [step(t, {conclusion: 'failure'})],
    [step(t, {status: 'in_progress'})], [step(t, {name: 'External watch completed (test)'})],
    [step(t, {completed_at: null})], [step(t, {completed_at: 'invalid'})]]) {
    assert.equal(s.markerProof_(run(), [job(steps)]), null);
  }
  for (const patch of [{name: 'test'}, {run_id: 99}, {run_attempt: 2}]) {
    assert.equal(s.markerProof_(run(), [job([step(t)], patch)]), null);
  }
  const p = s.markerProof_(run(), [job([step(t)], {conclusion: 'failure'})]);
  assert.equal(p.at, t);
  assert.equal(p.key, '17:1');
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

const root = 'https://api.github.com/repos/Kimjaeohong/server-watch/actions/';
function response(body, status = 200, headers = {}) {
  return {getResponseCode: () => status, getContentText: () => JSON.stringify(body),
    getAllHeaders: () => headers};
}
function harness() {
  const data = {WATCH_BOT_TOKEN: '12345:fixture-only', WATCH_CHAT_ID: '-100123'};
  const h = {now: t, busy: false, triggers: [], interval: null, runs: [], jobs: {},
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
      if (url.startsWith(root + 'workflows/watch.yml/runs?')) {
        const q = new URL(url).searchParams;
        assert.equal(q.get('branch'), 'main');
        assert.equal(q.get('status'), 'completed');
        if (h.listError) return h.listError();
        return response({total_count: h.runs.length, workflow_runs: h.runs});
      }
      const match = url.startsWith(root) &&
        /^runs\/(\d+)\/attempts\/(\d+)\/jobs\?/.exec(url.slice(root.length));
      assert.ok(match, 'expected an attempt-scoped jobs request');
      const jobs = h.jobs[match[1] + ':' + match[2]];
      return response({total_count: jobs.length, jobs});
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

test('recurrent polling caches final attempts, skips manual test, checks real dispatch/rerun', () => {
  const h = harness();
  h.install();
  h.runs = [run({id: 18, event: 'workflow_dispatch'}), run({event: 'workflow_dispatch'})];
  h.jobs['18:1'] = [job([step(t + min, {conclusion: 'skipped'})], {run_id: 18})];
  h.jobs['17:1'] = [job([step(t + min)])];
  h.tick(5);
  assert.equal(h.state().proof.key, '17:1');
  assert.equal(h.reads.length, 3);
  h.tick(10);
  assert.equal(h.reads.length, 4);
  h.runs = [run({run_attempt: 2, updated_at: iso(t + 14 * min)})];
  h.jobs['17:2'] = [job([step(t + 13 * min)], {run_attempt: 2})];
  h.tick(15);
  assert.equal(h.state().proof.at, t + 13 * min);
  assert.equal(h.messages.length, 0);
});

test('backlog costs at most two jobs per tick and unchecked candidates are revisited', () => {
  const h = harness();
  h.install();
  h.runs = [19, 18, 17].map(id => run({id}));
  for (const id of [19, 18]) h.jobs[id + ':1'] = [job([], {run_id: id})];
  h.jobs['17:1'] = [job([step(t + min)])];
  h.tick(5);
  assert.equal(h.reads.length, 3);
  assert.equal(h.state().api, 'incomplete');
  h.tick(10);
  assert.equal(h.reads.length, 5);
  assert.equal(h.state().proof.key, '17:1');
});

test('quota backoff still evaluates deadline; API restoration is not proof; one recovery', () => {
  const h = harness();
  h.install();
  h.listError = () => response({}, 403, {'X-RateLimit-Remaining': '0',
    'X-RateLimit-Reset': String((t + 40 * min) / 1000)});
  h.tick(5);
  h.tick(30);
  h.tick(35);
  assert.equal(h.reads.length, 1);
  assert.equal(h.state().api, 'quota');
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /API.*한도/);
  h.listError = null;
  h.runs = [run({updated_at: iso(t + 39 * min)})];
  h.jobs['17:1'] = [job([step(t + 26 * min)])];
  h.tick(40);
  assert.equal(h.messages.length, 1);
  h.runs = [run({id: 19, updated_at: iso(t + 42 * min)})];
  h.jobs['19:1'] = [job([step(t + 41 * min)], {run_id: 19})];
  h.tick(45);
  h.tick(50);
  assert.equal(h.messages.length, 2);
  assert.match(h.messages[1], /복구/);
  assert.equal(h.state().announced, false);
});

test('GitHub HTTP, payload and transport failures are not evidence of missing runs', () => {
  for (const fail of [() => response({}, 503), () => response({}),
    () => {throw new Error('sensitive details');}]) {
    const h = harness();
    h.install();
    h.listError = fail;
    h.tick(30);
    assert.equal(h.state().api, 'unavailable');
    assert.match(h.messages[0], /API/);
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
  h.runs = [run({updated_at: iso(t + 35 * min)})];
  h.jobs['17:1'] = [job([step(t + 34 * min)])];
  const accept = h.telegram;
  h.telegram = () => response({ok: false});
  assert.throws(() => h.tick(35), /delivery not confirmed/);
  assert.equal(h.state().proof.at, t + 34 * min);
  assert.equal(h.state().announced, true);
  h.telegram = accept;
  h.tick(65);
  assert.equal(h.messages.length, 2);
  assert.equal(h.state().since, t + 65 * min);
  h.runs = [run({id: 22, updated_at: iso(t + 67 * min)})];
  h.jobs['22:1'] = [job([step(t + 66 * min)], {run_id: 22})];
  h.tick(70);
  h.tick(75);
  assert.equal(h.messages.length, 3);
  assert.match(h.messages[2], /복구/);
});
