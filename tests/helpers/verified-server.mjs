import { fixture, account } from './performance-fixture.mjs';
import { schedulePage } from './lectio-response.mjs';

export const personalUrl = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';
export const bioBrick = `<table class="s2skema"><tr><td data-date="2026-09-30"><a class="s2skemabrik" href="/lectio/148/SkemaNy.aspx?absid=123" data-tooltip="Biology&#10;30/9-2026 08:00 til 09:00&#10;Hold: 23 Bi-v/2&#10;Lærer: AA&#10;Lokale: 30">Biology</a></td></tr></table>`;
export const envelope = (url, html = bioBrick) => schedulePage(html, account, url);

export const isCalendarWrite = ({ url, method }) =>
  url.includes('/calendar/v3/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

const calendarPath = (id = 'calendar') => `/calendar/v3/calendars/${encodeURIComponent(id)}/events`;
export function eventRequest(events, url, init, revision = 1, eventsPath = calendarPath()) {
  const { origin, pathname } = new URL(url);
  const method = init.method ?? 'GET';
  const missing = () => new Response('Unknown event', { status: 404 });
  if (origin !== 'https://www.googleapis.com') return missing();
  if (pathname === eventsPath) {
    if (method === 'GET') return Response.json({ items: events });
    if (method !== 'POST') return missing();
    const resource = JSON.parse(init.body);
    if (events.some(event => event.id === resource.id)) return new Response('Duplicate', { status: 409 });
    resource.etag = `"revision-${revision}"`;
    events.push(resource);
    return Response.json(resource);
  }
  if (!pathname.startsWith(eventsPath + '/')) return missing();
  const id = decodeURIComponent(pathname.slice(eventsPath.length + 1));
  const index = events.findIndex(event => event.id === id);
  if (index < 0) return missing();
  if (method === 'GET') return Response.json(events[index]);
  if (init.headers?.['If-Match'] && init.headers['If-Match'] !== events[index].etag) return new Response('Precondition failed', { status: 412 });
  if (method === 'DELETE') {
    events.splice(index, 1);
    return new Response(null, { status: 204 });
  }
  if (method !== 'PUT') return missing();
  events[index] = { ...JSON.parse(init.body), id, etag: `"revision-${revision}"` };
  return Response.json(events[index]);
}

// Compare in Copenhagen wall time, including local all-day dates.
const copenhagen = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen', dateStyle: 'short', timeStyle: 'medium' });
function localTime(value) {
  if (/(Z|[+-]\d\d:\d\d)$/i.test(value)) return copenhagen.format(new Date(value)).replace(' ', 'T');
  return value.length === 10 ? value + 'T00:00:00' : value;
}

export async function verifiedServer(bundle, options = {}) {
  const remote = options.events ?? [];
  const eventsPath = calendarPath(options.calendarId);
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
    const write = init.method && init.method !== 'GET';
    if (write && server.rejectWrite) return server.rejectWrite(url, init, context);
    const { origin, pathname, searchParams: query } = new URL(url);
    if (write || origin !== 'https://www.googleapis.com' || pathname !== eventsPath) {
      return eventRequest(remote, url, init, revision++, eventsPath);
    }
    // Return unmarked events too to verify client-side private-event protection.
    // Like Google, list every event that overlaps the window, including events
    // that started before it.
    const min = query.has('timeMin') && localTime(query.get('timeMin'));
    const max = query.has('timeMax') && localTime(query.get('timeMax'));
    const items = min && max ? remote.filter(event => {
      // A test may list an entry whose times the filter below cannot read.
      if (options.alwaysListed?.(event)) return true;
      const start = event.start?.dateTime ?? event.start?.date;
      if (!start) return true;
      const end = event.end?.dateTime ?? event.end?.date;
      return (end ? localTime(end) > min : localTime(start) >= min) && localTime(start) < max;
    }) : remote;
    return Response.json({ id: 'calendar', items });
  } });
  Object.assign(server, h);
  server.writes = () => h.requests.filter(isCalendarWrite);
  server.desired = async () => h.api.toCalendarEvent(h.api.parseLectioSchedule(bioBrick).events[0], account, (await h.api.getState()).settings);
  server.resource = async (patch = {}) => ({ ...h.api.toGoogleResource(await server.desired()), etag: '"original"', ...patch });
  return server;
}
