import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { compileFixture } from './helpers/performance-fixture.mjs';

const origin = 'https://www.lectio.dk/lectio/148/';
const own = origin + 'SkemaNy.aspx';
const classmate = own + '?type=elev&elevid=99';
const frontpage = origin + 'forside.aspx';
const links = [
  { href: classmate, textContent: 'Skema' },
  { href: origin + 'logout.aspx', textContent: 'Log ud' }
];
const bundle = await compileFixture('src', 'chrome', { content: true });

function timetableDocument(owner, action = './SkemaNy.aspx') {
  const heading = { getAttribute: () => owner };
  const table = {};
  return {
    title: 'Skema - Lectio - Testskole',
    querySelectorAll: selector => ({
      'form#aspnetForm': [{ contains: node => node === heading || node === table, getAttribute: () => action }],
      '#s_m_HeaderContent_MainTitle': [heading],
      'table.s2skema': [table],
      'a[href]': links
    })[selector] ?? []
  };
}

function content(page, { document = timetableDocument('S99'), returned = own } = {}) {
  const requests = [];
  const notifications = [];
  let handler;
  const testBrowser = { runtime: {
    sendMessage: async message => { notifications.push(message); },
    onMessage: { addListener: callback => { handler = callback; } }
  } };
  const fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    const response = new Response('fixture timetable');
    Object.defineProperty(response, 'url', { value: returned });
    return response;
  };
  class DOMParser {
    parseFromString() { return timetableDocument('S42'); }
  }
  vm.runInNewContext(bundle, { testBrowser, location: new URL(page), document, DOMParser, fetch, URL, Response, TextDecoder, TextEncoder });
  return { requests, notifications, discover: () => handler({ type: 'LECTIO_DISCOVER_ACCOUNT' }) };
}

test('The content script does not use a classmate URL, heading or Skema link as its identity', async () => {
  const h = content(classmate);
  assert.equal((await h.discover()).studentId, undefined);
  assert.equal(h.requests.length, 0);
  assert.equal(h.notifications.length, 0);
});

test('The front page requests the signed-in timetable even if Skema links to a classmate', async () => {
  const h = content(frontpage);
  const result = await h.discover();
  assert.equal(result.studentId, '42');
  assert.equal(result.identityEvidence, 'personal-timetable-v1');
  assert.deepEqual(h.requests.map(r => r.url), [own]);
  assert.equal(h.requests[0].init.redirect, 'error');
  assert.equal(h.notifications[0].studentId, '42');
});

test('The front page rejects a response URL for a classmate', async () => {
  const h = content(frontpage, { returned: classmate });
  assert.equal((await h.discover()).studentId, undefined);
  assert.equal(h.notifications.length, 0);
});
