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
  h.enable = () => { data.WATCH_GITHUB_PAT = 'fixture-only'; };
  h.posts = [];
  h.slotReads = [];
  h.lookup = () => response({total_count:0, workflow_runs:[]});
  h.post = () => response({workflow_run_id: 100 + h.posts.length});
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
      if (options.method === 'post') {
        assert.equal(url, 'https://api.github.com/repos/Kimjaeohong/server-watch/actions/workflows/watch.yml/dispatches');
        assert.equal(options.headers.Authorization, 'Bearer fixture-only');
        assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
        h.posts.push(JSON.parse(options.payload));
        return h.post();
      }
      if (url.startsWith('https://api.github.com/repos/Kimjaeohong/server-watch/actions/workflows/watch.yml/runs?')) {
        assert.equal(options.method, 'get');
        const q = new URL(url).searchParams;
        assert.equal(q.get('branch'), 'main');
        assert.equal(q.get('event'), 'workflow_dispatch');
        assert.match(q.get('created'), /Z\.\.\d{4}-/);
        h.slotReads.push(url);
        return h.lookup();
      }
      assert.equal(options.headers?.Authorization, undefined);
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

test('one post per slot including repeated ticks, only its first attempt counts', () => {
  const h = harness(); h.install(); h.enable(); h.tick(0); h.tick(0); h.tick(5);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.posts[0], {ref:'main', inputs:{test:false, google_slot:String(t/600000)}});
  h.receipt = receipt(t + min, {run_id:'999'}); h.tick(5);
  assert.equal(h.state().proof, null);
  h.receipt = receipt(t + min, {run_id:'101',run_attempt:'2'}); h.tick(5);
  assert.equal(h.state().proof, null);
  h.receipt = receipt(t + min, {run_id:'101'}); h.tick(5); h.tick(10);
  assert.equal(h.state().proof.key, '101:1');
  assert.equal(h.state().dispatch.matched.id,'101');
  assert.equal(h.posts.length,2);
  assert.equal(h.state().dispatch.pending.length,1);
});

test('ambiguous or rejected POST is reserved before transport and never leaks response', () => {
  for (const code of [0,204,401,403,404,422]) {
    const h = harness(); h.install(); h.enable();
    h.post = () => {
      assert.ok(Number.isInteger(h.state().dispatch.slot));
      if (!code) throw new Error('fixture-only');
      return response({message:'fixture-only'},code);
    };
    h.tick(0); h.tick(5);
    assert.equal(h.posts.length, 1);
    assert.equal(h.messages.length, 1);
    assert.doesNotMatch(JSON.stringify([h.state(), h.messages]), /fixture-only/);
    assert.equal(h.state().dispatch.pending.length,0);
  }
});

const slot = Math.floor(t / 600000);
const taggedRun = (patch = {}) => ({id:71, head_branch:'main', event:'workflow_dispatch',
  created_at:iso(t).replace('.000Z','Z'), display_title:'Google watch ' + slot, ...patch});
const list = (...runs) => response({total_count:runs.length, workflow_runs:runs});
function ambiguous() {
  const h = harness(); h.install(); h.enable(); h.post = () => response({},204);
  h.tick(0); h.tick(4.9);
  assert.equal(h.posts.length,1);
  assert.equal(h.messages.length,0);
  assert.equal(h.slotReads.length,0);
  return h;
}
test('lost response is silent and exact run with receipt restores proof without another POST', () => {
  const h = ambiguous();
  h.lookup=()=>list(taggedRun());
  h.receipt=receipt(t+min,{run_id:'71'});
  h.tick(5); h.tick(6);
  assert.equal(h.posts.length,1); assert.equal(h.slotReads.length,1);
  assert.equal(h.messages.length,0); assert.equal(h.state().proof.key,'71:1');
});
test('found run without a receipt is pending, never proof of successful monitoring', () => {
  const h=ambiguous(); h.lookup=()=>list(taggedRun()); h.tick(5);
  assert.equal(h.messages.length,0); assert.equal(h.state().proof,null);
  assert.equal(h.state().dispatch.pending[0].id,'71');
});
test('confirmed absence across a slot rollover alerts once; unrelated run is not evidence', () => {
  const h=ambiguous(); h.lookup=()=>list(taggedRun({display_title:'Google watch '+(slot+1)}));
  h.post=()=>response({workflow_run_id:72}); h.tick(10); h.tick(15);
  assert.equal(h.messages.length,1); assert.match(h.messages[0],/10분 점검 1회 누락/);
  assert.match(h.messages[0],/12:00/); assert.doesNotMatch(h.messages[0],/unknown_response/);
  assert.equal(h.posts.length,2); assert.equal(h.state().proof,null);
});
test('failed, truncated, malformed or nonunique lookup is not proof of absence; later tick can resolve', () => {
  for(const bad of [()=>response({},503),()=>{throw Error('private');},()=>response({}),
      ()=>response({total_count:1,workflow_runs:[]}),()=>list({}),()=>list(taggedRun(),taggedRun({id:72}))]) {
    const h=ambiguous(); h.lookup=bad; h.tick(5);
    assert.equal(h.messages.length,0); assert.equal(h.state().proof,null);
    h.post=()=>response({workflow_run_id:72}); h.lookup=()=>list(taggedRun()); h.tick(10);
    assert.equal(h.messages.length,0); assert.equal(h.state().dispatch.pending[0].id,'71');
  }
});
test('definitive authorization errors still alert immediately', () => {
  const h=harness();h.install();h.enable();h.post=()=>response({},403);h.tick(0);
  assert.equal(h.messages.length,1);assert.match(h.messages[0],/http_403/);assert.equal(h.slotReads.length,0);
});
test('a newer foreign receipt does not hide an earlier Google receipt', () => {
  const h = harness(); h.install(); h.enable(); h.tick(0); h.tick(10);
  h.receipt = receipt(t+14*min, {run_id:'888', recent:[receipt(t+min,{run_id:'101'}),receipt(t+12*min,{run_id:'102'})]});
  h.tick(15);
  assert.equal(h.state().dispatch.pending.length,0);
  assert.equal(h.state().dispatch.matched.id,'102');
});

test('overdue accepted request is reported once even when other requested runs keep completing', () => {
  const h = harness(); h.install(); h.enable(); h.tick(0); h.tick(10);
  h.receipt = receipt(t+11*min,{run_id:'102'}); h.tick(15); h.tick(20);
  h.receipt = receipt(t+21*min,{run_id:'103'}); h.tick(25); h.tick(30); h.tick(35);
  assert.equal(h.state().dispatch.timeout.id, '101');
  assert.equal(h.state().since, null);
  assert.equal(h.messages.filter(m=>m.includes('101')).length, 1);
});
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
