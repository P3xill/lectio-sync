import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFixture, fixture, STATE_KEY, account } from './helpers/performance-fixture.mjs';
import { verifiedServer, envelope, bioBrick, personalUrl } from './helpers/verified-server.mjs';

const bundle = await compileFixture();
const startup = await compileFixture('src', 'chrome', { startup: true });
const sender = { url: personalUrl };
const seen = (studentId = '42') => ({ type: 'LECTIO_PAGE_SEEN', url: personalUrl, studentId, identityEvidence: 'personal-timetable-v1' });

for (const bindingVersion of [undefined, 0, 2, '1']) {
  test(`Legacy/invalid binding ${bindingVersion} cannot synchronize before explicit verification`, async () => {
    const h = await verifiedServer(bundle, { state: { lectioAccount: { ...account, bindingVersion } } });
    await assert.rejects(h.api.runSync(true), error => error.code === 'LECTIO_IDENTITY_REQUIRED');
    assert.equal(h.requests.length, 0);
    assert.equal(h.data[STATE_KEY].lastError.code, 'LECTIO_IDENTITY_REQUIRED');
  });
}

test('Passive discovery, including another student, never changes a confirmed connection', async () => {
  const h = fixture(startup);
  const original = structuredClone(h.data[STATE_KEY].lectioAccount);
  await h.send(seen('99'), sender);
  assert.deepEqual(h.data[STATE_KEY].lectioAccount, original);
  assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);
});

test('Sync uses the signed-in timetable without an identity query and verifies the owner on every response', async () => {
  let contextCard = 'S42';
  const h = await verifiedServer(bundle, {
    state: { lectioAccount: { ...account, personalTimetable: true } },
    schedule: rawUrl => {
      const request = new URL(rawUrl);
      assert.deepEqual([...request.searchParams.keys()], ['week']);
      const table = envelope(rawUrl).match(/<table[\s\S]*<\/table>/)[0];
      return `<form id="aspnetForm" action="./SkemaNy.aspx">
        <div id="s_m_HeaderContent_MainTitle" data-lectioContextCard="${contextCard}">Skema</div>${table}</form>`;
    }
  });
  assert.equal((await h.api.runSync(true)).inserted, 1);
  const writes = h.writes().length;
  contextCard = 'S99';
  await assert.rejects(h.api.runSync(true), error => error.code === 'LECTIO_UNEXPECTED_PAGE');
  assert.equal(h.writes().length, writes);
});

test('An old wrong student requires a signed-in timetable candidate and one-use explicit confirmation', async () => {
  const h = fixture(startup, { sessionLectioAccount: account, state: { lectioAccount: { ...account, studentId: '99', bindingVersion: 1, personalTimetable: undefined }, fullSyncThrough: '2027-01-01T00:00:00.000Z' } });
  await h.send({ ...seen(), identityEvidence: undefined }, sender);
  assert.equal((await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate, undefined);
  await h.send(seen(), sender);
  assert.equal(h.data[STATE_KEY].lectioAccount.studentId, '99');
  const candidate = (await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate;
  assert.equal(candidate.studentId, '42');
  assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: '0'.repeat(36) })).ok, false);
  assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: candidate.token }, sender)).ok, false, 'Content pages cannot confirm');
  assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: candidate.token })).ok, true);
  assert.equal(h.data[STATE_KEY].lectioAccount.studentId, '42');
  assert.equal(h.data[STATE_KEY].lectioAccount.bindingVersion, 1);
  assert.equal(h.data[STATE_KEY].googleCalendarId, undefined);
  assert.equal(h.data[STATE_KEY].calendarReconnectRequired, true);
  assert.equal(h.data[STATE_KEY].fullSyncThrough, undefined);
  assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token: candidate.token })).ok, false);
});

test('Confirming the same legacy ID still invalidates old coverage and absence history', async () => {
  const h = fixture(startup, { state: { lectioAccount: { ...account, bindingVersion: undefined }, fullSyncThrough: '2027-01-01T00:00:00.000Z', sourceSnapshots: { old: { fingerprint: 'old', missingStreak: 1, lastSeenAt: account.connectedAt } } } });
  await h.send(seen(), sender);
  const { token } = (await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate;
  assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token })).ok, true);
  assert.equal(h.data[STATE_KEY].fullSyncThrough, undefined);
  assert.deepEqual(h.data[STATE_KEY].sourceSnapshots, {});
});

for (const after of ['expires', 'disconnects']) {
  test(`A candidate cannot be confirmed after it ${after}`, async () => {
    let now = Date.parse('2026-09-30T10:00:00Z');
    const h = fixture(startup, { now: () => now, state: { lectioAccount: { ...account, bindingVersion: undefined } } });
    await h.send(seen(), sender);
    const { token } = (await h.send({ type: 'GET_POPUP_STATE' })).data.lectioCandidate;
    if (after === 'expires') now += 6 * 60000; else await h.send({ type: 'DISCONNECT', target: 'lectio' });
    assert.equal((await h.send({ type: 'CONFIRM_LECTIO_ACCOUNT', token })).ok, false);
  });
}

for (const [label, change] of [
  ['classmate header', html => html.replace('="S42"', '="S99"')],
  ['teacher header with the same numeric ID', html => html.replace('="S42"', '="T42"')],
  ['personal heading missing', html => html.replace(/<div[^>]*>Skema<\/div>/, '')],
  ['empty form action cannot inherit requested identity', html => html.replace(/action="[^"]+"/, 'action=""')],
  ['identity-bearing form action', html => html.replace('action="./SkemaNy.aspx"', 'action="./SkemaNy.aspx?elevid=99"')],
  ['wrong-school form action', html => html.replace('action="./SkemaNy.aspx"', 'action="/lectio/149/SkemaNy.aspx"')],
  ['timetable form missing', html => html.replace(/<form[^>]*>/, '')],
  ['duplicate owner headings', html => html + '<div id="s_m_HeaderContent_MainTitle" data-lectiocontextcard="S99">Skema</div>'],
  ['duplicate timetable forms', html => html + '<form id="aspnetForm" action="./SkemaNy.aspx"></form>'],
  ['detached owner heading', html => html.replace(/(<div[^>]*>Skema<\/div>)/, '').replace('</form>', '</form><div id="s_m_HeaderContent_MainTitle" data-lectiocontextcard="S42">Skema</div>')],
  ['stale week in body despite correct URL', () => envelope(personalUrl + '?week=402026')],
  ['login expired', () => 'Log ind med MitID'],
  ['malformed brick', html => html.replace('08:00 til 09:00', '08:00 til 07:00')]
]) {
  test(`Unverified timetable (${label}) cannot write calendar events`, async () => {
    const h = await verifiedServer(bundle, { schedule: url => change(envelope(url)) });
    await assert.rejects(h.api.runSync(true));
    assert.equal(h.writes().length, 0);
    await assert.rejects(h.api.previewCalendarRepair());
    assert.equal(h.writes().length, 0);
  });
}

const timedStart = { dateTime: '2026-09-30T08:00:00', timeZone: 'Europe/Copenhagen' };
const timedEnd = { dateTime: '2026-09-30T09:00:00', timeZone: 'Europe/Copenhagen' };
for (const [field, value, expected] of [
  ['summary', 'Physics', 'Biology'],
  ['location', '35', '30'],
  ['description', 'Wrong teacher', 'Class: 23 Bi-v/2\n\nTeacher: AA\n\nSynced privately by Lectio Sync.'],
  ['start', { ...timedStart, dateTime: '2026-09-30T10:00:00' }, timedStart],
  ['end', { ...timedEnd, dateTime: '2026-09-30T11:00:00' }, timedEnd],
  ['colorId', '11', undefined],
  ['transparency', 'transparent', 'opaque']
]) {
  test(`Actual ${field} is corrected even when the stored fingerprint already matches`, async () => {
    const h = await verifiedServer(bundle);
    h.remote.push(await h.resource({ [field]: value }));
    const id = h.remote[0].id;
    const result = await h.api.runSync(true);
    assert.equal(result.updated, 1);
    assert.equal(h.remote.length,1);
    assert.equal(h.remote[0].id,id);
    assert.deepEqual(h.remote[0][field], expected);
    assert.equal(h.api.calendarContentMatches(await h.desired(), h.remote[0]), true);
    assert.equal((await h.api.runSync(true)).updated,0);
    assert.equal(h.writes()[0].headers['If-Match'],'"original"');
  });
}

test('All-day corruption is corrected and offset/millisecond-equivalent times do not cause write loops', async () => {
  const h = await verifiedServer(bundle);
  h.remote.push(await h.resource({ start: { date:'2026-09-30' }, end:{date:'2026-10-01'} }));
  assert.equal((await h.api.runSync(true)).updated,1);
  assert.deepEqual(h.remote[0].start, timedStart);
  assert.deepEqual(h.remote[0].end, timedEnd);
  h.remote[0].start = {dateTime:'2026-09-30T06:00:00.000Z'};
  h.remote[0].end = {dateTime:'2026-09-30T07:00:00+00:00'};
  assert.equal((await h.api.runSync(true)).updated,0);
});

test('Repair previews old physics, missing biology and private appointments without writing, applies once, then is idempotent', async () => {
  const h = await verifiedServer(bundle);
  const old = await h.resource({id:await h.api.stableGoogleEventId(account.schoolId, account.studentId, 'absid:999'), summary:'Physics'});
  old.extendedProperties.private.sourceId='absid:999';
  const privateEvent = {id:'private-work', summary:'Work', start:{dateTime:'2026-09-30T08:00:00'}, end:{dateTime:'2026-09-30T09:00:00'}};
  h.remote.push(old,privateEvent);
  const review = await h.api.previewCalendarRepair();
  assert.deepEqual(Array.from(review.changes, change => change.kind).sort(),['delete','insert']);
  assert.equal(review.changes.some(change => change.title === 'Work'),false);
  assert.equal(h.writes().length,0);
  const result = await h.api.applyCalendarRepair(review.token);
  assert.equal(result.deleted,1); assert.equal(result.inserted,1);
  assert.deepEqual(h.writes().filter(r => r.method === 'DELETE').map(r => [
    new URL(r.url).pathname, r.headers['If-Match']
  ]), [[`/calendar/v3/calendars/calendar/events/${old.id}`, old.etag]]);
  assert.equal(h.remote.length,2);
  assert.deepEqual(h.remote.find(event => event.id === 'private-work'),privateEvent);
  const requests = h.requests.length;
  await assert.rejects(h.api.applyCalendarRepair(review.token), /Repair review expired/);
  assert.equal(h.requests.length, requests);
  assert.equal((await h.api.previewCalendarRepair()).changes.length,0);
});

for (const change of ['calendar','lectio','settings','account','etag']) {
  test(`A ${change} change after repair review invalidates approval without any writes`, async () => {
    const h = await verifiedServer(bundle);
    h.remote.push(await h.resource({summary:'Physics'}));
    const review = await h.api.previewCalendarRepair();
    if (change === 'calendar') h.remote[0].summary='Externally edited';
    if (change === 'etag') h.remote[0].etag='"newer"';
    if (change === 'lectio') h.schedule = url => envelope(url, bioBrick.replaceAll('Biology','Cells'));
    if (change === 'settings') h.data[STATE_KEY].settings.includeTeacher=false;
    if (change === 'account') h.data[STATE_KEY].lectioAccount.connectedAt='2026-09-02T00:00:00.000Z';
    await assert.rejects(h.api.applyCalendarRepair(review.token), /changed since review/);
    assert.equal(h.writes().length,0);
  });
}

test('Expired, replaced and unknown repair reviews cannot be applied', async () => {
  let now = Date.parse('2026-09-30T10:00:00Z');
  const h = await verifiedServer(bundle, {now:() => now});
  const first = await h.api.previewCalendarRepair();
  await h.api.previewCalendarRepair();
  await assert.rejects(h.api.applyCalendarRepair(first.token));
  await h.api.previewCalendarRepair();
  await assert.rejects(h.api.applyCalendarRepair('unknown'), /Repair review expired/);
  const current = await h.api.previewCalendarRepair();
  now += 11 * 60000;
  await assert.rejects(h.api.applyCalendarRepair(current.token));
  assert.equal(h.writes().length,0);
});

test('Calendar preconditions stop writes after a remote edit during application', async () => {
  const h = await verifiedServer(bundle);
  h.remote.push(await h.resource({summary:'Physics'}));
  const review = await h.api.previewCalendarRepair();
  h.rejectWrite = () => Response.json({error:{message:'Changed concurrently'}},{status:412});
  await assert.rejects(h.api.applyCalendarRepair(review.token), error => error.calendarMayHaveChanged === true);
  assert.deepEqual(h.writes().map(r => [r.method, new URL(r.url).pathname, r.headers['If-Match']]), [
    ['PUT', `/calendar/v3/calendars/calendar/events/${h.remote[0].id}`, '"original"']
  ]);
  assert.equal(h.remote[0].summary,'Physics');
});

test('Calendar maintenance excludes simultaneous automatic sync and a second repair', async () => {
  const h = await verifiedServer(bundle);
  let finish;
  const gate = new Promise(resolve => {finish=resolve;});
  h.pauseRead=() => gate;
  const pending = h.api.previewCalendarRepair();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(h.api.runSync(true));
  await assert.rejects(h.api.previewCalendarRepair());
  finish();
  await pending;
  h.pauseRead=undefined;
  assert.equal((await h.api.runSync(true)).inserted,1);
});

test('Copenhagen midnight window boundaries include the first hour on Mondays in summer and winter', () => {
  const {api}=fixture(bundle);
  assert.equal(api.copenhagenDayStart(new Date('2026-09-28T00:00:00Z')),'2026-09-27T22:00:00.000Z');
  assert.equal(api.copenhagenDayStart(new Date('2026-11-30T00:00:00Z')),'2026-11-29T23:00:00.000Z');
});

test('Calendar listing includes only events overlapping the Copenhagen week at both Sunday edges', async () => {
  const h = await verifiedServer(bundle);
  for (const [id, start, end] of [
    ['before', '2026-09-27T23:00:00', '2026-09-28T00:00:00'],
    ['overlap', '2026-09-27T21:30:00Z', '2026-09-27T22:30:00Z'],
    ['sunday', '2026-10-04T23:00:00', '2026-10-05T00:00:00'],
    ['after', '2026-10-05T00:00:00', '2026-10-05T01:00:00']
  ]) h.remote.push(await h.resource({ id, start: { dateTime: start }, end: { dateTime: end } }));
  const items = await new h.api.GoogleCalendarAdapter().listManaged('calendar', {
    timeMin: '2026-09-27T22:00:00Z', timeMax: '2026-10-04T22:00:00Z'
  });
  assert.deepEqual(Array.from(items, item => item.id), ['overlap', 'sunday']);
});

test('Changing a confirmed connection requires choosing and confirming a new candidate explicitly', async () => {
  const h=fixture(startup,{sessionLectioAccount: {...account, studentId:'43'}, sendMessage:async()=>({url:personalUrl,studentId:'43',identityEvidence:'personal-timetable-v1'})});
  const result=await h.send({type:'START_LECTIO_SETUP'});
  assert.equal(result.ok,true);
  assert.equal(h.data[STATE_KEY].lectioAccount.studentId,'42');
  assert.equal(result.data.lectioCandidate.studentId,'43');
  assert.equal((await h.send({type:'CONFIRM_LECTIO_ACCOUNT',token:result.data.lectioCandidate.token})).ok,true);
  assert.equal(h.data[STATE_KEY].lectioAccount.studentId,'43');
  assert.equal(h.data[STATE_KEY].googleCalendarId,undefined);
  assert.equal(h.data[STATE_KEY].calendarReconnectRequired,true);
  assert.equal((await h.send({type:'SYNC_NOW'})).ok,false);
  assert.ok(h.requests.every(request => request.url.startsWith('https://www.lectio.dk/')));
});

test('A background restart cannot apply an old repair token', async () => {
  const first=await verifiedServer(bundle);
  const preview=await first.api.previewCalendarRepair();
  const restarted=await verifiedServer(bundle, { events: first.remote });
  Object.assign(restarted.data, structuredClone(first.data));
  await assert.rejects(restarted.api.applyCalendarRepair(preview.token), /Repair review expired/);
  assert.equal(restarted.requests.length, 0);
  assert.equal(restarted.writes().length,0);
});

test('Partial repair failure persists an honest error state and a new review recovers without duplicates', async () => {
  const h=await verifiedServer(bundle);
  const old=await h.resource({id:await h.api.stableGoogleEventId(account.schoolId, account.studentId, 'absid:999'),summary:'Physics'});
  old.extendedProperties.private.sourceId='absid:999';
  h.remote.push(old);
  const review=await h.api.previewCalendarRepair();
  let inserted;
  h.rejectWrite=async(url,init)=>{
    if(init.method==='DELETE') return Response.json({error:{message:'Unavailable'}},{status:503});
    inserted=JSON.parse(init.body);h.remote.push(inserted);return Response.json(inserted);
  };
  await assert.rejects(h.api.applyCalendarRepair(review.token),error=>error.calendarMayHaveChanged);
  assert.equal(h.data[STATE_KEY].status,'safe_error');
  assert.equal(h.remote.length,2);
  h.rejectWrite=undefined;
  const fresh=await h.api.previewCalendarRepair();
  assert.equal(fresh.changes.filter(change=>change.kind==='insert').length,0);
  assert.equal(fresh.changes.filter(change=>change.kind==='delete').length,1);
  await h.api.applyCalendarRepair(fresh.token);
  assert.equal(h.remote.length,1);
  assert.equal(h.remote[0].summary,'Biology');
  assert.equal(h.data[STATE_KEY].status,'healthy');
});

test('A private event with a conflicting deterministic ID is never overwritten on insert recovery', async () => {
  const h=await verifiedServer(bundle);
  const event=await h.desired();
  const privateEvent = { id: event.id, status: 'confirmed', etag: '"private"', summary: 'Work' };
  h.remote.push(privateEvent);
  await assert.rejects(new h.api.GoogleCalendarAdapter().apply('calendar',[{kind:'insert',event}]), {
    status: 409, message: /not this managed Lectio module/
  });
  const path = '/calendar/v3/calendars/calendar/events';
  assert.deepEqual(h.requests.map(r => [r.method ?? 'GET', new URL(r.url).pathname]), [
    ['POST', path], ['GET', path + '/' + event.id]
  ]);
  assert.deepEqual(h.remote, [privateEvent]);
});

test('A binding change between queued Google writes stops remaining operations', async () => {
  const h=await verifiedServer(bundle);
  const event=await h.desired();
  let checks=0;
  await assert.rejects(new h.api.GoogleCalendarAdapter().apply('calendar',[
    {kind:'insert',event},
    {kind:'insert',event:{...event,id:'second',sourceId:'absid:456'}}
  ],async()=>{if(++checks>1) throw new Error('Connection changed');}));
  assert.equal(h.remote.length,1);
});

test('Repeating Google pagination tokens fail closed instead of accepting a partial event list', async () => {
  const h=fixture(bundle,{fetch:async()=>Response.json({items:[],nextPageToken:'same'})});
  await assert.rejects(new h.api.GoogleCalendarAdapter().listManaged('calendar',{timeMin:'2026-09-28T00:00:00Z',timeMax:'2026-10-05T00:00:00Z'}));
  assert.equal(h.requests.length,2);
});

for (const target of ['firefox','brave','safari']) {
  test(`${target}: verified personal timetable, actual content correction, repeat sync and repair are consistent`, async () => {
    const targetBundle=await compileFixture('src',target==='brave'?'chrome':target,target==='brave'?{oauthMode:'brave',braveClientId:'123456-test.apps.googleusercontent.com'}:{});
    const nativeEvents=[];
    let h;
    h=await verifiedServer(targetBundle,{
      chromeIdentity:target==='brave'?{
        getRedirectURL:()=> 'https://fixture.chromiumapp.org/',
        launchWebAuthFlow:async details=>`https://fixture.chromiumapp.org/#${new URLSearchParams({state:new URL(details.url).searchParams.get('state'),access_token:'fixture'})}`
      }:undefined,
      sendMessage:async(id,message)=>({ok:true,status:200,type:'basic',url:message.url,html:envelope(message.url)}),
      sendNativeMessage:async(host,message)=>{
        if(message.type==='ENSURE_CALENDAR') return {ok:true,data:{calendarId:'calendar',calendarName:'Lectio'}};
        if(message.type==='LIST_EVENTS') return {ok:true,data:nativeEvents.map(event=>({id:event.id,sourceId:event.sourceId,fingerprint:event.fingerprint,content:{...h.api.toGoogleResource(event),colorSupported:false}}))};
        if(message.type==='APPLY_OPERATIONS') {
          const summary={inserted:0,updated:0,deleted:0,unchanged:0,fetched:message.operations.length,completedAt:new Date().toISOString()};
          for(const operation of message.operations){
            if(operation.kind==='noop')summary.unchanged++;
            else if(operation.kind==='delete'){
              const index = nativeEvents.findIndex(event => event.id === operation.eventId);
              if (index < 0) summary.unchanged++;
              else { nativeEvents.splice(index, 1); summary.deleted++; }
            }
            else {const index=nativeEvents.findIndex(event=>event.id===(operation.eventId??operation.event.id));if(index<0){nativeEvents.push(operation.event);summary.inserted++;}else{nativeEvents[index]=operation.event;summary.updated++;}}
          }
          return {ok:true,data:summary};
        }
        throw new Error('Unexpected native message');
      }
    });
    if(target==='firefox')h.data.lectioSyncFirefoxGoogleRefreshTokenV1='refresh-fixture';
    const desired=await h.desired();
    if(target==='safari')nativeEvents.push({...desired,summary:'Physics'});
    else h.remote.push(await h.resource({summary:'Physics'}));
    assert.equal((await h.api.runSync(true)).updated,1);
    assert.equal((await h.api.runSync(true)).updated,0);
    assert.equal((await h.api.previewCalendarRepair()).changes.length,0);
    if(target==='safari')nativeEvents[0].summary='Physics';else h.remote[0].summary='Physics';
    const review=await h.api.previewCalendarRepair();
    assert.equal(review.changes.length,1);
    assert.equal((await h.api.applyCalendarRepair(review.token)).updated,1);
    assert.equal((await h.api.previewCalendarRepair()).changes.length,0);
  });
}

for(const mode of ['outside-form','second-timetable','conflicting-module']){
  test(`Ambiguous schedule data (${mode}) cannot import a module from another table or occurrence`,async()=>{
    const h=await verifiedServer(bundle,{schedule:url=>{
      const page=envelope(url);
      if(mode==='outside-form')return page+bioBrick.replace('absid=123','absid=999');
      if(mode==='second-timetable')return page.replace('</form>',bioBrick+'</form>');
      const brick=page.match(/<a class="s2skemabrik"[\s\S]*?<\/a>/)?.[0];
      return brick?page.replace(brick,brick+brick.replaceAll('Biology','Physics')):page;
    }});
    await assert.rejects(h.api.runSync(true));assert.equal(h.writes().length,0);
  });
}

test('Conflicting versions of one module across fetched weeks cannot be silently chosen',()=>{
  const {api}=fixture(bundle);
  const source=api.parseLectioSchedule(bioBrick).events[0];
  assert.throws(()=>api.uniqueLectioEvents([source,{...source,start:'2026-10-01T08:00:00'}]));
  assert.equal(api.uniqueLectioEvents([source,{...source}]).length,1);
});

test('A move to another day updates the same event, while an outdated tooltip day is rejected', async()=>{
  const h=await verifiedServer(bundle);
  await h.api.runSync(true);
  const id=h.remote[0].id;
  h.schedule=url=>envelope(url,bioBrick.replaceAll('2026-09-30','2026-10-01').replace('30/9-2026','1/10-2026'));
  assert.equal((await h.api.runSync(true)).updated,1);
  assert.equal(h.remote[0].id,id);
  assert.equal(h.remote[0].start.dateTime,'2026-10-01T08:00:00');
  const before=h.writes().length;
  h.schedule=url=>envelope(url,bioBrick.replaceAll('2026-09-30','2026-10-01'));
  await assert.rejects(h.api.runSync(true));
  assert.equal(h.writes().length,before);
});

test('Conflicting tooltip hold cannot leak old notes, homework or activity titles into the visible module',()=>{
  const {api}=fixture(bundle);
  const html=bioBrick.replace('Hold: 23 Bi-v/2','Hold: 3 FY-v').replace('Lokale: 30','Lokale: 30&#10;Note: Physics notes&#10;Lektier: Physics homework').replace('>Biology</a>','><div class="s2skemabrikcontent">23 Bi-v/2 • AA • 30</div></a>');
  const event=api.parseLectioSchedule(html).events[0];
  assert.equal(event.metadataConflict,true);
  assert.equal(event.note,undefined);
  assert.equal(event.homework,undefined);
  assert.equal(event.title,'23 Bi-v/2 • AA • 30');
});

test('A deleted deterministic event can be restored even when Google omits tombstone metadata',async()=>{
  let id;
  const h=fixture(bundle,{fetch:async(url,init)=>{
    if(init.method==='POST')return Response.json({error:{message:'Already exists'}},{status:409});
    if(!init.method)return Response.json({id,status:'cancelled',etag:'"deleted"'});
    assert.equal(init.method,'PUT');assert.equal(init.headers['If-Match'],'"deleted"');
    return Response.json({id});
  }});
  const event=await h.api.toCalendarEvent(h.api.parseLectioSchedule(bioBrick).events[0],account,(await h.api.getState()).settings);
  id=event.id;
  assert.equal((await new h.api.GoogleCalendarAdapter().apply('calendar',[{kind:'insert',event}])).updated,1);
});

test('Concurrent identity and installation bookkeeping patches cannot overwrite each other',async()=>{
  const h=fixture(bundle);
  const [_,next]=await Promise.all([
    h.api.patchState({lectioAccount:{...account,studentId:'43'}}),
    h.api.patchState({nextSyncAt:'2026-09-30T11:00:00.000Z'})
  ]);
  assert.equal(next.lectioAccount.studentId,'43');
  assert.equal(h.data[STATE_KEY].lectioAccount.studentId,'43');
  assert.equal(h.data[STATE_KEY].nextSyncAt,'2026-09-30T11:00:00.000Z');
});

test('A queued reset wins over earlier pending state updates and cannot resurrect a connection',async()=>{
  const h=fixture(bundle);
  const pending=h.api.patchState({lastSuccessAt:'2026-09-30T11:00:00.000Z'});
  const reset=h.api.clearState();
  await Promise.all([pending,reset]);
  assert.equal((await h.api.getState()).lectioAccount,undefined);
});
