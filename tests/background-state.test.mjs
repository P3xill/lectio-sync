import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFixture, fixture, STATE_KEY } from './helpers/performance-fixture.mjs';

const startup = await compileFixture('src', 'chrome', { startup: true });
const url = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';

test('Passive discovery offers the candidate without returning private sync history', async () => {
  const h = fixture(startup, { state: { lectioAccount: undefined }, tabs: [] });
  const reply = await h.send({
    type: 'LECTIO_PAGE_SEEN', url, studentId: '42', identityEvidence: 'personal-timetable-v1'
  }, { url });
  assert.equal(reply.ok, true);
  assert.equal(reply.data, undefined);
  const popup = await h.send({ type: 'GET_POPUP_STATE' });
  assert.equal(popup.data.lectioCandidate.studentId, '42');
  assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
});

test('Discovery reports storage failures instead of treating a responding tab as unavailable', async () => {
  const h = fixture(startup, {
    state: { lectioAccount: undefined },
    sendMessage: async () => {
      h.browser.storage.local.get = async () => { throw new Error('Storage unavailable'); };
      return { url, studentId: '42', identityEvidence: 'personal-timetable-v1' };
    }
  });
  const reply = await h.send({ type: 'GET_POPUP_STATE' });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.message, 'Storage unavailable');
});

test('Settings patches keep existing values for invalid and omitted fields after migration', async () => {
  const h = fixture(startup, { state: {
    settings: { horizonWeeks: 8, intervalMinutes: 45, includeTeacher: false, calendarColor: '#34C759' }
  } });
  const reply = await h.send({ type: 'UPDATE_SETTINGS', settings: {
    intervalMinutes: 0, horizonWeeks: 99, calendarColor: 'blue', includeHomework: true
  } });
  assert.equal(reply.ok, true);
  const saved = h.data[STATE_KEY].settings;
  assert.equal(saved.intervalMinutes, 45);
  assert.equal(saved.horizonWeeks, 12);
  assert.equal(saved.calendarColor, '#34C759');
  assert.equal(saved.includeTeacher, false);
  assert.equal(saved.includeHomework, true);
});
