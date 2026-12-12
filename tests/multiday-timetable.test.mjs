import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `import { parseLectioSchedule } from './src/core/parser'; import { fetchScheduleWeek, uniqueLectioEvents } from './src/core/sync-engine'; globalThis.api = { parseLectioSchedule, fetchScheduleWeek, uniqueLectioEvents };`,
    resolveDir: process.cwd(), loader: 'ts'
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
  define: {
    __TARGET_BROWSER__: '"chrome"', __CHROMIUM_OAUTH_MODE__: '"chrome"',
    __GOOGLE_BRAVE_OAUTH_CLIENT_ID__: '""', __GOOGLE_FIREFOX_OAUTH_CLIENT_ID__: '""',
    __GOOGLE_FIREFOX_OAUTH_CLIENT_SECRET__: '""'
  },
  plugins: [{ name: 'browser-stub', setup(build) {
    build.onResolve({ filter: /^webextension-polyfill$/ }, () => ({ path: 'stub', namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {};', loader: 'js' }));
  } }]
});
const context = vm.createContext({ URL, URLSearchParams, Date, Intl, atob, TextDecoder, TextEncoder });
vm.runInContext(bundle.outputFiles[0].text, context);
const { api } = context;
const account = { schoolId: '148', studentId: '42', bindingVersion: 1, personalTimetable: true, connectedAt: '2027-02-28T00:00:00.000Z' };
const ownUrl = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
const event = (date, time, owner = 'S42') => `<form id="aspnetForm" action="./SkemaNy.aspx">
  <h1 id="s_m_HeaderContent_MainTitle" data-lectiocontextcard="${owner}">Skema</h1>
  <table class="s2skema"><tr><td data-date="${date}">
    <a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=123" data-tooltip="Activity&#10;${time}">Activity</a>
  </td></tr></table></form>`;

test('An explicit multi-day activity keeps both dates, even if its ending hour is earlier', () => {
  const html = event('2027-03-01', '1/3-2027 15:30 til 03/3-2027 08:15');
  const [parsed] = api.parseLectioSchedule(html, ownUrl, account).events;
  assert.equal(parsed.start, '2027-03-01T15:30:00');
  assert.equal(parsed.end, '2027-03-03T08:15:00');
  assert.throws(() => api.parseLectioSchedule(html, ownUrl, { ...account, studentId: '99' }), /owner/);
});

test('A verified next-week continuation retains the original start and stable source ID', async () => {
  const from = '28/2-2027 15:30 til 02/3-2027 08:15';
  const fetchPage = async url => ({
    ok: true, status: 200, type: 'basic', url,
    html: event(url.includes('week=092027') ? '2027-03-01' : '2027-02-28', from)
  });
  const first = await api.fetchScheduleWeek(account, new Date('2027-02-28T12:00:00Z'), fetchPage);
  const next = await api.fetchScheduleWeek(account, new Date('2027-03-01T12:00:00Z'), fetchPage);
  const [only] = api.uniqueLectioEvents([...first, ...next]);
  assert.equal(first.length, 1);
  assert.equal(next.length, 1);
  assert.equal(only.sourceId, 'absid:123');
  assert.equal(only.start, '2027-02-28T15:30:00');
  assert.equal(only.end, '2027-03-02T08:15:00');
});

test('An overlapping activity still requires a verified day cell in the requested week', async () => {
  const fetchPage = async url => ({
    ok: true, status: 200, type: 'basic', url,
    html: event('2027-02-28', '28/2-2027 15:30 til 02/3-2027 08:15')
  });
  await assert.rejects(api.fetchScheduleWeek(account, new Date('2027-03-01T12:00:00Z'), fetchPage), {
    code: 'LECTIO_UNEXPECTED_PAGE'
  });
});

for (const [label, day, time] of [
  ['reversed dates', '2027-03-01', '03/3-2027 08:15 til 1/3-2027 15:30'],
  ['impossible end date', '2027-02-28', '28/2-2027 15:30 til 29/2-2027 08:15'],
  ['displayed after its interval', '2027-03-04', '1/3-2027 15:30 til 03/3-2027 08:15'],
  ['displayed on the exclusive midnight end day', '2027-03-03', '1/3-2027 15:30 til 03/3-2027 00:00'],
  ['reversed same-day hours', '2027-03-01', '1/3-2027 15:30 til 08:15']
]) {
  test(`Malformed timetable still fails safely for ${label}`, () => {
    assert.throws(() => api.parseLectioSchedule(event(day, time), ownUrl, account), /malformed schedule events/);
  });
}
