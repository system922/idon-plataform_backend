/**
 * business.js
 * Rutas de contexto de negocio para el frontend (módulos, features, etc.)
 */
import express from 'express';
import { query } from '../config/database.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  getCache,
  getCacheVersion,
  setCache,
} from '../utils/cacheHelper.js';

const router = express.Router();
const MODULES_CACHE_TTL_SECONDS = 3600;
const GLOBAL_MODULES_VERSION_KEY = 'global:modules-features:version';

/**
 * GET /api/business/:businessId/modules-and-features
 * Devuelve los módulos y features activos del negocio.
 * Usado por el frontend para guardar en localStorage (activeModules, activeFeatures).
 */
router.get('/:businessId/modules-and-features', authMiddleware, async (req, res) => {
  try {
    const businessId = req.user?.businessId;
    if (String(req.params.businessId) !== String(businessId)) {
      return res.status(403).json({ error: 'Business context mismatch' });
    }

    const [tenantVersion, globalVersion] = await Promise.all([
      getCacheVersion(`tenant:${businessId}:modules-features:version`),
      getCacheVersion(GLOBAL_MODULES_VERSION_KEY),
    ]);
    const cacheKey = tenantVersion !== null && globalVersion !== null
      ? `tenant:${businessId}:modules-features-details-v2:v${tenantVersion}:g${globalVersion}`
      : null;

    if (cacheKey) {
      const cachedModules = await getCache(cacheKey);
      if (cachedModules !== null) {
        return res.json(cachedModules);
      }
    }

    const modulesRes = await query(
      `SELECT m.code
         FROM public.business_modules bm
         JOIN public.modules m ON bm.module_id = m.id
        WHERE bm.business_id = $1 AND bm.is_active = true AND m.is_active = true
        ORDER BY m.sort_order`,
      [businessId]
    );

    const featuresRes = await query(
      `SELECT f.code, f.name, f.is_premium
         FROM public.business_features bf
         JOIN public.features f ON bf.feature_id = f.id
         JOIN public.modules m ON f.module_id = m.id
         JOIN public.business_modules bm ON bm.module_id = m.id AND bm.business_id = bf.business_id
        WHERE bf.business_id = $1
          AND bf.is_active = true
          AND bm.is_active = true
          AND m.is_active = true
          AND f.is_active = true`,
      [businessId]
    );

    const response = {
      module_codes:  modulesRes.rows.map(r => r.code),
      feature_codes: featuresRes.rows.map(r => r.code),
      feature_details: featuresRes.rows.map(r => ({
        code: r.code,
        name: r.name,
        is_premium: r.is_premium,
      })),
    };
    if (cacheKey) {
      await setCache(cacheKey, response, MODULES_CACHE_TTL_SECONDS);
    }
    res.json(response);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
