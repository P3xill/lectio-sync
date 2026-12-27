import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFixture, fixture } from './helpers/performance-fixture.mjs';

const bundle = await compileFixture();

test('An undefined identity rejection stops queued writes and rejects the batch', async () => {
  const h = fixture(bundle);
  let checks = 0;
  const operations = ['a', 'b', 'c', 'd'].map(eventId => ({ kind: 'delete', eventId }));
  await assert.rejects(new h.api.GoogleCalendarAdapter().apply('calendar', operations, async () => {
    checks++;
    return Promise.reject(undefined);
  }), reason => reason === undefined);
  assert.equal(checks, 1);
  assert.equal(h.requests.length, 0);
});

test('All mutations including the 409 recovery PUT wait before checking identity', async () => {
  let now = 0;
  const log = [];
  const h = fixture(bundle, {
    now: () => now,
    setTimeout(callback, ms) { now += ms; setImmediate(callback); },
    fetch: async (url, init) => {
      if (!init.method) return Response.json({ id: 'existing', status: 'cancelled', etag: '"old"' });
      log.push([init.method, now]);
      if (init.method === 'POST') return new Response('duplicate', { status: 409 });
      if (init.method === 'PUT') assert.equal(init.headers['If-Match'], '"old"');
      return new Response(null, { status: 204 });
    }
  });
  const result = await new h.api.GoogleCalendarAdapter().apply('calendar', [
    { kind: 'noop', eventId: 'unchanged' },
    { kind: 'insert', event: { id: 'existing', sourceId: 'lesson' } },
    { kind: 'delete', eventId: 'obsolete' }
  ], async () => { log.push(['check', now]); });
  assert.deepEqual(log, [
    ['check', 0], ['POST', 0],
    ['check', 175], ['DELETE', 175],
    ['check', 350], ['PUT', 350]
  ]);
  assert.deepEqual({ ...result }, {
    fetched: 3, inserted: 0, updated: 1, deleted: 1, unchanged: 1,
    completedAt: new Date(350).toISOString()
  });
});

test('A legacy Chromium string token authenticates a calendar write', async () => {
  const h = fixture(bundle, {
    getAuthToken: async () => 'legacy-token',
    fetch: async () => new Response(null, { status: 204 })
  });
  await new h.api.GoogleCalendarAdapter().apply('calendar', [{ kind: 'delete', eventId: 'old' }]);
  assert.equal(h.requests[0].headers.Authorization, 'Bearer legacy-token');
});

test('A request failure during another identity check stops that write', async () => {
  let rejectFirst;
  const h = fixture(bundle, {
    setTimeout: callback => setImmediate(callback),
    fetch: () => rejectFirst ? new Response(null, { status: 204 })
      : new Promise((resolve, reject) => { rejectFirst = reject; })
  });
  let checks = 0;
  const operations = ['a', 'b'].map(eventId => ({ kind: 'delete', eventId }));
  await assert.rejects(new h.api.GoogleCalendarAdapter().apply('calendar', operations, async () => {
    if (++checks === 2) {
      rejectFirst(new Error('first write failed'));
      await new Promise(resolve => setImmediate(resolve));
    }
  }), /first write failed/);
  assert.equal(h.requests.length, 1);
});
