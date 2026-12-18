import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractScript(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'inline script expected');
  return m[1];
}

function bootShell({ language = 'en-US', onLine = true, fetchImpl }) {
  const html = read('www/index.html');
  const script = extractScript(html);
  const els = new Map();
  const makeEl = (id) => {
    const attrs = {};
    const listeners = {};
    const el = {
      id,
      textContent: '',
      setAttribute: (k, v) => { attrs[k] = v; },
      getAttribute: (k) => attrs[k],
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      click: () => listeners.click && listeners.click()
    };
    els.set(id, el);
    return el;
  };
  for (const id of ['title', 'body', 'retry', 'status', 'lang-toggle']) makeEl(id);

  const timers = [];
  const intervals = [];
  const replaced = [];
  const docEl = { lang: 'en', style: { setProperty: () => {} } };
  const sandbox = {
    window: {
      STORE_APP: { name: 'Theory', url: 'https://theory.vip/' },
      addEventListener: () => {}
    },
    document: {
      title: '',
      documentElement: docEl,
      getElementById: (id) => els.get(id)
    },
    navigator: { language, onLine },
    location: { replace: (u) => replaced.push(u) },
    fetch: fetchImpl,
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return entry; },
    clearTimeout: (entry) => { if (entry) entry.cleared = true; },
    setInterval: (fn, ms) => { const entry = { fn, ms }; intervals.push(entry); return entry; },
    Boolean
  };
  sandbox.window.document = sandbox.document;
  vm.runInNewContext(script, sandbox);
  return { els, timers, intervals, replaced, docEl, sandbox };
}

test('www/index.html and www/offline.html are identical bilingual shells', () => {
  const idx = read('www/index.html');
  const off = read('www/offline.html');
  assert.equal(idx, off, 'www/index.html must match the bilingual www/offline.html shell');
  assert.match(idx, /id="lang-toggle"/);
  assert.match(idx, /Sin conexión/);
});

test('switching language translates the active connection status instead of clearing it', () => {
  const pending = [];
  const { els, timers, docEl } = bootShell({
    language: 'en-US',
    onLine: true,
    fetchImpl: () => new Promise(resolve => pending.push(resolve))
  });
  // Trigger initial 1500ms connect attempt
  timers[0].fn();
  assert.equal(els.get('status').textContent, 'Connecting...');
  assert.equal(els.get('lang-toggle').getAttribute('lang'), 'es');
  els.get('lang-toggle').click();
  assert.equal(docEl.lang, 'es');
  assert.equal(els.get('lang-toggle').getAttribute('lang'), 'en');
  assert.equal(els.get('status').textContent, 'Conectando...');
  assert.equal(els.get('retry').textContent, 'Reintentar');
});

test('consecutive 16-second automatic responses still redirect across 15-second interval probes while superseded failures are ignored', async () => {
  const requests = [];
  const { els, timers, intervals, replaced } = bootShell({
    language: 'en-US',
    onLine: true,
    fetchImpl: () => new Promise((resolve, reject) => requests.push({ resolve, reject }))
  });

  // t=1.5s: initial automatic probe #1 starts
  timers[0].fn();
  assert.equal(requests.length, 1);
  // t=9.5s: 8s timeout fires for probe #1
  timers[1].fn();
  assert.match(els.get('status').textContent, /Cannot reach Theory/);

  // t=15.0s: 15s interval fires automatic probe #2 before probe #1 returns (16s latency)
  assert.equal(intervals.length, 1);
  intervals[0].fn();
  assert.equal(requests.length, 2);
  assert.equal(els.get('status').textContent, 'Connecting...');

  // If probe #1 had failed instead, its stale rejection must not clobber probe #2's Connecting status
  const requestsFail = [];
  const runFail = bootShell({
    language: 'en-US',
    onLine: true,
    fetchImpl: () => new Promise((resolve, reject) => requestsFail.push({ resolve, reject }))
  });
  runFail.timers[0].fn();
  runFail.timers[1].fn();
  runFail.intervals[0].fn();
  requestsFail[0].reject(new Error('late timeout'));
  await Promise.resolve();
  assert.equal(runFail.els.get('status').textContent, 'Connecting...', 'superseded automatic failure must be ignored');

  // t=17.5s: probe #1 succeeds (16s latency) -> MUST still redirect even though probe #2 started at 15s!
  requests[0].resolve();
  await Promise.resolve();
  assert.deepEqual(replaced, ['https://theory.vip/']);

  // t=31.0s: probe #2 also succeeds -> must not double-navigate
  requests[1].resolve();
  await Promise.resolve();
  assert.deepEqual(replaced, ['https://theory.vip/']);
});

test('late fetch success (>8s) still redirects if no newer attempt superseded it, while stale attempts are ignored', async () => {
  const resolvers = [];
  const { els, timers, replaced } = bootShell({
    language: 'en-US',
    onLine: true,
    fetchImpl: () => new Promise(resolve => resolvers.push(resolve))
  });

  // Start attempt #1
  timers[0].fn();
  // Fire 8000ms timeout (status becomes unreachable, trying resets to false, but attemptId is still 1)
  timers[1].fn();
  assert.match(els.get('status').textContent, /Cannot reach Theory/);

  // Late response from attempt #1 arrives before any newer attempt starts -> SHOULD redirect!
  resolvers[0]();
  await Promise.resolve();
  assert.deepEqual(replaced, ['https://theory.vip/']);

  // Now verify stale attempt is ignored if a newer attempt superseded it
  const resolvers2 = [];
  const run2 = bootShell({
    language: 'en-US',
    onLine: true,
    fetchImpl: () => new Promise(resolve => resolvers2.push(resolve))
  });
  run2.timers[0].fn(); // attempt #1
  run2.timers[1].fn(); // 8s timeout -> trying = false
  run2.els.get('retry').click(); // attempt #2 starts (supersedes #1!)
  resolvers2[0](); // stale #1 resolves
  await Promise.resolve();
  assert.deepEqual(run2.replaced, [], 'superseded attempt #1 must not redirect');
  resolvers2[1](); // active #2 resolves
  await Promise.resolve();
  assert.deepEqual(run2.replaced, ['https://theory.vip/']);
});
