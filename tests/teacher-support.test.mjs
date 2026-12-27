import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventRequest } from './helpers/verified-server.mjs';
import vm from 'node:vm';
import { build } from 'esbuild';
import { compileFixture, fixture, STATE_KEY, schedule, activity, account } from './helpers/performance-fixture.mjs';

const teacher = { schoolId: '148', teacherId: '42', bindingVersion: 1, personalTimetable: true, connectedAt: account.connectedAt };
const accountBundle = await build({ entryPoints: ['src/core/account.ts'], bundle: true, write: false, format: 'iife', globalName: 'accountApi' });
const context = vm.createContext({ URL });
vm.runInContext(accountBundle.outputFiles[0].text, context);
const api = context.accountApi;
const personalUrl = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
const timetableDoc = ({ owner = 'S42', action = './SkemaNy.aspx', duplicate = false, detached = false } = {}) => {
  const title = { getAttribute: () => owner };
  const table = {};
  const form = {
    contains: node => (node === title && !detached) || node === table,
    getAttribute: () => action
  };
  return { querySelectorAll: selector => ({
    'form#aspnetForm': [form],
    '#s_m_HeaderContent_MainTitle': duplicate ? [title, { getAttribute: () => 'S99' }] : [title],
    'table.s2skema': [table],
  })[selector] ?? [] };
};

test('Only the unique owner header of the signed-in timetable identifies the student or teacher', () => {
  assert.equal(api.personalTimetableAccountFromDocument(timetableDoc(), personalUrl)?.studentId, '42');
  assert.equal(api.personalTimetableAccountFromDocument(timetableDoc({ owner: 'T42' }), personalUrl)?.teacherId, '42');
  for (const owner of ['T', 'T-42', 'T42extra', 'T42&S99', 'T' + '1'.repeat(33)]) {
    assert.equal(api.personalTimetableAccountFromDocument(timetableDoc({ owner }), personalUrl), undefined);
  }
  for (const query of ['elevid=99', 'holdid=99', 'type=elev', 'week=402026&week=412026']) {
    assert.equal(api.personalTimetableAccountFromDocument(timetableDoc(), personalUrl + '?' + query), undefined);
  }
  assert.equal(api.personalTimetableAccountFromDocument(timetableDoc({ duplicate: true }), personalUrl), undefined);
  assert.equal(api.personalTimetableAccountFromDocument(timetableDoc({ detached: true }), personalUrl), undefined);
  assert.equal(api.personalTimetableAccountFromDocument(timetableDoc({ action: './SkemaNy.aspx?elevid=99' }), personalUrl), undefined);
  assert.equal(api.personalTimetableAccountFromDocument({ querySelectorAll: () => [] }, personalUrl), undefined);
  assert.equal(api.schoolNameFromDocument({ title: 'Eleven Test - Skema - Lectio - Test Gymnasium' }), 'Test Gymnasium');
});

for (const target of ['chrome', 'firefox']) {
  const bundle = await compileFixture('src', target);
  test(`${target}: teacher identity persists and event IDs stay distinct from existing student IDs`, async () => {
    const h = fixture(bundle, { state: { lectioAccount: teacher } });
    assert.equal((await h.api.getState()).lectioAccount.teacherId, '42');
    const settings = (await h.api.getState()).settings;
    const source = h.api.parseLectioSchedule(schedule).events[0];
    const studentEvent = await h.api.toCalendarEvent(source, account, settings);
    const teacherEvent = await h.api.toCalendarEvent(source, teacher, settings);
    assert.equal(studentEvent.id, await h.api.stableGoogleEventId('148', '42', source.sourceId));
    assert.notEqual(studentEvent.id, teacherEvent.id);
    h.data[STATE_KEY].lectioAccount = { ...teacher, studentId: '42' };
    assert.equal((await h.api.getState()).lectioAccount, undefined);
  });

  test(`${target}: teacher timetable moves, cancellation and reinstatement update one Google event`, async () => {
    let phase = 'original';
    const h = fixture(bundle, { state: { lectioAccount: teacher }, fetch: async (raw, init, { events }) => {
      if (raw === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture', expires_in: 3600 });
      if (raw.startsWith('https://www.lectio.dk')) {
        const parsed = new URL(raw);
        if (!raw.includes('/aktivitet/')) {
          assert.deepEqual([...parsed.searchParams.keys()], ['week']);
        }
        let html = raw.includes('/aktivitet/') ? activity : schedule;
        if (phase !== 'original') html = html.replace('08:00 til 09:00', '10:00 til 11:00');
        if (phase === 'cancelled') html = html.replace('Mathematics&#10;', 'Aflyst!&#10;Mathematics&#10;');
        const response = new Response(html);
        Object.defineProperty(response, 'url', { value: raw });
        return response;
      }
      return eventRequest(events, raw, init);
    } });
    h.data.lectioSyncFirefoxGoogleRefreshTokenV1 = 'fixture-refresh';
    h.data.lectioSyncOwnedGoogleCalendarV1 = 'calendar';
    assert.equal((await h.api.runSync(true)).inserted, 1);
    const id = h.events[0].id, start = h.events[0].start.dateTime;
    h.events.push({ id: 'unrelated', summary: 'Personal' });
    phase = 'moved';
    assert.equal((await h.api.runSync(true)).updated, 1);
    assert.notEqual(h.events[0].start.dateTime, start);
    assert.equal(h.events[0].id, id);
    phase = 'cancelled';
    assert.equal((await h.api.runSync(true)).updated, 1);
    assert.match(h.events[0].summary, /^AFLYST/);
    assert.equal(h.events[0].transparency, 'transparent');
    phase = 'reinstated';
    assert.equal((await h.api.runSync(true)).updated, 1);
    assert.equal(h.events[0].transparency, 'opaque');
    assert.equal(h.events[0].id, id);
    assert.deepEqual(h.events.slice(1), [{ id: 'unrelated', summary: 'Personal' }]);
    assert.equal(h.requests.filter(r => r.method === 'POST' && r.url.includes('/calendar/v3/')).length, 1);
  });
}
