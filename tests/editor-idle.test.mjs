import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createCalendar } from '../js/calendar.js';
import { createEditorCheckIns } from '../js/editor-checkins.js';
import { createStorage } from '../js/storage.js';

const root = new URL('../', import.meta.url);
const bundle = await readFile(new URL('vendor/hebcal/hebcal-core.min.js', root), 'utf8');
const calendar = createCalendar(runInNewContext(bundle + '\n;hebcal', { Date, Intl }));
const monday = Date.parse('2026-12-28T17:00:00Z');
const saturday = Date.parse('2026-12-26T17:00:00Z');
const minute = 60000;
const flush = () => new Promise(resolve => setImmediate(resolve));

function editor(t, { hidden = false, now = monday, token = () => 'editor' } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const events = new Map();
  const document = { hidden, addEventListener: (type, fn) => events.set(type, fn) };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(options.method || 'GET');
    return Response.json([]);
  });
  Object.assign(globalThis, { document });
  t.after(() => { delete globalThis.document; });
  const channel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = undefined;
  t.after(() => { globalThis.BroadcastChannel = channel; });
  let auth = 0;
  const storage = createStorage({ getToken() { auth++; return token(); } });
  createEditorCheckIns(storage, calendar, () => {}).start();
  return {
    requests,
    auth: () => auth,
    input(type = 'keydown', isTrusted = true) { events.get(type)({ isTrusted }); },
    hide(hidden) { document.hidden = hidden; events.get('visibilitychange')(); },
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
  };
}

test('visible open grants one check-in, real input sustains minute polling until five idle minutes', async t => {
  const tab = editor(t);
  await flush();
  assert.deepEqual(tab.requests.sort(), ['GET', 'PATCH']);
  await tab.tick(minute);
  tab.input('click', false);
  assert.equal(tab.auth(), 2);
  tab.input('pointerdown');
  tab.input('click');
  await flush();
  assert.equal(tab.requests.length, 4);
  for (let i = 0; i < 4; i++) await tab.tick(minute);
  assert.equal(tab.requests.length, 12);
  await tab.tick(minute);
  await tab.tick(minute);
  assert.equal(tab.auth(), 12);
  tab.input('wheel');
  await flush();
  assert.equal(tab.requests.length, 14);
});

test('hidden open and visibility changes wait for trusted input, including on return', async t => {
  const tab = editor(t, { hidden: true });
  tab.input();
  tab.hide(false);
  await tab.tick(minute);
  assert.equal(tab.auth(), 0);
  tab.input();
  await flush();
  assert.equal(tab.requests.length, 2);
  tab.hide(true);
  await tab.tick(minute);
  tab.hide(false);
  await tab.tick(minute);
  assert.equal(tab.auth(), 2);
  tab.input('touchstart');
  await flush();
  assert.equal(tab.requests.length, 4);
});

test('Shabbos blocks editor auth even with ongoing activity', async t => {
  const tab = editor(t, { now: saturday });
  tab.input();
  await tab.tick(minute);
  tab.input();
  assert.equal(tab.auth(), 0);
  assert.deepEqual(tab.requests, []);
});

for (const pause of ['hide', 'idle', 'Shabbos']) {
  test(`pending tokens cannot send a check-in after ${pause}`, async t => {
    const { start } = calendar.networkQuiet(new Date(saturday));
    const pending = Promise.withResolvers();
    const tab = editor(t, {
      now: pause === 'Shabbos' ? start.getTime() - minute : monday,
      token: () => pending.promise,
    });
    tab.input();
    assert.equal(tab.auth(), 2);
    if (pause === 'hide') tab.hide(true);
    else await tab.tick(pause === 'idle' ? 5 * minute : 2 * minute);
    pending.resolve('editor');
    await flush();
    assert.deepEqual(tab.requests, []);
  });
}

const site = 'https://example.test';
const key = '0123456789abcdef';
const index = { albums: [{ key }] };
const record = { photos: ['photo'] };

async function albumJob(t, event, now) {
  const dir = await mkdtemp(join(tmpdir(), 'editor-idle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['scripts/fetch-albums.mjs', 'js/albums.js', 'js/calendar.js', 'vendor/hebcal/hebcal-core.min.js']) {
    await cp(new URL(file, root), join(dir, file));
  }
  // Run the real CLI in a scratch checkout. Record every attempt synchronously,
  // including requests whose errors the job would normally recover from.
  const preload = `
    import { appendFileSync } from 'node:fs';
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [${now}])); }
      static now() { return ${now}; }
    };
    globalThis.fetch = async url => {
      appendFileSync('requests', url + '\\n');
      if (url.endsWith('/token/anonymous')) return Response.json({ token: 'test' });
      if (url.includes('/boards?')) return Response.json([{ config: { tvs: [] } }]);
      if (url === '${site}/albums/index.json') return Response.json(${JSON.stringify(index)});
      if (url === '${site}/albums/${key}.json') return Response.json(${JSON.stringify(record)});
      throw Error('Unexpected request');
    };
  `;
  const output = join(dir, 'output');
  await promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'scripts/fetch-albums.mjs'], {
    cwd: dir, env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output, SITE_URL: site },
  });
  const calls = await readFile(join(dir, 'requests'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return { dir, calls: calls.trim().split('\n').filter(Boolean), output: await readFile(output, 'utf8') };
}

for (const event of ['schedule', 'push', 'workflow_dispatch']) {
  test(`Shabbos album job on ${event}`, async t => {
    const job = await albumJob(t, event, saturday);
    assert.equal(job.output, 'changed=false\n');
    assert.deepEqual(job.calls, event === 'schedule' ? [] : [`${site}/albums/index.json`, `${site}/albums/${key}.json`]);
    if (event !== 'schedule') {
      assert.deepEqual(JSON.parse(await readFile(join(job.dir, 'albums/index.json'))), index);
      assert.deepEqual(JSON.parse(await readFile(join(job.dir, `albums/${key}.json`))), record);
    }
  });
}

test('weekday album job authenticates, reads the board and detects a removed album', async t => {
  const job = await albumJob(t, 'schedule', monday);
  assert.equal(job.output, 'changed=true\n');
  assert.equal(job.calls.length, 3);
  assert.match(job.calls[0], /\/token\/anonymous$/);
  assert.match(job.calls[1], /\/boards\?id=eq.main/);
  assert.equal(job.calls[2], `${site}/albums/index.json`);
});
