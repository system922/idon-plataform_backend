import { query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { getOrderProductCosts } from './salesCostService.js';
import logger from '../utils/logger.js';

const TIME_ZONE = 'America/Guayaquil';
const PROFIT_TABLES = [
  'pos_orders',
  'pos_order_items',
  'inventory_movements',
  'expenses',
];

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function isUnavailableCostRow(row) {
  return row.status === 'cost_unavailable' ||
    row.source === 'missing' ||
    row.total_cost == null ||
    !Number.isFinite(Number(row.total_cost)) ||
    Number(row.total_cost) < 0;
}

export function calculateReportProfitTotals({
  sales = 0,
  fifoCost = 0,
  expenses = 0,
  authorizedCreditNotes = 0,
}) {
  const netSales = sales - authorizedCreditNotes;
  const grossProfit = netSales - fifoCost;
  return {
    netSales,
    grossProfit,
    expenses,
    netProfit: grossProfit - expenses,
  };
}

async function readPeriodProfitTotals({
  schemaName,
  from,
  to,
  branchId = null,
  dbQuery = query,
  orderCostLookup = getOrderProductCosts,
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw new Error('Invalid tenant schema for profit report');
  if (!from || !to) throw new Error('from and to dates are required');
  if (from > to) throw new Error('from date cannot be after to date');

  const { rows: tableRows } = await dbQuery(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = $1
       AND table_name = ANY($2::text[])`,
    [schemaName, [...PROFIT_TABLES, 'credit_notes', 'einvoices']]
  );
  const tables = new Set(tableRows.map(row => row.table_name));
  const missingTables = PROFIT_TABLES.filter(table => !tables.has(table));
  if (missingTables.length) {
    return {
      available: false,
      status: 'unavailable',
      paidSales: null,
      authorizedCreditNotes: null,
      salesNet: null,
      fifoCost: null,
      expenses: null,
      netProfit: null,
      missingTables,
      missingCostRows: 0,
      verifiedCostRows: 0,
      unavailableCostRows: [],
      partial: false,
      note: `Fuentes de utilidad no disponibles: ${missingTables.join(', ')}.`,
    };
  }

  const salesParams = [from, to];
  const salesBranch = branchId == null
    ? ''
    : `AND o.branch_id = $${salesParams.push(branchId)}`;
  const { rows: salesRows } = await dbQuery(
    `SELECT o.id, o.total
     FROM ${schema}.pos_orders o
     WHERE o.status = 'paid'
       AND DATE(o.created_at AT TIME ZONE '${TIME_ZONE}') BETWEEN $1::date AND $2::date
       ${salesBranch}`,
    salesParams
  );
  const paidSales = salesRows.reduce(
    (total, row) => total + (Number(row.total) || 0),
    0
  );
  const orderIds = salesRows.map(row => row.id);
  const costRows = await orderCostLookup(schemaName, orderIds, dbQuery);
  const unavailableCostRows = costRows
    .filter(isUnavailableCostRow)
    .map(row => ({
      order_id: row.order_id ?? null,
      product_id: row.product_id ?? null,
      source: row.cost_source || row.source || null,
      status: row.status || 'cost_unavailable',
      reason: row.reason || 'FIFO cost is unavailable.',
    }));
  const missingCostRows = unavailableCostRows.length;
  const verifiedCostRows = costRows.length - missingCostRows;
  const verifiedFifoCost = costRows.reduce(
    (total, row) => total + (
      isUnavailableCostRow(row) ? 0 : Number(row.total_cost)
    ),
    0
  );
  const canCalculateFifo = missingCostRows === 0 || verifiedCostRows > 0;

  const expensesParams = [from, to];
  const expensesBranch = branchId == null
    ? ''
    : `AND e.branch_id = $${expensesParams.push(branchId)}`;
  const { rows: expenseRows } = await dbQuery(
    `SELECT COALESCE(SUM(e.amount), 0)::numeric AS total
     FROM ${schema}.expenses e
     WHERE e.date >= $1::date AND e.date <= $2::date
       ${expensesBranch}`,
    expensesParams
  );
  const expenses = Number(expenseRows[0]?.total) || 0;

  const canReadAuthorizedCreditNotes = [
    'credit_notes',
    'einvoices',
  ].every(table => tables.has(table));
  let authorizedCreditNotes = null;
  if (canReadAuthorizedCreditNotes) {
    const creditParams = [from, to];
    const creditBranch = branchId == null
      ? ''
      : `AND po.branch_id = $${creditParams.push(branchId)}`;
    const { rows: creditRows } = await dbQuery(
      `SELECT cn.id, cn.total
       FROM ${schema}.credit_notes cn
       JOIN ${schema}.einvoices ei ON ei.id = cn.invoice_id
       JOIN ${schema}.pos_orders po ON po.id = ei.order_id
       WHERE cn.status = 'autorizada'
         AND po.status = 'paid'
         AND DATE(cn.emission_date AT TIME ZONE '${TIME_ZONE}') BETWEEN $1::date AND $2::date
         ${creditBranch}`,
      creditParams
    );
    authorizedCreditNotes = creditRows.reduce(
      (total, row) => total + (Number(row.total) || 0),
      0
    );
  }

  const totals = canReadAuthorizedCreditNotes
    ? calculateReportProfitTotals({
      sales: paidSales,
      fifoCost: verifiedFifoCost,
      expenses,
      authorizedCreditNotes,
    })
    : null;
  const complete = canReadAuthorizedCreditNotes && missingCostRows === 0;
  const available = canReadAuthorizedCreditNotes && canCalculateFifo;
  const status = !available
    ? 'unavailable'
    : complete
      ? 'available'
      : 'partial';

  return {
    available,
    status,
    paidSales: roundMoney(paidSales),
    authorizedCreditNotes: canReadAuthorizedCreditNotes
      ? roundMoney(authorizedCreditNotes)
      : null,
    salesNet: totals
      ? roundMoney(totals.netSales)
      : null,
    fifoCost: canCalculateFifo ? roundMoney(verifiedFifoCost) : null,
    expenses: roundMoney(expenses),
    netProfit: available ? roundMoney(totals.netProfit) : null,
    missingTables: canReadAuthorizedCreditNotes
      ? []
      : ['credit_notes', 'einvoices']
        .filter(table => !tables.has(table)),
    missingCostRows,
    verifiedCostRows,
    unavailableCostRows,
    partial: missingCostRows > 0 && verifiedCostRows > 0,
    note: complete
      ? 'Ventas pagadas POS menos NC autorizadas vinculadas, costo de movimientos FIFO y gastos del período.'
      : [
        !canReadAuthorizedCreditNotes
          ? 'No se calcula ventas netas/utilidad neta porque falta la fuente de NC autorizadas.'
          : '',
        missingCostRows > 0
          ? verifiedCostRows > 0
            ? `Costo FIFO y utilidad neta parciales: se excluyeron ${missingCostRows} fila(s) no verificables; ${verifiedCostRows} fila(s) tienen costo FIFO verificable.`
            : `No se calcula costo FIFO/utilidad neta porque ninguna de las ${missingCostRows} fila(s) tiene costo FIFO verificable.`
          : '',
      ].filter(Boolean).join(' '),
  };
}

export async function getPeriodProfitTotals(args) {
  try {
    return await readPeriodProfitTotals(args);
  } catch (error) {
    if (!['42P01', '42703'].includes(error?.code)) throw error;
    logger.warn(
      { err: error, schemaName: args.schemaName },
      'Profit metrics unavailable because a source table or column is missing'
    );
    return {
      available: false,
      status: 'unavailable',
      paidSales: null,
      authorizedCreditNotes: null,
      salesNet: null,
      fifoCost: null,
      expenses: null,
      netProfit: null,
      missingTables: [],
      missingCostRows: 0,
      verifiedCostRows: 0,
      unavailableCostRows: [],
      partial: false,
      note: `Utilidad no disponible: falta una tabla o columna requerida (${error.message}).`,
    };
  }
}
