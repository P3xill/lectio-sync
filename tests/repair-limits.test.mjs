import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFixture } from './helpers/performance-fixture.mjs';
import { envelope, verifiedServer } from './helpers/verified-server.mjs';

const safari = await compileFixture('src', 'safari');

async function safariRepair(duplicates) {
  const events = [];
  const batches = [];
  const h = await verifiedServer(safari, {
    sendMessage: async (_, { url }) => ({ ok: true, status: 200, type: 'basic', url, html: envelope(url) }),
    sendNativeMessage: async (_, message) => {
      if (message.type === 'LIST_EVENTS') return { ok: true, data: events };
      if (message.type !== 'APPLY_OPERATIONS') throw new Error('Unexpected native message');
      batches.push(message.operations);
      // One duplicate vanished between listing and EventKit's delete.
      return { ok: true, data: {
        inserted: 0, updated: 0, deleted: duplicates - 1, unchanged: 1,
        fetched: message.operations.length, completedAt: new Date().toISOString()
      } };
    }
  });
  const lesson = await h.desired();
  const content = { ...h.api.toGoogleResource(lesson), colorSupported: false };
  for (let i = 0; i <= duplicates; i++) {
    events.push({ id: 'native-' + i, sourceId: lesson.sourceId, fingerprint: lesson.fingerprint, content });
  }
  return { api: h.api, batches, events };
}

test('Safari repair sends 500 writes without the unchanged event and preserves native counts', async () => {
  const { api, batches, events } = await safariRepair(500);
  const review = await api.previewCalendarRepair();
  assert.equal(review.unchanged, 1);
  assert.equal(review.changes.length, 500);
  assert.equal(batches.length, 0);
  events.reverse(); // EventKit may list the same duplicates in a different order.
  const summary = await api.applyCalendarRepair(review.token);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 500);
  assert.ok(batches[0].every(op => op.kind === 'delete' && op.eventId !== 'native-0'));
  assert.equal(summary.fetched, 501);
  assert.equal(summary.unchanged, 2);
  assert.equal(summary.deleted, 499);
});

test('Safari rejects 501 writes before offering a repair for approval', async () => {
  const { api, batches } = await safariRepair(501);
  await assert.rejects(api.previewCalendarRepair(), /500/);
  assert.equal(batches.length, 0);
});
