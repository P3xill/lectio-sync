import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFixture, fixture } from './helpers/performance-fixture.mjs';
import vm from 'node:vm';
import { build } from 'esbuild';

const result = await build({
  stdin: { contents: "export { withBackgroundActivity } from './src/core/background-activity';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'iife', globalName: 'activity', platform: 'browser'
});
function harness() {
  let now = 0;
  let callback;
  let cleared = false;
  const context = vm.createContext({
    Date: { now: () => now },
    setInterval(fn, interval) { assert.equal(interval, 20_000); callback = fn; return 1; },
    clearInterval(id) { assert.equal(id, 1); cleared = true; }
  });
  vm.runInContext(result.outputFiles[0].text, context);
  return {
    run: context.activity.withBackgroundActivity,
    get cleared() { return cleared; },
    async tick(time) { now = time; if (!cleared) callback(); await new Promise(resolve => setImmediate(resolve)); }
  };
}

test('Background activity pulses while work is pending and stops on success', async () => {
  const h = harness();
  let finish;
  let pulses = 0;
  const operation = h.run(() => new Promise(resolve => { finish = resolve; }), async () => { pulses++; });
  await h.tick(20_000);
  await h.tick(40_000);
  assert.equal(pulses, 2);
  finish('synced');
  assert.equal(await operation, 'synced');
  assert.equal(h.cleared, true);
  await h.tick(60_000);
  assert.equal(pulses, 2);
});

test('Background activity does not overlap pending API calls and remains bounded if work hangs', async () => {
  const h = harness();
  let pulses = 0;
  void h.run(() => new Promise(() => {}), () => { pulses++; return new Promise(() => {}); });
  await h.tick(20_000);
  await h.tick(40_000);
  assert.equal(pulses, 1);
  await h.tick(600_000);
  assert.equal(h.cleared, true);
});

test('Failed syncs stop activity and a failed pulse does not change the sync outcome', async () => {
  const h = harness();
  let fail;
  const failure = new Error('sync failed');
  let attempts = 0;
  const operation = h.run(() => new Promise((resolve, reject) => { fail = reject; }), async () => {
    attempts++;
    throw new Error('browser unavailable');
  });
  await h.tick(20_000);
  assert.equal(attempts, 1);
  await h.tick(40_000);
  assert.equal(attempts, 2);
  fail(failure);
  await assert.rejects(operation, error => error === failure);
  assert.equal(h.cleared, true);
});

test('Firefox keeps a pending background sync active after the sender closes', { timeout: 5000 }, async t => {
  const bundle = await compileFixture('src', 'firefox', { startup: true });
  t.mock.timers.enable({ apis: ['setInterval'] });
  let started, finish;
  const fetching = new Promise(resolve => { started = resolve; });
  const page = new Promise(resolve => { finish = resolve; });
  const h = fixture(bundle, { tabs: [], fetch: () => { started(); return page; } });
  const pulse = t.mock.method(h.browser.runtime, 'getPlatformInfo');
  const { port1: popup, port2: background } = new MessageChannel();
  const settled = new Promise(resolve => {
    background.once('message', message => resolve(h.send(message)));
  });
  popup.postMessage({ type: 'SYNC_NOW' });
  await fetching;
  background.ref();
  popup.close();
  await new Promise(resolve => background.once('close', resolve));
  t.mock.timers.tick(20_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pulse.mock.callCount(), 1);
  finish(new Response('Sign in', { status: 401 }));
  assert.equal((await settled).ok, false);
  t.mock.timers.tick(20_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pulse.mock.callCount(), 1);
});
