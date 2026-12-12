import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFixture, account, fixture, STATE_KEY } from './helpers/performance-fixture.mjs';
import { verifiedServer, bioBrick, envelope } from './helpers/verified-server.mjs';

const bundle = await compileFixture();

test('A legacy link-based binding cannot sync or repair before reconfirmation', async () => {
  const h = await verifiedServer(bundle, {
    state: { lectioAccount: { ...account, personalTimetable: undefined } }
  });
  await assert.rejects(h.api.runSync(true), { code: 'LECTIO_IDENTITY_REQUIRED' });
  await assert.rejects(h.api.previewCalendarRepair());
  assert.equal(h.requests.length, 0);
});

test('A verified timetable cannot import a separate dated calendar widget', async () => {
  const extraWidget = bioBrick.replace('class="s2skema"', 'class="other-widget"')
    .replace('absid=123', 'absid=999').replaceAll('Biology', 'Physics');
  const h = await verifiedServer(bundle, {
    state: { lectioAccount: { ...account, personalTimetable: true } },
    schedule: url => {
      const table = envelope(url).match(/<table[\s\S]*<\/table>/)[0];
      const other = table.includes('absid=123') ? extraWidget : '';
      return `<form id="aspnetForm" action="./SkemaNy.aspx">
        <div id="s_m_HeaderContent_MainTitle" data-lectioContextCard="S42">Skema</div>
        ${table}${other}</form>`;
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  assert.deepEqual(h.remote.map(event => event.summary), ['Biology']);
  assert.ok(!(await h.api.getState()).sourceSnapshots['absid:999']);
  assert.equal((await h.api.previewCalendarRepair()).changes.length, 0);
  assert.equal(h.writes().length, 1);
});

test('A legacy content script and a classmate tab cannot offer a candidate', async () => {
  const startup = await compileFixture('src', 'chrome', { startup: true });
  const own = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
  const classmate = own + '?type=elev&elevid=99';
  const h = fixture(startup, { state: { lectioAccount: undefined }, tabs: [] });
  const seen = (url, identityEvidence) => ({ type: 'LECTIO_PAGE_SEEN', url, identityEvidence, studentId: '99' });
  await h.send(seen(own, 'personal-navigation-v1'), { url: own });
  await h.send(seen(classmate, 'personal-timetable-v1'), { url: classmate });
  await h.send(seen(own, 'personal-timetable-v1'), { url: classmate });
  assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);
  assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
});

test('Switching to a classmate after a repair preview invalidates the plan with no writes', async () => {
  let wrongOwner = false;
  const h = await verifiedServer(bundle, {
    schedule: url => wrongOwner ? envelope(url).replace('="S42"', '="S99"') : envelope(url)
  });
  const original = await h.resource({ summary: 'Old lesson' });
  h.remote.push(original);
  const review = await h.api.previewCalendarRepair();
  assert.equal(review.changes.length, 1);
  wrongOwner = true;
  await assert.rejects(h.api.applyCalendarRepair(review.token), { code: 'LECTIO_UNEXPECTED_PAGE' });
  assert.deepEqual(h.remote, [original]);
  assert.equal(h.writes().length, 0);
});

for (const target of ['chrome', 'firefox', 'safari']) {
  test(`${target}: one other owner in a batch stops sync before any calendar access`, async () => {
      const targetBundle = await compileFixture('src', target);
    let matching = 0;
    let mismatching = 0;
    const lectioResponse = url => {
      const request = new URL(url);
      assert.deepEqual([...request.searchParams.keys()], ['week']);
      const week = request.searchParams.get('week');
      const html = envelope(url);
      // The wrong owner has the same numeric ID but a different role.
      if (week === '412026') {
        mismatching += 1;
        return { status: 200, ok: true, type: 'basic', url, html: html.replace('="S42"', '="T42"') };
      }
      matching += 1;
      return { status: 200, ok: true, type: 'basic', url, html };
    };
    const h = fixture(targetBundle, {
      rawLectio: true,
      sendMessage: async (_, message) => lectioResponse(message.url),
      fetch: async url => {
        assert.match(url, /^https:\/\/www\.lectio\.dk\//);
        const page = lectioResponse(url);
        const response = new Response(page.html);
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }
    });
    await assert.rejects(h.api.runSync(true), { code: 'LECTIO_UNEXPECTED_PAGE' });
    assert.ok(matching > 0);
    assert.equal(mismatching, 2, 'The same unexpected week is retried once');
    assert.equal(h.counts.native, 0);
    assert.equal(h.counts.tokens, 0);
    assert.equal(h.requests.filter(request => !request.url.startsWith('https://www.lectio.dk/')).length, 0);
    assert.deepEqual(h.data[STATE_KEY].sourceSnapshots, {});
  });
}

test('A cached timetable from a previous login cannot be confirmed after the live owner changes', async () => {
  const startup = await compileFixture('src', 'chrome', { startup: true });
  const own = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
  const h = fixture(startup, {
    state: { lectioAccount: undefined },
    sessionLectioAccount: { ...account, studentId: '99' }
  });
  await h.send({ type: 'LECTIO_PAGE_SEEN', url: own, identityEvidence: 'personal-timetable-v1', studentId: '42' }, { url: own });
  const { lectioCandidate } = (await h.send({ type: 'GET_POPUP_STATE' })).data;
  const confirmation = await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: lectioCandidate.token });
  assert.equal(confirmation.ok, false);
  assert.equal(confirmation.error.code, 'LECTIO_UNEXPECTED_PAGE');
  assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
  assert.equal(h.requests.length, 2);
  assert.ok(h.requests.every(request => request.url.startsWith(own + '?week=')));
});

test('Disconnect during fresh confirmation cannot restore the old binding', async () => {
  const startup = await compileFixture('src', 'chrome', { startup: true });
  const own = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
  let release, entered;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const h = fixture(startup, {
    state: { lectioAccount: undefined },
    rawLectio: true,
    fetch: async url => {
      entered();
      await wait;
      const response = new Response(envelope(url));
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }
  });
  await h.send({ type: 'LECTIO_PAGE_SEEN', url: own, identityEvidence: 'personal-timetable-v1', studentId: '42' }, { url: own });
  const { lectioCandidate } = (await h.send({ type: 'GET_POPUP_STATE' })).data;
  const confirming = h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: lectioCandidate.token });
  await started;
  assert.equal((await h.send({ type: 'DISCONNECT', target: 'lectio' })).ok, true);
  release();
  assert.equal((await confirming).ok, false);
  assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
  assert.equal(h.data[STATE_KEY].googleCalendarId, undefined);
});

test('A secondary activity page without a matching hold cannot replace the verified title or note', async () => {
  for (const activityHold of [undefined, 'Physics', '23 Bi-v/2']) {
    const h = fixture(bundle, {
      rawLectio: true,
      fetch: async (url, init, { events }) => {
        if (url.startsWith('https://www.lectio.dk/')) {
          const activity = '<div id="NiceFeaturesForAktivitetDialog">'
            + (activityHold ? `<div><b>Hold:</b><span>${activityHold}</span></div>` : '')
            + '<h1 id="activity-title">Activity details</h1><p id="activity-note">Secondary note</p></div>';
          const response = new Response(url.includes('/aktivitet/') ? activity : envelope(url,
            bioBrick.replace('/148/SkemaNy.aspx?absid=123', '/148/aktivitet/aktivitetinfo2.aspx?absid=123')));
          Object.defineProperty(response, 'url', { value: url });
          return response;
        }
        if (init.method === 'POST') {
          const event = JSON.parse(init.body);
          events.push(event);
          return Response.json({ id: event.id });
        }
        return Response.json({ id: 'calendar', items: [] });
      }
    });
    await h.api.runSync(true);
    assert.ok(h.requests.some(request => request.url.includes('/aktivitet/')));
    const matched = activityHold === '23 Bi-v/2';
    assert.equal(h.events[0].summary, matched ? 'Activity details' : 'Biology');
    assert.equal(h.events[0].description.includes('Secondary note'), matched);
  }
});

test('A rate-limited Google write is not retried across a binding change', async () => {
  const h = await verifiedServer(bundle, { setTimeout: callback => queueMicrotask(callback) });
  const nextBinding = {
    ...h.data[STATE_KEY], lectioAccount: { ...account, studentId: '99' }, googleCalendarId: 'other-calendar',
    sourceSnapshots: {}, status: 'ready'
  };
  h.rejectWrite = async () => {
    h.data[STATE_KEY] = structuredClone(nextBinding);
    return Response.json({ error: { message: 'Rate Limit Exceeded' } }, { status: 429 });
  };
  await assert.rejects(h.api.runSync(true));
  assert.equal(h.writes().length, 1, 'Only the already in-flight request may complete');
  assert.deepEqual(h.data[STATE_KEY], nextBinding, 'The old run cannot overwrite the new binding state');
  assert.equal(h.remote.length, 0);
});

test('Connecting after an owner switch does not reuse the previous Google calendar by default', async () => {
  const h = fixture(bundle, {
    state: { calendarReconnectRequired: true, googleCalendarId: undefined, lectioAccount: { ...account, studentId: '99' } },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      assert.doesNotMatch(path, /previous-calendar/);
      if (init.method === 'POST' && path.endsWith('/calendars')) return Response.json({ id: 'new-calendar' });
      return Response.json({ id: 'new-calendar' });
    }
  });
  h.data.lectioSyncOwnedGoogleCalendarV1 = 'previous-calendar';
  const next = await h.api.connectCalendar();
  assert.equal(next.googleCalendarId, 'new-calendar');
  assert.equal(next.calendarReconnectRequired, undefined);
  assert.equal(h.requests.filter(request => request.method === 'POST').length, 1);
});

test('A full reset forgets the binding and requires explicit calendar reconnection', async () => {
  const startup = await compileFixture('src', 'chrome', { startup: true });
  const h = fixture(startup);
  h.data.lectioSyncOwnedGoogleCalendarV1 = 'old-calendar';
  assert.equal((await h.send({ type: 'DISCONNECT', target: 'all' })).ok, true);
  const state = (await h.send({ type: 'GET_POPUP_STATE' })).data;
  assert.equal(state.lectioAccount, undefined);
  assert.equal(state.googleCalendarId, undefined);
  assert.equal(state.calendarReconnectRequired, true);
  assert.equal((await h.send({ type: 'CONNECT_GOOGLE' })).ok, false);
  assert.equal(h.requests.length, 0);
});

test('Safari background sync cannot redirect to a different native calendar', async () => {
  const targetBundle = await compileFixture('src', 'safari');
  const nativeRequests = [];
  const h = fixture(targetBundle, {
    sendNativeMessage: async (_, message) => {
      nativeRequests.push(message);
      if (message.type === 'ENSURE_CALENDAR') return { ok: true, data: { calendarId: 'other-calendar', calendarName: 'Lectio' } };
      return { ok: false, error: 'The Lectio Google calendar is unavailable. Reconnect it in Lectio Sync.' };
    }
  });
  await assert.rejects(h.api.runSync(true));
  assert.deepEqual(nativeRequests.map(m => [m.type, m.calendarId]), [['LIST_EVENTS', 'calendar']]);
  assert.equal(h.data[STATE_KEY].googleCalendarId, 'calendar');
});
