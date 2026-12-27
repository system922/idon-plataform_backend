import express from 'express';
import { query } from '../../config/database.js';
import { incrementCacheVersion } from '../../utils/cacheHelper.js';

const router = express.Router();
const GLOBAL_MODULES_VERSION_KEY = 'global:modules-features:version';
const GLOBAL_NAVIGATION_VERSION_KEY = 'global:navigation:version';

// GET /api/admin/features
router.get('/features', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT f.*, m.name AS module_name FROM public.features f
       LEFT JOIN public.modules m ON f.module_id = m.id ORDER BY m.sort_order, f.name`
    );
    res.json({ ok: true, data: rows });
  } catch (e) { next(e); }
});

// POST /api/admin/features
router.post('/features', async (req, res, next) => {
  try {
    const { code, name, description, icon_code, module_id, is_premium, is_active } = req.body;
    const { rows } = await query(
      `INSERT INTO public.features (code,name,description,icon_code,module_id,is_premium,is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [code, name, description||null, icon_code||null, module_id, is_premium||false, is_active!==false]
    );
    await Promise.all([
      incrementCacheVersion(GLOBAL_MODULES_VERSION_KEY),
      incrementCacheVersion(GLOBAL_NAVIGATION_VERSION_KEY),
    ]);
    res.status(201).json({ ok: true, data: rows[0] });
  } catch (e) { next(e); }
});

// PUT /api/admin/features/:id
router.put('/features/:id', async (req, res, next) => {
  try {
    const { name, description, icon_code, module_id, is_premium, is_active } = req.body;
    const hasIconCode = Object.prototype.hasOwnProperty.call(req.body, 'icon_code');
    const { rows } = await query(
      `UPDATE public.features SET name=$1,description=$2,
       icon_code=CASE WHEN $3 THEN $4 ELSE icon_code END,module_id=$5,is_premium=$6,
       is_active=$7,updated_at=NOW() WHERE id=$8 RETURNING *`,
      [
        name,
        description||null,
        hasIconCode,
        hasIconCode ? icon_code||null : null,
        module_id,
        is_premium||false,
        is_active!==false,
        req.params.id,
      ]
    );
    await Promise.all([
      incrementCacheVersion(GLOBAL_MODULES_VERSION_KEY),
      incrementCacheVersion(GLOBAL_NAVIGATION_VERSION_KEY),
    ]);
    res.json({ ok: true, data: rows[0] });
  } catch (e) { next(e); }
});

// DELETE /api/admin/features/:id
router.delete('/features/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM public.features WHERE id=$1', [req.params.id]);
    await Promise.all([
      incrementCacheVersion(GLOBAL_MODULES_VERSION_KEY),
      incrementCacheVersion(GLOBAL_NAVIGATION_VERSION_KEY),
    ]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default router;
