import { compileFixture, fixture, account } from './performance-fixture.mjs';
import { schedulePage } from './lectio-response.mjs';

export const personalUrl = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
export const bioBrick = `<table class="s2skema"><tr><td data-date="2026-09-30"><a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=123" data-tooltip="Biology&#10;30/9-2026 08:00 til 09:00&#10;Hold: 23 Bi-v/2&#10;Lærer: AA&#10;Lokale: 30">Biology</a></td></tr></table>`;
export const envelope = (url, html = bioBrick) => schedulePage(html, account, url);

export async function verifiedServer(bundle, options = {}) {
  const remote = options.events ?? [];
  let revision = 1;
  const server = { remote, schedule: options.schedule ?? ((url) => envelope(url)), rejectWrite: undefined, pauseRead: undefined };
  const h = fixture(bundle, { ...options, rawLectio: true, fetch: async (url, init, context) => {
    if (url.startsWith('https://www.lectio.dk')) {
      if (server.pauseRead) await server.pauseRead(url, context);
      const response = new Response(server.schedule(url));
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture', expires_in: 3600 });
    if (init.method && init.method !== 'GET') {
      if (server.rejectWrite) return server.rejectWrite(url, init, context);
      const eventId = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
      const index = remote.findIndex(event => event.id === eventId);
      if (init.headers?.['If-Match'] && init.headers['If-Match'] !== remote[index]?.etag) return Response.json({ error: { message: 'Precondition failed' } }, { status: 412 });
      if (init.method === 'DELETE') { if (index >= 0) remote.splice(index,1); return new Response(null, { status: 204 }); }
      const resource = JSON.parse(init.body);
      resource.etag = `"revision-${revision++}"`;
      if (init.method === 'POST') remote.push(resource); else if (index >= 0) remote[index] = resource;
      return Response.json(resource);
    }
    const query = new URL(url).searchParams;
    // Return unmarked events too to verify client-side private-event protection.
    // Like Google, list every event that overlaps the window, including events
    // that started before it.
    const items = query.has('timeMin') ? remote.filter(event => {
      // A test may list an entry whose times the filter below cannot read.
      if (options.alwaysListed?.(event)) return true;
      const start = event.start?.dateTime ?? event.start?.date;
      if (!start) return true;
      const end = event.end?.dateTime ?? event.end?.date;
      const from = Date.parse(start);
      const through = end ? Date.parse(end) : from + 1;
      return through > Date.parse(query.get('timeMin')) && from < Date.parse(query.get('timeMax'));
    }) : remote;
    return Response.json({ id: 'calendar', items });
  } });
  Object.assign(server, h);
  server.writes = () => h.requests.filter(request => ['POST','PUT','PATCH','DELETE'].includes(request.method));
  server.desired = async () => h.api.toCalendarEvent(h.api.parseLectioSchedule(bioBrick).events[0], account, (await h.api.getState()).settings);
  server.resource = async (patch = {}) => ({ ...h.api.toGoogleResource(await server.desired()), etag: '"original"', ...patch });
  return server;
}
