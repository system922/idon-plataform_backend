import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { deleteCache, getCache, setCache } from '../utils/cacheHelper.js';
import { requirePrintAccess } from '../middleware/requirePrintAccess.js';

const router = express.Router();
const SETTINGS_CACHE_TTL_SECONDS = 900;

const settingsCacheKey = businessId => `tenant:${businessId}:settings`;

function cacheSection(cachedSettings, section, response) {
  return {
    ...(cachedSettings && typeof cachedSettings === 'object' ? cachedSettings : {}),
    [section]: response,
  };
}

const rowsToObj = (rows, transform = v => v) =>
  rows.reduce((acc, { key, value }) => ({ ...acc, [key]: transform(value) }), {});

/* ─── GET /api/settings ─────────────────────────────────────────────────── */
router.get('/', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const businessId = req.businessId;
    if (!businessId) return res.status(400).json({ error: 'Business context required' });

    const cachedSettings = await getCache(settingsCacheKey(businessId));
    if (cachedSettings?.root !== undefined) {
      return res.json(cachedSettings.root);
    }

    const { rows } = await query(`SELECT key, value FROM "${schema}".settings ORDER BY key`);
    const response = { data: rowsToObj(rows, v => v ?? '') };
    await setCache(
      settingsCacheKey(businessId),
      cacheSection(cachedSettings, 'root', response),
      SETTINGS_CACHE_TTL_SECONDS
    );
    res.json(response);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ─── GET /api/settings/tax ─────────────────────────────────────────────── */
/* ⚠️  DEBE ir antes de /:key o Express la intercepta como parámetro        */
router.get('/tax', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const businessId = req.businessId;
    if (!businessId) return res.status(400).json({ error: 'Business context required' });

    const cachedSettings = await getCache(settingsCacheKey(businessId));
    if (cachedSettings?.tax !== undefined) {
      return res.json(cachedSettings.tax);
    }

    const { rows } = await query(
      `SELECT key, value FROM "${schema}".settings
       WHERE key IN ('iva_rate','vat_rate','iva_percentage','tax_rate')`
    );

    if (!rows.length) {
      const response = { vat_rate: 0.15, iva_rate: 0.15, iva_percentage: 15 };
      await setCache(
        settingsCacheKey(businessId),
        cacheSection(cachedSettings, 'tax', response),
        SETTINGS_CACHE_TTL_SECONDS
      );
      return res.json(response);
    }

    const s          = rowsToObj(rows, parseFloat);
    const rate       = s.iva_rate ?? s.vat_rate ?? s.tax_rate ?? 15;
    const normalized = rate > 1 ? rate / 100 : rate;

    const response = {
      vat_rate:       normalized,
      iva_rate:       normalized,
      iva_percentage: Math.round(normalized * 100),
    };
    await setCache(
      settingsCacheKey(businessId),
      cacheSection(cachedSettings, 'tax', response),
      SETTINGS_CACHE_TTL_SECONDS
    );
    res.json(response);
  } catch {
    res.json({ vat_rate: 0.15, iva_rate: 0.15, iva_percentage: 15 });
  }
});

/* ─── GET /api/settings/receipt-info ───────────────────────────────────── */
/* ⚠️  DEBE ir antes de /:key                                               */
router.get('/receipt-info', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const businessId = req.businessId;
    if (!businessId) return res.status(400).json({ error: 'Business context required' });

    const cachedSettings = await getCache(settingsCacheKey(businessId));
    if (cachedSettings?.receiptInfo !== undefined) {
      return res.json(cachedSettings.receiptInfo);
    }

    const { rows } = await query(
      `SELECT key, value FROM "${schema}".settings
       WHERE key IN (
         'company_name','trade_name','address','city','country',
         'ruc','phone','email','tax_rate','iva_rate','currency_symbol','receipt_footer'
       )`
    );

    const s = rowsToObj(rows, v => v || '');

    const response = {
      company_name:    s.company_name    || '',
      trade_name:      s.trade_name      || '',
      address:         s.address         || '',
      city:            s.city            || '',
      country:         s.country         || 'Ecuador',
      ruc:             s.ruc             || '',
      phone:           s.phone           || '',
      email:           s.email           || '',
      tax_rate:        parseFloat(s.tax_rate || s.iva_rate) || 15,
      currency_symbol: s.currency_symbol || '$',
      receipt_footer:  s.receipt_footer  || 'DOCUMENTO SIN VALIDEZ TRIBUTARIA',
    };
    await setCache(
      settingsCacheKey(businessId),
      cacheSection(cachedSettings, 'receiptInfo', response),
      SETTINGS_CACHE_TTL_SECONDS
    );
    res.json(response);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ─── GET /api/settings/printers ────────────────────────────────────────── */
/* ⚠️  DEBE ir antes de /:key - obtiene AMBAS impresoras                    */
router.get('/printers', requirePrintAccess, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const businessId = req.businessId;
    if (!businessId) return res.status(400).json({ error: 'Business context required' });

    const cachedSettings = await getCache(settingsCacheKey(businessId));
    if (cachedSettings?.printers !== undefined) {
      return res.json(cachedSettings.printers);
    }

    const { rows } = await query(
      `SELECT key, value FROM "${schema}".settings
       WHERE key IN ('printer_main', 'printer_ticket')`
    );

    const printers = {};
    rows.forEach(({ key, value }) => {
      try {
        printers[key] = typeof value === 'string' ? JSON.parse(value) : value || {};
      } catch {
        printers[key] = {};
      }
    });

    const response = {
      printer_main: {
        name: printers.printer_main?.name || 'POS-58',
        width: printers.printer_main?.width || 42,
        footer: printers.printer_main?.footer || '',
      },
      printer_ticket: {
        name: printers.printer_ticket?.name || 'POS-58',
        width: printers.printer_ticket?.width || 32,
        footer: printers.printer_ticket?.footer || '',
      },
    };
    await setCache(
      settingsCacheKey(businessId),
      cacheSection(cachedSettings, 'printers', response),
      SETTINGS_CACHE_TTL_SECONDS
    );
    res.json(response);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ─── GET /api/settings/:key ────────────────────────────────────────────── */
/* ⚠️  DEBE ir DESPUÉS de las rutas específicas                             */
router.get('/:key', async (req, res, next) => {
  if (req.params.key === 'printer_main' || req.params.key === 'printer_ticket') {
    return requirePrintAccess(req, res, next);
  }
  return next();
}, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { key } = req.params;
    const businessId = req.businessId;
    if (!businessId) return res.status(400).json({ error: 'Business context required' });

    const cachedSettings = await getCache(settingsCacheKey(businessId));
    const cacheSectionKey = `key:${key}`;
    if (cachedSettings?.[cacheSectionKey] !== undefined) {
      return res.json(cachedSettings[cacheSectionKey]);
    }

    const { rows } = await query(
      `SELECT key, value FROM "${schema}".settings WHERE key = $1`,
      [key]
    );

    if (!rows.length) {
      // Valores por defecto para impresoras si no existen
      if (key === 'printer_main' || key === 'printer_ticket') {
        const defaults = {
          printer_main: { name: 'POS-58', width: 42, footer: '' },
          printer_ticket: { name: 'POS-58', width: 32, footer: '' },
        };
        const response = { key, value: defaults[key] || {} };
        await setCache(
          settingsCacheKey(businessId),
          cacheSection(cachedSettings, cacheSectionKey, response),
          SETTINGS_CACHE_TTL_SECONDS
        );
        return res.json(response);
      }
      const response = { key, value: null };
      await setCache(
        settingsCacheKey(businessId),
        cacheSection(cachedSettings, cacheSectionKey, response),
        SETTINGS_CACHE_TTL_SECONDS
      );
      return res.json(response);
    }

    const { value } = rows[0];
    let parsedValue = value;

    // Intentar parsear JSON para impresoras
    if ((key === 'printer_main' || key === 'printer_ticket') && typeof value === 'string') {
      try {
        parsedValue = JSON.parse(value);
      } catch {
        parsedValue = {};
      }
    }

    const response = { key, value: parsedValue };
    await setCache(
      settingsCacheKey(businessId),
      cacheSection(cachedSettings, cacheSectionKey, response),
      SETTINGS_CACHE_TTL_SECONDS
    );
    res.json(response);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ─── PUT /api/settings/:key ────────────────────────────────────────────── */
router.put('/:key', async (req, res, next) => {
  if (req.params.key === 'printer_main' || req.params.key === 'printer_ticket') {
    return requirePrintAccess(req, res, next);
  }
  return next();
}, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const businessId = req.businessId;
    if (!businessId) return res.status(400).json({ error: 'Business context required' });

    const { key } = req.params;
    const { value = '' } = req.body;

    // Convertir a string si es objeto (para impresoras)
    const valueToStore = typeof value === 'object' ? JSON.stringify(value) : value;

    await query(
      `INSERT INTO "${schema}".settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, valueToStore]
    );

    await deleteCache(settingsCacheKey(businessId));
    res.json({ success: true, key, value });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;