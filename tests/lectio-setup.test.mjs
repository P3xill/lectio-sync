import assert from 'node:assert/strict';
import { test } from 'node:test';
import { account, compileFixture, fixture, STATE_KEY, schedule } from './helpers/performance-fixture.mjs';

import { schedulePage } from './helpers/lectio-response.mjs';

const livePage = url => ({ status: 200, ok: true, type: 'basic', url, html: schedulePage(schedule, account, url) });
const loginUrl = 'https://www.lectio.dk/lectio/148/login.aspx';
const frontPageUrl = 'https://www.lectio.dk/lectio/148/forside.aspx';
const timetableUrl = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx?type=elev&elevid=99';

for (const target of ['chrome', 'firefox', 'safari']) {
  const bundle = await compileFixture('src', target, { startup: true });

  test(`${target}: an active Lectio tab keeps focus and setup resumes only from that tab`, async () => {
    const tab = { id: 8, windowId: 1, active: true, url: frontPageUrl };
    const other = { id: 9, url: 'https://www.lectio.dk/lectio/148/SkemaNy.aspx' };
    let injected = false;
    const h = fixture(bundle, {
      state: { lectioAccount: undefined },
      tabs: [tab, other],
      sendMessage: async (id) => {
        if (id === other.id && injected) return { url: other.url, studentId: '99', identityEvidence: 'personal-timetable-v1' };
        if (id === tab.id && !injected) throw new Error('Receiving end does not exist');
      }
    });
    h.browser.tabs.update = h.browser.windows.update = async () => assert.fail('Must not focus the active Lectio tab again');
    let reloads = 0;
    h.browser.tabs.reload = async id => { assert.equal(id, tab.id); reloads++; };
    const started = (await h.send({ type: 'START_LECTIO_SETUP' })).data;
    assert.equal(started.lectioSetupPending, true);
    assert.equal(started.lectioCandidate, undefined);
    assert.equal(reloads, 1);
    injected = true;
    const waiting = (await h.send({ type: 'GET_POPUP_STATE' })).data;
    assert.equal(waiting.lectioSetupPending, true);
    assert.equal(waiting.lectioCandidate, undefined);
    await h.send({ type: 'LECTIO_PAGE_SEEN', url: tab.url, studentId: '42', identityEvidence: 'personal-timetable-v1' }, { url: tab.url, tab });
    assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate?.studentId, '42');
    assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
  });

  test(`${target}: Connect Lectio discovers a signed-in tab before changing tabs`, async () => {
    const h = fixture(bundle, {
      state: { lectioAccount: undefined },
      tabs: [{ id: 1, url: timetableUrl }, { id: 2, url: frontPageUrl }],
      sendMessage: async (id, message) => message.type === 'LECTIO_FETCH_PAGE' ? livePage(message.url) : id === 2 ? {
        url: frontPageUrl, studentId: '42', displayName: 'Sofie Nørgaard-Jensen', identityEvidence: 'personal-timetable-v1'
      } : undefined
    });
    const tabChanges = [];
    const popupStarts = [];
    h.browser.action = { openPopup: async () => { popupStarts.push('open'); } };
    h.browser.tabs.create = async (options) => { tabChanges.push(options); };
    h.browser.tabs.update = async (id) => { tabChanges.push(id); };

    const result = await h.send({ type: 'START_LECTIO_SETUP' });
    assert.equal(result.data.lectioCandidate?.studentId, '42');
    assert.equal(result.data.lectioCandidate.personalTimetable, true);
    assert.equal(result.data.lectioCandidate.displayName, 'Sofie Nørgaard-Jensen');
    assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
    assert.deepEqual(tabChanges, []);
    assert.deepEqual(popupStarts, []);
    assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: result.data.lectioCandidate.token })).ok, true);
    assert.equal(h.data[STATE_KEY].lectioAccount.personalTimetable, true);
    assert.equal(h.data[STATE_KEY].lectioAccount.displayName, 'Sofie Nørgaard-Jensen');
  });

  test(`${target}: sign-in opens the toolbar popup once after a background restart`, async () => {
    const sessionData = {};
    const session = {
      get: async () => structuredClone(sessionData),
      set: async (values) => Object.assign(sessionData, structuredClone(values)),
      remove: async (key) => { delete sessionData[key]; }
    };
    const options = {
      session,
      state: { lectioAccount: undefined },
      tabs: [{ id: 3, url: loginUrl }],
      sendMessage: async () => undefined
    };
    const initial = fixture(bundle, options);
    assert.equal((await initial.send({ type: 'START_LECTIO_SETUP' })).ok, true);

    const resumed = fixture(bundle, options);
    const popups = [];
    const tabsOpened = [];
    resumed.browser.action = { openPopup: async () => { popups.push('toolbar'); } };
    resumed.browser.tabs.create = async (details) => { tabsOpened.push(details.url); };
    const notification = {
      type: 'LECTIO_PAGE_SEEN', url: frontPageUrl, studentId: '42', identityEvidence: 'personal-timetable-v1'
    };
    await resumed.send({ ...notification, studentId: '99' }, { url: frontPageUrl, tab: { id: 4 } });
    assert.equal(popups.length, 0);
    const sender = { url: frontPageUrl, tab: { id: 3 } };
    await Promise.all([resumed.send(notification, sender), resumed.send(notification, sender)]);
    assert.deepEqual(popups, ['toolbar']);
    assert.deepEqual(tabsOpened, []);
    const { lectioCandidate } = (await resumed.send({ type: 'GET_POPUP_STATE' })).data;
    assert.equal(lectioCandidate?.studentId, '42');
    assert.equal(resumed.data[STATE_KEY].lectioAccount, undefined);
  });

  test(`${target}: missed sign-in notification keeps confirmation in the toolbar if popup opening is blocked`, async () => {
    const tab = { id: 3, url: loginUrl };
    const h = fixture(bundle, {
      state: { lectioAccount: undefined },
      tabs: [tab],
      sendMessage: async () => tab.url === frontPageUrl ? {
        url: frontPageUrl, studentId: '42', identityEvidence: 'personal-timetable-v1'
      } : undefined
    });
    const tabsOpened = [];
    const badges = [];
    let popupAttempts = 0;
    h.browser.action = {
      openPopup: async () => { popupAttempts++; throw new Error('Requires user gesture'); },
      setBadgeText: async ({ text }) => { badges.push(text); }
    };
    h.browser.tabs.create = async (details) => { tabsOpened.push(details.url); };
    assert.equal((await h.send({ type: 'START_LECTIO_SETUP' })).ok, true);
    tab.url = frontPageUrl;

    h.tabUpdated(tab.id, { status: 'complete' }, tab);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(popupAttempts, 1);
    assert.deepEqual(tabsOpened, []);
    assert.equal(badges.at(-1), '1');
    assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate?.studentId, '42');
    assert.equal(badges.at(-1), '');
  });

  test(`${target}: reopening setup discovers the signed-in timetable without a page notification`, async () => {
    const discovery = [];
    const tabs = [{ id: 1, url: loginUrl }, { id: 2, url: timetableUrl }];
    const h = fixture(bundle, {
      state: { status: 'not_configured', lectioAccount: undefined, googleCalendarId: undefined },
      tabs,
      sendMessage: async (id, message) => {
        if (message.type === 'LECTIO_FETCH_PAGE') return livePage(message.url);
        discovery.push([id, message.type]);
        if (id === 2) throw new Error('Content script unavailable in the older tab');
        return {
          url: tabs[0].url,
          studentId: tabs[0].url === frontPageUrl ? '42' : undefined,
          identityEvidence: 'personal-timetable-v1'
        };
      }
    });

    assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);
    const expected = [[2, 'LECTIO_DISCOVER_ACCOUNT'], [1, 'LECTIO_DISCOVER_ACCOUNT']];
    assert.deepEqual(discovery.splice(0), expected);
    tabs[0].url = frontPageUrl;

    const { lectioCandidate } = (await h.send({ type: 'GET_POPUP_STATE' })).data;
    assert.deepEqual(discovery, expected);
    assert.equal(lectioCandidate?.studentId, '42');
    assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
    assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: lectioCandidate.token })).ok, true);
    assert.equal(h.data[STATE_KEY].lectioAccount.studentId, '42');
    assert.ok(h.requests.every(request => request.url.startsWith('https://www.lectio.dk/')));
  });
}
