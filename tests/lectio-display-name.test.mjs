import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import vm from 'node:vm';

const bundle = await build({ entryPoints: ['src/core/account.ts'], bundle: true, write: false, format: 'iife', globalName: 'accountApi' });
const ctx = vm.createContext({ URL });
vm.runInContext(bundle.outputFiles[0].text, ctx);
const { personalTimetableAccountFromDocument, personalTimetableLabel } = ctx.accountApi;
const own = 'https://www.lectio.dk/lectio/148/SkemaNy.aspx';

function timetable(textContent, marker = 'S42') {
  const title = { textContent, getAttribute: () => marker };
  const timetable = {};
  const form = { contains: node => node === title || node === timetable, getAttribute: () => './SkemaNy.aspx' };
  return {
    querySelectorAll: selector => ({
      'form#aspnetForm': [form], '#s_m_HeaderContent_MainTitle': [title], 'table.s2skema': [timetable]
    })[selector] ?? []
  };
}

test('The personal heading supplies a display name without class or student ID', () => {
  const result = personalTimetableAccountFromDocument(timetable('Eleven Sofie Nørgaard-Jensen, 3x -  Skema'), own);
  assert.equal(result.studentId, '42');
  assert.equal(result.displayName, 'Sofie Nørgaard-Jensen');
  assert.equal(personalTimetableLabel({ ...result, schoolName: 'Testgymnasium' }), 'Sofie Nørgaard-Jensen · Testgymnasium');
});

test('A teacher can have a display name, with role-only as a safe fallback', () => {
  const result = personalTimetableAccountFromDocument(timetable('Lærer Renée O’Connor – Skema', 'T37'), own);
  assert.equal(result.teacherId, '37');
  assert.equal(result.displayName, 'Renée O’Connor');
  const unknown = personalTimetableAccountFromDocument(timetable('Skema', 'T37'), own);
  assert.equal(personalTimetableLabel(unknown), 'Lærerskema');
});

test('A classmate page or invalid owner card is not a source of personal names', () => {
  const doc = timetable('Eleven Ida Andersen, 3x - Skema');
  assert.equal(personalTimetableAccountFromDocument(doc, own + '?type=elev&elevid=42'), undefined);
  assert.equal(personalTimetableAccountFromDocument(timetable('Eleven Ida Andersen, 3x - Skema', 'G42'), own), undefined);
});

test('The popup never substitutes the raw ID when the display name is missing or malformed', () => {
  for (const displayName of [undefined, '12345', 'Ida 12345', 'Ida\u202e Andersen', '<b>Ida</b>']) {
    assert.equal(personalTimetableLabel({ displayName, studentId: '12345', schoolId: '148', schoolName: 'Testgymnasium' }),
      'Elevskema · Testgymnasium');
  }
  assert.equal(personalTimetableLabel({ studentId: '12345' }), 'Elevskema');
});
