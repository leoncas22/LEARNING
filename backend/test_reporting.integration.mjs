// Runs the real reporting queries over HTTP against an isolated PostgreSQL
// database. The contract and aggregation tests never touch Prisma, so they
// cannot notice a query that selects a column the schema does not have.
//
// Required: REPORTING_TEST_DATABASE_URL, a local database named "*_test" with
// all migrations applied and the system roles present.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';

dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const testUrl = process.env.REPORTING_TEST_DATABASE_URL;
if (!testUrl) throw new Error('REPORTING_TEST_DATABASE_URL must be explicitly configured.');
const { hostname, pathname } = new URL(testUrl);
if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) || !/_test$/i.test(pathname)) {
  throw new Error('Refusing to run: REPORTING_TEST_DATABASE_URL must be a local database named "*_test".');
}
if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run in production mode.');

// The shared Prisma singleton reads DATABASE_URL, so set it before importing the app.
process.env.DATABASE_URL = testUrl;
const { default: prisma } = await import('./src/config/db.js');
const { default: app } = await import('./src/app.js');

const suffix = randomBytes(6).toString('hex');
const DAY = 24 * 60 * 60 * 1000;
const companyIds = [];
let server;
let baseUrl;
let tokenA;
let overdueEnrollment;
let tenantA;

/** Parses fully quoted CSV (RFC 4180) without embedded line breaks. */
function parseCsv(text) {
  return text.trim().split(/\r?\n/).map((line) =>
    [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map((cell) => cell[1].replaceAll('""', '"')));
}

async function createTenant(label) {
  const roles = Object.fromEntries((await prisma.role.findMany()).map((role) => [role.name, role.id]));
  const company = await prisma.company.create({
    data: { name: `Report Test ${label} ${suffix}`, slug: `report-test-${label}-${suffix}`, status: 'ACTIVE' },
  });
  companyIds.push(company.id);
  const department = await prisma.department.create({ data: { companyId: company.id, name: `Dept ${label}` } });
  const user = (name, role) => prisma.user.create({
    data: {
      companyId: company.id,
      departmentId: department.id,
      roleId: roles[role],
      name,
      email: `${name}-${label}-${suffix}@example.test`,
      password: 'not-a-valid-hash',
      status: 'ACTIVE',
    },
  });
  const course = (title, instructorId) => prisma.course.create({
    data: {
      companyId: company.id,
      instructorId,
      title,
      slug: `${title}-${suffix}`,
      description: title,
      category: 'Test',
      difficulty: 'BEGINNER',
      passingScore: 80,
      status: 'PUBLISHED',
    },
  });
  const admin = await user('admin', 'COMPANY_ADMIN');
  const instructor = await user('instructor', 'INSTRUCTOR');
  const employees = [await user('employee1', 'EMPLOYEE'), await user('employee2', 'EMPLOYEE')];
  const courses = [await course('course1', instructor.id), await course('course2', instructor.id)];
  return { company, department, admin, employees, courses };
}

const enroll = (userId, courseId, data) => prisma.enrollment.create({ data: { userId, courseId, ...data } });

async function get(route) {
  const response = await fetch(`${baseUrl}/api/reports${route}`, { headers: { Authorization: `Bearer ${tokenA}` } });
  const text = await response.text();
  return { status: response.status, type: response.headers.get('content-type') || '', text };
}

async function getData(route) {
  const response = await get(route);
  assert.equal(response.status, 200, `${route} returned ${response.status}: ${response.text}`);
  return JSON.parse(response.text).data;
}

before(async () => {
  const a = await createTenant('a');
  const b = await createTenant('b');
  tenantA = a;
  // A hostile name that a spreadsheet would run as a formula if left as is.
  a.employees[1] = await prisma.user.update({
    where: { id: a.employees[1].id },
    data: { name: '=HYPERLINK("http://example.test","x")' },
  });

  await enroll(a.employees[0].id, a.courses[0].id, {
    status: 'COMPLETED',
    enrolledAt: new Date('2026-01-05T20:00:00Z'), // already 6 January in Jakarta
    dueDate: new Date('2026-02-01T00:00:00Z'),
    completedAt: new Date('2026-01-20T03:00:00Z'),
  });
  overdueEnrollment = await enroll(a.employees[0].id, a.courses[1].id, { status: 'IN_PROGRESS', dueDate: new Date(Date.now() - DAY) });
  await enroll(a.employees[1].id, a.courses[0].id, { status: 'ASSIGNED', dueDate: new Date(Date.now() + DAY) });
  await enroll(a.employees[1].id, a.courses[1].id, { status: 'CANCELLED' });
  // Must never appear in company A's reports.
  await enroll(b.employees[0].id, b.courses[0].id, { status: 'COMPLETED', completedAt: new Date() });

  const quiz = await prisma.quiz.create({
    data: { courseId: a.courses[0].id, title: 'Report quiz', passingScore: 70, attemptLimit: 1, status: 'PUBLISHED' },
  });
  await prisma.quizAttempt.create({
    data: { quizId: quiz.id, userId: a.employees[0].id, attemptNumber: 1, status: 'GRADED', score: 80, passed: true, completedAt: new Date() },
  });

  tokenA = jwt.sign({
    sub: a.admin.id,
    role: 'COMPANY_ADMIN',
    companyId: a.company.id,
    companySecurityVersion: a.company.securityVersion,
  }, process.env.JWT_ACCESS_SECRET, { expiresIn: '5m' });

  server = app.listen(0);
  await new Promise((resolve) => { server.once('listening', resolve); });
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  // Delete only the rows owned by the tenants created above.
  const inCompany = { companyId: { in: companyIds } };
  await prisma.quizAttempt.deleteMany({ where: { user: inCompany } });
  await prisma.quiz.deleteMany({ where: { course: inCompany } });
  await prisma.enrollment.deleteMany({ where: { user: inCompany } });
  await prisma.course.deleteMany({ where: inCompany });
  await prisma.activityLog.deleteMany({ where: inCompany });
  await prisma.user.deleteMany({ where: inCompany });
  await prisma.department.deleteMany({ where: inCompany });
  await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
  await prisma.$disconnect();
});

test('dashboard returns tenant-scoped figures computed from the database', async () => {
  const data = await getData('/dashboard');
  assert.equal(data.kpis.totalEmployees, 2);
  assert.equal(data.kpis.totalCourses, 2);
  assert.equal(data.kpis.activeTrainings, 1);
  assert.equal(data.kpis.trainingCompletionRate, 33.3);
  assert.equal(data.kpis.averageQuizScore, 80);
  assert.equal(data.training.totalAssignments, 3);
  assert.deepEqual(
    Object.fromEntries(data.training.status.map((row) => [row.name, row.value])),
    { COMPLETED: 1, IN_PROGRESS: 0, NOT_STARTED: 1, OVERDUE: 1 },
  );
  assert.equal(data.departments.length, 1);
  assert.equal(data.departments[0].employees, 2);
  assert.equal(data.departments[0].assignedTrainings, 3);
  assert.equal(data.departments[0].completedTrainings, 1);
});

test('every report section endpoint responds', async () => {
  for (const section of ['learning', 'quiz', 'certifications', 'competencies', 'departments']) {
    assert.ok(await getData(`/${section}`), section);
  }
});

test('training export is a readable CSV with one row per non-cancelled enrollment', async () => {
  const response = await get('/export/training');
  assert.equal(response.status, 200, response.text);
  assert.match(response.type, /text\/csv/);
  const [header, ...rows] = parseCsv(response.text);
  assert.deepEqual(header, ['employeeName', 'email', 'department', 'courseTitle', 'status', 'assignedDate', 'dueDate', 'completionDate']);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row[4]).sort(), ['COMPLETED', 'NOT_STARTED', 'OVERDUE']);
  const employee = tenantA.employees[0];
  assert.deepEqual(
    rows.find((row) => row[4] === 'COMPLETED'),
    [employee.name, employee.email, tenantA.department.name, 'course1', 'COMPLETED', '2026-01-06', '2026-02-01', '2026-01-20'],
  );
  for (const row of rows) {
    for (const date of row.slice(5)) assert.match(date, /^(\d{4}-\d{2}-\d{2})?$/);
  }
  // Company B uses the same course titles, so isolation is checked by email.
  assert.ok(rows.every((row) => row[1].endsWith(`-a-${suffix}@example.test`)));
});

test('training export neutralises spreadsheet formulas', async () => {
  const rows = parseCsv((await get('/export/training')).text);
  const hostile = rows.find((row) => row[1] === tenantA.employees[1].email);
  assert.equal(hostile?.[0], `'${tenantA.employees[1].name}`);
  assert.ok(rows.flat().every((cell) => !/^[=+\-@\t\r]/.test(cell)));
});

test('the other export types respond and unknown types are rejected', async () => {
  for (const type of ['quiz', 'certifications', 'competencies']) {
    const response = await get(`/export/${type}`);
    assert.equal(response.status, 200, `${type}: ${response.text}`);
  }
  assert.equal((await get('/export/unknown')).status, 400);
});

test('training list and employee report mark past-due enrollments as overdue', async () => {
  const isOverdue = (row) => row.id === overdueEnrollment.id && row.reportStatus === 'OVERDUE';
  assert.ok((await getData('/trainings')).data.some(isOverdue));
  assert.ok((await getData(`/employees/${overdueEnrollment.userId}`)).trainings.some(isOverdue));
});
