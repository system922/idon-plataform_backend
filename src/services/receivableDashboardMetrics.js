import { query } from '../config/database.js';

export const getReceivableDashboardMetrics = async (schema, date) => {
  const tableResult = await query(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'accounts_receivable'
     ) AS exists`,
    [schema]
  );

  if (!tableResult.rows[0].exists) {
    return {
      has_receivables_table: false,
      credit_sales_today: 0,
      credit_accounts_today: 0,
      receivable_balance: 0,
      receivable_count: 0
    };
  }

  const result = await query(`
    SELECT
      COALESCE(SUM(amount) FILTER (
        WHERE DATE(created_at AT TIME ZONE 'America/Guayaquil') = $1::date
      ), 0) AS credit_sales_today,
      COUNT(*) FILTER (
        WHERE DATE(created_at AT TIME ZONE 'America/Guayaquil') = $1::date
      )::int AS credit_accounts_today,
      COALESCE(SUM(GREATEST(
        0,
        COALESCE(balance, amount - COALESCE(paid_amount, 0))
      )) FILTER (
        WHERE COALESCE(balance, amount - COALESCE(paid_amount, 0)) > 0
      ), 0) AS receivable_balance,
      COUNT(*) FILTER (
        WHERE COALESCE(balance, amount - COALESCE(paid_amount, 0)) > 0
      )::int AS receivable_count
    FROM "${schema}".accounts_receivable
  `, [date]);

  const row = result.rows[0];
  return {
    has_receivables_table: true,
    credit_sales_today: Number(row.credit_sales_today) || 0,
    credit_accounts_today: Number(row.credit_accounts_today) || 0,
    receivable_balance: Number(row.receivable_balance) || 0,
    receivable_count: Number(row.receivable_count) || 0
  };
};
