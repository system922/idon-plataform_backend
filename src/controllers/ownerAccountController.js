import { query } from '../config/database.js';
import { errorResponse, successResponse } from '../utils/response.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import * as platformEinvoicingService from '../services/platformEinvoicingService.js';
import * as einvoicingService from '../services/einvoicingService.js';
import logger from '../utils/logger.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getUserId(req, res) {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json(errorResponse('Authentication required', 401));
    return null;
  }
  return userId;
}

function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export async function getOwnerProfile(req, res, next) {
  const userId = getUserId(req, res);
  if (!userId) return;

  try {
    const { rows } = await query(
      `SELECT u.id, u.email, u.first_name, u.last_name, u.phone
       FROM public.users u
       WHERE u.id = $1
         AND EXISTS (
           SELECT 1
           FROM public.business_users bu
           WHERE bu.user_id = u.id
             AND bu.is_owner = TRUE
             AND bu.is_active = TRUE
         )
       LIMIT 1`,
      [userId]
    );
    if (!rows[0]) {
      return res.status(404).json(errorResponse('Owner profile not found', 404));
    }
    return res.json(successResponse(rows[0], 'Owner profile loaded'));
  } catch (error) {
    return next(error);
  }
}

async function findOwnedBusiness(userId, businessId) {
  const { rows } = await query(
    `SELECT
       b.id,
       b.name,
       b.slug,
       b.schema_name,
       b.is_active,
       b.is_verified,
       b.provisioned_at,
       b.created_at,
       bt.code AS business_type_code,
       bt.name AS business_type_name
     FROM public.business_users bu
     JOIN public.businesses b ON b.id = bu.business_id
     JOIN public.business_types bt ON bt.id = b.business_type_id
     WHERE bu.user_id = $1
       AND bu.business_id = $2
       AND bu.is_owner = TRUE
       AND bu.is_active = TRUE
     LIMIT 1`,
    [userId, businessId]
  );
  return rows[0] || null;
}

export async function listOwnerBusinesses(req, res, next) {
  const userId = getUserId(req, res);
  if (!userId) return;

  try {
    const { rows } = await query(
      `SELECT
         b.id,
         b.name,
         b.slug,
         b.is_active,
         b.is_verified,
         b.provisioned_at,
         bt.code AS business_type_code,
         bt.name AS business_type_name
       FROM public.business_users bu
       JOIN public.businesses b ON b.id = bu.business_id
       JOIN public.business_types bt ON bt.id = b.business_type_id
       WHERE bu.user_id = $1
         AND bu.is_owner = TRUE
         AND bu.is_active = TRUE
       ORDER BY b.name`,
      [userId]
    );

    return res.json(successResponse(rows, 'Owner businesses listed'));
  } catch (error) {
    return next(error);
  }
}

export async function getOwnerBusinessAccount(req, res, next) {
  const userId = getUserId(req, res);
  if (!userId) return;

  const { businessId } = req.params;
  if (!isUuid(businessId)) {
    return res.status(400).json(errorResponse('Invalid business id', 400));
  }

  try {
    const business = await findOwnedBusiness(userId, businessId);
    if (!business) {
      return res.status(404).json(errorResponse('Owner business not found', 404));
    }

    let businessProfile = null;
    let commercialSettings = {};
    let fiscalSettings = null;

    if (business.schema_name) {
      const schema = quoteTenantSchema(business.schema_name);
      if (!schema) {
        throw new Error(`Invalid tenant schema for business ${business.id}`);
      }

      const { rows: tableRows } = await query(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = $1
           AND table_name = ANY($2::text[])`,
        [business.schema_name, ['settings', 'business_profile', 'einvoice_config']]
      );
      const availableTables = new Set(tableRows.map(row => row.table_name));

      const [settingsResult, profileResult, fiscalResult] = await Promise.all([
        availableTables.has('settings')
          ? query(
              `SELECT key, value
               FROM ${schema}.settings
               WHERE key = ANY($1::text[])`,
              [['company_name', 'trade_name', 'address', 'city', 'country', 'ruc', 'phone', 'email']]
            )
          : Promise.resolve({ rows: [] }),
        availableTables.has('business_profile')
          ? query(
              `SELECT legal_name, tax_id, email, phone, address, city, province,
                      website, logo_url, updated_at
               FROM ${schema}.business_profile
               WHERE id = 1`
            )
          : Promise.resolve({ rows: [] }),
        availableTables.has('einvoice_config')
          ? query(
              `SELECT ruc, razon_social, nombre_comercial, direccion_matriz,
                      direccion_establecimiento, contribuyente_especial,
                      obligado_contabilidad, ambiente, cert_valid_until,
                      has_signature, updated_at
               FROM ${schema}.einvoice_config
               WHERE id = 1`
            )
          : Promise.resolve({ rows: [] })
      ]);

      commercialSettings = Object.fromEntries(
        settingsResult.rows.map(({ key, value }) => [key, value])
      );
      businessProfile = profileResult.rows[0] || null;
      fiscalSettings = fiscalResult.rows[0] || null;
      if (fiscalSettings?.has_signature && !fiscalSettings.cert_valid_until) {
        try {
          fiscalSettings.cert_valid_until =
            await einvoicingService.getOrExtractCertificateValidUntil(business.schema_name);
        } catch (error) {
          logger.warn(
            { err: error, businessId: business.id },
            'Could not determine SRI certificate validity for owner account'
          );
          fiscalSettings.cert_valid_until_error =
            'No se pudo leer la fecha de vencimiento del certificado.';
        }
      }
    }

    const { rows: subscriptionRows } = await query(
      `SELECT id, business_id, status, billing_period, billing_day,
              amount_monthly, amount_annual, total_amount, discount_percentage,
              next_billing_at, activated_at, suspended_at, cancelled_at,
              CASE
                WHEN next_billing_at::date < CURRENT_DATE THEN 'overdue'
                WHEN status = 'suspended' THEN 'suspended'
                WHEN status = 'pending_activation' THEN 'pending'
                ELSE 'due_soon'
              END AS collection_status,
              next_billing_at::date - CURRENT_DATE AS days_remaining,
              created_at, updated_at
       FROM public.subscriptions
       WHERE business_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [business.id]
    );
    const subscription = subscriptionRows[0] || null;
    const { rows: ownerRows } = await query(
      `SELECT first_name, last_name, email
       FROM public.users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );
    const owner = ownerRows[0] || {};
    let lastPaymentLinkAt = null;
    if (subscription) {
      const { rows: paymentLinkRows } = await query(
        `SELECT created_at
         FROM public.payphone_payment_links
         WHERE subscription_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [subscription.id]
      );
      lastPaymentLinkAt = paymentLinkRows[0]?.created_at || null;
    }
    const collectionSummary = subscription
      ? {
          client_name: [owner.first_name, owner.last_name].filter(Boolean).join(' ').trim() || owner.email || null,
          client_email: owner.email || null,
          business_name: business.name,
          amount: subscription.total_amount,
          billing_period: subscription.billing_period,
          due_date: subscription.next_billing_at,
          days_remaining: subscription.days_remaining,
          last_link_at: lastPaymentLinkAt,
          status: subscription.collection_status,
          subscription_status: subscription.status
        }
      : null;

    let modules = [];
    let moduleSource = 'none';
    let payments = [];
    let subscriptionHistory = [];
    let subscriptionHistoryAvailable = false;

    if (subscription) {
      const { rows: storedModules } = await query(
        `SELECT
           sli.id,
           m.id AS module_id,
           m.code AS module_code,
           m.name AS module_name,
           bm.is_active AS currently_active
         FROM public.subscription_line_items sli
         JOIN public.modules m ON m.id = sli.module_id
         LEFT JOIN public.business_modules bm
           ON bm.business_id = $2
          AND bm.module_id = sli.module_id
         WHERE sli.subscription_id = $1
         ORDER BY m.sort_order, m.name`,
        [subscription.id, business.id]
      );

      if (storedModules.length > 0) {
        modules = storedModules;
        moduleSource = 'subscription_line_items';
      } else {
        const { rows: activeModules } = await query(
          `SELECT
             m.id AS module_id,
             m.code AS module_code,
             m.name AS module_name,
             TRUE AS currently_active
           FROM public.business_modules bm
           JOIN public.modules m ON m.id = bm.module_id
           WHERE bm.business_id = $1
             AND bm.is_active = TRUE
           ORDER BY m.sort_order, m.name`,
          [business.id]
        );

        modules = activeModules.map(module => ({ id: module.module_id, ...module }));
        moduleSource = modules.length > 0 ? 'active_business_modules' : 'none';
      }

      const { rows: featureRows } = await query(
        `SELECT
           m.id AS module_id,
           f.id,
           f.code,
           f.name,
           f.description
         FROM public.business_features bf
         JOIN public.features f ON f.id = bf.feature_id
         JOIN public.modules m ON m.id = f.module_id
         JOIN public.business_modules bm
           ON bm.business_id = bf.business_id
          AND bm.module_id = m.id
         WHERE bf.business_id = $1
           AND bf.is_active = TRUE
           AND bm.is_active = TRUE
           AND f.is_active = TRUE
           AND m.is_active = TRUE
         ORDER BY m.sort_order, f.name`,
        [business.id]
      );
      const featuresByModule = new Map();
      for (const feature of featureRows) {
        const moduleFeatures = featuresByModule.get(feature.module_id) || [];
        moduleFeatures.push({
          id: feature.id,
          code: feature.code,
          name: feature.name,
          description: feature.description
        });
        featuresByModule.set(feature.module_id, moduleFeatures);
      }
      modules = modules.map(module => ({
        ...module,
        features: featuresByModule.get(module.module_id) || []
      }));

      const { rows: paymentRows } = await query(
        `SELECT
           bh.id,
           bh.billing_date,
           bh.due_date,
           bh.amount,
           bh.status AS payment_status,
           bh.invoice_number AS billing_invoice_number,
           bh.notes,
           bh.created_at,
           bh.payment_method,
           bh.reference,
           bh.period_start,
           bh.period_end,
           bh.months_paid,
           bh.customer_name,
           bh.customer_document_type,
           bh.customer_document_number,
           bh.customer_email,
           bh.invoice_status,
           bh.invoice_error,
           ei.id AS invoice_id,
           COALESCE(ei.invoice_number, bh.invoice_number) AS invoice_number,
           ei.status AS document_status,
           ei.access_key AS invoice_access_key,
           ei.auth_number AS invoice_auth_number,
           ei.auth_date AS invoice_auth_date,
           ei.emission_date AS invoice_emission_date,
           ei.total AS invoice_total,
           ei.customer_ruc AS invoice_customer_ruc,
           (bh.status = 'paid' AND ei.status = 'autorizada' AND ei.id IS NOT NULL AND ei.signed_xml IS NOT NULL AND ei.signed_xml <> '') AS has_pdf,
           (bh.status = 'paid' AND ei.status = 'autorizada' AND ei.id IS NOT NULL AND ei.signed_xml IS NOT NULL AND ei.signed_xml <> '') AS has_xml
         FROM public.billing_history bh
         LEFT JOIN public.platform_einvoices ei ON ei.billing_history_id = bh.id
         WHERE bh.subscription_id = $1
         ORDER BY bh.billing_date DESC NULLS LAST, bh.created_at DESC`,
        [subscription.id]
      );
      payments = paymentRows;

      const { rows: historyTable } = await query(
        `SELECT to_regclass('public.subscription_change_history') IS NOT NULL AS available`
      );
      subscriptionHistoryAvailable = historyTable[0]?.available === true;
      if (subscriptionHistoryAvailable) {
        const { rows } = await query(
          `SELECT id, entity_type, entity_id, event_type,
                  previous_data, current_data, created_at
           FROM public.subscription_change_history
           WHERE business_id = $1
             AND subscription_id = $2
           ORDER BY created_at DESC
           LIMIT 100`,
          [business.id, subscription.id]
        );
        subscriptionHistory = rows;
      }
    }

    return res.json(successResponse({
      business: {
        id: business.id,
        name: business.name,
        slug: business.slug,
        business_type_code: business.business_type_code,
        business_type_name: business.business_type_name,
        is_active: business.is_active,
        is_verified: business.is_verified,
        is_provisioned: Boolean(business.provisioned_at),
        created_at: business.created_at,
        business_profile: businessProfile,
        commercial_settings: commercialSettings,
        fiscal_settings: fiscalSettings
      },
      subscription,
      collection_summary: collectionSummary,
      modules,
      module_source: moduleSource,
      payments,
      subscription_history: subscriptionHistory,
      subscription_history_available: subscriptionHistoryAvailable
    }, 'Owner business account loaded'));
  } catch (error) {
    return next(error);
  }
}

async function findOwnedInvoice(userId, businessId, billingHistoryId) {
  const { rows } = await query(
    `SELECT ei.id, ei.invoice_number, ei.signed_xml
     FROM public.business_users bu
     JOIN public.subscriptions s ON s.business_id = bu.business_id
     JOIN public.billing_history bh ON bh.subscription_id = s.id
     JOIN public.platform_einvoices ei ON ei.billing_history_id = bh.id
     WHERE bu.user_id = $1
       AND bu.business_id = $2
       AND bu.is_owner = TRUE
       AND bu.is_active = TRUE
       AND bh.id = $3
       AND bh.status = 'paid'
       AND ei.status = 'autorizada'
     LIMIT 1`,
    [userId, businessId, billingHistoryId]
  );
  return rows[0] || null;
}

async function validateInvoiceRequest(req, res) {
  const userId = getUserId(req, res);
  if (!userId) return null;

  const { businessId, billingHistoryId } = req.params;
  if (!isUuid(businessId) || !isUuid(billingHistoryId)) {
    res.status(400).json(errorResponse('Invalid invoice request', 400));
    return null;
  }

  const invoice = await findOwnedInvoice(userId, businessId, billingHistoryId);
  if (!invoice) {
    res.status(404).json(errorResponse('Invoice not found for this business', 404));
    return null;
  }
  if (!invoice.signed_xml) {
    res.status(404).json(errorResponse('Signed invoice document is not available', 404));
    return null;
  }
  return invoice;
}

export async function downloadOwnerPlatformInvoicePdf(req, res, next) {
  try {
    const invoice = await validateInvoiceRequest(req, res);
    if (!invoice) return;

    const pdf = await platformEinvoicingService.generatePlatformInvoicePdf(invoice.id);
    const filename = String(invoice.invoice_number || 'factura-IDON')
      .replace(/[^a-zA-Z0-9_-]/g, '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename || 'factura-IDON'}.pdf"`);
    return res.send(pdf);
  } catch (error) {
    return next(error);
  }
}

export async function downloadOwnerPlatformInvoiceXml(req, res, next) {
  try {
    const invoice = await validateInvoiceRequest(req, res);
    if (!invoice) return;

    const filename = String(invoice.invoice_number || 'factura-IDON')
      .replace(/[^a-zA-Z0-9_-]/g, '');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename || 'factura-IDON'}.xml"`);
    return res.send(invoice.signed_xml);
  } catch (error) {
    return next(error);
  }
}
