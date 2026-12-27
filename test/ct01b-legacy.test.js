import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const readSource = async path =>
  readFile(new URL(path, import.meta.url), 'utf8');

test('legacy receivable payment delegates to receivableService', async () => {
  const source = await readSource('../src/controllers/accountingReceivable.js');
  assert.match(source, /registerPayment\(\{/);
  assert.doesNotMatch(
    source,
    /INSERT INTO "\$\{schema\}"\.receivable_payments/
  );
});

test('purchase router no longer exposes duplicated expense routes', async () => {
  const source = await readSource('../src/routes/purchasesRouter.js');
  assert.doesNotMatch(source, /expense-categories|\/expenses/);
  assert.match(source, /purchases\.orders/);
});

test('expense routes use accounting expense permissions', async () => {
  const expenseRoutes = await readSource('../src/routes/expenses.js');
  const categoryRoutes = await readSource('../src/routes/expensesCategoriesRoutes.js');
  assert.match(expenseRoutes, /accounting\.expenses/);
  assert.match(categoryRoutes, /accounting\.expenses/);
});

test('payroll and CRM stop creating provisioned structures on demand', async () => {
  const payroll = await readSource('../src/routes/payrollRoutes.js');
  const crm = await readSource('../src/routes/crmRoutes.js');
  assert.doesNotMatch(payroll, /CREATE TABLE IF NOT EXISTS|ALTER TABLE/);
  assert.doesNotMatch(crm, /CREATE TABLE IF NOT EXISTS|ALTER TABLE/);
  assert.match(payroll, /to_regclass/);
  assert.match(crm, /to_regclass/);
});

test('employees, attendance and hours use feature permissions', async () => {
  const employees = await readSource('../src/routes/employeesRoutes.js');
  const attendance = await readSource('../src/routes/attendanceRoutes.js');
  const hours = await readSource('../src/routes/hoursRouter.js');

  assert.match(employees, /employees\.manage/);
  assert.match(attendance, /employees\.attendance/);
  assert.match(hours, /employees\.attendance/);
});
