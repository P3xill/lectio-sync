// Regressions for "Lectio returned an unexpected page." during timetable
// confirmation and multi-week sync. All Lectio pages here are synthetic.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { account, compileFixture, fixture, STATE_KEY } from './helpers/performance-fixture.mjs';
import { verifiedServer } from './helpers/verified-server.mjs';

const ownUrl = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
const CURRENT_WEEK = '402026'; // The fixture clock is Wednesday 2026-09-30.

function weekDates(week) {
  const jan4 = new Date(Date.UTC(Number(week.slice(2)), 0, 4));
  const monday = new Date(jan4.getTime() + ((Number(week.slice(0, 2)) - 1) * 7 - ((jan4.getUTCDay() || 7) - 1)) * 86400000);
  return Array.from({ length: 5 }, (_, day) => new Date(monday.getTime() + day * 86400000).toISOString().slice(0, 10));
}

/** A personal timetable page with a separate row of undated entries above the dated day columns. */
function timetable({ week = CURRENT_WEEK, owner = 'S42', rowEntries = '', cells = {} } = {}) {
  return `<form id="aspnetForm" action="./SkemaNy.aspx">
    <div id="s_m_HeaderContent_MainTitle" data-lectioContextCard="${owner}">Eleven Test Elev, 2x - Skema</div>
    <table class="s2skema">
      <tr><td class="s2module-info">${rowEntries}</td></tr>
      <tr>${weekDates(week).map(date => `<td data-date="${date}">${cells[date] ?? ''}</td>`).join('')}</tr>
    </table></form>`;
}

const lesson = (id, date, from = '08:00', to = '09:00', title = 'Biology') => {
  const [y, m, d] = date.split('-').map(Number);
  return `<a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=${id}" data-tooltip="${title}&#10;${d}/${m}-${y} ${from} til ${to}&#10;Hold: 2x Bi">${title}</a>`;
};
const rowEntry = (tooltip, attrs = '') => `<a class="s2skemabrik s2brik"${attrs} data-tooltip="${tooltip}">Fællesarrangement</a>`;

// --- 1. "← Tilbage" followed by a late timetable detection ------------------

const startup = {};
for (const target of ['chrome', 'firefox', 'safari']) startup[target] = await compileFixture('src', target, { startup: true });

function sessionStore() {
  const data = {};
  return { data, get: async key => ({ [key]: data[key] }), set: async values => { Object.assign(data, values); }, remove: async key => { delete data[key]; } };
}

function setupFixture(target, { lectioAccount, session, respond }) {
  const tab = { id: 1, url: ownUrl, active: true };
  const page = url => {
    const reply = respond?.(url) ?? { html: timetable() };
    return { status: reply.status ?? 200, ok: (reply.status ?? 200) === 200, type: 'basic', url: reply.url ?? url, html: reply.html };
  };
  const h = fixture(startup[target], {
    state: { lectioAccount, googleCalendarId: undefined, status: 'not_configured' },
    tabs: [tab], session, rawLectio: true,
    sendMessage: async (_id, message) => message.type === 'LECTIO_FETCH_PAGE'
      ? page(message.url)
      : { url: ownUrl, studentId: '42', displayName: 'Test Elev', identityEvidence: 'personal-timetable-v1' },
    fetch: async url => {
      const reply = page(url);
      const response = new Response(reply.html, { status: reply.status });
      Object.defineProperty(response, 'url', { value: reply.url });
      return response;
    }
  });
  h.browser.action = { openPopup: async () => {}, setBadgeText: async () => {} };
  return { h, tab };
}

const lateNotice = { type: 'LECTIO_PAGE_SEEN', url: ownUrl, studentId: '42', identityEvidence: 'personal-timetable-v1' };

for (const [who, lectioAccount] of [['new user', undefined], ['upgraded user with a legacy binding', { ...account, personalTimetable: undefined }]]) {
  for (const target of ['chrome', 'firefox', 'safari']) {
    test(`${target}, ${who}: Back keeps a suggested timetable dismissed until setup is started again`, async () => {
      const session = sessionStore();
      const { h, tab } = setupFixture(target, { lectioAccount, session });
      const started = (await h.send({ type: 'START_LECTIO_SETUP' })).data;
      assert.equal(started.lectioCandidate?.studentId, '42');

      await h.send({ type: 'CANCEL_LECTIO_CONFIRMATION' });
      // The Lectio tab reports the timetable after the user pressed Back.
      await h.send(lateNotice, { url: ownUrl, tab });
      assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);
      assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);

      // The background worker restarts while the popup is closed.
      const restarted = setupFixture(target, { lectioAccount, session }).h;
      await restarted.send(lateNotice, { url: ownUrl, tab });
      assert.equal((await restarted.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);

      // Only an explicit new setup offers it again.
      const again = (await restarted.send({ type: 'START_LECTIO_SETUP' })).data;
      assert.equal(again.lectioCandidate?.studentId, '42');
      assert.equal(h.data[STATE_KEY].lectioAccount?.personalTimetable, undefined);
      assert.equal(restarted.data[STATE_KEY].lectioAccount?.personalTimetable, undefined);
    });
  }
}

// --- 2. Confirmation verifies the owner, not every module -------------------

async function confirm(target, respond) {
  const { h } = setupFixture(target, { lectioAccount: undefined, session: sessionStore(), respond });
  const started = (await h.send({ type: 'START_LECTIO_SETUP' })).data;
  assert.ok(started.lectioCandidate, 'setup must offer the timetable');
  const result = await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: started.lectioCandidate.token });
  return { h, result };
}

const unknownRowEntry = rowEntry('Nytår');
const withWeek = url => new URL(url).searchParams.get('week');

const accepted = {
  'an entry in the undated row that cannot be read': url => ({ html: timetable({ week: withWeek(url), rowEntries: unknownRowEntry }) }),
  'a verified week whose final URL has no week parameter': () => ({ url: ownUrl, html: timetable({ week: CURRENT_WEEK }) }),
  'a verified, empty holiday week without week parameter': () => ({ url: ownUrl, html: timetable({ week: CURRENT_WEEK }) })
};
const rejected = {
  'no week parameter and dates from another week': () => ({ url: ownUrl, html: timetable({ week: '412026' }) }),
  'an explicit, different week parameter': () => ({ url: `${ownUrl}?week=412026`, html: timetable({ week: '412026' }) }),
  'an explicit, different week with the requested dates': () => ({ url: `${ownUrl}?week=412026`, html: timetable({ week: CURRENT_WEEK }) }),
  "a classmate's timetable": url => ({ html: timetable({ week: withWeek(url), owner: 'S99' }) }),
  'a teacher with the same number': url => ({ html: timetable({ week: withWeek(url), owner: 'T42' }) }),
  'another school': url => ({ url: url.replace('/148/', '/149/'), html: timetable({ week: withWeek(url) }) }),
  'another person viewed by URL': url => ({ url: `${url}&type=elev&elevid=99`, html: timetable({ week: withWeek(url) }) }),
  'the login page': () => ({ url: 'https://www.lectio.dk/lectio/148/login.aspx', html: '<form>Log ind med MitID</form>' }),
  'a truncated response without the owner': url => ({ html: timetable({ week: withWeek(url) }).replace(/<div id="s_m_HeaderContent_MainTitle"[\s\S]*$/, '') })
};

for (const target of ['chrome', 'firefox', 'safari']) {
  for (const [label, respond] of Object.entries(accepted)) {
    test(`${target}: confirmation accepts ${label}`, async () => {
      const { h, result } = await confirm(target, respond);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.equal(h.data[STATE_KEY].lectioAccount.personalTimetable, true);
      assert.equal(h.data[STATE_KEY].lectioAccount.studentId, '42');
    });
  }
  for (const [label, respond] of Object.entries(rejected)) {
    test(`${target}: confirmation rejects ${label}`, async () => {
      const { h, result } = await confirm(target, respond);
      assert.equal(result.ok, false);
      assert.equal(h.data[STATE_KEY].lectioAccount, undefined);
    });
  }
}

// --- 3. Undated entries without activity ID in a later week ------------------

const core = await compileFixture();
const { parseLectioSchedule } = (await verifiedServer(core)).api;
const parse = (options) => parseLectioSchedule(timetable(options), `${ownUrl}?week=${options.week ?? CURRENT_WEEK}`, account);

test('Known undated entries without activity ID are counted, not imported', () => {
  const full = parse({ rowEntries: rowEntry('Fællesarrangement&#10;30/9-2026 10:00 til 12:00'), cells: { '2026-09-30': lesson(123, '2026-09-30') } });
  assert.equal(full.events.length, 1);
  assert.equal(full.untrackedMarkers, 1);
  const dateClock = parse({ rowEntries: rowEntry('Fællesarrangement&#10;1/10-2026 10:00') });
  assert.equal(dateClock.events.length, 0);
  assert.equal(dateClock.untrackedMarkers, 1);
  // Observed live 14/12-2026: LS-ENTRY ROW.BRICK.NO-LINK.TT.DATE ×6 (all-day markers).
  const allDay = parse({ rowEntries: Array.from({ length: 5 }, (_, day) => rowEntry(`Juleferie&#10;${28 + day > 30 ? day - 2 : 28 + day}/${28 + day > 30 ? 10 : 9}-2026`)).join(''),
    cells: { '2026-09-30': lesson(123, '2026-09-30') } });
  assert.equal(allDay.events.length, 1);
  assert.equal(allDay.untrackedMarkers, 5);
  // Observed live 14/12-2026: LS-ENTRY ROW.BRICK.NO-LINK.TT.DATE-CLOCK.INVALID ×2
  // (a date and a clock, not adjacent or at the end of the day).
  for (const tooltip of ['Afslutning&#10;1/10-2026 kl. 10:00', 'Afslutning&#10;10:00&#10;1/10-2026', 'Nytår&#10;1/10-2026 24:00']) {
    assert.equal(parse({ rowEntries: rowEntry(tooltip) }).untrackedMarkers, 1, tooltip);
  }
  // Observed live 14/12-2026: LS-ENTRY ROW.BRICK.LINK-ID.TT.FULL ×1, a real
  // activity in the undated row. It is imported from its own interval.
  const trip = '<a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=900" data-tooltip="Ekskursion&#10;30/9-2026 08:00 til 2/10-2026 16:00&#10;Hold: 2x">Ekskursion</a>';
  const imported = parse({ rowEntries: trip });
  assert.equal(imported.untrackedMarkers, 0);
  assert.deepEqual([imported.events.length, imported.events[0].sourceId, imported.events[0].start, imported.events[0].end],
    [1, 'absid:900', '2026-09-30T08:00:00', '2026-10-02T16:00:00']);
  // A trip that started the week before is still shown, and identical in both weeks.
  const started = parse({ rowEntries: trip.replace('30/9-2026', '25/9-2026') });
  assert.equal(started.events[0].start, '2026-09-25T08:00:00');
  // Observed live 14/12-2026: LS-ENTRY ROW.BRICK.NO-LINK.TT.FULL.OUTSIDE-WEEK ×7,
  // markers whose interval overlaps the week without starting on a shown day.
  for (const tooltip of ['Juleferie&#10;25/9-2026 08:00 til 2/10-2026 16:00', 'Weekend&#10;3/10-2026 10:00 til 3/10-2026 12:00', 'Lørdag&#10;3/10-2026 10:00']) {
    assert.equal(parse({ rowEntries: rowEntry(tooltip) }).untrackedMarkers, 1, tooltip);
  }
  const plain = parse({ cells: { '2026-09-30': lesson(123, '2026-09-30') } });
  assert.equal(plain.untrackedMarkers, 0);
});

const mustReject = {
  'ROW.BRICK.LINK-ID': rowEntry('Biology&#10;1/10-2026 10:00', ' href="/lectio/148/aktivitet/aktivitetforside2.aspx?absid=55"'),
  'ROW.BRICK.LINK-ID.TT.FULL.OUTSIDE-WEEK': rowEntry('Ekskursion&#10;14/10-2026 08:00 til 16/10-2026 16:00', ' href="/lectio/148/SkemaNy.aspx?absid=900"'),
  'ROW.BRICK.LINK-ID.TT.FULL.INVALID': rowEntry('Ekskursion&#10;1/10-2026 16:00 til 1/10-2026 08:00', ' href="/lectio/148/SkemaNy.aspx?absid=900"'),
  'ROW.BRICK.LINK-NOID': rowEntry('Biology&#10;1/10-2026 10:00', ' href="/lectio/148/SkemaNy.aspx"'),
  'ROW.BRICK.ID-ATTR': rowEntry('Biology&#10;1/10-2026 10:00', ' data-absid="55"'),
  'ROW.BRICK.NO-LINK.TT.DATE.OUTSIDE-WEEK': rowEntry('Juleferie&#10;24/12-2026'),
  'ROW.BRICK.NO-LINK.TT.DATE.INVALID': rowEntry('Juleferie&#10;31/9-2026'),
  'ROW.BRICK.NO-LINK.TT.DATES': rowEntry('Juleferie&#10;1/10-2026 til 2/10-2026'),
  'ROW.BRICK.LINK-ID.TT.DATE': rowEntry('Biology&#10;1/10-2026', ' href="/lectio/148/aktivitet/aktivitetforside2.aspx?absid=55"'),
  'ROW.BRICK.NO-LINK.TT.NONE': rowEntry('Nytår'),
  'ROW.BRICK.LINK-ID.TT.CLOCKS': rowEntry('10:00 – 12:00', ' href="/lectio/148/SkemaNy.aspx?absid=55"'),
  'ROW.BRICK.LINK-NOID.TT.CLOCKS': rowEntry('10:00 – 12:00', ' href=""'),
  'ROW.BRICK.ID-ATTR.TT.CLOCKS': rowEntry('10:00 – 12:00', ' data-absid="55"'),
  'ROW.BGBOX.NO-LINK.TT.CLOCKS': '<a class="s2bgbox" data-tooltip="10:00 – 12:00">X</a>',
  'ROW.BRICK.NO-LINK.TT.DATE-CLOCK.OUTSIDE-WEEK': rowEntry('Senere&#10;14/10-2026 10:00'),
  'ROW.BRICK.NO-LINK.TT.FULL.OUTSIDE-WEEK': rowEntry('Senere&#10;14/10-2026 10:00 til 12:00'),
  'ROW.BRICK.NO-LINK.TT.FULL.OUTSIDE-WEEK (ended the week before)': rowEntry('Før&#10;20/9-2026 10:00 til 28/9-2026 00:00'),
  'ROW.BRICK.NO-LINK.TT.DATE-CLOCK.BAD-DATE': rowEntry('Ugyldig&#10;31/9-2026 10:00'),
  'ROW.BRICK.NO-LINK.TT.DATE-CLOCK.BAD-CLOCK': rowEntry('Ugyldig&#10;1/10-2026 kl. 25:00'),
  'ROW.BGBOX.NO-LINK.TT.DATE-CLOCK (not the known shape)': '<a class="s2bgbox" data-tooltip="X&#10;1/10-2026 10:00">X</a>'
};
for (const [code, entry] of Object.entries(mustReject)) {
  test(`An undated entry that may be a real activity is rejected with a layout code: ${code}`, () => {
    assert.throws(() => parse({ rowEntries: entry }), error => error.code === 'UNEXPECTED_PAGE' && /LS-ENTRY [A-Z.-]+/.test(error.message) && !/absid|55|Biology/.test(error.message));
  });
}

for (const [label, cell] of Object.entries({
  'with two clocks and no link': rowEntry('10:00 – 12:00'),
  'without a link': '<a class="s2skemabrik" data-tooltip="Biology&#10;30/9-2026 08:00 til 09:00">Biology</a>',
  'with an invalid time': lesson(123, '2026-09-30', '08:00', '25:00'),
  'with an ambiguous time': '<a class="s2skemabrik" href="/lectio/148/aktivitet/aktivitetforside2.aspx?absid=123" data-tooltip="Biology&#10;30/9-2026 08:00">Biology</a>'
})) {
  test(`A dated activity ${label} still stops the read`, () => {
    assert.throws(() => parse({ cells: { '2026-09-30': cell } }), error => error.code === 'UNEXPECTED_PAGE' && /LS-ENTRY CELL\./.test(error.message));
  });
}

const skippedWeeks = async h => {
  const weeks = (await h.api.getState()).skippedClockWeeks;
  return weeks && Array.from(weeks);
};

async function multiWeekServer({ marker = rowEntry('Fællesarrangement&#10;14/10-2026 10:00'), ...options } = {}) {
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4 } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (week === '402026') return timetable({ week, cells: { '2026-09-30': lesson(123, '2026-09-30') } });
      if (week === '422026') return timetable({ week,
        rowEntries: marker,
        cells: { '2026-10-14': lesson(200, '2026-10-14', '08:00', '09:00', 'Chemistry') } });
      return timetable({ week }); // verified, empty weeks (week 41 is the autumn holiday)
    },
    ...options
  });
  const managed = async (sourceId, start, end) => {
    const resource = await h.resource({ id: await h.api.stableGoogleEventId('148', '42', sourceId), start: { dateTime: start }, end: { dateTime: end } });
    resource.extendedProperties.private.sourceId = sourceId;
    return resource;
  };
  // Week 42 is read incompletely; week 41 is a verified empty week.
  // 14/10 carries the marker; 15/10 in the same week was read completely.
  h.remote.push(await managed('absid:777', '2026-10-14T12:00:00+02:00', '2026-10-14T13:00:00+02:00'));
  h.remote.push(await managed('absid:779', '2026-10-15T08:00:00+02:00', '2026-10-15T09:00:00+02:00'));
  h.remote.push(await managed('absid:888', '2026-10-07T08:00:00+02:00', '2026-10-07T09:00:00+02:00'));
  return h;
}

test('A DATE-CLOCK entry in a later week does not stop multi-week sync, and protects only its own day from deletion', async () => {
  const h = await multiWeekServer();
  const first = await h.api.runSync(true);
  assert.equal(first.inserted, 2);
  assert.equal(first.deleted, 0);
  assert.equal(await skippedWeeks(h), undefined, 'ordinary markers need no warning');
  const second = await h.api.runSync(true);
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.deleted, 2, 'missing lessons in the verified empty week and on a read day of the marker week are removed after two reads');
  const sources = h.remote.map(event => event.extendedProperties.private.sourceId).sort();
  assert.deepEqual(sources, ['absid:123', 'absid:200', 'absid:777'], 'only the lesson on the marker day is kept');
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:777'], undefined, 'an incomplete read must not count towards deletion');
  assert.ok(h.writes().every(request => request.url.includes('/calendars/calendar/')), 'writes only go to the connected calendar');

  const third = await h.api.runSync(true);
  assert.deepEqual([third.inserted, third.updated, third.deleted], [0, 0, 0], 'no duplicates on repeat');
  assert.equal(h.remote.length, 3);
});

test('An incomplete read restarts an earlier absence count instead of completing it', async () => {
  const h = await multiWeekServer({ state: { settings: { horizonWeeks: 4 }, sourceSnapshots: {
    'absid:777': { fingerprint: 'old', missingStreak: 1, lastSeenAt: '2026-09-01T00:00:00.000Z' }
  } } });
  await h.api.runSync(true);
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:777'].missingStreak, 0);
  assert.ok(h.remote.some(event => event.extendedProperties.private.sourceId === 'absid:777'));
});

test('Calendar repair never proposes deletion on a day covered by a marker', async () => {
  const h = await multiWeekServer();
  const preview = await h.api.previewCalendarRepair();
  const deletes = preview.changes.filter(change => change.kind === 'delete').map(change => change.start.slice(0, 10));
  assert.deepEqual(Array.from(deletes).sort(), ['2026-10-07', '2026-10-15']);
  assert.equal(h.writes().length, 0);
});

// 0.4.4 reported ROW.BRICK.NO-LINK.TT.CLOCKS for all of these shapes.
// There is no activity ID and the clocks need not describe an interval.
test('A CLOCKS row never creates a guessed event and always protects the entire week', () => {
  for (const tooltip of ['Uklart&#10;1/10-2026 10:00 12:00', '1/10-2026 kl. 10:00–12:00', '10:00 12:00 24:00&#10;1/10-2026']) {
    const parsed = parse({ rowEntries: rowEntry(tooltip) });
    assert.equal(parsed.events.length, 0);
    assert.equal(parsed.untrackedMarkers, 1);
    assert.deepEqual(Array.from(parsed.uncertainDates), days('2026-09-28', 7));
  }
  // 0.4.4 reported the same code for these. A date or clock in the text of an
  // unlinked entry is not evidence of anything, so none of them stops the read.
  for (const tooltip of [
    'Studietur&#10;Afrejse 25/9-2026 kl. 08:00, hjemkomst 2/10 kl. 16:00', // started the week before
    'Projektuge&#10;Mødetid 08:15, slut 14:30&#10;Aflevering 5/10-2026', // date of the next week
    '14/10-2026 10:00 12:00', '31/9-2026 10:00 12:00', // a later or impossible date
    '10:00 – 25:00', '1/10-2026 10:00 11:00 12:60', 'Idrætsdag&#10;08:00 - 14:00, finale 3:75' // clock-like numbers
  ]) {
    const parsed = parse({ rowEntries: rowEntry(tooltip) });
    assert.deepEqual([parsed.events.length, parsed.untrackedMarkers, parsed.skippedClockRows], [0, 1, true], tooltip);
    assert.deepEqual(Array.from(parsed.uncertainDates), days('2026-09-28', 7), tooltip);
  }
  const clockOnly = parse({ week: '532026', rowEntries: rowEntry('10:00 til 12:00') });
  assert.equal(clockOnly.events.length, 0);
  assert.deepEqual(Array.from(clockOnly.uncertainDates), days('2026-12-28', 7));
});

for (const tooltip of ['14/10-2026 kl. 10:00–12:00', '14/10-2026 22:00 02:00', '10:00 til 12:00',
  'Studietur&#10;Afrejse 9/10-2026 kl. 08:00, hjemkomst 16/10 kl. 16:00', '31/9-2026 10:00 12:00', '08:00 - 14:00, finale 3:75']) {
  test(`CLOCKS (${tooltip}): sync resumes, skips the marker and protects missing modules in sync and repair`, async () => {
    const h = await multiWeekServer({ marker: rowEntry(tooltip), state: {
      status: 'safe_error', settings: { horizonWeeks: 4 },
      lastError: { code: 'LECTIO_UNEXPECTED_PAGE', message: 'Paused', occurredAt: '2026-09-30T09:00:00Z' },
      sourceSnapshots: { 'absid:777': { fingerprint: 'old', missingStreak: 1, lastSeenAt: '2026-09-01T00:00:00Z' } }
    } });
    const preview = await h.api.previewCalendarRepair();
    assert.deepEqual(Array.from(preview.changes.filter(c => c.kind === 'delete'), c => c.start.slice(0, 10)).sort(),
      ['2026-10-07']);
    assert.equal(h.writes().length, 0);
    const first = await h.api.runSync(true);
    assert.equal(first.inserted, 2);
    assert.equal(first.deleted, 0);
    assert.equal(h.data[STATE_KEY].status, 'healthy');
    assert.equal(h.data[STATE_KEY].lastError, undefined);
    assert.deepEqual(await skippedWeeks(h), ['2026-10-12']);
    assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:777'].missingStreak, 0);
    assert.equal((await h.api.runSync(true)).deleted, 1);
    const third = await h.api.runSync(true);
    assert.deepEqual([third.inserted, third.updated, third.deleted], [0, 0, 0]);
    assert.deepEqual(h.remote.map(e => e.extendedProperties.private.sourceId).sort(), ['absid:123', 'absid:200', 'absid:777', 'absid:779']);
  });
}

test('A CLOCKS marker does not block updates or duplicate a module when its activity link appears', async () => {
  const marker = rowEntry('14/10-2026 10:00 12:00');
  const h = await multiWeekServer({ marker });
  await h.api.runSync(true);
  const original = h.schedule;
  h.schedule = url => original(url).replaceAll('Chemistry', 'Physics');
  const changed = await h.api.runSync(true);
  assert.deepEqual([changed.updated, changed.inserted], [1, 0]);
  h.schedule = url => original(url).replaceAll('Chemistry', 'Physics').replace(marker,
    lesson(777, '2026-10-14', '10:00', '12:00', 'Assembly'));
  const restored = await h.api.runSync(true);
  assert.deepEqual([restored.updated, restored.inserted], [1, 0]);
  assert.equal(h.remote.filter(e => e.extendedProperties.private.sourceId === 'absid:777').length, 1);
});

test('A CLOCKS marker cannot mask another owner or an unreadable activity', async () => {
  const marker = rowEntry('10:00 – 12:00');
  for (const options of [{ owner: 'S99' }, { rowEntries: marker + unknownRowEntry }]) {
    const h = await verifiedServer(core, { schedule: url => timetable({
      week: new URL(url).searchParams.get('week'), rowEntries: marker, ...options
    }) });
    await assert.rejects(h.api.runSync(true), { code: 'LECTIO_UNEXPECTED_PAGE' });
    assert.ok(!h.requests.some(r => r.url.includes('googleapis')));
  }
});

test('A hidden Sunday protected by CLOCKS also protects a module ending on a fully read Monday', async () => {
  const h = await multiWeekServer({ marker: rowEntry('10:00 til 12:00') });
  const sourceId = 'absid:980';
  const event = await h.resource({ id: await h.api.stableGoogleEventId('148', '42', sourceId),
    start: { dateTime: '2026-10-18T19:00:00+02:00' }, end: { dateTime: '2026-10-19T10:00:00+02:00' } });
  event.extendedProperties.private.sourceId = sourceId;
  h.remote.push(event);
  const preview = await h.api.previewCalendarRepair();
  assert.ok(!preview.changes.some(c => c.kind === 'delete' && c.start.startsWith('2026-10-18')));
  await h.api.runSync(true);
  await h.api.runSync(true);
  assert.ok(h.remote.includes(event));
});

test('Applying a reviewed repair keeps CLOCKS-protected events and restarts the missing count', async () => {
  const marker = rowEntry('10:00 til 12:00');
  const h = await multiWeekServer({ marker, state: { settings: { horizonWeeks: 4 }, sourceSnapshots: {
    'absid:777': { fingerprint: 'old', missingStreak: 1, lastSeenAt: '2026-09-01T00:00:00Z' }
  } } });
  const preview = await h.api.previewCalendarRepair();
  const result = await h.api.applyCalendarRepair(preview.token);
  assert.equal(result.deleted, 1, 'only the separate empty week is eligible');
  assert.deepEqual(await skippedWeeks(h), ['2026-10-12']);
  const previous = h.schedule;
  h.schedule = url => previous(url).replace(marker, '');
  assert.equal((await h.api.runSync(true)).deleted, 0, 'first complete read after repair');
  assert.equal(await skippedWeeks(h), undefined);
  assert.equal((await h.api.runSync(true)).deleted, 2, 'two new complete reads are needed');
});

test('With "remove cancelled", repair removes a module shown as cancelled in a week with a CLOCKS row', async () => {
  let cancelled = false;
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (week !== '402026') return timetable({ week });
      return timetable({ week, rowEntries: rowEntry('10:00 til 12:00'),
        cells: { '2026-09-30': lesson(902, '2026-09-30', '08:00', '09:00', cancelled ? 'Aflyst!&#10;Biology' : 'Biology') } });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  cancelled = true;
  const preview = await h.api.previewCalendarRepair();
  assert.equal(preview.changes.map(change => change.kind).join(), 'delete', 'the shown cancellation is not protected by the row');
  assert.equal((await h.api.applyCalendarRepair(preview.token)).deleted, 1);
  assert.ok(!hasEntry(h, 902));
});

test('Repair cannot delete a protected event if the CLOCKS row disappears after preview', async () => {
  const h = await multiWeekServer({ marker: rowEntry('10:00 til 12:00') });
  const preview = await h.api.previewCalendarRepair();
  const previous = h.schedule;
  h.schedule = url => previous(url).replace(rowEntry('10:00 til 12:00'), '');
  await assert.rejects(h.api.applyCalendarRepair(preview.token), /changed since review/);
  assert.equal(h.writes().length, 0);
  await h.api.runSync(true);
  assert.equal(await skippedWeeks(h), undefined);
  assert.ok(h.remote.some(event => event.extendedProperties.private.sourceId === 'absid:777'));
});

// Rotating syncs read weeks 0-2 and one later week. The notice must name the
// weeks with a skipped row and survive syncs that do not read them.
async function rotatingServer({ markerWeek = '442026', state = {} } = {}) {
  const marker = rowEntry('Mødetid 08:15 – 14:30');
  const current = { markerWeek };
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4 }, ...state },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return timetable({ week, rowEntries: week === current.markerWeek ? marker : '' });
    }
  });
  return Object.defineProperty(h, 'markerWeek', { set: value => { current.markerWeek = value; } });
}
const readWeeks = h => new Set(h.requests.map(r => r.url).filter(url => url.includes('SkemaNy.aspx?week='))
  .map(url => new URL(url).searchParams.get('week')));

test('A rotating sync keeps the notice for an unread week and clears it only when the week is read again', async () => {
  const h = await rotatingServer();
  await h.api.runSync(true);
  assert.deepEqual(await skippedWeeks(h), ['2026-10-26']);
  for (let run = 0; run < 3; run += 1) {
    await h.api.runSync(false);
    assert.deepEqual(await skippedWeeks(h), ['2026-10-26'], `rotating run ${run}`);
  }
  h.markerWeek = undefined;
  h.requests.length = 0;
  await h.api.runSync(false);
  await h.api.runSync(false);
  assert.ok(readWeeks(h).has('442026'), 'rotation reaches week 44 within two runs');
  assert.equal(await skippedWeeks(h), undefined);
});

test('The 0.4.5 flag without weeks triggers one complete read to find them', async () => {
  const synced = { lastSuccessAt: '2026-09-29T08:00:00.000Z', fullSyncThrough: '2026-11-02T00:00:00.000Z', rotationCursor: 0 };
  const control = await rotatingServer({ state: synced });
  await control.api.runSync(false);
  assert.ok(!readWeeks(control).has('442026'), 'an ordinary rotating run would not read week 44');
  const h = await rotatingServer({ state: { ...synced, lastSyncSkippedMarkers: true } });
  await h.api.runSync(false);
  assert.ok(readWeeks(h).has('442026'));
  assert.deepEqual(await skippedWeeks(h), ['2026-10-26']);
  assert.equal(h.data[STATE_KEY].lastSyncSkippedMarkers, undefined);
  assert.ok(h.data[STATE_KEY].fullSyncThrough);
});

test('A calendar repair reports skipped rows only for synchronized weeks', async () => {
  for (const [markerWeek, expected] of [['382026', undefined], ['432026', ['2026-10-19']]]) {
    const h = await rotatingServer({ markerWeek, state: { skippedClockWeeks: ['2026-10-26'] } });
    await h.api.runSync(true);
    const preview = await h.api.previewCalendarRepair();
    await h.api.applyCalendarRepair(preview.token);
    assert.deepEqual(await skippedWeeks(h), expected, markerWeek);
  }
});

test('A complete re-read within the same sync keeps the protection of the first read', async () => {
  // Week 42 shows the row only at the first read. The rotating read protects 777
  // and 779, then a deletion in week 41 switches to a complete read without the row.
  const reads = {};
  const marker = rowEntry('31/9-2026 10:00 12:00');
  const old = { fingerprint: 'old', missingStreak: 1, lastSeenAt: '2026-09-01T00:00:00Z' };
  const h = await multiWeekServer({
    state: { settings: { horizonWeeks: 4 }, lastSuccessAt: '2026-09-29T08:00:00.000Z', fullSyncThrough: '2026-11-02T00:00:00.000Z',
      rotationCursor: 0, sourceSnapshots: { 'absid:777': old, 'absid:779': old, 'absid:888': old } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      reads[week] = (reads[week] ?? 0) + 1;
      if (week === '402026') return timetable({ week, cells: { '2026-09-30': lesson(123, '2026-09-30') } });
      if (week === '422026') return timetable({ week, rowEntries: reads[week] === 1 ? marker : '',
        cells: { '2026-10-14': lesson(200, '2026-10-14', '08:00', '09:00', 'Chemistry') } });
      return timetable({ week });
    }
  });
  const result = await h.api.runSync(false);
  assert.equal(reads['422026'], 2, 'week 42 was read twice in one sync');
  assert.equal(result.deleted, 1, 'only the module missing on two complete reads');
  const ids = h.remote.map(e => e.extendedProperties.private.sourceId);
  assert.ok(ids.includes('absid:777') && ids.includes('absid:779') && !ids.includes('absid:888'));
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:777'].missingStreak, 1, 'counting restarted');
  assert.equal((await h.api.runSync(true)).deleted, 2, 'removed after a second complete read');
});

test('With "remove cancelled", a rotating sync removes a cancelled module and does not keep re-reading', async () => {
  let cancelled = false;
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return timetable({ week, cells: week === '402026'
        ? { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', cancelled ? 'Aflyst!&#10;Biology' : 'Biology') } : {} });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  cancelled = true;
  const scheduleReads = () => h.requests.filter(r => r.url.includes('SkemaNy.aspx?week=')).length;
  const removed = [];
  const reads = [];
  for (let run = 0; run < 4; run += 1) {
    const before = scheduleReads();
    removed.push((await h.api.runSync(false)).deleted);
    reads.push(scheduleReads() - before);
  }
  assert.ok(!h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:123'), `removed: ${removed}`);
  assert.deepEqual(reads.slice(-2), [4, 4], `reads per run: ${reads}`);
});

test('With "remove cancelled", a module Lectio shows as cancelled is removed even in a week with an ambiguous row', async () => {
  let cancelled = false;
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return timetable({ week, rowEntries: week === '402026' ? rowEntry('Mødetid 08:15 – 14:30') : '', cells: week === '402026'
        ? { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', cancelled ? 'Aflyst!&#10;Biology' : 'Biology') } : {} });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  cancelled = true;
  await h.api.runSync(true);
  await h.api.runSync(true);
  assert.ok(!h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:123'));
});

test('With "remove cancelled", a module moved to another week and cancelled is removed by rotating syncs', async () => {
  let moved = false;
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (!moved && week === '442026') return timetable({ week, cells: { '2026-10-28': lesson(500, '2026-10-28') } });
      if (moved && week === '402026') return timetable({ week, cells: { '2026-09-30': lesson(500, '2026-09-30', '08:00', '09:00', 'Aflyst!&#10;Biology') } });
      return timetable({ week });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  moved = true;
  const streaks = [];
  for (let run = 0; run < 6 && h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:500'); run += 1) {
    await h.api.runSync(false);
    streaks.push(h.data[STATE_KEY].sourceSnapshots['absid:500']?.missingStreak);
  }
  assert.ok(!h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:500'), `streaks: ${streaks}`);
});

test('More than 30 different unlinked multi-clock rows in one week stop the read; repeated rows count once', () => {
  const rows = count => Array.from({ length: count }, (_, i) => rowEntry(`Note ${i}&#10;08:15 – 14:30`)).join('');
  assert.equal(parse({ rowEntries: rows(30) }).untrackedMarkers, 30);
  // Two multi-day entries repeated on each of seven days, as Lectio repeats them.
  const repeated = Array.from({ length: 7 }, () => rowEntry('Studietur&#10;08:00 - 16:00') + rowEntry('Mødetid 08:15 – 14:30')).join('');
  assert.equal(parse({ rowEntries: repeated + rows(28) }).untrackedMarkers, 42);
  assert.throws(() => parse({ rowEntries: rows(31) }),
    error => error.code === 'UNEXPECTED_PAGE' && /LS-ENTRY ROW\.BRICK\.NO-LINK\.TT\.CLOCKS\.TOO-MANY ×31/.test(error.message));
  // Different visible entries that share one tooltip still count separately.
  const shared = Array.from({ length: 31 }, (_, i) => `<a class="s2skemabrik" data-tooltip="08:00 – 09:00">Modul ${i}</a>`).join('');
  assert.throws(() => parse({ rowEntries: shared }), /TOO-MANY ×31/);
  // A line break cannot make two different entries share one key.
  const split = '<a class="s2skemabrik" data-tooltip="08:00 – 09:00&#10;A">B</a><a class="s2skemabrik" data-tooltip="08:00 – 09:00">A\nB</a>';
  assert.throws(() => parse({ rowEntries: rows(29) + split }), /TOO-MANY ×31/);
});

test('With "remove cancelled", a deleted module restarts its count: a restored entry needs two more observations', async () => {
  let state = 'active';
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return timetable({ week, cells: week === '402026' && state !== 'gone'
        ? { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', state === 'cancelled' ? 'Aflyst!&#10;Biology' : 'Biology') } : {} });
    }
  });
  const entry = () => h.remote.find(e => e.extendedProperties.private.sourceId === 'absid:123');
  assert.equal((await h.api.runSync(true)).inserted, 1);
  const saved = structuredClone(entry());
  state = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  assert.equal((await h.api.runSync(true)).deleted, 1);
  assert.equal(entry(), undefined);
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:123']?.missingStreak ?? 0, 0, 'count restarted after deletion');
  h.remote.push(saved);
  state = 'gone';
  assert.equal((await h.api.runSync(true)).deleted, 0, 'one observation is not enough');
  assert.ok(entry());
  assert.equal((await h.api.runSync(true)).deleted, 1);
});

test('An interrupted calendar update cannot let a restored entry be deleted after one observation', async () => {
  let state = 'active';
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (week !== '402026' || state === 'gone') return timetable({ week });
      const title = state === 'cancelled' ? 'Aflyst!&#10;Biology' : 'Biology';
      return timetable({ week, cells: { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', title) + lesson(124, '2026-09-30', '10:00', '11:00', title) } });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 2);
  const saved = structuredClone(h.remote);
  state = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  // The first deletion succeeds, the second fails.
  let deletes = 0;
  let deletedId;
  h.rejectWrite = (url) => {
    const id = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
    if ((deletes += 1) > 1) return Response.json({ error: { message: 'Precondition failed' } }, { status: 412 });
    deletedId = id;
    h.remote.splice(h.remote.findIndex(event => event.id === id), 1);
    return new Response(null, { status: 204 });
  };
  await h.api.runSync(true).catch(() => undefined);
  h.rejectWrite = undefined;
  assert.ok(deletedId, 'one entry was deleted');
  h.remote.push(saved.find(event => event.id === deletedId));
  state = 'gone';
  await h.api.runSync(true).catch(() => undefined);
  assert.ok(h.remote.some(event => event.id === deletedId), 'restored entry needs a second observation');
  await h.api.runSync(true);
  assert.equal(h.remote.length, 0);
});

function twoModuleServer() {
  const modules = { 123: 'active', 124: 'active' };
  const brick = (id, start, end) => modules[id] === 'gone' ? ''
    : lesson(id, '2026-09-30', start, end, modules[id] === 'cancelled' ? 'Aflyst!&#10;Biology' : 'Biology');
  return verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return week !== '402026' ? timetable({ week })
        : timetable({ week, cells: { '2026-09-30': brick(123, '08:00', '09:00') + brick(124, '10:00', '11:00') } });
    }
  }).then(h => Object.assign(h, { modules }));
}
const precondition = () => Response.json({ error: { message: 'Precondition failed' } }, { status: 412 });
const hasEntry = (h, id) => h.remote.some(event => event.extendedProperties.private.sourceId === `absid:${id}`);

test('An interrupted sync saves the restarted count of a module it saw again', async () => {
  const h = await twoModuleServer();
  assert.equal((await h.api.runSync(true)).inserted, 2);
  h.modules[123] = h.modules[124] = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  h.modules[123] = 'active';
  h.rejectWrite = precondition;
  await h.api.runSync(true).catch(() => undefined);
  h.rejectWrite = undefined;
  assert.ok(hasEntry(h, 124), 'the deletion failed');
  h.modules[123] = h.modules[124] = 'gone';
  await h.api.runSync(true);
  assert.ok(hasEntry(h, 123) && hasEntry(h, 124), 'one observation after the interruption is not enough');
  assert.equal((await h.api.runSync(true)).deleted, 2);
});

test('An interrupted calendar repair cannot let a restored entry be deleted after one observation', async () => {
  const h = await twoModuleServer();
  assert.equal((await h.api.runSync(true)).inserted, 2);
  const saved = structuredClone(h.remote);
  h.modules[123] = h.modules[124] = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  const preview = await h.api.previewCalendarRepair();
  assert.equal(preview.changes.filter(change => change.kind === 'delete').length, 2);
  let deletes = 0;
  let deletedId;
  h.rejectWrite = (url) => {
    const id = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
    if ((deletes += 1) > 1) return precondition();
    deletedId = id;
    h.remote.splice(h.remote.findIndex(event => event.id === id), 1);
    return new Response(null, { status: 204 });
  };
  await h.api.applyCalendarRepair(preview.token).catch(() => undefined);
  h.rejectWrite = undefined;
  assert.ok(deletedId, 'one entry was deleted');
  h.remote.push(saved.find(event => event.id === deletedId));
  h.modules[123] = h.modules[124] = 'gone';
  await h.api.runSync(true);
  assert.equal(h.remote.length, 2, 'one observation after the interruption is not enough');
  assert.equal((await h.api.runSync(true)).deleted, 2);
});

test('With "remove cancelled", a complete sync restarts the count of a module whose entry was removed by hand', async () => {
  const h = await twoModuleServer();
  h.modules[124] = 'gone';
  assert.equal((await h.api.runSync(true)).inserted, 1);
  h.modules[123] = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  const saved = h.remote.splice(0, 1);
  await h.api.runSync(true);
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:123']?.missingStreak ?? 0, 0);
  h.remote.push(...saved);
  h.modules[123] = 'gone';
  await h.api.runSync(true);
  assert.ok(hasEntry(h, 123), 'one observation is not enough');
  assert.equal((await h.api.runSync(true)).deleted, 1);
});

test('With "remove cancelled", an entry removed by hand restarts the count in rotating and failing syncs', async () => {
  for (const variant of ['rotating', 'failing']) {
    const h = await twoModuleServer();
    h.modules[124] = 'gone';
    assert.equal((await h.api.runSync(true)).inserted, 1);
    h.modules[123] = 'cancelled';
    assert.equal((await h.api.runSync(true)).deleted, 0);
    const saved = h.remote.splice(0, 1);
    if (variant === 'rotating') await h.api.runSync(false);
    else {
      const create = h.browser.alarms.create;
      h.browser.alarms.create = async () => { throw new Error('alarm failed'); };
      await h.api.runSync(true).catch(() => undefined);
      h.browser.alarms.create = create;
    }
    assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:123']?.missingStreak ?? 0, 0, variant);
    h.remote.push(...saved);
    h.modules[123] = 'gone';
    await h.api.runSync(true);
    assert.ok(hasEntry(h, 123), `${variant}: one observation is not enough`);
    assert.equal((await h.api.runSync(true)).deleted, 1, variant);
  }
});

test('With "remove cancelled", a module moved out of a week with an ambiguous row and cancelled is removed by rotating syncs', async () => {
  for (const horizonWeeks of [4, 12]) {
    let moved = false;
    let clock = Date.parse('2026-09-30T10:00:00Z');
    const h = await verifiedServer(core, {
      now: () => clock,
      state: { settings: { horizonWeeks, cancellationMode: 'remove' } },
      schedule: url => {
        const week = new URL(url).searchParams.get('week');
        if (week === '402026') return timetable({ week, rowEntries: rowEntry('Mødetid 08:15 – 14:30'), cells: moved ? {} : { '2026-09-30': lesson(500, '2026-09-30') } });
        if (moved && week === '442026') return timetable({ week, cells: { '2026-10-28': lesson(500, '2026-10-28', '08:00', '09:00', 'Aflyst!&#10;Biology') } });
        return timetable({ week });
      }
    });
    assert.equal((await h.api.runSync(true)).inserted, 1);
    moved = true;
    const streaks = [];
    for (let run = 0; run < 12 && hasEntry(h, 500); run += 1) {
      clock += 60_000;
      await h.api.runSync(false);
      streaks.push(h.data[STATE_KEY].sourceSnapshots['absid:500']?.missingStreak);
    }
    assert.ok(!hasEntry(h, 500), `horizon ${horizonWeeks}, streaks: ${streaks}`);
  }
});

test('With "remove cancelled", an entry removed by hand is not deleted early when the complete re-read fails or no longer shows the module', async () => {
  for (const variant of ['gone', 'fails', 'both gone']) {
    let state = 'active';
    let reads = 0;
    const h = await verifiedServer(core, {
      state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
      schedule: url => {
        const week = new URL(url).searchParams.get('week');
        if (week !== '402026') return timetable({ week });
        if (state === 'rotate') {
          reads += 1;
          if (reads > 1 && variant === 'fails') throw new Error('Lectio unavailable');
          if (reads > 1 && variant === 'gone') return timetable({ week });
        }
        if (state === 'gone') return timetable({ week });
        return timetable({ week, cells: { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', state === 'active' ? 'Biology' : 'Aflyst!&#10;Biology') } });
      }
    });
    assert.equal((await h.api.runSync(true)).inserted, 1);
    state = 'cancelled';
    assert.equal((await h.api.runSync(true)).deleted, 0);
    const saved = h.remote.splice(0, 1);
    if (variant === 'both gone') { state = 'gone'; await h.api.runSync(true); }
    else { state = 'rotate'; await h.api.runSync(false).catch(() => undefined); }
    assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:123']?.missingStreak ?? 0, 0, variant);
    h.remote.push(...saved);
    state = 'gone';
    await h.api.runSync(true);
    assert.ok(hasEntry(h, 123), `${variant}: one observation is not enough`);
    assert.equal((await h.api.runSync(true)).deleted, 1, variant);
  }
});

function scriptedServer(pages) {
  const counter = { reads: 0 };
  return verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (week !== '402026') return timetable({ week });
      counter.reads += 1;
      const page = pages(counter);
      if (page instanceof Error) throw page;
      return timetable({ week, ...page });
    }
  }).then(h => Object.assign(h, { counter }));
}
const bio = title => ({ cells: { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', title) } });

test('A complete re-read does not continue a count the rotating read saw only as uncertain', async () => {
  let phase = 'active';
  const h = await scriptedServer(counter => phase === 'active' ? bio('Biology') : phase === 'missing' ? {}
    : counter.reads === 1 ? { rowEntries: rowEntry('Mødetid 08:15 – 14:30') } : bio('Aflyst!&#10;Biology'));
  assert.equal((await h.api.runSync(true)).inserted, 1);
  phase = 'missing';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  phase = 'rotate';
  h.counter.reads = 0;
  await h.api.runSync(false);
  await h.api.runSync(true);
  assert.equal(h.counter.reads, 2);
  assert.ok(hasEntry(h, 123), 'the uncertain read breaks the count');
});

test('A complete re-read does not continue the count of a multi-day activity in a week the rotating read saw as uncertain', async () => {
  // The trip starts on Sunday of week 39 and continues into week 40, which every rotating read covers.
  let phase = 'active';
  const trip = title => `<a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=901" data-tooltip="${title}&#10;27/9-2026 08:00 til 29/9-2026 16:00&#10;Hold: 2x">${title}</a>`;
  const h = await scriptedServer(counter => phase === 'active' ? { rowEntries: trip('Udveksling') }
    : phase === 'rotate' && counter.reads === 1 ? { rowEntries: rowEntry('Mødetid 08:15 – 14:30') } : { rowEntries: trip('Aflyst!&#10;Udveksling') });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  phase = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  phase = 'rotate';
  h.counter.reads = 0;
  await h.api.runSync(false);
  assert.equal(h.counter.reads, 2, 'switched to a complete read');
  assert.ok(hasEntry(h, 901), 'week 40 was read and uncertain');
});

test('An entry Google lists as deleted does not carry its count into the complete re-read', async () => {
  let phase = 'active';
  const h = await scriptedServer(counter => {
    if (phase === 'rotate' && counter.reads === 2) h.remote[0].status = 'confirmed';
    return bio(phase === 'active' ? 'Biology' : 'Aflyst!&#10;Biology');
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  phase = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  h.remote[0].status = 'cancelled';
  phase = 'rotate';
  h.counter.reads = 0;
  await h.api.runSync(false);
  assert.equal(h.counter.reads, 2, 'switched to a complete read');
  assert.ok(hasEntry(h, 123), 'restored between the reads');
});

test('An entry Google lists as deleted without times, restored out of sight of the rotating read, starts over', async () => {
  let moved = false;
  let reads40 = 0;
  let saved;
  const clock = { now: Date.parse('2026-09-30T10:00:00Z') };
  const h = await verifiedServer(core, {
    now: () => clock.now,
    state: { settings: { horizonWeeks: 12, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (!moved && week === '432026') return timetable({ week, cells: { '2026-10-23': lesson(902, '2026-10-23') } });
      if (moved && week === '402026') {
        // Restored in week 43, which the rotating read does not cover, before the complete re-read.
        if ((reads40 += 1) === 2) h.remote[0] = saved;
        return timetable({ week, cells: { '2026-09-30': lesson(902, '2026-09-30', '08:00', '09:00', 'Aflyst!&#10;Biology') } });
      }
      return timetable({ week });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  moved = true;
  clock.now += 60_000;
  assert.equal((await h.api.runSync(true)).deleted, 0);
  saved = h.remote[0];
  const { start, end, ...deleted } = saved;
  h.remote[0] = { ...deleted, status: 'cancelled' };
  // The next rotating read covers weeks 40, 41, 42 and 44.
  h.data[STATE_KEY].rotationCursor = 1;
  reads40 = 0;
  clock.now += 60_000;
  await h.api.runSync(false);
  assert.equal(reads40, 2, 'switched to a complete read');
  assert.ok(hasEntry(h, 902), 'the deleted entry did not carry its count');
});

test('An entry removed by hand and restored between the rotating and the complete read starts over', async () => {
  let phase = 'active';
  let saved = [];
  const h = await scriptedServer(counter => {
    if (phase === 'rotate' && counter.reads === 2) h.remote.push(...saved);
    return bio(phase === 'active' ? 'Biology' : 'Aflyst!&#10;Biology');
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  phase = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  saved = h.remote.splice(0, 1);
  phase = 'rotate';
  h.counter.reads = 0;
  await h.api.runSync(false);
  assert.equal(h.counter.reads, 2, 'switched to a complete read');
  assert.ok(hasEntry(h, 123), 'the rotating read saw the week without the entry');
});

test('A restored entry spanning many weeks is checked against the rotating read by overlap', async () => {
  let phase = 'active';
  let saved = [];
  const h = await scriptedServer(counter => {
    if (phase === 'rotate' && counter.reads === 2) h.remote.push(...saved);
    return bio(phase === 'active' ? 'Biology' : 'Aflyst!&#10;Biology');
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  phase = 'cancelled';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  saved = h.remote.splice(0, 1);
  saved[0].start = { ...saved[0].start, dateTime: '2025-01-01T08:00:00' };
  saved[0].end = { ...saved[0].end, dateTime: '2026-11-18T09:00:00' };
  phase = 'rotate';
  h.counter.reads = 0;
  await h.api.runSync(false);
  assert.equal(h.counter.reads, 2, 'switched to a complete read');
  assert.ok(hasEntry(h, 123), 'the entry overlaps the weeks the rotating read covered');
});

function movedCancelledServer({ entryWeek, cells, clock }) {
  const state = { moved: false };
  return verifiedServer(core, {
    now: () => clock.now,
    state: { settings: { horizonWeeks: 12, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      if (!state.moved && week === entryWeek) return timetable({ week, ...cells });
      if (state.moved && week === '402026') return timetable({ week, cells: { '2026-09-30': lesson(902, '2026-09-30', '08:00', '09:00', 'Aflyst!&#10;Tur') } });
      return timetable({ week });
    }
  }).then(h => Object.assign(h, { state }));
}

test('An entry ending at midnight on Monday is out of sight of a rotating read of that week', async () => {
  const clock = { now: Date.parse('2026-09-30T10:00:00Z') };
  const trip = '<a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=902" data-tooltip="Tur&#10;23/10-2026 08:00 til 26/10-2026 00:00&#10;Hold: 2x">Tur</a>';
  const h = await movedCancelledServer({ entryWeek: '432026', cells: { rowEntries: trip }, clock });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  // Explicit offsets keep the fixture's time filter independent of the machine's time zone.
  Object.assign(h.remote[0], { start: { dateTime: '2026-10-23T08:00:00+02:00' }, end: { dateTime: '2026-10-26T00:00:00+01:00' } });
  h.state.moved = true;
  clock.now += 60_000;
  assert.equal((await h.api.runSync(true)).deleted, 0);
  // The next rotating read covers weeks 40, 41, 42 and 44, where Google does not list the entry.
  h.data[STATE_KEY].rotationCursor = 1;
  clock.now += 60_000;
  const before = h.requests.length;
  assert.equal((await h.api.runSync(false)).deleted, 1);
  const entry = { from: Date.parse('2026-10-23T08:00:00+02:00'), until: Date.parse('2026-10-26T00:00:00+01:00') };
  // The rotating read ends where the complete read starts reading Lectio from week 40 again.
  const after = h.requests.slice(before);
  const rotation = after.slice(0, after.findIndex((request, index) => index > 0 && request.url.includes('SkemaNy.aspx?week=402026')));
  const windows = rotation.map(request => new URL(request.url).searchParams).filter(query => query.has('timeMin'));
  assert.ok(windows.length > 0 && rotation.length < after.length, 'a rotating read preceded the complete read');
  assert.ok(windows.every(query => entry.until <= Date.parse(query.get('timeMin')) || entry.from >= Date.parse(query.get('timeMax'))),
    'no window of the rotating read lists the entry');
});

test('A restored entry near a week boundary in another time zone or with milliseconds is not treated as out of sight', async () => {
  const variants = {
    'all-day in a UTC calendar': { start: { date: '2026-10-25' }, end: { date: '2026-10-26' } },
    'milliseconds after midnight': { start: { dateTime: '2026-10-25T21:00:00Z' }, end: { dateTime: '2026-10-25T23:00:00.500Z' } },
    'offset start and Copenhagen end': { start: { dateTime: '2026-10-25T21:00:00Z' }, end: { dateTime: '2026-10-26T01:00:00', timeZone: 'Europe/Copenhagen' } },
    'Copenhagen end with milliseconds': { start: { dateTime: '2026-10-25T21:00:00Z' }, end: { dateTime: '2026-10-26T00:00:00.500', timeZone: 'Europe/Copenhagen' } },
    'invalid all-day date': { start: { date: '2026-13-40' }, end: { date: '2026-13-40' } },
    'impossible all-day date': { start: { date: '2026-11-31' }, end: { date: '2026-12-02' } },
    'microseconds after midnight': { start: { dateTime: '2026-10-25T21:00:00Z' }, end: { dateTime: '2026-10-25T23:00:00.000500Z' } },
    'time that is not text': { start: { dateTime: '2026-10-25T21:00:00Z' }, end: { dateTime: 123, timeZone: 'Europe/Copenhagen' } },
    'invalid timed date': { start: { dateTime: '2026-11-31T01:00:00Z' }, end: { dateTime: '2026-11-31T02:00:00Z' } },
    'both date and time': { start: { date: '2026-10-22', dateTime: '2026-10-26T08:00:00Z' }, end: { date: '2026-10-23', dateTime: '2026-10-26T09:00:00Z' } }
  };
  for (const [name, times] of Object.entries(variants)) {
    let moved = false;
    let saved = [];
    let reads40 = 0;
    const h = await verifiedServer(core, {
      state: { settings: { horizonWeeks: 12, cancellationMode: 'remove' } },
      // Google lists the restored entry at the complete re-read, whatever the fixture's filter makes of its times.
      alwaysListed: event => saved.some(entry => entry.id === event.id),
      schedule: url => {
        const week = new URL(url).searchParams.get('week');
        if (!moved && week === '432026') return timetable({ week, cells: { '2026-10-23': lesson(902, '2026-10-23') } });
        if (moved && week === '402026') {
          if ((reads40 += 1) === 2) h.remote.push(...saved);
          return timetable({ week, cells: { '2026-09-30': lesson(902, '2026-09-30', '08:00', '09:00', 'Aflyst!&#10;Biology') } });
        }
        return timetable({ week });
      }
    });
    assert.equal((await h.api.runSync(true)).inserted, 1);
    moved = true;
    assert.equal((await h.api.runSync(true)).deleted, 0);
    saved = h.remote.splice(0, 1).map(entry => ({ ...entry, ...times }));
    // The next rotating read covers weeks 40, 41, 42 and 44 and finds no entry.
    h.data[STATE_KEY].rotationCursor = 1;
    reads40 = 0;
    await h.api.runSync(false);
    assert.equal(reads40, 2, `${name}: switched to a complete read`);
    assert.ok(hasEntry(h, 902), `${name}: restored entry starts over`);
    assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:902']?.missingStreak, 1, `${name}: the listed entry was judged, not ignored`);
  }
});

test('An all-day entry of a moved and cancelled module costs no more complete reads than a timed one', async () => {
  const counts = [];
  for (const allDay of [false, true]) {
    const clock = { now: Date.parse('2026-09-30T10:00:00Z') };
    const h = await movedCancelledServer({ entryWeek: '522026', cells: { cells: { '2026-12-23': lesson(902, '2026-12-23', '08:00', '09:00', 'Tur') } }, clock });
    assert.equal((await h.api.runSync(true)).inserted, 1);
    if (allDay) Object.assign(h.remote[0], { start: { date: '2026-12-23' }, end: { date: '2026-12-24' } });
    h.state.moved = true;
    const reads = () => h.requests.filter(r => r.url.includes('SkemaNy.aspx?week=')).length;
    let complete = 0;
    for (let run = 0; run < 30 && hasEntry(h, 902); run += 1) {
      const before = reads();
      clock.now += 60_000;
      await h.api.runSync(false);
      if (reads() - before > 4) complete += 1;
    }
    assert.ok(!hasEntry(h, 902), `all-day ${allDay}`);
    counts.push(complete);
  }
  assert.ok(counts[0] <= 2 && counts[1] <= counts[0], `complete reads: timed ${counts[0]}, all-day ${counts[1]}`);
});

test('A module and its entry both removed by hand restart the count in complete syncs and repairs', async () => {
  for (const variant of ['complete', 'repair']) {
    let phase = 'active';
    const h = await scriptedServer(() => phase === 'gone' ? {} : bio(phase === 'active' ? 'Biology' : 'Aflyst!&#10;Biology'));
    assert.equal((await h.api.runSync(true)).inserted, 1);
    phase = 'cancelled';
    assert.equal((await h.api.runSync(true)).deleted, 0);
    const saved = h.remote.splice(0, 1);
    phase = 'gone';
    if (variant === 'complete') await h.api.runSync(true);
    else await h.api.applyCalendarRepair((await h.api.previewCalendarRepair()).token);
    assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:123']?.missingStreak ?? 0, 0, variant);
    h.remote.push(...saved);
    await h.api.runSync(true);
    assert.ok(hasEntry(h, 123), `${variant}: one observation is not enough`);
    assert.equal((await h.api.runSync(true)).deleted, 1, variant);
  }
});

test('With "remove cancelled", a module moved between two later weeks and cancelled is removed by rotating syncs', async () => {
  // Week 43 has an ambiguous row; rotating reads never cover the two weeks together.
  const cases = [
    { from: ['432026', '2026-10-21'], to: ['442026', '2026-10-28'] },
    { from: ['462026', '2026-11-11'], to: ['442026', '2026-10-28'] }
  ];
  for (const c of cases) {
    let moved = false;
    let clock = Date.parse('2026-09-30T10:00:00Z');
    const h = await verifiedServer(core, {
      now: () => clock,
      state: { settings: { horizonWeeks: 12, cancellationMode: 'remove' } },
      schedule: url => {
        const week = new URL(url).searchParams.get('week');
        const rowEntries = week === '432026' ? rowEntry('Mødetid 08:15 – 14:30') : '';
        if (!moved && week === c.from[0]) return timetable({ week, rowEntries, cells: { [c.from[1]]: lesson(500, c.from[1]) } });
        if (moved && week === c.to[0]) return timetable({ week, rowEntries, cells: { [c.to[1]]: lesson(500, c.to[1], '08:00', '09:00', 'Aflyst!&#10;Biology') } });
        return timetable({ week, rowEntries });
      }
    });
    assert.equal((await h.api.runSync(true)).inserted, 1);
    moved = true;
    let runs = 0;
    for (; runs < 30 && hasEntry(h, 500); runs += 1) { clock += 60_000; await h.api.runSync(false); }
    assert.ok(!hasEntry(h, 500), `${c.from[0]} → ${c.to[0]}: still present after ${runs} rotating syncs`);
  }
});

test('Removed multi-week activities next to an ambiguous row cause no more complete re-reads than in 0.4.5', async () => {
  // Each activity is synchronized through its history, then removed from Lectio.
  const early = { weeks: ['422026', '432026'], from: '16/10-2026', to: '20/10-2026' };
  const late = { weeks: ['432026', '442026'], from: '23/10-2026', to: '27/10-2026' };
  const cases = [
    { ...early, mode: 'mark', history: ['active'], max: 12 },
    { ...early, mode: 'mark', history: ['cancelled'], max: 12 },
    { ...late, mode: 'mark', history: ['active'], max: 0 },
    // Shown as cancelled once in "remove" mode before it disappeared: at most one extra complete read.
    { ...early, mode: 'remove', history: ['active', 'cancelled'], max: 13 },
    { ...late, mode: 'remove', history: ['active', 'cancelled'], max: 1 }
  ];
  for (const c of cases) {
    let phase;
    let clock = Date.parse('2026-09-30T10:00:00Z');
    const h = await verifiedServer(core, {
      now: () => clock,
      state: { settings: { horizonWeeks: 12, cancellationMode: c.mode } },
      schedule: url => {
        const week = new URL(url).searchParams.get('week');
        const title = phase === 'cancelled' ? 'Aflyst!&#10;Tur' : 'Tur';
        const trip = `<a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=950" data-tooltip="${title}&#10;${c.from} 08:00 til ${c.to} 16:00&#10;Hold: 2x">Tur</a>`;
        return timetable({ week, rowEntries: (phase !== 'gone' && c.weeks.includes(week) ? trip : '') + (week === '432026' ? rowEntry('Mødetid 08:15 – 14:30') : '') });
      }
    });
    for (phase of c.history) { clock += 60_000; await h.api.runSync(true); }
    assert.ok(hasEntry(h, 950), JSON.stringify(c));
    phase = 'gone';
    const reads = () => h.requests.filter(r => r.url.includes('SkemaNy.aspx?week=')).length;
    let complete = 0;
    for (let run = 0; run < 30; run += 1) {
      const before = reads();
      clock += 60_000;
      await h.api.runSync(false);
      if (reads() - before > 4) complete += 1;
    }
    assert.ok(complete <= c.max, `${JSON.stringify(c)}: ${complete} complete re-reads`);
  }
});

test('A sync that fails after an unchanged calendar update keeps the restarted count', async () => {
  const h = await twoModuleServer();
  h.modules[124] = 'gone';
  assert.equal((await h.api.runSync(true)).inserted, 1);
  h.modules[123] = 'gone';
  assert.equal((await h.api.runSync(true)).deleted, 0);
  h.modules[123] = 'active';
  const create = h.browser.alarms.create;
  h.browser.alarms.create = async () => { throw new Error('alarm failed'); };
  await h.api.runSync(true).catch(() => undefined);
  h.browser.alarms.create = create;
  h.modules[123] = 'gone';
  await h.api.runSync(true);
  assert.ok(hasEntry(h, 123), 'one observation after the failure is not enough');
  assert.equal((await h.api.runSync(true)).deleted, 1);
});

test('With "remove cancelled", switching mode or un-cancelling restarts the count', async () => {
  let cancelled = true;
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 4, cancellationMode: 'remove' } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return timetable({ week, cells: week === '402026'
        ? { '2026-09-30': lesson(123, '2026-09-30', '08:00', '09:00', cancelled ? 'Aflyst!&#10;Biology' : 'Biology') } : {} });
    }
  });
  const present = () => h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:123');
  cancelled = false;
  await h.api.runSync(true);
  cancelled = true;
  await h.api.runSync(true);
  h.data[STATE_KEY].settings.cancellationMode = 'mark';
  await h.api.runSync(true);
  h.data[STATE_KEY].settings.cancellationMode = 'remove';
  await h.api.runSync(true);
  assert.ok(present(), 'mark mode restarted the count');
  cancelled = false;
  await h.api.runSync(true);
  cancelled = true;
  await h.api.runSync(true);
  assert.ok(present(), 'un-cancelling restarted the count');
  await h.api.runSync(true);
  assert.ok(!present());
});

function reReadServer(week42) {
  const reads = {};
  const old = { fingerprint: 'old', missingStreak: 1, lastSeenAt: '2026-09-01T00:00:00Z' };
  return multiWeekServer({
    state: { settings: { horizonWeeks: 4 }, lastSuccessAt: '2026-09-29T08:00:00.000Z', fullSyncThrough: '2026-11-02T00:00:00.000Z',
      rotationCursor: 0, sourceSnapshots: { 'absid:777': old, 'absid:779': old, 'absid:888': old } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      reads[week] = (reads[week] ?? 0) + 1;
      if (week === '402026') return timetable({ week, cells: { '2026-09-30': lesson(123, '2026-09-30') } });
      if (week === '422026') return week42(reads[week]);
      return timetable({ week });
    }
  }).then(h => Object.assign(h, { reads }));
}

test('A module seen by the rotating read and missing at the complete re-read is not removed early', async () => {
  const marker = rowEntry('31/9-2026 10:00 12:00');
  const h = await reReadServer(read => timetable({ week: '422026', rowEntries: read === 1 ? marker : '', cells: {
    '2026-10-14': lesson(200, '2026-10-14', '08:00', '09:00', 'Chemistry') + (read === 1 ? lesson(777, '2026-10-14', '12:00', '13:00') : '') } }));
  const result = await h.api.runSync(false);
  assert.equal(h.reads['422026'], 2);
  assert.equal(result.deleted, 1, 'only 888');
  assert.ok(h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:777'));
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:777'].missingStreak, 1);
});

test('A failed complete re-read keeps the protection recorded by the rotating read', async () => {
  const marker = rowEntry('31/9-2026 10:00 12:00');
  const week42 = { rows: read => read === 1 ? marker : null };
  const h = await reReadServer(read => {
    const rows = week42.rows(read);
    return rows === null ? '<html><body>Vedligeholdelse</body></html>'
      : timetable({ week: '422026', rowEntries: rows, cells: { '2026-10-14': lesson(200, '2026-10-14', '08:00', '09:00', 'Chemistry') } });
  });
  await assert.rejects(h.api.runSync(false), { code: 'LECTIO_UNEXPECTED_PAGE' });
  assert.equal(h.writes().length, 0);
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:777'].missingStreak, 0, 'recorded before the re-read');
  assert.equal(h.data[STATE_KEY].sourceSnapshots['absid:888'].missingStreak, 1, 'other counts unchanged');
  week42.rows = () => '';
  assert.equal((await h.api.runSync(true)).deleted, 1, 'first complete read without the row removes only 888');
  assert.ok(h.remote.some(e => e.extendedProperties.private.sourceId === 'absid:777'));
  assert.equal((await h.api.runSync(true)).deleted, 2, 'second complete read removes 777 and 779');
});

test('Skipped clock weeks are bounded to the synchronized range and named by ISO week', async () => {
  const { nextSkippedClockWeeks, skippedClockWeeksNotice } = (await verifiedServer(core)).api;
  assert.deepEqual(Array.from(nextSkippedClockWeeks(['2026-09-21', '2026-10-05', '2026-10-26'], ['2026-10-05'], ['2026-10-12'], '2026-09-28', '2026-10-26')),
    ['2026-10-12'], 'past, re-read and beyond-horizon weeks are dropped');
  assert.equal(nextSkippedClockWeeks(undefined, [], [], '2026-09-28', '2026-11-02'), undefined);
  const now = new Date('2026-09-30T10:00:00Z');
  assert.equal(skippedClockWeeksNotice(undefined, 4, now), undefined);
  assert.equal(skippedClockWeeksNotice(['2027-01-04', '2026-12-28'], 4, new Date('2026-12-21T10:00:00Z')),
    'Skemaposter med flere tidspunkter og uden aktivitetslink blev sprunget over i uge 53 og 1. Se dem i Lectio.');
  assert.match(skippedClockWeeksNotice(['2026-10-12', '2026-10-19', '2026-10-26'], 4, now), /i uge 42, 43 og 44\./);
  // Before the next sync drops them: a passed week, and a week beyond a shortened horizon.
  assert.match(skippedClockWeeksNotice(['2026-09-21', '2026-10-12', '2026-10-26'], 2, now), /i uge 42\./);
  assert.equal(skippedClockWeeksNotice(['2026-09-21'], 4, now), undefined);
  // Sunday evening and Monday morning in Copenhagen (summer time ends 25/10).
  assert.match(skippedClockWeeksNotice(['2026-10-19'], 4, new Date('2026-10-25T21:30:00Z')), /i uge 43\./);
  assert.equal(skippedClockWeeksNotice(['2026-10-19'], 4, new Date('2026-10-25T23:30:00Z')), undefined);
});

test('Stored skipped clock weeks are validated', async () => {
  const h = await verifiedServer(core, { state: { lastSuccessAt: '2026-09-29T08:00:00.000Z',
    skippedClockWeeks: ['2026-10-12', '2026-10-13', '2026-02-30', 'x', 42, '2026-10-12', '2026-10-05'] } });
  assert.deepEqual(await skippedWeeks(h), ['2026-10-05', '2026-10-12']);
  const fresh = await verifiedServer(core, { state: { skippedClockWeeks: ['2026-10-12'] } });
  assert.equal(await skippedWeeks(fresh), undefined, 'never shown before a successful sync');
});

test('An unreadable entry stops sync with an anonymous layout code and no calendar access', async () => {
  const h = await verifiedServer(core, { schedule: url => timetable({ week: new URL(url).searchParams.get('week'), rowEntries: unknownRowEntry }) });
  await assert.rejects(h.api.runSync(true), error => error.code === 'LECTIO_UNEXPECTED_PAGE'
    && /Lectio Sync ikke kan læse sikkert/.test(error.message)
    && /LS-ENTRY ROW\.BRICK\.NO-LINK\.TT\.NONE/.test(error.technicalDetail) && !/Nytår/.test(error.technicalDetail));
  assert.equal(h.requests.filter(request => request.url.includes('googleapis')).length, 0);
});

test('A multi-day activity shown in two weeks with week-specific links is imported once', async () => {
  // Lectio adds the week a link was shown in (prevurl) to activity links.
  const trip = week => `<a class="s2skemabrik" href="/lectio/148/aktivitet/aktivitetforside2.aspx?absid=900&amp;prevurl=SkemaNy.aspx%3fweek%3d${week}" data-tooltip="Udveksling&#10;1/10-2026 08:00 til 6/10-2026 16:00&#10;Hold: 2x">Udveksling</a>`;
  const h = await verifiedServer(core, {
    state: { settings: { horizonWeeks: 2, includeTitle: false, includeDescription: false } },
    schedule: url => {
      const week = new URL(url).searchParams.get('week');
      return timetable({ week, rowEntries: ['402026', '412026'].includes(week) ? trip(week) : '' });
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  assert.equal((await h.api.runSync(true)).inserted, 0);
  assert.equal(h.remote.length, 1);
  assert.equal(h.requests.filter(request => request.url.includes('/aktivitet/')).length, 0);
});

test('A real conflict names the differing fields, not their values', async () => {
  const lessonIn = (week, room) => timetable({ week, rowEntries: `<a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=900" data-tooltip="Udveksling&#10;1/10-2026 08:00 til 6/10-2026 16:00&#10;Lokale: ${room}">Udveksling</a>` });
  const h = await verifiedServer(core, { state: { settings: { horizonWeeks: 2 } }, schedule: url => {
    const week = new URL(url).searchParams.get('week');
    return week === '402026' ? lessonIn(week, 'A1') : week === '412026' ? lessonIn(week, 'B2') : timetable({ week });
  } });
  await assert.rejects(h.api.runSync(true), error => error.technicalDetail === 'LS-CONFLICT location' && h.writes().length === 0);
});

// --- Review of PR #14: multi-day evidence and per-day uncertainty ------------

const safari = await compileFixture('src', 'safari');
const safariApi = (await verifiedServer(safari)).api;
const managedEvent = (start, end) => ({ id: 'e', sourceId: 'absid:999', status: 'confirmed',
  content: { start: { dateTime: start }, end: { dateTime: end } } });
const days = (from, count) => Array.from({ length: count }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10));

test('A removed multi-week activity that started before the read window is judged by the read days it overlaps', async () => {
  const srp = managedEvent('2026-12-01T08:00:00+01:00', '2026-12-19T15:00:00+01:00');
  const covered = new Set(days('2026-12-14', 5));
  assert.equal((await safariApi.verifyCalendarEvidence(account, [srp], [], covered, new Set())).length, 1);
  // A marker on one of its read days leaves it untouched.
  assert.equal((await safariApi.verifyCalendarEvidence(account, [srp], [], covered, new Set(['2026-12-15']))).length, 0);
  // It overlaps no read day: still no evidence.
  await assert.rejects(safariApi.verifyCalendarEvidence(account, [srp], [], new Set(days('2027-01-04', 5)), new Set()), { code: 'LECTIO_UNEXPECTED_PAGE' });
  // An all-day event is judged the same way.
  const allDay = { id: 'a', sourceId: 'absid:998', status: 'confirmed', content: { start: { date: '2026-12-10' }, end: { date: '2026-12-16' } } };
  assert.equal((await safariApi.verifyCalendarEvidence(account, [allDay], [], covered, new Set())).length, 1);
});

test('Sync and repair remove a multi-week activity that disappeared mid-period instead of failing every sync', async () => {
  const h = await verifiedServer(core, { state: { settings: { horizonWeeks: 2 } }, schedule: url => timetable({ week: new URL(url).searchParams.get('week') }) });
  const resource = await h.resource({ id: await h.api.stableGoogleEventId('148', '42', 'absid:999'),
    start: { dateTime: '2026-09-21T08:00:00+02:00' }, end: { dateTime: '2026-10-09T15:00:00+02:00' } });
  resource.extendedProperties.private.sourceId = 'absid:999';
  h.remote.push(resource);
  const preview = await h.api.previewCalendarRepair();
  assert.deepEqual(Array.from(preview.changes, change => change.kind), ['delete']);
  assert.equal((await h.api.runSync(true)).deleted, 0, 'the first absence is only counted');
  assert.equal((await h.api.runSync(true)).deleted, 1);
  assert.equal(h.remote.length, 0);
});

test('A FULL marker makes only the days its interval covers uncertain', () => {
  const parsed = parse({ rowEntries: rowEntry('Ekskursion&#10;29/9-2026 10:00 til 30/9-2026 12:00') });
  assert.deepEqual(Array.from(parsed.uncertainDates).sort(), ['2026-09-29', '2026-09-30']);
  assert.deepEqual(Array.from(parse({ rowEntries: rowEntry('Juleferie&#10;1/10-2026') }).uncertainDates), ['2026-10-01']);
});

test('An entry in an undated cell nested inside a dated cell does not inherit its date', () => {
  const nested = '<table><tr><td><a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=123" data-tooltip="Biology&#10;08:00 til 09:00">Biology</a></td></tr></table>';
  assert.throws(() => parse({ cells: { '2026-09-30': nested } }), error => error.code === 'UNEXPECTED_PAGE' && /LS-ENTRY ROW\.BRICK\.LINK-ID/.test(error.message));
  // With its own full interval it is a real activity and is imported from that interval.
  const own = nested.replace('08:00 til 09:00', '30/9-2026 08:00 til 30/9-2026 09:00');
  assert.equal(parse({ cells: { '2026-09-30': own } }).events[0].start, '2026-09-30T08:00:00');
});

test('A removed weekend-only event in a read week is left untouched, not blocking sync', async () => {
  const weekdays = new Set(days('2026-12-14', 5));
  const saturday = managedEvent('2026-12-19T10:00:00+01:00', '2026-12-19T14:00:00+01:00');
  assert.equal((await safariApi.verifyCalendarEvidence(account, [saturday], [], weekdays, new Set())).length, 0);
  const allDaySunday = { id: 's', sourceId: 'absid:997', status: 'confirmed', content: { start: { date: '2026-12-20' }, end: { date: '2026-12-21' } } };
  assert.equal((await safariApi.verifyCalendarEvidence(account, [allDaySunday], [], weekdays, new Set())).length, 0);
  // Weekdays only uncertain still counts as a read week.
  assert.equal((await safariApi.verifyCalendarEvidence(account, [saturday], [], new Set(), weekdays)).length, 0);
});

test('A removed event in a week Lectio was not read for still stops sync', async () => {
  const weekdays = new Set(days('2026-12-14', 5));
  await assert.rejects(safariApi.verifyCalendarEvidence(account, [managedEvent('2026-12-26T10:00:00+01:00', '2026-12-26T14:00:00+01:00')], [], weekdays, new Set()), { code: 'LECTIO_UNEXPECTED_PAGE' });
  // A weekend event reaching into an unread week is not covered either.
  await assert.rejects(safariApi.verifyCalendarEvidence(account, [managedEvent('2026-12-19T10:00:00+01:00', '2026-12-22T14:00:00+01:00')], [], weekdays, new Set()), { code: 'LECTIO_UNEXPECTED_PAGE' });
});

test('Sync and repair leave a removed weekend event alone instead of failing', async () => {
  const h = await verifiedServer(core, { state: { settings: { horizonWeeks: 2 } }, schedule: url => timetable({ week: new URL(url).searchParams.get('week') }) });
  const resource = await h.resource({ id: await h.api.stableGoogleEventId('148', '42', 'absid:996'),
    start: { dateTime: '2026-10-03T10:00:00+02:00' }, end: { dateTime: '2026-10-03T14:00:00+02:00' } });
  resource.extendedProperties.private.sourceId = 'absid:996';
  h.remote.push(resource);
  assert.deepEqual(Array.from((await h.api.previewCalendarRepair()).changes, change => change.kind), []);
  assert.equal((await h.api.runSync(true)).deleted, 0);
  assert.equal((await h.api.runSync(true)).deleted, 0);
  assert.equal(h.remote.length, 1);
});
