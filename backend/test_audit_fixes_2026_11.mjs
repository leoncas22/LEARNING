// Regression tests for the 2026-11 code-audit fixes (no database required).
// Run: node --test test_audit_fixes_2026_11.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { csvValue, toCsv } from './src/utils/csv.js';
import { contentMatchesMimeType, EXTENSION_BY_MIME_TYPE, ALLOWED_UPLOAD_MIME_TYPES } from './src/validators/upload.validation.js';

const read = (p) => readFile(new URL(p, import.meta.url), 'utf8');

test('M-2 CSV cells double embedded quotes', () => {
  assert.equal(csvValue('He said "hi"'), '"He said ""hi"""');
  assert.equal(csvValue(null), '""');
  assert.equal(toCsv([['a', 'b"c'], [1, 2]]), '"a","b""c"\r\n"1","2"');
});

test('M-2 CSV cells neutralise spreadsheet formulas', () => {
  for (const v of ['=HYPERLINK("x")', '+1', '-2+3', '@SUM(A1)']) {
    assert.ok(csvValue(v).startsWith(`"'`), v);
  }
  assert.equal(csvValue('Kursus K3'), '"Kursus K3"');
});

test('M-1 every allowed MIME type has a fixed extension', () => {
  for (const mime of ALLOWED_UPLOAD_MIME_TYPES) assert.match(EXTENSION_BY_MIME_TYPE[mime], /^\.[a-z]+$/);
});

test('M-1 upload content must match the declared MIME type', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const pdf = Buffer.from('%PDF-1.7\n');
  const html = Buffer.from('<html><script>alert(1)</script></html>');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
  assert.equal(contentMatchesMimeType(png, 'image/png'), true);
  assert.equal(contentMatchesMimeType(pdf, 'application/pdf'), true);
  assert.equal(contentMatchesMimeType(webp, 'image/webp'), true);
  assert.equal(contentMatchesMimeType(html, 'image/png'), false);
  assert.equal(contentMatchesMimeType(html, 'application/pdf'), false);
  assert.equal(contentMatchesMimeType(png, 'text/html'), false);
});

test('M-1 storage never derives the extension from the client file name', async () => {
  const storage = await read('./src/services/storage.service.js');
  assert.doesNotMatch(storage, /path\.extname\(originalName/);
  assert.match(storage, /extensionFor\(mimetype\)/);
  const app = await read('./src/app.js');
  assert.match(app, /X-Content-Type-Options', 'nosniff'/);
  assert.match(app, /Content-Disposition', 'attachment'/);
});

test('M-3 production mail mock does not log message bodies', async () => {
  const mail = await read('./src/services/mail.service.js');
  const prodBlock = mail.slice(mail.indexOf('if (env.isProduction)'), mail.indexOf('MOCK EMAIL'));
  assert.match(prodBlock, /return;/);
});

test('M-5 company registration can be closed and is closed on staging', async () => {
  const routes = await read('./src/routes/auth.routes.js');
  assert.match(routes, /'\/register-company',\s*companyRegistrationOpen,/);
  assert.match(routes, /REGISTRATION_CLOSED/);
  const blueprint = await read('../render.yaml');
  assert.match(blueprint, /key: ALLOW_COMPANY_REGISTRATION\s+value: "false"/);
});

test('H-1 static site rewrites client-side routes to index.html', async () => {
  const blueprint = await read('../render.yaml');
  assert.match(blueprint, /type: rewrite\s+source: \/\*\s+destination: \/index\.html/);
});

test('L-1 the shadowed /export/training route was removed', async () => {
  const routes = await read('./src/routes/reporting.routes.js');
  assert.doesNotMatch(routes, /'\/export\/training'/);
  assert.match(routes, /'\/export\/:type'/);
});

test('L-4 login spends Argon2 work for unknown accounts', async () => {
  const auth = await read('./src/services/auth.service.js');
  const login = auth.slice(auth.indexOf('export async function login'), auth.indexOf('const passwordValid'));
  assert.match(login, /verifyPassword\(await getDummyPasswordHash\(\), password\)/);
});

test('L-5 instructors cannot reassign their course to another instructor', async () => {
  const course = await read('./src/services/course.service.js');
  const update = course.slice(course.indexOf('export async function updateCourse'), course.indexOf('const data = { ...input };', course.indexOf('export async function updateCourse')));
  assert.match(update, /actingUser\.role === 'INSTRUCTOR' && input\.instructorId !== course\.instructorId/);
});
