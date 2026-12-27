/**
 * einvoicing.js
 * Routes for SRI Ecuador electronic invoicing.
 *
 * All routes require:
 *   Authorization: Bearer <token>
 *   X-DB-Name: <tenant_schema>
 */
import express from 'express';
import multer from 'multer';
import { authMiddleware } from '../middleware/auth.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { query } from '../config/database.js';
import * as svc from '../services/einvoicingService.js';
import * as remissionSvc from '../services/remissionService.js';
import { sendCreditDebitNoteEmail, sendInvoiceEmail } from '../services/emailService.js';
import { sendRemissionEmail } from '../services/remissionEmailService.js';
import logger from '../utils/logger.js';
import {
  requireAnyFeatureAction,
  requireEinvoicingPageRead,
  requireFeatureAction,
  optionalAccountingSriReadScope,
} from '../middleware/requireFeatureAction.js';
import {
  appendSalesScopeConditions,
  resolveSalesReadScope,
} from '../utils/salesReadScope.js';
import {
  createCreditNote,
  applyCreditNote,
  createRefundRequest,
  transitionRefundRequest
} from '../services/creditNoteService.js';
import {
  createCreditNoteReturn,
  getCreditNoteReturnContext,
  listCreditNoteReturns,
  regenerateCustomerCreditVoucherCode
} from '../services/customerCreditVoucherService.js';
import {
  acquireLock,
  consumeEmailQuota,
  releaseLock,
} from '../utils/rateLimit.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const EMAIL_BURST_LIMIT = 1;
const EMAIL_BURST_WINDOW_SECONDS = 5 * 60;
const EMAIL_DAILY_LIMIT = 20;
const EMAIL_LOCK_TTL_SECONDS = 60;
const NOTE_EMAIL_LOCK_TTL_SECONDS = 180;

async function invoiceIsVisible(req, schema, invoiceId) {
  const scope = await resolveSalesReadScope(req, schema);
  if (!scope.allowed) return false;
  const conditions = ['ei.id = $1'];
  const params = [invoiceId];
  appendSalesScopeConditions(scope, 'ei', conditions, params);
  const { rows } = await query(
    `SELECT 1
     FROM "${schema}".einvoices ei
     WHERE ${conditions.join(' AND ')}
     LIMIT 1`,
    params
  );
  return rows.length > 0;
}

async function voidRequestIsVisible(req, schema, requestId) {
  const scope = await resolveSalesReadScope(req, schema);
  if (!scope.allowed) return false;
  const conditions = ['v.id = $1'];
  const params = [requestId];
  appendSalesScopeConditions(scope, 'ei', conditions, params);
  const { rows } = await query(
    `SELECT 1
       FROM "${schema}".einvoice_voids v
       JOIN "${schema}".einvoices ei ON ei.id = v.invoice_id
      WHERE ${conditions.join(' AND ')}
      LIMIT 1`,
    params
  );
  return rows.length > 0;
}

async function creditNoteIsVisible(req, schema, creditNoteId) {
  const scope = await resolveSalesReadScope(req, schema);
  if (!scope.allowed) return false;
  const conditions = ['cn.id = $1'];
  const params = [creditNoteId];
  appendSalesScopeConditions(scope, 'cn', conditions, params);
  const { rows } = await query(
    `SELECT 1
     FROM "${schema}".credit_notes cn
     WHERE ${conditions.join(' AND ')}
     LIMIT 1`,
    params
  );
  return rows.length > 0;
}

async function debitNoteIsVisible(req, schema, debitNoteId) {
  const scope = await resolveSalesReadScope(req, schema);
  if (!scope.allowed) return false;
  const conditions = ['dn.id = $1'];
  const params = [debitNoteId];
  appendSalesScopeConditions(scope, 'ei', conditions, params);
  const { rows } = await query(
    `SELECT 1
       FROM "${schema}".debit_notes dn
       LEFT JOIN "${schema}".einvoices ei ON ei.id = dn.invoice_id
      WHERE ${conditions.join(' AND ')}
      LIMIT 1`,
    params
  );
  return rows.length > 0;
}

async function markCreditNotePending(schema, creditNoteId) {
  const { rows } = await query(
    `UPDATE "${schema}".credit_notes
        SET status = 'pendiente', sri_message = NULL, updated_at = NOW()
      WHERE id = $1
        AND COALESCE(status, '') NOT IN ('autorizada', 'utilizada', 'anulada')
      RETURNING id`,
    [creditNoteId]
  );
  return rows.length > 0;
}

async function enforceEmailQuota(req, res, type, limits = {}) {
  const tenantId = req.businessId;
  const userId = req.user?.userId || req.user?.id;
  if (!tenantId || !userId) {
    res.status(401).json({ error: 'Authenticated business context required' });
    return false;
  }

  const result = await consumeEmailQuota({
    type,
    tenantId,
    userId,
    burstLimit: limits.burstLimit ?? EMAIL_BURST_LIMIT,
    burstWindowSeconds: limits.burstWindowSeconds ?? EMAIL_BURST_WINDOW_SECONDS,
    dailyLimit: limits.dailyLimit ?? EMAIL_DAILY_LIMIT,
  });

  if (result.allowed) return true;

  res.set('Retry-After', String(result.retryAfterSeconds));
  res.status(429).json({
    error: 'Demasiados envíos. Intenta nuevamente más tarde.',
  });
  return false;
}

function resourceIdKeyPart(resourceId) {
  const value = String(resourceId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return null;
  return value;
}

export async function getIvaRate() {
  try {
    const { rows } = await query(`
      SELECT iva_rate FROM public.fiscal_config WHERE is_active = true LIMIT 1
    `);
    
    if (rows.length > 0 && rows[0].iva_rate) {
      return parseFloat(rows[0].iva_rate);
    }
    return 15.00; // Valor por defecto
  } catch (err) {
    console.error('Error al obtener tasa de IVA:', err);
    return 15.00;
  }
}

// ── Verifica que el negocio tenga el módulo 'invoicing' activo ────────────────
async function requireInvoicingModule(req, res, next) {
  try {
    const businessId = req.user?.businessId;
    if (!businessId) return res.status(401).json({ error: 'Business context required' });

    const { rows } = await query(
      `SELECT bm.is_active
         FROM public.business_modules bm
         JOIN public.modules m ON bm.module_id = m.id
        WHERE bm.business_id = $1 AND m.code = 'einvoicing' AND bm.is_active = true
        LIMIT 1`,
      [businessId]
    );

    if (rows.length === 0) {
      return res.status(403).json({ error: 'El módulo de facturación electrónica no está activo para este negocio' });
    }

    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ── GET /api/einvoicing/config ────────────────────────────────────────────────
router.get(
  '/config',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('accounting.sri', 'read'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const cfg = await svc.getConfig(schema);
      if (!cfg) return res.json({});
      // Never expose password, file path, or raw certificate bytes
      const { p12_password, p12_path, p12_base64, ...safe } = cfg;
      res.json({ ...safe, has_signature: !!(p12_base64 || p12_path) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ── PUT /api/einvoicing/config ────────────────────────────────────────────────
router.put(
  '/config',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('accounting.sri', 'update'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const updated = await svc.saveConfig(schema, req.body);
      const { p12_password, p12_path, p12_base64, ...safe } = updated;
      res.json({ ...safe, has_signature: !!(p12_base64 || p12_path) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ── POST /api/einvoicing/config/logo ─────────────────────────────────────────
// multipart/form-data: file=imagen (jpg/png/svg)
router.post(
  '/config/logo',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('accounting.sri', 'update'),
  upload.single('file'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      if (!req.file) return res.status(400).json({ error: 'Se requiere una imagen' });

      const logoUrl = await svc.uploadLogo(schema, req.file.buffer);
      res.json({ logo_url: logoUrl });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ── POST /api/einvoicing/config/signature ─────────────────────────────────────
// multipart/form-data: file=firma.p12, password=xxx, (optionally config fields)
router.post(
  '/config/signature',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('accounting.sri', 'update'),
  upload.single('file'),
  async (req, res) => {
  let schema;
  let previousPath;
  try {
    schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!req.file) return res.status(400).json({ error: 'Se requiere el archivo .p12' });
    if (!req.file.originalname.toLowerCase().endsWith('.p12')) {
      return res.status(400).json({ error: 'El certificado debe ser un archivo .p12' });
    }
    if (!req.body.password) {
      return res.status(400).json({ error: 'La contraseña del certificado es obligatoria' });
    }

    previousPath = (await svc.getConfig(schema))?.p12_path;
    await svc.saveSignatureFile(schema, req.file.buffer, req.body.password);
    const updated = await svc.saveConfig(schema, {
      ruc: req.body.ruc,
      razon_social: req.body.razon_social,
      nombre_comercial: req.body.nombre_comercial,
      direccion_matriz: req.body.direccion_matriz,
      ambiente: req.body.ambiente,
    });
    if (!updated) throw new Error('No se encontró la configuración de facturación del negocio.');
    if (previousPath) {
      try {
        await svc.deleteSignatureFile(previousPath);
      } catch (cleanupError) {
        logger.error({ err: cleanupError, schema }, 'Could not remove replaced SRI signature from Cloudinary');
      }
      }
    const { p12_password, p12_path, p12_base64, ...safe } = updated;
    res.json({ ...safe, has_signature: true });
  } catch (err) {
    logger.error({ err, schema }, 'Could not upload SRI signature');
    res.status(err.statusCode || 500).json({ error: err.message });
    }
});

// ── GET /api/einvoicing/invoices/by-order/:orderId ────────────────────────────
router.get('/invoices/by-order/:orderId', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.json(null);
    const conditions = ['ei.order_id = $1'];
    const params = [req.params.orderId];
    appendSalesScopeConditions(scope, 'ei', conditions, params);
    const { rows } = await query(
      `SELECT ei.id, ei.invoice_number,
              COALESCE(ei.auth_number, ei.access_key) AS auth_number,
              ei.auth_date, ei.status, ei.sri_message
         FROM "${schema}".einvoices ei
        WHERE ${conditions.join(' AND ')}
        ORDER BY ei.created_at DESC LIMIT 1`,
      params
    );
    res.json(rows[0] || null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/einvoicing/invoices ──────────────────────────────────────────────
router.get(
  '/invoices',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope({ requireExplicitRequest: true }),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.json([]);
    const invoices = await svc.listInvoices(schema, {
      ...req.query,
      branchId: scope.branchId,
      emissionPointId: scope.emissionPointId,
    });
    res.json(invoices);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/einvoicing/invoices/emit ────────────────────────────────────────
// Body: { emission_point_id?, order_id?, customer, items, subtotal, iva_rate, iva_amount, total, forma_pago? }
router.post('/invoices/emit', authMiddleware, requireInvoicingModule, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const invoice = await svc.emitInvoice(schema, {
      ...req.body,
      authenticated_branch_id: req.user?.branchId || null,
      authenticated_user_id: req.user?.userId || req.user?.id || null,
    });
    res.status(201).json(invoice);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ── POST /api/einvoicing/invoices/:id/resend ──────────────────────────────────
router.post(
  '/invoices/:id/resend',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope({ requireExplicitRequest: true }),
  requireAnyFeatureAction(['einvoicing.status', 'pos.einvoicing'], 'update'),
  async (req, res) => {
  let lock;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await invoiceIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }
    if (!await enforceEmailQuota(req, res, 'invoice-resend')) return;

    const resourceId = resourceIdKeyPart(req.params.id);
    if (!resourceId) return res.status(400).json({ error: 'Invalid invoice id' });

    lock = await acquireLock(
      `lock:tenant:${req.businessId}:invoice:${resourceId}:resend`,
      EMAIL_LOCK_TTL_SECONDS
    );
    if (!lock.acquired) {
      return res.status(409).json({ error: 'El reenvío de esta factura está en curso' });
    }

    const invoice = await svc.resendInvoice(schema, req.params.id);
    res.json(invoice);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  } finally {
    if (lock?.acquired && lock.redisAvailable) {
      await releaseLock(
        `lock:tenant:${req.businessId}:invoice:${resourceIdKeyPart(req.params.id)}:resend`,
        lock.ownerId
      );
    }
  }
});

// ── GET /api/einvoicing/invoices/:id/pdf ──────────────────────────────────────
router.get(
  '/invoices/:id/pdf',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope({ requireExplicitRequest: true }),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await invoiceIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }
    const pdfBuffer = await svc.generateInvoicePdf(schema, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="factura-${req.params.id}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/einvoicing/invoices/:id/xml ──────────────────────────────────────
router.get(
  '/invoices/:id/xml',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope({ requireExplicitRequest: true }),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await invoiceIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }

    const { query: dbQuery } = await import('../config/database.js');
    const { rows } = await dbQuery(
      `SELECT invoice_number, signed_xml FROM "${schema}".einvoices WHERE id = $1`,
      [req.params.id]
    );
    if (!rows[0] || !rows[0].signed_xml) return res.status(404).json({ error: 'XML no disponible' });

    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${rows[0].invoice_number}.xml"`);
    res.send(rows[0].signed_xml);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/einvoicing/invoices/:id/email ───────────────────────────────────
// Body: { email: "cliente@ejemplo.com" }
router.post(
  '/invoices/:id/email',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope({ requireExplicitRequest: true }),
  requireAnyFeatureAction(['einvoicing.status', 'pos.einvoicing'], 'update'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await invoiceIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }

    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email requerido' });

    const { rows } = await query(
      `SELECT * FROM "${schema}".einvoices WHERE id = $1`, [req.params.id]
    );
    const inv = rows[0];
    if (!inv) return res.status(404).json({ error: 'Factura no encontrada' });
    if (inv.status !== 'autorizada') return res.status(400).json({ error: 'Solo se pueden enviar por correo facturas autorizadas' });

    const cfg    = await svc.getConfig(schema);
    const bizName = cfg?.nombre_comercial || cfg?.razon_social || 'Empresa';
    const pdfBuf = await svc.generateInvoicePdf(schema, req.params.id);
    await sendInvoiceEmail(inv, pdfBuf, email.trim(), bizName);

    res.json({ ok: true, email: email.trim(), invoice_number: inv.invoice_number });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// GET /api/einvoicing/invoices/:id
router.get(
  '/invoices/:id',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope({ requireExplicitRequest: true }),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.status(404).json({ error: 'Factura no encontrada' });

    const { rows } = await query(
      `SELECT id, invoice_number, access_key, auth_number,
              customer_id, customer_name, customer_ruc, customer_email, customer_phone,
              subtotal, iva_amount, total, discount_amount, items,
              branch_id, emission_point_id,
              COALESCE(credited_amount, 0) AS credited_amount,
              status, sri_message, sri_json,
              emission_date, auth_date, created_at,
              (signed_xml IS NOT NULL AND signed_xml <> '') AS has_signed_xml
         FROM "${schema}".einvoices
         WHERE id = $1
           AND ($2::INTEGER IS NULL OR branch_id = $2)
           AND ($3::INTEGER IS NULL OR emission_point_id = $3)`,
      [
        req.params.id,
        scope.branchId,
        scope.emissionPointId,
      ]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }

    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── CREDIT NOTES ─────────────────────────────────────────────────────────────

// GET /api/einvoicing/credit-notes
router.get(
  '/credit-notes',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.credit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.json([]);

    const conditions = [];
    const params = [];
    const requestedStatus = typeof req.query.status === 'string'
      ? req.query.status.trim()
      : '';
    if (requestedStatus && requestedStatus !== 'all') {
      params.push(requestedStatus);
      conditions.push(`cn.status = $${params.length}`);
    }
    if (!appendSalesScopeConditions(scope, 'cn', conditions, params)) {
      return res.json([]);
    }

    const whereClause = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : 'WHERE TRUE';
    let paginationClause = '';
    const requestedLimit = Number(req.query.limit);
    if (Number.isSafeInteger(requestedLimit) && requestedLimit > 0) {
      const requestedOffset = Number(req.query.offset);
      const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
        ? requestedOffset
        : 0;
      params.push(Math.min(requestedLimit, 200));
      const limitPlaceholder = `$${params.length}`;
      params.push(offset);
      paginationClause = `LIMIT ${limitPlaceholder} OFFSET $${params.length}`;
    }

    const result = await query(`
      SELECT cn.*, ei.invoice_number AS invoice_number,
             COALESCE(physical_returns.return_count, 0)::int AS physical_return_count,
             COALESCE(physical_returns.return_total, 0) AS physical_return_total,
             CASE
               WHEN COALESCE(physical_returns.return_count, 0) = 0 THEN 'none'
               WHEN COALESCE(physical_returns.return_total, 0) + 0.01 >= COALESCE(cn.total, 0)
                 THEN 'completed'
               ELSE 'partial'
             END AS physical_return_status
      FROM "${schema}".credit_notes cn
      LEFT JOIN "${schema}".einvoices ei ON ei.id = cn.invoice_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS return_count, COALESCE(SUM(r.total), 0) AS return_total
        FROM "${schema}".customer_returns r
        WHERE r.credit_note_id = cn.id AND r.status = 'completed'
      ) physical_returns ON TRUE
      ${whereClause}
      ORDER BY cn.created_at DESC, cn.id DESC
      ${paginationClause}
    `, params);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/einvoicing/credit-notes
router.post(
  '/credit-notes',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.credit_notes', 'create'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const {
      invoice_id, reason, items, subtotal, iva_amount, discount_amount, total,
      customer_name, customer_ruc, customer_email, reference_invoice
    } = req.body;

    if (!reason?.trim()) return res.status(400).json({ error: 'Motivo es requerido' });
    if (invoice_id && !await invoiceIsVisible(req, schema, invoice_id)) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }

    const result = await createCreditNote({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      userId: req.user?.userId || req.user?.id,
      invoiceId: invoice_id,
      reason,
      items,
      subtotal,
      ivaAmount: iva_amount,
      discountAmount: discount_amount,
      total,
      customerName: customer_name,
      customerRuc: customer_ruc,
      customerEmail: customer_email,
      referenceInvoice: reference_invoice,
      idempotencyKey: req.get('Idempotency-Key')
    });

    svc.scheduleSriBackground(
      `${schema}:credit-note:${result.creditNote.id}`,
      () => svc.emitCreditNote(schema, result.creditNote.id)
    );
    res.status(201).json(result.creditNote);
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// GET /api/einvoicing/credit-notes/available?customer_ruc=RUC&customer_name=NAME
// Solo notas de crédito del cliente exacto con saldo disponible
router.get('/credit-notes/available', authMiddleware, requireInvoicingModule, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { customer_ruc, customer_name } = req.query;

    const hasRuc  = customer_ruc && customer_ruc !== '9999999999';
    const hasName = customer_name && customer_name.trim().length > 0;

    // Sin datos del cliente no se devuelve nada
    if (!hasRuc && !hasName) return res.json([]);

    const params = [];
    const conditions = ["cn.remaining_balance > 0", "cn.status NOT IN ('utilizada', 'anulada')"];

    if (hasRuc) {
      params.push(customer_ruc.trim());
      conditions.push(`cn.customer_ruc = $${params.length}`);
    }
    if (hasName) {
      params.push(customer_name.trim());
      conditions.push(`LOWER(cn.customer_name) = LOWER($${params.length})`);
    }
    const scope = await resolveSalesReadScope(req, schema);
    if (!appendSalesScopeConditions(scope, 'cn', conditions, params)) {
      return res.json([]);
    }

    const { rows } = await query(
      `SELECT cn.id, cn.reference_invoice, cn.reason, cn.total, cn.remaining_balance,
              cn.customer_name, cn.customer_ruc, cn.created_at
         FROM "${schema}".credit_notes cn
         WHERE ${conditions.join(' AND ')}
         ORDER BY cn.created_at DESC
         LIMIT 20`,
      params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/einvoicing/credit-notes/:id/apply  { amount }
// Aplica (consume) saldo de una nota de crédito como forma de pago
router.post(
  '/credit-notes/:id/apply',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.credit_notes', 'update'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    if (!await creditNoteIsVisible(req, schema, id)) {
      return res.status(404).json({ error: 'Nota de crédito no encontrada' });
    }
    const amount = parseFloat(req.body.amount);
    const key = req.get('Idempotency-Key');
    if (!key) return res.status(400).json({ error: 'Idempotency-Key es requerida' });
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Monto inválido' });

    const result = await applyCreditNote({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId: req.user?.branchId || req.branchId || null,
      emissionPointId: req.user?.emissionPointId || req.emissionPointId || null,
      userId: req.user?.userId || req.user?.id,
      creditNoteId: Number(id),
      amount,
      receivableId: req.body.receivable_id == null ? null : Number(req.body.receivable_id),
      idempotencyKey: key
    });
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Reembolsos independientes de NC y deuda.
router.post(
  '/refunds',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.credit_notes', 'create'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const key = req.get('Idempotency-Key');
      if (!key) return res.status(400).json({ error: 'Idempotency-Key es requerida' });
      const result = await createRefundRequest({
        schemaName: schema,
        creditNoteId: req.body.credit_note_id == null ? null : Number(req.body.credit_note_id),
        receivableId: req.body.receivable_id == null ? null : Number(req.body.receivable_id),
        amount: req.body.amount,
        origin: req.body.origin,
        method: req.body.method,
        evidence: req.body.evidence || {},
        requestedBy: req.user?.userId || req.user?.id,
        idempotencyKey: key
      });
      res.status(result.idempotent ? 200 : 201).json(result);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }
);

router.patch(
  '/refunds/:id/status',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.credit_notes', 'update'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const result = await transitionRefundRequest({
        schemaName: schema,
        refundId: req.params.id,
        targetStatus: req.body.status,
        actorUserId: req.user?.userId || req.user?.id,
        evidence: req.body.evidence || {},
        externalReference: req.body.external_reference || null,
        failureReason: req.body.failure_reason || null
      });
      res.json(result);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }
);

// GET /api/einvoicing/credit-notes/:id/pdf
router.get(
  '/credit-notes/:id/pdf',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.credit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await creditNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de crédito no encontrada' });
    }

    const pdfBuf = await svc.generateCreditNotePdf(schema, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="nota_credito_${req.params.id}.pdf"`);
    res.send(pdfBuf);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

// ── NUEVAS RUTAS PARA NOTAS DE CRÉDITO CON SRI ───────────────────────────

// POST /api/einvoicing/credit-notes/:id/emit
// Emitir nota de crédito al SRI
router.post(
  '/credit-notes/:id/emit',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.credit_notes', 'update'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await creditNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de crédito no encontrada' });
    }

    const { id } = req.params;
    if (!await markCreditNotePending(schema, id)) {
      return res.status(409).json({ error: 'La nota de crédito ya está autorizada o en un estado final' });
    }
    svc.scheduleSriBackground(
      `${schema}:credit-note:${id}`,
      () => svc.emitCreditNote(schema, id)
    );
    res.status(202).json({
      success: true,
      id,
      status: 'pendiente',
      message: 'La nota de crédito quedó en cola para envío al SRI'
    });
  } catch (err) {
    console.error('Error emitiendo nota de crédito:', err);
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

// POST /api/einvoicing/credit-notes/:id/resend
// Reenviar nota de crédito al SRI
router.post(
  '/credit-notes/:id/resend',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.credit_notes', 'update'),
  async (req, res) => {
  let lock;
  let lockTransferred = false;
  let resendLockKey;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await creditNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de crédito no encontrada' });
    }

    const { id } = req.params;
    const resourceId = resourceIdKeyPart(id);
    if (!resourceId) return res.status(400).json({ error: 'Invalid credit note id' });

    resendLockKey = `lock:tenant:${req.businessId}:credit-note:${resourceId}:resend`;
    lock = await acquireLock(
      resendLockKey,
      EMAIL_LOCK_TTL_SECONDS
    );
    if (!lock.acquired) {
      return res.status(409).json({ error: 'El reenvío de esta nota de crédito está en curso' });
    }
    let releaseJobGate;
    const jobGate = new Promise(resolve => {
      releaseJobGate = resolve;
    });
    const scheduled = svc.scheduleSriBackground(
      `${schema}:credit-note:${id}`,
      async () => {
        try {
          if (await jobGate) {
            await svc.emitCreditNote(schema, id);
          }
        } finally {
          if (lock?.acquired && lock.redisAvailable) {
            await releaseLock(resendLockKey, lock.ownerId);
          }
        }
      }
    );
    if (!scheduled) {
      return res.status(409).json({ error: 'Ya existe un envío de esta nota de crédito en curso' });
    }
    lockTransferred = scheduled;
    try {
      if (!await markCreditNotePending(schema, id)) {
        releaseJobGate(false);
        return res.status(409).json({ error: 'La nota de crédito ya está autorizada o en un estado final' });
      }
    } catch (err) {
      releaseJobGate(false);
      throw err;
    }
    releaseJobGate(true);
    res.status(202).json({
      success: true,
      id,
      status: 'pendiente',
      message: 'La nota de crédito quedó en cola para reenvío al SRI'
    });
  } catch (err) {
    console.error('Error reenviando nota de crédito:', err);
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  } finally {
    if (!lockTransferred && lock?.acquired && lock.redisAvailable && resendLockKey) {
      await releaseLock(resendLockKey, lock.ownerId);
    }
  }
});

// GET /api/einvoicing/credit-notes/:id/xml
// Descargar XML firmado de la nota de crédito
router.get(
  '/credit-notes/:id/xml',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.credit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await creditNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de crédito no encontrada' });
    }

    const { rows } = await query(
      `SELECT credit_note_number, signed_xml, status
         FROM "${schema}".credit_notes
        WHERE id = $1`,
      [req.params.id]
    );
    if (!rows[0] || rows[0].status !== 'autorizada' || !rows[0].signed_xml) {
      return res.status(404).json({ error: 'XML no disponible' });
    }

    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${rows[0].credit_note_number || req.params.id}.xml"`);
    res.send(rows[0].signed_xml);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── FIN NUEVAS RUTAS PARA NOTAS DE CRÉDITO ───────────────────────────────

router.get(
  '/credit-notes/:id',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.credit_notes'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      if (!await creditNoteIsVisible(req, schema, req.params.id)) {
        return res.status(404).json({ error: 'Nota de crédito no encontrada' });
      }

      const { rows } = await query(
        `SELECT cn.id, cn.invoice_id, cn.reference_invoice, cn.credit_note_number,
                cn.reason, cn.items, cn.invoice_snapshot, cn.fiscal_snapshot,
                cn.subtotal, cn.iva_amount, cn.discount_amount, cn.total,
                cn.remaining_balance, cn.customer_name, cn.customer_ruc,
                cn.customer_email, cn.status, cn.access_key, cn.auth_number,
                cn.auth_date, cn.sri_message, cn.sri_json, cn.emission_date,
                cn.created_at, ei.invoice_number AS support_invoice_number,
                ei.emission_date AS support_emission_date,
                ei.customer_name AS support_customer_name,
                ei.customer_ruc AS support_customer_ruc,
                ei.subtotal AS support_subtotal, ei.iva_amount AS support_iva,
                ei.total AS support_total, ei.items AS support_items,
                ei.status AS support_status, ei.access_key AS support_access_key,
                ei.auth_number AS support_auth_number, ei.auth_date AS support_auth_date
           FROM "${schema}".credit_notes cn
           LEFT JOIN "${schema}".einvoices ei ON ei.id = cn.invoice_id
          WHERE cn.id = $1`,
        [req.params.id]
      );
      if (!rows[0]) return res.status(404).json({ error: 'Nota de crédito no encontrada' });
      res.json(rows[0]);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.get(
  '/credit-note-returns',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('pos.returns', 'read'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const returns = await listCreditNoteReturns({
        schemaName: schema,
        user: req.user
      });
      res.json(returns);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }
);

router.post(
  '/credit-note-returns/:returnId/regenerate-code',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('pos.returns', 'create'),
  async (req, res) => {
    try {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.returnId)) {
        return res.status(400).json({ error: 'Identificador de devolución inválido' });
      }
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const result = await regenerateCustomerCreditVoucherCode({
        schemaName: schema,
        returnId: req.params.returnId,
        user: req.user
      });
      res.json(result);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }
);

router.get(
  '/credit-notes/:id/return-context',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('pos.returns', 'read'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const context = await getCreditNoteReturnContext({
        schemaName: schema,
        creditNoteId: req.params.id,
        user: req.user
      });
      res.json(context);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }
);

router.post(
  '/credit-notes/:id/returns',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('pos.returns', 'create'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const result = await createCreditNoteReturn({
        schemaName: schema,
        creditNoteId: req.params.id,
        warehouseId: req.body?.warehouse_id,
        reason: req.body?.reason,
        items: req.body?.items,
        idempotencyKey: req.get('Idempotency-Key'),
        user: req.user
      });
      res.status(result.idempotent ? 200 : 201).json(result);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  }
);

router.post(
  '/credit-notes/:id/email',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.credit_notes', 'update'),
  async (req, res) => {
    let lock;
    let lockKey;
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      if (!await creditNoteIsVisible(req, schema, req.params.id)) {
        return res.status(404).json({ error: 'Nota de crédito no encontrada' });
      }

      const email = String(req.body?.email || '').trim();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Ingresa un correo electrónico válido' });
      }
      const resourceId = resourceIdKeyPart(req.params.id);
      if (!resourceId) return res.status(400).json({ error: 'Invalid credit note id' });

      lockKey = `lock:tenant:${req.businessId}:credit-note:${resourceId}:email`;
      lock = await acquireLock(lockKey, NOTE_EMAIL_LOCK_TTL_SECONDS);
      if (!lock.acquired) {
        return res.status(409).json({ error: 'El envío de esta nota de crédito está en curso' });
      }

      const { rows } = await query(
        `SELECT id, credit_note_number, status, signed_xml, access_key,
                auth_number, auth_date, customer_name, customer_ruc, total
           FROM "${schema}".credit_notes
          WHERE id = $1`,
        [req.params.id]
      );
      const note = rows[0];
      if (!note) return res.status(404).json({ error: 'Nota de crédito no encontrada' });
      if (note.status !== 'autorizada' || !note.signed_xml || !note.access_key) {
        return res.status(409).json({ error: 'Solo se pueden enviar Notas de Crédito autorizadas con XML firmado' });
      }
      if (!await enforceEmailQuota(req, res, 'electronic-note-email', {
        burstLimit: EMAIL_DAILY_LIMIT,
        burstWindowSeconds: 24 * 60 * 60,
        dailyLimit: EMAIL_DAILY_LIMIT,
      })) return;

      const config = await svc.getConfig(schema);
      const businessName = config?.nombre_comercial || config?.razon_social || 'Empresa';
      const pdfBuf = await svc.generateCreditNotePdf(schema, req.params.id);
      const result = await sendCreditDebitNoteEmail({
        note,
        pdfBuf,
        to: email,
        businessName,
        documentType: 'credit_note',
        userId: req.user?.userId || req.user?.id,
      });
      res.json({
        ok: true,
        email,
        email_id: result?.id || null,
        credit_note_number: note.credit_note_number,
      });
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    } finally {
      if (lock?.acquired && lock.redisAvailable && lockKey) {
        await releaseLock(lockKey, lock.ownerId);
      }
    }
  }
);

// ── GET /api/einvoicing/debit-notes ──────────────────────────────────────────
router.get(
  '/debit-notes',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.debit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.json([]);
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const offset = parseInt(req.query.offset) || 0;
    const conditions = ['1 = 1'];
    const params = [limit, offset];
    appendSalesScopeConditions(scope, 'ei', conditions, params);
    const { rows } = await query(
      `SELECT dn.*
         FROM "${schema}".debit_notes dn
         LEFT JOIN "${schema}".einvoices ei ON ei.id = dn.invoice_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY dn.created_at DESC
        LIMIT $1 OFFSET $2`,
      params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get(
  '/debit-notes/:id',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.debit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await debitNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de débito no encontrada' });
    }
    const { rows } = await query(
      `SELECT dn.id, dn.invoice_id, dn.reference_invoice, dn.debit_note_number,
              dn.reason, dn.additional_value, dn.interest_value, dn.subtotal,
              dn.iva_amount, dn.total, dn.customer_name, dn.customer_ruc,
              dn.customer_email, dn.status, dn.access_key, dn.auth_number,
              dn.sri_message, dn.sri_json, dn.emission_date,
              dn.created_at, ei.invoice_number AS support_invoice_number,
              ei.emission_date AS support_emission_date,
              ei.customer_name AS support_customer_name,
              ei.customer_ruc AS support_customer_ruc,
              ei.subtotal AS support_subtotal, ei.iva_amount AS support_iva,
              ei.total AS support_total, ei.items AS support_items,
              ei.status AS support_status, ei.access_key AS support_access_key,
              ei.auth_number AS support_auth_number, ei.auth_date AS support_auth_date
         FROM "${schema}".debit_notes dn
         LEFT JOIN "${schema}".einvoices ei ON ei.id = dn.invoice_id
        WHERE dn.id = $1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Nota de débito no encontrada' });
    const snapshot = rows[0].sri_json;
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
      const publicSnapshot = { ...snapshot };
      ['fiscal_snapshot', 'invoice_snapshot'].forEach(key => {
        const source = publicSnapshot[key];
        if (!source || typeof source !== 'object' || Array.isArray(source)) return;
        publicSnapshot[key] = { ...source };
        delete publicSnapshot[key].signed_xml;
      });
      rows[0].sri_json = publicSnapshot;
    }
    res.json(rows[0]);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

// ── POST /api/einvoicing/debit-notes ─────────────────────────────────────────
router.post(
  '/debit-notes',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.debit_notes', 'create'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { invoice_id, reason, details, reasons, customer_name, customer_ruc, customer_email } = req.body;
    if (!invoice_id) return res.status(400).json({ error: 'Factura soporte requerida' });
    if (!reason?.trim()) return res.status(400).json({ error: 'Motivo requerido' });
    if (!Array.isArray(details) || details.length === 0) {
      return res.status(400).json({ error: 'Debe agregar al menos un detalle de cargo a la Nota de Débito' });
    }
    if (reason.trim().length > 300) {
      return res.status(400).json({ error: 'El motivo no puede superar 300 caracteres' });
    }
    if (!await invoiceIsVisible(req, schema, invoice_id)) {
      return res.status(404).json({ error: 'Factura soporte no encontrada' });
    }

    const { rows: invoiceRows } = await query(
      `SELECT ei.*
         FROM "${schema}".einvoices ei
        WHERE ei.id = $1
        LIMIT 1`,
      [invoice_id]
    );
    const invoice = invoiceRows[0];
    if (!invoice) return res.status(404).json({ error: 'Factura soporte no encontrada' });
    if (invoice.status !== 'autorizada') {
      return res.status(409).json({ error: 'La factura soporte debe estar autorizada' });
    }
    const sourceId = String(invoice.customer_ruc || customer_ruc || '').replace(/\D/g, '');
    if (['9999999999', '999999999999999', '9999999999998'].includes(sourceId)) {
      return res.status(400).json({ error: 'Las notas de débito no aplican a Consumidor Final' });
    }
    const invoiceItems = Array.isArray(invoice.items) ? invoice.items : (typeof invoice.items === 'string'
      ? (() => { try { return JSON.parse(invoice.items); } catch { return []; } })()
      : []);

    const ivaCatalog = new Map([
      [0, { code: 0, type: 'tasa0' }],
      [5, { code: 5, type: 'gravado' }],
      [8, { code: 8, type: 'gravado' }],
      [12, { code: 2, type: 'gravado' }],
      [13, { code: 10, type: 'gravado' }],
      [14, { code: 3, type: 'gravado' }],
      [15, { code: 4, type: 'gravado' }]
    ]);
    const normalizedDetails = [];
    const taxGroups = new Map();

    for (let index = 0; index < details.length; index += 1) {
      const detail = details[index];
      const amount = Math.round((parseFloat(detail.amount ?? detail.base_imponible ?? detail.value) || 0) * 100) / 100;
      if (amount <= 0) {
        return res.status(400).json({ error: `El detalle ${index + 1} debe tener un monto mayor a cero` });
      }
      const description = String(detail.description || detail.reason || '').trim();
      if (!description) {
        return res.status(400).json({ error: `El detalle ${index + 1} requiere una descripción` });
      }
      if (description.length > 300) {
        return res.status(400).json({ error: `La descripción del detalle ${index + 1} no puede superar 300 caracteres` });
      }

      let code;
      let rate;
      let taxType;
      if (detail.type === 'product') {
        const sourceIndex = Number(detail.source_item_index ?? detail.sourceIndex);
        if (!Number.isInteger(sourceIndex) || !invoiceItems[sourceIndex]) {
          return res.status(400).json({ error: `El detalle ${index + 1} no corresponde a un producto válido de la factura` });
        }
        const sourceItem = invoiceItems[sourceIndex];
        const sourceRate = Number(sourceItem.iva_rate_pct ?? sourceItem.iva_rate ?? sourceItem.tax_rate_pct);
        const sourceTax = sourceItem.impuestos?.find?.(item => item.codigo === 2) ||
          sourceItem.taxes?.find?.(item => item.codigo === 2);
        const sourceCode = Number(sourceItem.iva_percentage_code ?? sourceItem.codigoPorcentaje ??
          sourceTax?.codigoPorcentaje);
        rate = Number.isFinite(sourceRate) ? sourceRate : null;
        if (!rate || !ivaCatalog.has(rate)) {
          if (sourceCode === 0 || sourceCode === 6 || sourceCode === 7 || sourceCode === 8) {
            rate = 0;
          } else {
            return res.status(400).json({
              error: `No se pudo determinar la tarifa IVA del producto del detalle ${index + 1}`
            });
          }
        }
        if (sourceCode === 6) {
          code = 6;
          taxType = 'no_objeto';
        } else if (sourceCode === 7) {
          code = 7;
          taxType = 'exento';
        } else {
          code = ivaCatalog.get(rate)?.code ?? (sourceCode >= 0 ? sourceCode : null);
          taxType = rate === 0 ? 'tasa0' : 'gravado';
        }
      } else if (detail.type === 'general') {
        taxType = String(detail.tax_treatment || detail.taxTreatment || '').trim();
        if (!taxType) {
          return res.status(400).json({
            error: `El cargo general "${description}" requiere clasificación tributaria explícita`
          });
        }
        if (taxType === 'gravado') {
          rate = Number(detail.tax_rate ?? detail.tarifa);
          if (!ivaCatalog.has(rate) || rate === 0) {
            return res.status(400).json({
              error: `El cargo general "${description}" tiene una tarifa gravada inválida o no clasificada`
            });
          }
          if (rate === 8 && detail.tax_period_verified !== true) {
            return res.status(400).json({
              error: 'IVA 8% requiere confirmar que la operación y el período permiten esa tarifa diferenciada'
            });
          }
          if ([12, 14].includes(rate)) {
            return res.status(400).json({
              error: `IVA ${rate}% es histórico y solo puede aplicarse a un producto de sustento que conserva esa tarifa`
            });
          }
          code = ivaCatalog.get(rate).code;
        } else if (taxType === 'tasa0') {
          rate = 0;
          code = 0;
        } else if (taxType === 'no_objeto') {
          rate = 0;
          code = 6;
        } else if (taxType === 'exento') {
          rate = 0;
          code = 7;
        } else {
          return res.status(400).json({
            error: `Tratamiento tributario inválido para el cargo "${description}"`
          });
        }
      } else {
        return res.status(400).json({ error: `Tipo de detalle inválido en el detalle ${index + 1}` });
      }

      const baseCents = Math.round(amount * 100);
      const ivaCents = taxType === 'gravado'
        ? Math.round(baseCents * rate / 100)
        : 0;
      const key = `${code}:${rate}`;
      const group = taxGroups.get(key) || { codigo: 2, codigoPorcentaje: code, tarifa: rate, baseCents: 0, ivaCents: 0 };
      group.baseCents += baseCents;
      group.ivaCents += ivaCents;
      taxGroups.set(key, group);

      normalizedDetails.push({
        description,
        type: detail.type,
        source_item_index: detail.type === 'product' ? Number(detail.source_item_index ?? detail.sourceIndex) : null,
        source_invoice_item_id: detail.type === 'product'
          ? String(invoiceItems[Number(detail.source_item_index ?? detail.sourceIndex)]?.id ||
              invoiceItems[Number(detail.source_item_index ?? detail.sourceIndex)]?.product_id || '')
          : null,
        amount,
        tax_treatment: taxType,
        codigo: 2,
        codigoPorcentaje: code,
        tarifa: rate,
        iva_amount: Math.round(ivaCents) / 100,
        total: (baseCents + ivaCents) / 100
      });
    }

    let subtotalCents = 0;
    let ivaCents = 0;
    normalizedDetails.forEach(detail => {
      subtotalCents += Math.round(detail.amount * 100);
      ivaCents += Math.round(detail.iva_amount * 100);
    });
    const subtotal = subtotalCents / 100;
    const ivaAmount = ivaCents / 100;
    const total = (subtotalCents + ivaCents) / 100;
    const normalizedTaxes = [...taxGroups.values()].map(group => ({
      codigo: group.codigo,
      codigoPorcentaje: group.codigoPorcentaje,
      tarifa: group.tarifa,
      baseImponible: group.baseCents / 100,
      valor: group.ivaCents / 100
    }));

    const snapshot = {
      format: 'idon-sri-debit-note-v2',
      invoice_snapshot: {
        invoiceNumber: invoice.invoice_number,
        customerName: invoice.customer_name,
        customerRuc: invoice.customer_ruc,
        items: invoiceItems,
        subtotal: invoice.subtotal,
        iva_amount: invoice.iva_amount,
        total: invoice.total,
        discount_amount: invoice.discount_amount,
        emission_date: invoice.emission_date,
        status: invoice.status,
        access_key: invoice.access_key
      },
      fiscal_snapshot: {
        emissionDate: invoice.emission_date,
        emission_date: invoice.emission_date,
        ivaAmount: invoice.iva_amount,
        iva_amount: invoice.iva_amount,
        items: invoiceItems,
        signed_xml: invoice.signed_xml
      },
      customerName: customer_name || invoice.customer_name,
      customerRuc: customer_ruc || invoice.customer_ruc,
      invoice_number: invoice.invoice_number,
      details: normalizedDetails,
      taxes: normalizedTaxes,
      reasons: Array.isArray(reasons) && reasons.length ? reasons : [{ razon: reason, valor: subtotal }],
      forma_pago: req.body.forma_pago || '01',
      // A ND emitida no requiere aceptación del receptor por este flujo.
      // El procedimiento de anulación o rechazo pertenece a otro proceso.
      acceptance_process: null,
      emission_history: [],
      idempotency_key: req.get('Idempotency-Key') || req.body.idempotency_key || null,
      branch_id: req.user?.branchId || req.branchId || invoice.branch_id || null,
      emission_point_id: req.user?.emissionPointId || req.emissionPointId || invoice.emission_point_id || null
    };

    const idempotencyKey = snapshot.idempotency_key;
    if (idempotencyKey) {
      const { rows: existingRows } = await query(
        `SELECT dn.*
           FROM "${schema}".debit_notes dn
          WHERE dn.sri_json->>'idempotency_key' = $1
          ORDER BY dn.created_at DESC
          LIMIT 1`,
        [idempotencyKey]
      );
      if (existingRows.length) {
        return res.status(200).json(existingRows[0]);
      }
    }

    const additionalValue = normalizedDetails
      .filter(detail => detail.type === 'general')
      .reduce((sum, detail) => sum + detail.amount, 0);
    const interestValue = normalizedDetails
      .filter(detail => /inter[eé]s|mora/i.test(detail.description))
      .reduce((sum, detail) => sum + detail.amount, 0);

    const { rows } = await query(
      `INSERT INTO "${schema}".debit_notes
         (invoice_id, reference_invoice, debit_note_number, reason,
          additional_value, interest_value, subtotal, iva_amount, total,
          customer_name, customer_ruc, customer_email, status, sri_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pendiente',$13)
       RETURNING *`,
      [
        invoice_id, invoice.invoice_number, null, reason,
        additionalValue, interestValue, subtotal, ivaAmount, total,
        customer_name || invoice.customer_name, customer_ruc || invoice.customer_ruc,
        customer_email || invoice.customer_email, JSON.stringify(snapshot)
      ]
    );
    svc.scheduleSriBackground(
      `${schema}:debit-note:${rows[0].id}`,
      () => svc.emitDebitNote(schema, rows[0].id)
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/einvoicing/debit-notes/:id/pdf ───────────────────────────────────
router.get(
  '/debit-notes/:id/pdf',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.debit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!await debitNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de débito no encontrada' });
    }
    const pdfBuf = await svc.generateDebitNotePdf(schema, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="nota_debito_${req.params.id}.pdf"`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

router.post(
  '/debit-notes/:id/email',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.debit_notes', 'update'),
  async (req, res) => {
  let lock;
  let lockKey;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await debitNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de débito no encontrada' });
    }
    const email = String(req.body?.email || '').trim();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido' });
    }
    const resourceId = resourceIdKeyPart(req.params.id);
    if (!resourceId) return res.status(400).json({ error: 'Invalid debit note id' });

    lockKey = `lock:tenant:${req.businessId}:debit-note:${resourceId}:email`;
    lock = await acquireLock(lockKey, NOTE_EMAIL_LOCK_TTL_SECONDS);
    if (!lock.acquired) {
      return res.status(409).json({ error: 'El envío de esta Nota de Débito está en curso' });
    }

    const { rows } = await query(
      `SELECT id, debit_note_number, status, signed_xml, access_key,
              auth_number, customer_name, customer_ruc, total
         FROM "${schema}".debit_notes
        WHERE id = $1`,
      [req.params.id]
    );
    const note = rows[0];
    if (!note) return res.status(404).json({ error: 'Nota de débito no encontrada' });
    if (note.status !== 'autorizada' || !note.signed_xml || !note.access_key) {
      return res.status(409).json({ error: 'Solo se pueden enviar Notas de Débito autorizadas con XML firmado' });
    }
    if (!await enforceEmailQuota(req, res, 'electronic-note-email', {
      burstLimit: EMAIL_DAILY_LIMIT,
      burstWindowSeconds: 24 * 60 * 60,
      dailyLimit: EMAIL_DAILY_LIMIT,
    })) return;

    const config = await svc.getConfig(schema);
    const businessName = config?.nombre_comercial || config?.razon_social || 'Empresa';
    const pdfBuf = await svc.generateDebitNotePdf(schema, req.params.id);
    const result = await sendCreditDebitNoteEmail({
      note,
      pdfBuf,
      to: email,
      businessName,
      documentType: 'debit_note',
      userId: req.user?.userId || req.user?.id,
    });
    res.json({
      ok: true,
      email,
      email_id: result?.id || null,
      debit_note_number: note.debit_note_number,
    });
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  } finally {
    if (lock?.acquired && lock.redisAvailable && lockKey) {
      await releaseLock(lockKey, lock.ownerId);
    }
  }
});

router.post(
  '/debit-notes/:id/resend',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.debit_notes', 'update'),
  async (req, res) => {
  let lock;
  let lockTransferred = false;
  let resendLockKey;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await debitNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de débito no encontrada' });
    }
    resendLockKey = `lock:tenant:${req.businessId}:debit-note:${req.params.id}:resend`;
    lock = await acquireLock(resendLockKey, EMAIL_LOCK_TTL_SECONDS);
    if (!lock.acquired) {
      return res.status(409).json({ error: 'El reenvío de esta Nota de Débito está en curso' });
    }
    const { rows } = await query(
      `UPDATE "${schema}".debit_notes
          SET status = 'pendiente', sri_message = NULL, updated_at = NOW()
        WHERE id = $1 AND status NOT IN ('autorizada')
        RETURNING id`,
      [req.params.id]
    );
    if (!rows.length) return res.status(409).json({ error: 'La Nota de Débito ya está autorizada' });
    const scheduled = svc.scheduleSriBackground(
      `${schema}:debit-note:${req.params.id}`,
      async () => {
        try {
          await svc.resendDebitNote(schema, req.params.id);
        } finally {
          if (lock?.acquired && lock.redisAvailable) {
            await releaseLock(resendLockKey, lock.ownerId);
          }
        }
      }
    );
    lockTransferred = scheduled;
    if (!scheduled && lock.acquired && lock.redisAvailable) {
      await releaseLock(resendLockKey, lock.ownerId);
      lockTransferred = true;
    }
    res.status(202).json({
      success: true,
      id: req.params.id,
      status: 'pendiente',
      message: 'La Nota de Débito quedó en cola para reenvío al SRI'
    });
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  } finally {
    if (!lockTransferred && lock?.acquired && lock.redisAvailable && resendLockKey) {
      await releaseLock(resendLockKey, lock.ownerId);
    }
  }
});

router.get(
  '/debit-notes/:id/xml',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.debit_notes'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await debitNoteIsVisible(req, schema, req.params.id)) {
      return res.status(404).json({ error: 'Nota de débito no encontrada' });
    }
    const { rows } = await query(
      `SELECT debit_note_number, signed_xml, status
         FROM "${schema}".debit_notes
        WHERE id = $1`,
      [req.params.id]
    );
    if (!rows[0] || rows[0].status !== 'autorizada' || !rows[0].signed_xml) {
      return res.status(404).json({ error: 'XML no disponible' });
    }
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${rows[0].debit_note_number || req.params.id}.xml"`);
    res.send(rows[0].signed_xml);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/einvoicing/void ──────────────────────────────────────────────────
router.get(
  '/void',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.void'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.json([]);
    const limit  = Math.min(parseInt(req.query.limit)  || 100, 500);
    const offset = parseInt(req.query.offset) || 0;
    const rows = await svc.listManualInvoiceVoids(schema, limit, offset, scope);
    res.json(rows);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
});

// ── POST /api/einvoicing/void ─────────────────────────────────────────────────
router.post(
  '/void',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.void', 'create'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!await invoiceIsVisible(req, schema, req.body.invoice_id)) {
      return res.status(404).json({ error: 'Factura no encontrada' });
    }

    const result = await svc.createManualInvoiceVoid({
      schemaName: schema,
      invoiceId: req.body.invoice_id,
      reason: req.body.reason,
      restrictionsConfirmed: req.body.restrictions_confirmed,
      userId: req.user?.userId || req.user?.id,
    });
    res.status(result.already_exists ? 200 : 201).json(result);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.useCreditNote ? { use_credit_note: true } : {}),
      ...(err.deadline ? { deadline: err.deadline } : {}),
      ...(err.blockedByCreditNote ? { bloqueada_por_nc: true } : {}),
      ...(err.blockedReason ? { blocked_reason: err.blockedReason } : {}),
    });
  }
});

router.post(
  '/void/:id/confirm',
  authMiddleware,
  requireInvoicingModule,
  optionalAccountingSriReadScope(),
  requireFeatureAction('einvoicing.void', 'update'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      if (!await voidRequestIsVisible(req, schema, req.params.id)) {
        return res.status(404).json({ error: 'Solicitud de anulación no encontrada' });
      }
      const result = await svc.confirmManualInvoiceVoid({
        schemaName: schema,
        requestId: req.params.id,
        manualConfirmation: req.body.manual_confirmation,
        restrictionsConfirmed: req.body.restrictions_confirmed,
        notes: req.body.notes,
        userId: req.user?.userId || req.user?.id,
      });
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

// ── GET /api/einvoicing/remissions ────────────────────────────────────────────
router.get(
  '/remissions',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.remissions'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const rows = await remissionSvc.listRemissions(schema, {
      limit: req.query.limit,
      offset: req.query.offset,
      search: req.query.search,
      date: req.query.date,
      status: req.query.status,
      branchId: req.query.branch_id,
      authenticatedBranchId: req.user?.branchId,
    });
    res.json(rows);
  } catch (err) {
    res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
  }
);

router.post(
  '/remissions',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.remissions', 'create'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const remission = await remissionSvc.createRemissionDraft(
        schema,
        req.body,
        {
          userId: req.user?.userId || req.user?.id,
          authenticatedBranchId: req.user?.branchId,
        }
      );
      res.status(201).json(remission);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.put(
  '/remissions/:id',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.remissions', 'update'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const remission = await remissionSvc.updateRemissionDraft(
        schema,
        req.params.id,
        req.body,
        {
          userId: req.user?.userId || req.user?.id,
          authenticatedBranchId: req.user?.branchId,
        }
      );
      res.json(remission);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.post(
  '/remissions/:id/emit',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.remissions', 'update'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const remission = await remissionSvc.emitRemission(
        schema,
        req.params.id,
        { authenticatedBranchId: req.user?.branchId }
      );
      res.json(remission);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.get(
  '/remissions/:id',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.remissions'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const remission = await remissionSvc.getRemission(
        schema,
        req.params.id,
        { authenticatedBranchId: req.user?.branchId }
      );
      const duplicateWindowMs = 60 * 1000;
      const duplicate = (Array.isArray(remission.data?.email_history)
        ? remission.data.email_history
        : []
      ).some(entry =>
        entry.status === 'sent' &&
        String(entry.email || '').trim().toLowerCase() === email.toLowerCase() &&
        Date.now() - new Date(entry.sent_at).getTime() < duplicateWindowMs
      );
      if (duplicate) {
        return res.json({ ok: true, email, duplicate: true });
      }
      res.json(remission);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.get(
  '/remissions/:id/xml',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.remissions'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const xml = await remissionSvc.getRemissionXml(
        schema,
        req.params.id,
        { authenticatedBranchId: req.user?.branchId }
      );
      res.setHeader('Content-Type', 'application/xml');
      res.setHeader('Content-Disposition', `attachment; filename="guia-remision-${req.params.id}.xml"`);
      res.send(xml);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.get(
  '/remissions/:id/pdf',
  authMiddleware,
  requireInvoicingModule,
  requireEinvoicingPageRead('einvoicing.remissions'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const pdf = await remissionSvc.generateRemissionPdf(
        schema,
        req.params.id,
        { authenticatedBranchId: req.user?.branchId }
      );
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="guia-remision-${req.params.id}.pdf"`);
      res.send(pdf);
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

router.post(
  '/remissions/:id/email',
  authMiddleware,
  requireInvoicingModule,
  requireFeatureAction('einvoicing.remissions', 'update'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const email = String(req.body?.email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Correo electrónico inválido' });
      }
      const remission = await remissionSvc.getRemission(
        schema,
        req.params.id,
        { authenticatedBranchId: req.user?.branchId }
      );
      const config = await svc.getConfig(schema);
      const pdf = await remissionSvc.generateRemissionPdf(
        schema,
        req.params.id,
        { authenticatedBranchId: req.user?.branchId }
      );
      await sendRemissionEmail({
        remission,
        pdfBuf: pdf,
        to: email,
        businessName: config?.nombre_comercial || config?.razon_social || 'Empresa',
        userId: req.user?.userId || req.user?.id,
      });
      await remissionSvc.recordRemissionEmail(
        schema,
        req.params.id,
        {
          email,
          userId: req.user?.userId || req.user?.id,
          options: { authenticatedBranchId: req.user?.branchId },
        }
      );
      res.json({ ok: true, email });
    } catch (err) {
      res.status(err.statusCode || err.status || 500).json({ error: err.message });
    }
  }
);

// ── GET /api/einvoicing/reports ───────────────────────────────────────────────
router.get('/reports', authMiddleware, requireInvoicingModule, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const limit  = Math.min(parseInt(req.query.limit)  || 100, 500);
    const offset = parseInt(req.query.offset) || 0;

    const { rows } = await query(
      `SELECT * FROM "${schema}".einvoice_reports ORDER BY generated_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/einvoicing/retentions ────────────────────────────────────────────
router.get('/retentions', authMiddleware, requireInvoicingModule, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const limit  = Math.min(parseInt(req.query.limit)  || 100, 500);
    const offset = parseInt(req.query.offset) || 0;

    const { rows } = await query(
      `SELECT * FROM "${schema}".einvoice_retentions ORDER BY emission_date DESC, created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/einvoicing/retentions ───────────────────────────────────────────
router.post('/retentions', authMiddleware, requireInvoicingModule, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { number, emission_date, supplier_name, supplier_ruc, invoice_ref,
            base_imponible, total_retenido, detalles } = req.body;
    if (!number) return res.status(400).json({ error: 'N° retención es requerido' });

    const { rows } = await query(
      `INSERT INTO "${schema}".einvoice_retentions
         (number, emission_date, supplier_name, supplier_ruc, invoice_ref,
          base_imponible, total_retenido, detalles, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pendiente') RETURNING *`,
      [number, emission_date || null, supplier_name || null, supplier_ruc || null,
       invoice_ref || null, parseFloat(base_imponible) || 0, parseFloat(total_retenido) || 0,
       JSON.stringify(detalles || [])]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;