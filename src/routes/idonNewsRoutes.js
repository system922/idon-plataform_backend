// ========== src/routes/idonNewsRoutes.js ==========
import express from 'express';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { query } from '../config/database.js';
import { successResponse, errorResponse } from '../utils/response.js';
import { authMiddleware, adminMiddleware } from '../middleware/auth.js';

const router = express.Router();

// Configurar Cloudinary
cloudinary.config({ 
  cloudinary_url: process.env.CLOUDINARY_URL 
});

// Configurar multer para memoria
const upload = multer({ 
  storage: multer.memoryStorage(), 
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB
});

// Tipos de novedades
const NEWS_TYPES = ['new_module', 'improvement', 'announcement', 'update', 'feature'];

/**
 * GET /api/admin/IdonNews
 * Obtiene todas las novedades (solo admin)
 */
router.get('/', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const result = await query(`
      SELECT 
        n.id,
        n.title,
        n.content,
        n.type,
        n.icon,
        n.image_url,
        n.is_active,
        n.is_highlight,
        n.priority,
        n.starts_at,
        n.ends_at,
        n.created_at,
        n.updated_at,
        u.first_name || ' ' || u.last_name AS created_by_name
      FROM public.idon_news n
      LEFT JOIN public.admin_users u ON n.created_by = u.id
      ORDER BY n.priority DESC, n.starts_at DESC
    `);
    
    res.json(successResponse(result.rows, 'Novedades obtenidas'));
  } catch (error) {
    console.error('Error al obtener novedades:', error);
    next(error);
  }
});

/**
 * POST /api/admin/idon-news
 * Crea una nueva novedad
 */
router.post('/', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const {
      title,
      content,
      type = 'announcement',
      icon = 'megaphone',
      image_url = null,
      is_active = true,
      is_highlight = false,
      priority = 10,
      starts_at,
      ends_at = null,
    } = req.body || {};

    if (typeof title !== 'string' || !title.trim()) {
      return res.status(400).json(errorResponse('El título es obligatorio', 400));
    }
    if (typeof content !== 'string' || !content.trim()) {
      return res.status(400).json(errorResponse('El contenido es obligatorio', 400));
    }
    if (!NEWS_TYPES.includes(type)) {
      return res.status(400).json(errorResponse('El tipo de novedad no es válido', 400));
    }
    if (typeof is_active !== 'boolean' || typeof is_highlight !== 'boolean') {
      return res.status(400).json(errorResponse('El estado y el destacado deben ser valores booleanos', 400));
    }

    const numericPriority = Number(priority);
    if (!Number.isFinite(numericPriority)) {
      return res.status(400).json(errorResponse('La prioridad no es válida', 400));
    }

    const startsAt = starts_at ? new Date(starts_at) : new Date();
    const endsAt = ends_at ? new Date(ends_at) : null;
    if (Number.isNaN(startsAt.getTime()) || (endsAt && Number.isNaN(endsAt.getTime()))) {
      return res.status(400).json(errorResponse('Las fechas de la novedad no son válidas', 400));
    }

    const result = await query(`
      INSERT INTO public.idon_news (
        title, content, type, icon, image_url, is_active, is_highlight,
        priority, starts_at, ends_at, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [
      title.trim(),
      content.trim(),
      type,
      icon,
      image_url,
      is_active,
      is_highlight,
      numericPriority,
      startsAt,
      endsAt,
      req.user.userId,
    ]);

    res.status(201).json(successResponse(result.rows[0], 'Novedad creada exitosamente', 201));
  } catch (error) {
    console.error('Error al crear novedad:', error);
    next(error);
  }
});

/**
 * GET /api/admin/IdonNews/active
 * Obtiene novedades activas para mostrar en el home (público)
 */
router.get('/active', async (req, res, next) => {
  try {
    const result = await query(`
      SELECT 
        n.id,
        n.title,
        n.content,
        to_jsonb(n)->>'type' AS type,
        to_jsonb(n)->>'icon' AS icon,
        n.image_url,
        COALESCE((to_jsonb(n)->>'is_highlight')::boolean, false) AS is_highlight,
        n.created_at,
        COALESCE((to_jsonb(n)->>'priority')::integer, 0) AS priority
      FROM public.idon_news n
      WHERE n.is_active = true
        AND (
          NOT (to_jsonb(n) ? 'ends_at')
          OR to_jsonb(n)->>'ends_at' IS NULL
          OR (to_jsonb(n)->>'ends_at')::timestamptz > NOW()
        )
        AND (
          NOT (to_jsonb(n) ? 'starts_at')
          OR (to_jsonb(n)->>'starts_at')::timestamptz <= NOW()
        )
      ORDER BY COALESCE((to_jsonb(n)->>'priority')::integer, 0) DESC, n.created_at DESC
      LIMIT 20
    `);
    
    res.json(successResponse(result.rows, 'Novedades activas'));
  } catch (error) {
    console.error('Error al obtener novedades activas:', error);
    next(error);
  }
});

/**
 * GET /api/admin/IdonNews/:id
 * Obtiene una novedad por ID
 */
router.get('/:id', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await query(
      'SELECT * FROM public.idon_news WHERE id = $1',
      [id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }
    
    res.json(successResponse(result.rows[0], 'Novedad obtenida'));
  } catch (error) {
    console.error('Error al obtener novedad:', error);
    next(error);
  }
});

/**
 * POST /api/admin/idon-news/:id/image
 * Sube la imagen de una novedad
 */
router.post('/:id/image', authMiddleware, adminMiddleware, upload.single('image'), async (req, res, next) => {
  try {
    const { id } = req.params;
    
    console.log('📸 Recibiendo imagen para novedad:', id);
    console.log('📸 req.file:', req.file);
    console.log('📸 req.body:', req.body);
    
    if (!req.file) {
      console.log('❌ No se recibió archivo');
      return res.status(400).json(errorResponse('No se envió ninguna imagen. Asegúrate de usar el campo "image" en FormData.', 400));
    }

    // Verificar que la novedad existe
    const checkResult = await query(
      'SELECT id FROM public.idon_news WHERE id = $1',
      [id]
    );
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }

    // Subir a Cloudinary
    console.log('☁️ Subiendo a Cloudinary...');
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { 
          folder: 'idon/news',
          public_id: `news_${id}_${Date.now()}`,
          overwrite: true,
          resource_type: 'image'
        },
        (err, result) => {
          if (err) {
            console.error('❌ Error en Cloudinary:', err);
            reject(err);
          } else {
            console.log('✅ Imagen subida a Cloudinary:', result.secure_url);
            resolve(result);
          }
        }
      );
      stream.end(req.file.buffer);
    });

    // Actualizar la URL en la base de datos
    await query(
      'UPDATE public.idon_news SET image_url = $1 WHERE id = $2',
      [result.secure_url, id]
    );

    res.json(successResponse({ image_url: result.secure_url }, 'Imagen subida correctamente'));
  } catch (error) {
    console.error('❌ Error al subir imagen:', error);
    next(error);
  }
});

/**
 * PUT /api/admin/IdonNews/:id
 * Actualiza una novedad existente
 */
router.put('/:id', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      title,
      content,
      type,
      icon,
      image_url,
      is_active,
      is_highlight,
      priority,
      starts_at,
      ends_at
    } = req.body;

    const checkResult = await query(
      'SELECT id FROM public.idon_news WHERE id = $1',
      [id]
    );
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }

    if (title !== undefined && !title.trim()) {
      return res.status(400).json(errorResponse('El título no puede estar vacío', 400));
    }
    
    if (content !== undefined && !content.trim()) {
      return res.status(400).json(errorResponse('El contenido no puede estar vacío', 400));
    }

    const result = await query(`
      UPDATE public.idon_news SET
        title = COALESCE($1, title),
        content = COALESCE($2, content),
        type = COALESCE($3, type),
        icon = COALESCE($4, icon),
        image_url = COALESCE($5, image_url),
        is_active = COALESCE($6, is_active),
        is_highlight = COALESCE($7, is_highlight),
        priority = COALESCE($8, priority),
        starts_at = COALESCE($9, starts_at),
        ends_at = $10
      WHERE id = $11
      RETURNING *
    `, [
      title ? title.trim() : null, 
      content ? content.trim() : null, 
      type, 
      icon, 
      image_url,
      is_active, 
      is_highlight, 
      priority,
      starts_at, 
      ends_at, 
      id
    ]);

    res.json(successResponse(result.rows[0], 'Novedad actualizada exitosamente'));
  } catch (error) {
    console.error('Error al actualizar novedad:', error);
    next(error);
  }
});

/**
 * PATCH /api/admin/IdonNews/:id/toggle
 * Alterna el estado activo/inactivo de una novedad
 */
router.patch('/:id/toggle', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;

    const checkResult = await query(
      'SELECT is_active FROM public.idon_news WHERE id = $1',
      [id]
    );
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }

    const current = checkResult.rows[0];
    const newStatus = !current.is_active;

    const result = await query(`
      UPDATE public.idon_news
      SET is_active = $1
      WHERE id = $2
      RETURNING *
    `, [newStatus, id]);

    res.json(successResponse(
      result.rows[0], 
      newStatus ? 'Novedad activada' : 'Novedad desactivada'
    ));
  } catch (error) {
    console.error('Error al alternar estado de novedad:', error);
    next(error);
  }
});

/**
 * DELETE /api/admin/IdonNews/:id
 * Elimina una novedad
 */
router.delete('/:id', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;

    const result = await query(
      'DELETE FROM public.idon_news WHERE id = $1 RETURNING id',
      [id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }

    res.json(successResponse(null, 'Novedad eliminada exitosamente'));
  } catch (error) {
    console.error('Error al eliminar novedad:', error);
    next(error);
  }
});

/**
 * POST /api/admin/IdonNews/:id/image
 * Sube una imagen para una novedad a Cloudinary
 */
router.post('/:id/image', authMiddleware, adminMiddleware, upload.single('image'), async (req, res, next) => {
  try {
    const { id } = req.params;
    
    if (!req.file) {
      return res.status(400).json(errorResponse('No se envió ninguna imagen', 400));
    }

    // Verificar que la novedad existe
    const checkResult = await query(
      'SELECT id FROM public.idon_news WHERE id = $1',
      [id]
    );
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }

    // Subir a Cloudinary
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { 
          folder: 'idon/news',
          public_id: `news_${id}_${Date.now()}`,
          overwrite: true,
          resource_type: 'image'
        },
        (err, result) => {
          if (err) reject(err);
          else resolve(result);
        }
      );
      stream.end(req.file.buffer);
    });

    // Actualizar la URL en la base de datos
    await query(
      'UPDATE public.idon_news SET image_url = $1 WHERE id = $2',
      [result.secure_url, id]
    );

    res.json(successResponse({ image_url: result.secure_url }, 'Imagen subida correctamente'));
  } catch (error) {
    console.error('Error al subir imagen:', error);
    next(error);
  }
});

/**
 * DELETE /api/admin/IdonNews/:id/image
 * Elimina la imagen de una novedad
 */
router.delete('/:id/image', authMiddleware, adminMiddleware, async (req, res, next) => {
  try {
    const { id } = req.params;

    // Verificar que la novedad existe
    const checkResult = await query(
      'SELECT image_url FROM public.idon_news WHERE id = $1',
      [id]
    );
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json(errorResponse('Novedad no encontrada', 404));
    }

    const current = checkResult.rows[0];
    
    // Si tiene imagen en Cloudinary, eliminarla
    if (current.image_url) {
      try {
        const publicId = current.image_url.split('/').slice(-2).join('/').split('.')[0];
        await cloudinary.uploader.destroy(`idon/news/${publicId}`);
      } catch (cloudinaryError) {
        console.warn('Error al eliminar imagen de Cloudinary:', cloudinaryError);
      }
    }

    // Limpiar la URL en la base de datos
    await query(
      'UPDATE public.idon_news SET image_url = NULL WHERE id = $1',
      [id]
    );

    res.json(successResponse(null, 'Imagen eliminada correctamente'));
  } catch (error) {
    console.error('Error al eliminar imagen:', error);
    next(error);
  }
});

export default router;