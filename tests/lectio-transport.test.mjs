import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFixture, fixture, schedule } from './helpers/performance-fixture.mjs';

const school = 'https://www.lectio.dk/lectio/148';
const tabUrl = school + '/SkemaNy.aspx';
const safari = await compileFixture('src', 'safari');
const content = await compileFixture('src', 'safari', { content: true });

function signedInTab() {
  return fixture(`
    globalThis.location = { href: ${JSON.stringify(tabUrl)} };
    globalThis.document = { title: 'Lectio', querySelectorAll: () => [] };
    ${content}
  `);
}

test('Safari enriches both activity paths through the content script and reuses the tab', async () => {
  const tab = signedInTab();
  const background = fixture(safari, {
    tabs: [{ id: 1, url: tabUrl.replace('/148/', '/149/') }, { id: 2, url: tabUrl }],
    sendMessage(id, message) {
      assert.equal(id, 2);
      return tab.send(message);
    }
  });
  const { api } = background;
  const fetchPage = api.createLectioPageFetcher();
  for (const page of ['aktivitetinfo2', 'aktivitetforside2']) {
    const { events } = api.parseLectioSchedule(schedule.replace('aktivitetinfo2', page));
    const [event] = await api.enrichActivityDetails(events, '148', fetchPage);
    assert.equal(event.title, 'Matrices');
    assert.equal(tab.requests.at(-1).url, school + '/aktivitet/' + page + '.aspx?absid=123');
    assert.equal(tab.requests.at(-1).cache, 'no-cache');
    assert.equal(tab.requests.at(-1).credentials, 'include');
    assert.equal(tab.requests.at(-1).redirect, 'manual');
    assert.equal(tab.requests.at(-1).referrerPolicy, 'no-referrer');
  }
  assert.equal(background.counts.tabs, 1);
  assert.equal(background.requests.length, 0);
  assert.equal(tab.requests.length, 2);
});

test('Safari rejects invalid activity requests before fetching', () => {
  const tab = signedInTab();
  for (const page of ['aktivitetinfo2', 'aktivitetforside2']) {
    const path = school + '/aktivitet/' + page + '.aspx';
    const valid = path + '?absid=123';
    for (const url of [
      valid.replace('https:', 'http:'), valid.replace('www.', 'other.'),
      valid.replace('www.', 'user@www.'), valid.replace('.dk/', '.dk:8443/'),
      valid.replace('/148/', '/149/'), valid.replace('2.aspx', '3.aspx'),
      valid + '#fragment', valid + '&extra=' + 'x'.repeat(2048),
      path, path + '?absid=abc', path + '?absid=' + '1'.repeat(33), valid + '&absid=456'
    ]) {
      assert.equal(tab.send({ type: 'LECTIO_FETCH_PAGE', url, cache: 'no-cache' }), undefined, url);
    }
  }
  assert.equal(tab.requests.length, 0);
});

test('ISO weeks follow Copenhagen midnight across the year boundary', () => {
  const { api } = fixture(safari);
  for (const [instant, year, week, monday] of [
    ['2021-01-03T22:59:59Z', 2020, 53, '2020-12-28'],
    ['2021-01-03T23:00:00Z', 2021, 1, '2021-01-04'],
    ['2024-12-30T00:00:00Z', 2025, 1, '2024-12-30']
  ]) {
    const result = api.getIsoWeek(new Date(instant));
    assert.equal(result.year, year);
    assert.equal(result.week, week);
    assert.equal(result.monday.toISOString(), monday + 'T00:00:00.000Z');
  }
});
