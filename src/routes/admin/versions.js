import express from 'express';
import { query } from '../../config/database.js';

const router = express.Router();
const VALID_STATUSES = new Set(['active', 'beta', 'deprecated']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validateVersion = (body) => {
  const { module_id, version, description = '', status = 'active', release_date = '' } = body || {};

  if (typeof module_id !== 'string' || !UUID_PATTERN.test(module_id)) {
    return { error: 'Selecciona un módulo válido' };
  }
  if (typeof version !== 'string' || !version.trim() || version.trim().length > 50) {
    return { error: 'La versión es obligatoria y debe tener máximo 50 caracteres' };
  }
  if (typeof description !== 'string') {
    return { error: 'La descripción no es válida' };
  }
  if (!VALID_STATUSES.has(status)) {
    return { error: 'El estado de la versión no es válido' };
  }
  if (release_date !== '' && release_date !== null && release_date !== undefined) {
    if (typeof release_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(release_date)) {
      return { error: 'La fecha de lanzamiento no es válida' };
    }
    const parsedReleaseDate = new Date(`${release_date}T00:00:00.000Z`);
    if (Number.isNaN(parsedReleaseDate.getTime()) || parsedReleaseDate.toISOString().slice(0, 10) !== release_date) {
      return { error: 'La fecha de lanzamiento no es válida' };
    }
  }

  return {
    value: {
      module_id,
      version: version.trim(),
      description: description.trim() || null,
      status,
      release_date: release_date || null,
    },
  };
};

const handleDatabaseError = (error, res, next) => {
  if (error.code === '23505') {
    return res.status(409).json({ ok: false, message: 'Ya existe esa versión para el módulo seleccionado' });
  }
  if (error.code === '23503') {
    return res.status(400).json({ ok: false, message: 'El módulo seleccionado ya no existe' });
  }
  return next(error);
};

router.get('/versions', async (req, res, next) => {
  try {
    const { rows } = await query(`
      SELECT
        mv.id,
        mv.module_id,
        m.name AS module_name,
        mv.version,
        mv.description,
        mv.status,
        mv.release_date,
        mv.created_at,
        mv.updated_at
      FROM public.module_versions mv
      JOIN public.modules m ON m.id = mv.module_id
      ORDER BY mv.release_date DESC NULLS LAST, mv.created_at DESC
    `);
    res.json({ ok: true, data: rows });
  } catch (error) {
    next(error);
  }
});

router.post('/versions', async (req, res, next) => {
  const validation = validateVersion(req.body);
  if (validation.error) {
    return res.status(400).json({ ok: false, message: validation.error });
  }

  try {
    const { module_id, version, description, status, release_date } = validation.value;
    const { rows } = await query(`
      INSERT INTO public.module_versions (module_id, version, description, status, release_date)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [module_id, version, description, status, release_date]);
    res.status(201).json({ ok: true, data: rows[0] });
  } catch (error) {
    return handleDatabaseError(error, res, next);
  }
});

router.put('/versions/:id', async (req, res, next) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ ok: false, message: 'El identificador de versión no es válido' });
  }
  const validation = validateVersion(req.body);
  if (validation.error) {
    return res.status(400).json({ ok: false, message: validation.error });
  }

  try {
    const { module_id, version, description, status, release_date } = validation.value;
    const { rows } = await query(`
      UPDATE public.module_versions
      SET module_id = $1,
          version = $2,
          description = $3,
          status = $4,
          release_date = $5,
          updated_at = NOW()
      WHERE id = $6
      RETURNING *
    `, [module_id, version, description, status, release_date, req.params.id]);
    if (!rows.length) {
      return res.status(404).json({ ok: false, message: 'Versión no encontrada' });
    }
    res.json({ ok: true, data: rows[0] });
  } catch (error) {
    return handleDatabaseError(error, res, next);
  }
});

router.delete('/versions/:id', async (req, res, next) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ ok: false, message: 'El identificador de versión no es válido' });
  }

  try {
    const result = await query('DELETE FROM public.module_versions WHERE id = $1', [req.params.id]);
    if (!result.rowCount) {
      return res.status(404).json({ ok: false, message: 'Versión no encontrada' });
    }
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

export default router;
