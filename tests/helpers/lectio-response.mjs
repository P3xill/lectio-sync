// Build complete authenticated timetable pages for integration fixtures. Legacy
// fixture bricks describe one fixed week; other requested weeks are valid empty
// weeks. Tests of bad ownership/HTML use rawLectio to bypass this generator.
export function schedulePage(html, account, rawUrl) {
  if (!html.includes('class="s2skema"')) return html;
  const request = new URL(rawUrl);
  const identityUrl = `https://www.lectio.dk/lectio/${account.schoolId}/SkemaNy.aspx?${account.teacherId ? `type=laerer&laererid=${account.teacherId}` : `type=elev&elevid=${account.studentId}`}`;
  const week = request.searchParams.get('week');
  if (week) {
    const jan4 = new Date(Date.UTC(Number(week.slice(2)), 0, 4));
    const monday = new Date(jan4.getTime() + ((Number(week.slice(0, 2)) - 1) * 7 - ((jan4.getUTCDay() || 7) - 1)) * 86400000);
    const from = monday.toISOString().slice(0, 10);
    const through = new Date(monday.getTime() + 7 * 86400000).toISOString().slice(0, 10);
    const date = html.match(/data-date="([^"]+)"/)?.[1];
    if (date && (date < from || date >= through)) {
      html = html.replace(/<a\b[^>]*class="[^"]*(?:s2skemabrik|s2bgbox)[^"]*"[\s\S]*?<\/a>/g, '').replace(/data-date="[^"]+"/g, `data-date="${from}"`);
    }
  }
  return `<nav><a href="${identityUrl.replaceAll('&', '&amp;')}">Mit skema</a></nav><form action="${identityUrl.replaceAll('&', '&amp;')}">${html}</form>`;
}

export function fixedDate(now = () => Date.parse('2026-09-30T10:00:00Z')) {
  return class extends Date {
    constructor(...args) { super(...(args.length ? args : [now()])); }
    static now() { return now(); }
  };
}
