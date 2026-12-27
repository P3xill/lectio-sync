import assert from 'node:assert/strict';
import { test } from 'node:test';
import { account, compileFixture, fixture, STATE_KEY } from './helpers/performance-fixture.mjs';
import { bioBrick, envelope, verifiedServer } from './helpers/verified-server.mjs';

const chrome = await compileFixture();
const startup = await compileFixture('src', 'chrome', { startup: true });
const covered = {
  lastSuccessAt: '2026-09-29T12:00:00.000Z',
  fullSyncThrough: '2027-01-20T12:00:00.000Z',
  settings: { horizonWeeks: 12 }
};

for (const [label, school, identity, source] of [
  ['classmate sharing a lesson', '148', '43', 'absid:123'],
  ['classmate with another lesson', '148', '43', 'absid:456'],
  ['teacher with same numeric ID', '148', 'teacher:42', 'absid:123'],
  ['another school', '149', '42', 'absid:123']
]) {
  test('Chrome refuses edits and repair for ' + label, async () => {
    const h = await verifiedServer(chrome);
    const foreign = await h.resource({ id: await h.api.stableGoogleEventId(school, identity, source) });
    foreign.extendedProperties.private.sourceId = source;
    h.remote.push(foreign);
    await assert.rejects(h.api.previewCalendarRepair(), { code: 'GOOGLE_AUTH_REQUIRED' });
    await assert.rejects(h.api.runSync(true), { code: 'GOOGLE_AUTH_REQUIRED' });
    assert.equal(h.data[STATE_KEY].calendarReconnectRequired, true);
    assert.equal(h.data[STATE_KEY].googleCalendarId, undefined);
    assert.equal(h.writes().length, 0);
  });
}

test('Recovery checks historical managed events before storing an explicitly selected calendar', async () => {
  const selected = 'other@group.calendar.google.com';
  const h = await verifiedServer(chrome, { calendarId: selected });
  h.remote.push(await h.resource({
    id: await h.api.stableGoogleEventId('148', '99', 'absid:123'),
    start: { dateTime: '2024-01-01T10:00:00+01:00' }
  }));
  await assert.rejects(h.api.connectCalendar(true, selected), { code: 'GOOGLE_AUTH_REQUIRED' });
  assert.equal(h.data[STATE_KEY].googleCalendarId, 'calendar');
  assert.equal(h.writes().length, 0);
});

test('Two Monday-only pages cannot remove a Thursday lesson or propose it for repair', async () => {
  const h = await verifiedServer(chrome, { schedule: url =>
    envelope(url, '<table class="s2skema"><tr><td data-date="2026-09-28"></td></tr></table>') });
  h.remote.push(await h.resource({ start: { dateTime: '2026-10-01T08:00:00+02:00' } }));
  for (let i = 0; i < 2; i++) await assert.rejects(h.api.runSync(true), { code: 'LECTIO_UNEXPECTED_PAGE' });
  await assert.rejects(h.api.previewCalendarRepair(), { code: 'LECTIO_UNEXPECTED_PAGE' });
  assert.deepEqual(h.data[STATE_KEY].sourceSnapshots, {});
  assert.equal(h.writes().length, 0);
});

test('A move to week +8 triggers a full read and one update instead of a delete', async () => {
  const moved = bioBrick.replace('2026-09-30', '2026-11-25').replace('30/9-2026', '25/11-2026');
  const h = await verifiedServer(chrome, { state: covered, schedule: url =>
    envelope(url, new URL(url).searchParams.get('week') === '482026' ? moved : bioBrick.replace(/<a .*?<\/a>/, '')) });
  h.remote.push(await h.resource());
  assert.equal((await h.api.runSync()).deleted, 0);
  assert.equal(h.writes().length, 0);
  const result = await h.api.runSync();
  assert.equal(result.updated, 1);
  assert.equal(result.deleted, 0);
  assert.equal(h.remote[0].start.dateTime, '2026-11-25T08:00:00');
  assert.deepEqual(h.writes().map(r => r.method), ['PUT']);
});

test('A genuinely removed lesson is still deleted after two observations and full coverage', async () => {
  const h = await verifiedServer(chrome, { state: covered, schedule: url => envelope(url, bioBrick.replace(/<a .*?<\/a>/, '')) });
  h.remote.push(await h.resource());
  assert.equal((await h.api.runSync()).deleted, 0);
  assert.equal((await h.api.runSync()).deleted, 1);
  assert.equal(h.remote.length, 0);
});

test('Disabling both title and class removes class data from the calendar payload', async () => {
  const h = await verifiedServer(chrome, { state: { settings: { includeTitle: false, includeClass: false } } });
  await h.api.runSync(true);
  assert.equal(h.remote[0].summary, 'Lectio module');
  assert.doesNotMatch(JSON.stringify(h.remote[0]), /23 Bi-v|Biology/);
});

test('A settings save cannot race a running sync and a later save invalidates full coverage', async () => {
  const h = await verifiedServer(startup, { state: covered });
  let release, signal;
  const started = new Promise(resolve => { signal = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  h.pauseRead = () => { signal(); return blocked; };
  const sync = h.send({ type: 'SYNC_NOW' });
  await started;
  const change = { type: 'UPDATE_SETTINGS', settings: { intervalMinutes: 45, includeTeacher: false } };
  const busy = await h.send(change);
  assert.equal(busy.ok, false);
  release();
  assert.equal((await sync).ok, true);
  assert.equal((await h.send(change)).ok, true);
  assert.equal(h.data[STATE_KEY].settings.intervalMinutes, 45);
  assert.equal(h.data[STATE_KEY].fullSyncThrough, undefined);
});

test('Safari connection passes distinct owner keys for two classmates', async () => {
  const keys = [];
  for (const studentId of ['42', '43']) {
    const h = fixture(await compileFixture('src', 'safari'), {
      state: { lectioAccount: { ...account, studentId }, googleCalendarId: undefined, calendarReconnectRequired: true },
      sendNativeMessage: async (_, message) => {
        keys.push(message.owner);
        return { ok: true, data: { calendarId: 'new', calendarName: 'Lectio' } };
      }
    });
    await h.api.connectCalendar();
  }
  assert.ok(keys.every(key => /^[a-v0-9]{32}$/.test(key)));
  assert.notEqual(keys[0], keys[1]);
});

test('Structured title fallbacks respect class and teacher switches', async () => {
  const { api } = fixture(chrome);
  const source = { ...api.parseLectioSchedule(bioBrick).events[0], title: '23 Bi-v/2 • AA • 30' };
  const settings = { ...(await api.getState()).settings, includeClass: false, includeTeacher: false };
  const event = await api.toCalendarEvent(source, account, settings);
  assert.doesNotMatch(JSON.stringify(event), /23 Bi-v|AA •/);
  const fallback = await api.toCalendarEvent({ ...source, title: source.className }, account, settings);
  assert.equal(fallback.summary, 'Lectio module');
});

test('A calendar left without a Lectio identity cannot be inherited by a new login', async () => {
  const h = fixture(startup, { state: { lectioAccount: undefined, googleCalendarId: 'old' } });
  const url = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
  await h.send({ type: 'LECTIO_PAGE_SEEN', url, studentId: '42', identityEvidence: 'personal-timetable-v1' }, { url });
  const { token } = (await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate;
  assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token })).ok, true);
  assert.equal(h.data[STATE_KEY].googleCalendarId, undefined);
  assert.equal(h.data[STATE_KEY].calendarReconnectRequired, true);
});

test('Safari colour updates address only the selected destination', async () => {
  const calls = [];
  const h = fixture(await compileFixture('src', 'safari'), {
    sendNativeMessage: async (_, message) => { calls.push(message); return { ok: true, data: true }; }
  });
  await h.api.updateCalendarColor('current-calendar', '#007AFF');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'SET_COLOR');
  assert.equal(calls[0].calendarId, 'current-calendar');
});

test('A lesson with an activity ID and a full interval in an undated cell is kept, never deleted', async () => {
  // Since 0.4.4 such an entry is imported from its own interval (observed live
  // as LS-ENTRY ROW.BRICK.LINK-ID.TT.FULL), so it cannot look missing.
  const h = await verifiedServer(chrome, { schedule: url => envelope(url, bioBrick.replace('<a ', '</td><td><a ')) });
  const original = await h.resource();
  h.remote.push(original);
  for (let i = 0; i < 2; i++) assert.equal((await h.api.runSync(true)).deleted, 0);
  assert.equal((await h.api.previewCalendarRepair()).changes.filter(change => change.kind === 'delete').length, 0);
  assert.equal(h.remote.length, 1);
  assert.equal(h.writes().filter(request => request.method === 'DELETE').length, 0);
});

for (const [label, html] of [
  ['nested dated table', bioBrick.replace('<a ', '<table><tr><td data-date="2026-09-30"><a ')
    .replace('</a>', '</a></td></tr></table>')]
]) {
  test('A lesson in an ambiguous ' + label + ' cannot be mistaken for a deletion', async () => {
    const h = await verifiedServer(chrome, { schedule: url => envelope(url, html) });
    h.remote.push(await h.resource());
    await assert.rejects(h.api.previewCalendarRepair(), { code: 'LECTIO_UNEXPECTED_PAGE' });
    await assert.rejects(h.api.runSync(true), { code: 'LECTIO_UNEXPECTED_PAGE' });
    assert.deepEqual(h.data[STATE_KEY].sourceSnapshots, {});
    assert.equal(h.writes().length, 0);
  });
}
