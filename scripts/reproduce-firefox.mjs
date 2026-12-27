// Reproduce the submitted package using only its already-bundled Desktop OAuth metadata.
// Never prints or writes the installed-app credential to a separate file.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { extensionFiles } from './package-files.mjs';

const archive = process.argv[2] && resolve(process.argv[2]);
if (!archive) throw new Error('Usage: node scripts/reproduce-firefox.mjs /path/to/submitted-firefox.zip');
const extract = name => execFileSync('unzip', ['-p', archive, name], { maxBuffer: 10_000_000 });
const background = extract('background.js').toString('utf8');
const ids = [...new Set(background.match(/\d{6,}-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com/gu))];
const credentials = [...new Set(background.match(/GOCSPX-[A-Za-z0-9_-]{20,}/gu))];
if (ids.length !== 1 || credentials.length !== 1) {
  throw new Error('Expected exactly one bundled Firefox Desktop OAuth client configuration.');
}
const env = { ...process.env,
  GOOGLE_FIREFOX_OAUTH_CLIENT_ID: ids[0],
  GOOGLE_FIREFOX_OAUTH_CLIENT_SECRET: credentials[0]
};
execFileSync(process.execPath, ['scripts/build-extension.mjs', 'firefox'], { env, stdio: 'inherit' });
execFileSync(process.execPath, ['scripts/build-manifest.mjs', 'firefox'], { env, stdio: 'inherit' });
const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' })
  .split('\n').filter(name => name && !name.endsWith('/')).sort();
const expected = extensionFiles('dist/firefox');
if (entries.length !== expected.length || entries.some((name, i) => name !== expected[i])) {
  throw new Error('Firefox archive file list differs from the rebuilt package.');
}
for (const entry of expected) {
  if (!extract(entry).equals(await readFile(resolve('dist/firefox', entry)))) {
    throw new Error(`Reproduction differs: ${entry}`);
  }
}
console.log(`Firefox reproduction verified: ${expected.length} packaged files match byte-for-byte.`);
