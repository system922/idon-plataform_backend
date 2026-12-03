import PDFDocument from 'pdfkit';
import { query } from '../config/database.js';

const MAX_REPORT_ROWS = 1000;
const PREVIEW_ROWS = 12;

const REPORT_TITLES = {
  revenue: 'Ingresos',
  users: 'Usuarios',
  modules: 'Módulos',
  businesses: 'Negocios',
  payments: 'Pagos',
  general: 'General',
};

const REPORT_TYPES = new Set(Object.keys(REPORT_TITLES));
const REPORT_FORMATS = new Set(['pdf', 'excel', 'csv']);

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function parseDate(value, fieldName) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw badRequest(`La fecha "${fieldName}" no tiene un formato válido.`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw badRequest(`La fecha "${fieldName}" no existe.`);
  }
  return value;
}

function dateFilter(column) {
  return `($1::date IS NULL OR ${column} >= $1::date)
      AND ($2::date IS NULL OR ${column} < $2::date + INTERVAL '1 day')`;
}

async function fetchReportData(type, dateFrom, dateTo) {
  const limit = MAX_REPORT_ROWS + 1;
  const params = [dateFrom, dateTo, limit];

  switch (type) {
    case 'revenue':
      return (await query(`
        SELECT b.name AS business,
               bh.billing_date,
               bh.amount,
               bh.status,
               bh.invoice_number
          FROM public.billing_history bh
          JOIN public.subscriptions s ON s.id = bh.subscription_id
          JOIN public.businesses b ON b.id = s.business_id
         WHERE bh.status = 'paid'
           AND ${dateFilter('COALESCE(bh.billing_date, bh.created_at)')}
         ORDER BY COALESCE(bh.billing_date, bh.created_at) DESC
         LIMIT $3
      `, params)).rows;
    case 'users':
      return (await query(`
        SELECT id,
               CONCAT_WS(' ', first_name, last_name) AS name,
               email,
               is_active,
               email_verified,
               last_login_at,
               created_at
          FROM public.users
         WHERE ${dateFilter('created_at')}
         ORDER BY created_at DESC
         LIMIT $3
      `, params)).rows;
    case 'modules':
      return (await query(`
        SELECT m.name AS module,
               m.code,
               m.is_active,
               COUNT(bm.business_id) FILTER (WHERE bm.is_active IS TRUE) AS active_businesses,
               m.price_monthly,
               m.price_annual,
               m.created_at
          FROM public.modules m
          LEFT JOIN public.business_modules bm ON bm.module_id = m.id
         WHERE ${dateFilter('m.created_at')}
         GROUP BY m.id
         ORDER BY m.sort_order, m.name
         LIMIT $3
      `, params)).rows;
    case 'businesses':
      return (await query(`
        SELECT b.name AS business,
               b.slug,
               bt.name AS business_type,
               b.is_active,
               b.is_verified,
               s.status AS subscription_status,
               b.created_at
          FROM public.businesses b
          JOIN public.business_types bt ON bt.id = b.business_type_id
          LEFT JOIN public.subscriptions s ON s.business_id = b.id
         WHERE ${dateFilter('b.created_at')}
         ORDER BY b.created_at DESC
         LIMIT $3
      `, params)).rows;
    case 'payments':
      return (await query(`
        SELECT b.name AS business,
               bh.billing_date,
               bh.due_date,
               bh.amount,
               bh.status,
               bh.invoice_number,
               bh.notes
          FROM public.billing_history bh
          JOIN public.subscriptions s ON s.id = bh.subscription_id
          JOIN public.businesses b ON b.id = s.business_id
         WHERE ${dateFilter('COALESCE(bh.billing_date, bh.created_at)')}
         ORDER BY COALESCE(bh.billing_date, bh.created_at) DESC
         LIMIT $3
      `, params)).rows;
    case 'general':
      return (await query(`
        SELECT 'Negocios registrados' AS metric, COUNT(*)::text AS value
          FROM public.businesses
         WHERE ${dateFilter('created_at')}
        UNION ALL
        SELECT 'Usuarios registrados', COUNT(*)::text
          FROM public.users
         WHERE ${dateFilter('created_at')}
        UNION ALL
        SELECT 'Módulos activos', COUNT(*)::text
          FROM public.modules
         WHERE is_active IS TRUE
        UNION ALL
        SELECT 'Ingresos cobrados', COALESCE(SUM(amount), 0)::text
          FROM public.billing_history
         WHERE status = 'paid'
           AND ${dateFilter('COALESCE(billing_date, created_at)')}
      `, [dateFrom, dateTo])).rows;
    default:
      throw new Error('Tipo de reporte no válido.');
  }
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function csvEscape(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function createCsv(rows) {
  if (!rows.length) return '\uFEFF"No se encontraron registros"\r\n';
  const columns = Object.keys(rows[0]);
  return `\uFEFF${[
    columns.map(csvEscape).join(','),
    ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(',')),
  ].join('\r\n')}`;
}

function createExcelXml(rows) {
  const columns = rows.length ? Object.keys(rows[0]) : ['Resultado'];
  const tableRows = [
    `<Row>${columns.map((column) => `<Cell><Data ss:Type="String">${xmlEscape(column)}</Data></Cell>`).join('')}</Row>`,
    ...(rows.length
      ? rows.map((row) => `<Row>${columns.map((column) => {
        const value = row[column];
        const type = typeof value === 'number' && Number.isFinite(value) ? 'Number' : 'String';
        return `<Cell><Data ss:Type="${type}">${xmlEscape(value instanceof Date ? value.toISOString() : value)}</Data></Cell>`;
      }).join('')}</Row>`)
      : ['<Row><Cell><Data ss:Type="String">No se encontraron registros</Data></Cell></Row>']),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Worksheet ss:Name="Reporte"><Table>${tableRows.join('')}</Table></Worksheet>
</Workbook>`;
}

function formatValue(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toLocaleString();
  return String(value).replace(/\s+/g, ' ').slice(0, 180);
}

function createPdf(report) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36 });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    doc.fillColor('#172033').fontSize(18).text(report.name);
    doc.moveDown(0.4).fillColor('#64748b').fontSize(9)
      .text(`Generado: ${new Date(report.created_at).toLocaleString()} · Registros: ${report.row_count}`);
    doc.moveDown();

    const rows = Array.isArray(report.report_data) ? report.report_data : [];
    if (!rows.length) {
      doc.fillColor('#334155').fontSize(10).text('No se encontraron registros para los filtros seleccionados.');
    } else {
      const columns = Object.keys(rows[0]);
      doc.fillColor('#334155').fontSize(8).text(columns.join(' | '));
      doc.moveDown(0.5);
      rows.forEach((row, index) => {
        doc.fillColor(index % 2 ? '#475569' : '#1e293b').fontSize(7)
          .text(columns.map((column) => `${column}: ${formatValue(row[column])}`).join(' | '));
        doc.moveDown(0.3);
      });
    }

    doc.end();
  });
}

export async function listAdminReports() {
  const { rows } = await query(`
    SELECT id, name, report_type AS type, format, status, row_count, created_at
      FROM public.admin_generated_reports
     ORDER BY created_at DESC
     LIMIT 100
  `);
  return rows;
}

export async function generateAdminReport(input, createdBy) {
  const type = input?.type;
  const format = input?.format;
  if (!REPORT_TYPES.has(type)) throw badRequest('Tipo de reporte no válido.');
  if (!REPORT_FORMATS.has(format)) throw badRequest('Formato de reporte no válido.');

  const dateFrom = parseDate(input.date_from, 'desde');
  const dateTo = parseDate(input.date_to, 'hasta');
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw badRequest('La fecha "desde" no puede ser posterior a la fecha "hasta".');
  }

  const fetchedRows = await fetchReportData(type, dateFrom, dateTo);
  const truncated = fetchedRows.length > MAX_REPORT_ROWS;
  const reportData = fetchedRows.slice(0, MAX_REPORT_ROWS);
  const title = `Reporte de ${REPORT_TITLES[type].toLowerCase()}`;
  const params = JSON.stringify({
    date_from: dateFrom,
    date_to: dateTo,
    include_charts: Boolean(input.include_charts),
  });
  const data = JSON.stringify(reportData);
  const { rows } = await query(`
    INSERT INTO public.admin_generated_reports
      (name, report_type, format, status, row_count, params, report_data, created_by)
    VALUES ($1, $2, $3, 'completed', $4, $5::jsonb, $6::jsonb, $7)
    RETURNING id, name, report_type AS type, format, status, row_count, created_at
  `, [title, type, format, reportData.length, params, data, createdBy || null]);

  return {
    ...rows[0],
    data: reportData.slice(0, PREVIEW_ROWS),
    preview_truncated: reportData.length > PREVIEW_ROWS,
    truncated,
  };
}

export async function getAdminReportFile(id) {
  const { rows } = await query(`
    SELECT name, report_type, format, row_count, created_at, report_data
      FROM public.admin_generated_reports
     WHERE id = $1
  `, [id]);
  const report = rows[0];
  if (!report) return null;

  const rowsData = Array.isArray(report.report_data) ? report.report_data : [];
  const safeType = report.report_type.replace(/[^a-z0-9_-]/gi, '_');
  if (report.format === 'pdf') {
    return {
      filename: `${safeType}.pdf`,
      contentType: 'application/pdf',
      buffer: await createPdf(report),
    };
  }
  if (report.format === 'excel') {
    return {
      filename: `${safeType}.xls`,
      contentType: 'application/vnd.ms-excel; charset=utf-8',
      buffer: Buffer.from(createExcelXml(rowsData), 'utf8'),
    };
  }
  return {
    filename: `${safeType}.csv`,
    contentType: 'text/csv; charset=utf-8',
    buffer: Buffer.from(createCsv(rowsData), 'utf8'),
  };
}

export async function deleteAdminReport(id) {
  const { rows } = await query(
    'DELETE FROM public.admin_generated_reports WHERE id = $1 RETURNING id',
    [id]
  );
  return rows.length > 0;
}
