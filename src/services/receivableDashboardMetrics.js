import { query } from '../config/database.js';

export const getReceivableDashboardMetrics = async (
  schema,
  date,
  {
    branchId = null,
    emissionPointId = null,
    sessionId = null,
    dateFrom = null,
    dateTo = null,
  } = {},
  dbQuery = query
) => {
  const tableResult = await dbQuery(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'accounts_receivable'
     ) AS exists,
     EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'accounts_receivable'
         AND column_name = 'session_id'
     ) AS has_receivable_session,
     EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'pos_orders'
         AND column_name = 'session_id'
     ) AS has_order_session,
     EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'accounts_receivable'
         AND column_name = 'source_id'
     ) AS has_receivable_source`,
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

  const conditions = [];
  const params = [date];
  if (branchId != null) {
    params.push(branchId);
    conditions.push(`ar.branch_id = $${params.length}`);
  }
  if (emissionPointId != null) {
    params.push(emissionPointId);
    conditions.push(`ar.emission_point_id = $${params.length}`);
  }
  if (sessionId != null) {
    const metadata = tableResult.rows[0];
    if (metadata.has_receivable_session) {
      params.push(sessionId);
      conditions.push(`ar.session_id = $${params.length}`);
    } else if (metadata.has_order_session && metadata.has_receivable_source) {
      params.push(sessionId);
      conditions.push(`EXISTS (
        SELECT 1
        FROM "${schema}".pos_orders dashboard_order
        WHERE dashboard_order.id::text = ar.source_id::text
          AND dashboard_order.session_id = $${params.length}
      )`);
    } else {
      return {
        has_receivables_table: true,
        credit_sales_today: 0,
        credit_accounts_today: 0,
        receivable_balance: 0,
        receivable_count: 0
      };
    }
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const balanceDateConditions = [];
  if (dateFrom) {
    params.push(dateFrom);
    balanceDateConditions.push(
      `DATE(ar.created_at AT TIME ZONE 'America/Guayaquil') >= $${params.length}::date`
    );
  }
  if (dateTo) {
    params.push(dateTo);
    balanceDateConditions.push(
      `DATE(ar.created_at AT TIME ZONE 'America/Guayaquil') <= $${params.length}::date`
    );
  }
  const openReceivableConditions = [
    'COALESCE(ar.balance, ar.amount - COALESCE(ar.paid_amount, 0)) > 0',
    ...balanceDateConditions,
  ].join(' AND ');

  const result = await dbQuery(`
    SELECT
      COALESCE(SUM(ar.amount) FILTER (
        WHERE DATE(ar.created_at AT TIME ZONE 'America/Guayaquil') = $1::date
      ), 0) AS credit_sales_today,
      COUNT(*) FILTER (
        WHERE DATE(ar.created_at AT TIME ZONE 'America/Guayaquil') = $1::date
      )::int AS credit_accounts_today,
      COALESCE(SUM(GREATEST(
        0,
        COALESCE(ar.balance, ar.amount - COALESCE(ar.paid_amount, 0))
      )) FILTER (WHERE ${openReceivableConditions}), 0) AS receivable_balance,
      COUNT(*) FILTER (
        WHERE ${openReceivableConditions}
      )::int AS receivable_count
    FROM "${schema}".accounts_receivable ar
    ${whereClause}
  `, params);

  const row = result.rows[0];
  return {
    has_receivables_table: true,
    credit_sales_today: Number(row.credit_sales_today) || 0,
    credit_accounts_today: Number(row.credit_accounts_today) || 0,
    receivable_balance: Number(row.receivable_balance) || 0,
    receivable_count: Number(row.receivable_count) || 0
  };
};
