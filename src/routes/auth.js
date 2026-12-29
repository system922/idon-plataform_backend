// ========== backend/routes/auth.routes.js ==========
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import * as authService from '../services/authService.js';
import bcrypt from 'bcrypt';
import { query } from '../config/database.js';
import env from '../config/env.js';
import { successResponse, errorResponse } from '../utils/response.js';
import logger from '../utils/logger.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware, businessContextMiddleware } from '../middleware/auth.js';
import { listBusinessBranches } from '../utils/businessBranches.js';
import { validateBranchContext } from '../utils/branchContext.js';
import {
  consumeToken,
  getRequestIp,
  hashIdentifier,
} from '../utils/rateLimit.js';
import {
  createInactiveUserError,
  INACTIVE_USER_MESSAGE,
  INACTIVE_USER_CODE,
} from '../utils/authState.js';
import { hashSecurityValue, recordLoginFailure } from '../services/securityEventService.js';
import {
  clearAuthCookies,
  getRefreshToken,
  setAuthCookies,
} from '../utils/authCookies.js';

const router = express.Router();
const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const PASSWORD_RESET_LIMIT = 5;
const PASSWORD_RESET_WINDOW_SECONDS = 60 * 60;

function authErrorResponse(error, statusCode = error.statusCode || 400) {
  const response = errorResponse(error.message, statusCode);
  if (error.code) response.code = error.code;
  return response;
}

function authRateLimitKey(scope, req, email) {
  const ip = getRequestIp(req);
  const identity = email ? hashIdentifier(email) : 'no-email';
  return `ratelimit:auth:${scope}:${ip}:${identity}`;
}

async function enforceAuthRateLimit(req, res, scope, email, limit, windowSeconds) {
  const result = await consumeToken(
    authRateLimitKey(scope, req, email),
    limit,
    windowSeconds
  );

  if (result.allowed) return true;

  res.set('Retry-After', String(result.retryAfterSeconds));
  res.status(429).json(errorResponse(
    'Demasiados intentos. Intenta nuevamente más tarde.',
    429
  ));
  return false;
}

// ── POST /api/auth/refresh ────────────────────────────────────
router.post('/refresh', async (req, res, next) => {
  try {
    const refreshToken = getRefreshToken(req);
    if (!refreshToken) {
      clearAuthCookies(res);
      return res.status(401).json(errorResponse('Refresh token no encontrado', 401));
    }

    const result = await authService.refreshAccessToken(refreshToken, req);
    setAuthCookies(res, result);
    res.json(successResponse({
      refreshed: true,
      accessToken: result.token,
      refreshToken: result.refreshToken,
    }, 'Token renovado'));

  } catch (error) {
    console.error('❌ Error en refresh:', error.message);
    if (error.code === INACTIVE_USER_CODE) {
      clearAuthCookies(res);
      return res.status(403).json(authErrorResponse(error, 403));
    }
    if (error.code === authService.NO_BRANCH_ASSIGNED_CODE) {
      clearAuthCookies(res);
      return res.status(403).json(authErrorResponse(error, 403));
    }
    if (error.code === 'STALE_REFRESH_CONTEXT') {
      clearAuthCookies(res);
      return res.status(401).json(errorResponse('Refresh token inválido', 401));
    }
    if (
        error.code === authService.INVALID_REFRESH_TOKEN_CODE ||
        error.code === authService.REVOKED_REFRESH_TOKEN_CODE ||
        error.message === 'Invalid refresh token' ||
        error.message === 'Refresh token no encontrado' ||
        error.message === 'Refresh token revocado' ||
        error.message === 'Refresh token expirado') {
      clearAuthCookies(res);
      return res.status(401).json(errorResponse('Refresh token inválido', 401));
    }
    next(error);
  }
});

// ── POST /api/auth/logout ────────────────────────────────────
router.post('/logout', async (req, res, next) => {
  try {
    const refreshToken = getRefreshToken(req);
    
    if (refreshToken) {
      await authService.invalidateRefreshToken(refreshToken);
    }
    
    clearAuthCookies(res);

    res.json(successResponse(null, 'Logout exitoso'));

  } catch (error) {
    next(error);
  }
});

// ── POST /api/auth/login ──────────────────────────────────────
router.post('/login', async (req, res, next) => {
  const { email, password } = req.body;

  try {
    if (!email || !password) {
      return res.status(400).json(errorResponse('Email and password are required', 400));
    }
    if (!await enforceAuthRateLimit(
      req,
      res,
      'login',
      email,
      LOGIN_LIMIT,
      LOGIN_WINDOW_SECONDS
    )) {
      return;
    }

    logger.info(`[LOGIN] Recibida petición para identidad ${hashSecurityValue(email)}`);

    const result = await authService.login(email, password);
    
    setAuthCookies(res, result);

    logger.info(`[LOGIN] Login exitoso para identidad ${hashSecurityValue(email)}`);
    logger.info(`[LOGIN] requiresBusinessSelection: ${result.requiresBusinessSelection}`);
    logger.info(`[LOGIN] Negocios: ${result.businesses?.length || 0}`);

    const branches = result.user?.userType === 'schema_employee'
      ? await listBusinessBranches({
        schemaName: result.user.schemaName,
        userId: result.user.id,
        isOwner: false,
      })
      : [];
    
    const responseData = {
      user: result.user,
      accessToken: result.token,
      refreshToken: result.refreshToken,
      branches,
      businesses: result.businesses || [],
      requiresBusinessSelection: result.requiresBusinessSelection || false,
      hasSuspendedBusinesses: result.hasSuspendedBusinesses || false,
      warnings: result.warnings || null,
      type: result.type || null,
    };

    res.json(successResponse(responseData, 'Login successful'));

  } catch (error) {
    logger.error(`[LOGIN] Error para identidad ${hashSecurityValue(email)}:`, error.message);

    if (error.code === '23505') {
      return res.status(500).json(errorResponse(
        'No se pudo iniciar sesión. Intenta nuevamente.',
        500
      ));
    }
    
    if (
      error.code === INACTIVE_USER_CODE ||
      error.message === 'User is inactive'
    ) {
      return res.status(403).json({
        ...errorResponse(INACTIVE_USER_MESSAGE, 403),
        code: INACTIVE_USER_CODE,
      });
    }

    if (
      error.message === 'Invalid credentials' ||
      error.message === 'User is inactive' ||
      error.message === 'Usuario no registrado' ||
      error.message === 'User not registered'
    ) {
      if (
        error.message === 'Invalid credentials' ||
        error.message === 'Usuario no registrado' ||
        error.message === 'User not registered'
      ) {
        try {
          await recordLoginFailure({ email, req });
        } catch (auditError) {
          logger.error(
            { err: auditError, identifierHash: hashSecurityValue(email) },
            'No se pudo registrar el intento de login fallido'
          );
        }
      }
      if (
        error.message === 'Usuario no registrado' ||
        error.message === 'User not registered'
      ) {
        return res.status(401).json({
          ...errorResponse(error.message, 401),
          code: 'USER_NOT_REGISTERED',
        });
      }
      return res.status(401).json(errorResponse(error.message, 401));
    }
    if (error.statusCode === 403 || 
        error.message.includes('suspendido') || 
        error.message.includes('pagos pendientes')) {
      return res.status(403).json(authErrorResponse(error, 403));
    }
    next(error);
  }
});

// ── POST /api/auth/select-business ────────────────────────────
router.post('/select-business', authMiddleware, async (req, res, next) => {
  try {
    const decoded = req.auth;

    const { businessId } = req.body;
    if (!businessId) return res.status(400).json(errorResponse('businessId is required', 400));

    const userId = decoded.userId || decoded.id;
    if (!userId) return res.status(401).json(errorResponse('Invalid token user', 401));
    if (
      decoded.userType === 'schema_employee' &&
      String(decoded.businessId) === String(businessId)
    ) {
      await authService.assertActiveBranchAssignment(decoded.schemaName, userId);
    }

    logger.info(`[SELECT-BUSINESS] Usuario ${userId} seleccionando negocio ${businessId}`);

    const result = await authService.selectBusiness(userId, businessId);

    const schemaName = result.user.schemaName;
    if (typeof schemaName !== 'string' || !schemaName) {
      throw new Error('Tenant schema not found');
    }

    const branches = await listBusinessBranches({
      schemaName,
      userId,
      isOwner: result.user.isOwner === true,
    });

    setAuthCookies(res, result);

    const responseData = {
      user: result.user,
      branches,
      accessToken: result.token,
      refreshToken: result.refreshToken,
    };

    res.json(successResponse(responseData, 'Business selected'));

  } catch (error) {
    logger.error(`[SELECT-BUSINESS] Error:`, error.message);
    
    if (error.message.includes('not found') || error.message.includes('denied')) {
      return res.status(403).json(authErrorResponse(error, 403));
    }
    if (error.statusCode === 403 || error.message.includes('suspendido')) {
      return res.status(403).json(authErrorResponse(error, 403));
    }
    next(error);
  }
});

// ── POST /api/auth/select-branch ──────────────────────────────
router.post('/select-branch', authMiddleware, async (req, res, next) => {
  try {
    const decoded = req.auth;

    const userId = decoded.userId || decoded.id;
    const { businessId, schemaName } = decoded;
    const branchId = Number(req.body?.branchId);

    if (!userId || !businessId || typeof schemaName !== 'string' || !schemaName) {
      return res.status(400).json(errorResponse('Business context required', 400));
    }

    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return res.status(400).json(errorResponse('Valid branchId is required', 400));
    }

    const tenantSchema = quoteTenantSchema(schemaName);
    if (!tenantSchema) {
      return res.status(400).json(errorResponse('Invalid tenant schema', 400));
    }
    if (decoded.isOwner !== true && decoded.userType !== 'owner') {
      await authService.assertActiveBranchAssignment(schemaName, userId);
    }
    const { rows } = await query(
      `SELECT b.id, b.code, b.name, b.active, b.sri_establishment_code
       FROM ${tenantSchema}.branches b
       WHERE b.id = $1
         AND b.active = TRUE
         AND EXISTS (
           SELECT 1
           FROM public.businesses business
           WHERE business.id = $3
             AND business.is_active = TRUE
             AND business.is_verified = TRUE
             AND business.schema_name = $4
         )
         AND (
           EXISTS (
             SELECT 1
             FROM public.business_users membership
             WHERE membership.user_id = $2
               AND membership.business_id = $3
               AND membership.is_active = TRUE
           )
           OR (
             $5::boolean = TRUE
             AND EXISTS (
               SELECT 1
               FROM ${tenantSchema}.users tenant_user
               WHERE tenant_user.id = $2
                 AND tenant_user.is_active = TRUE
             )
           )
         )
         AND (
           EXISTS (
             SELECT 1
             FROM ${tenantSchema}.user_branch_assignments uba
             WHERE uba.user_id = $2
               AND uba.branch_id = b.id
           )
           OR EXISTS (
             SELECT 1
             FROM public.business_users bu
             WHERE bu.user_id = $2
               AND bu.business_id = $3
               AND bu.is_owner = TRUE
               AND bu.is_active = TRUE
           )
         )
       LIMIT 1`,
      [branchId, userId, businessId, schemaName, decoded.userType === 'schema_employee']
    );

    if (rows.length === 0) {
      return res.status(403).json(errorResponse('Branch access denied', 403));
    }

    const { rows: emissionPoints } = await query(
      `SELECT ep.id, ep.code, ep.description, ep.is_default, ep.active,
              NOT EXISTS (
                SELECT 1
                FROM ${tenantSchema}.cash_register_sessions crs
                WHERE crs.emission_point_id = ep.id
                  AND crs.status = 'open'
                  AND crs.opened_by <> $2
              ) AS available
       FROM ${tenantSchema}.emission_points ep
       WHERE ep.branch_id = $1
         AND ep.active = TRUE
       ORDER BY ep.is_default DESC, ep.id ASC`,
      [branchId, userId]
    );

    const tokenPayload = { ...decoded };
    delete tokenPayload.iat;
    delete tokenPayload.exp;
    delete tokenPayload.nbf;
    delete tokenPayload.emissionPointId;

    const branchToken = jwt.sign(
      {
        ...tokenPayload,
        branchId: rows[0].id
      },
      env.jwt.secret,
      { expiresIn: env.jwt.expiresIn }
    );

    const userSource = decoded.userSource || (
      decoded.userType === 'schema_employee' ? 'schema' : 'public'
    );
    const refreshToken = await authService.generateRefreshToken(
      userId,
      userSource,
      userSource === 'schema' ? schemaName : null,
      rows[0].id,
      null,
      businessId
    );

    setAuthCookies(res, { token: branchToken, refreshToken });

    res.json(successResponse({
      accessToken: branchToken,
      refreshToken,
      branch: {
        ...rows[0],
        emissionPoints
      }
    }, 'Branch selected'));
  } catch (error) {
    logger.error('[SELECT-BRANCH] Error:', error.message);
    if (error.code === authService.NO_BRANCH_ASSIGNED_CODE) {
      return res.status(403).json(authErrorResponse(error, 403));
    }
    next(error);
  }
});

// ── POST /api/auth/select-emission-point ──────────────────────────────
router.post('/select-emission-point', authMiddleware, async (req, res, next) => {
  try {
    const decoded = req.auth;

    const userId = decoded.userId || decoded.id;
    const branchId = Number(decoded.branchId);
    const emissionPointId = Number(req.body?.emissionPointId);
    const { businessId, schemaName } = decoded;

    if (!userId || !businessId || typeof schemaName !== 'string' || !schemaName) {
      return res.status(400).json(errorResponse('Business context required', 400));
    }
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return res.status(400).json(errorResponse('Branch context required', 400));
    }
    if (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0) {
      return res.status(400).json(errorResponse('Valid emissionPointId is required', 400));
    }

    const tenantSchema = quoteTenantSchema(schemaName);
    if (!tenantSchema) {
      return res.status(400).json(errorResponse('Invalid tenant schema', 400));
    }
    if (decoded.isOwner !== true && decoded.userType !== 'owner') {
      await authService.assertActiveBranchAssignment(schemaName, userId);
    }

    const branchValidation = await validateBranchContext({
      userId,
      businessId,
      schemaName,
      branchId,
      userType: decoded.userType,
    });
    if (!branchValidation.valid) {
      return res.status(403).json(errorResponse('Branch access denied', 403));
    }

    const { rows } = await query(
      `SELECT ep.id, ep.code, ep.description, ep.is_default, ep.active,
              NOT EXISTS (
                SELECT 1
                FROM ${tenantSchema}.cash_register_sessions crs
                WHERE crs.emission_point_id = ep.id
                  AND crs.status = 'open'
                  AND crs.opened_by <> $3
              ) AS available
       FROM ${tenantSchema}.emission_points ep
       JOIN ${tenantSchema}.branches b ON b.id = ep.branch_id
       WHERE ep.id = $1
         AND ep.branch_id = $2
         AND ep.active = TRUE
         AND b.active = TRUE
       LIMIT 1`,
      [emissionPointId, branchId, userId]
    );

    if (rows.length === 0) {
      return res.status(403).json(errorResponse('Emission point access denied', 403));
    }
    if (rows[0].available !== true) {
      return res.status(409).json(errorResponse('La caja seleccionada está ocupada', 409));
    }

    const tokenPayload = { ...decoded };
    delete tokenPayload.iat;
    delete tokenPayload.exp;
    delete tokenPayload.nbf;

    const emissionPointToken = jwt.sign(
      {
        ...tokenPayload,
        emissionPointId: rows[0].id
      },
      env.jwt.secret,
      { expiresIn: env.jwt.expiresIn }
    );

    const userSource = decoded.userSource || (
      decoded.userType === 'schema_employee' ? 'schema' : 'public'
    );
    const refreshToken = await authService.generateRefreshToken(
      userId,
      userSource,
      userSource === 'schema' ? schemaName : null,
      branchId,
      rows[0].id,
      businessId
    );

    setAuthCookies(res, { token: emissionPointToken, refreshToken });

    res.json(successResponse({
      accessToken: emissionPointToken,
      refreshToken,
      emissionPoint: rows[0]
    }, 'Emission point selected'));
  } catch (error) {
    logger.error('[SELECT-EMISSION-POINT] Error:', error.message);
    if (error.code === authService.NO_BRANCH_ASSIGNED_CODE) {
      return res.status(403).json(authErrorResponse(error, 403));
    }
    next(error);
  }
});

// ── GET /api/auth/me ──────────────────────────────────────────
router.get('/me', authMiddleware, async (req, res, next) => {
  const decoded = req.auth;
  const userId    = decoded.userId || decoded.id;
  const userType  = decoded.userType;
  const schema    = decoded.schemaName;

  try {
    let profile = null;
    if (userType === 'admin_idon') {
      const { rows } = await query(
        `SELECT id, email, first_name, last_name, role, is_active
         FROM public.admin_users
         WHERE id = $1`,
        [userId]
      );
      profile = rows[0];
    } else if (userType === 'schema_employee' && schema) {
      const tenantSchema = quoteTenantSchema(schema);
      if (!tenantSchema) {
        return res.status(403).json(errorResponse('Invalid tenant schema', 403));
      }
      const { rows } = await query(
        `SELECT u.id, u.email, u.first_name, u.last_name,
               r.name AS role_name, u.is_active
         FROM ${tenantSchema}.users u
         LEFT JOIN ${tenantSchema}.roles r ON u.role_id = r.id
         WHERE u.id=$1`, [userId]
      );
      profile = rows[0];
    } else {
      const { rows } = await query(
        `SELECT u.id, u.email, u.first_name, u.last_name, u.phone, u.is_active
         FROM public.users u WHERE u.id=$1`, [userId]
      );
      profile = rows[0];
    }
    if (!profile) return res.status(404).json({ ok: false, message: 'Usuario no encontrado' });
    if (profile.is_active !== true) {
      clearAuthCookies(res);
      const error = createInactiveUserError();
      return res.status(error.status).json({
        ...errorResponse(error.message, error.status),
        code: error.code,
      });
    }

    let business = null;
    let branches = [];
    const selectedBusinessId = decoded.businessId || null;

    if (selectedBusinessId) {
      let businessResult;

      if (userType === 'schema_employee') {
        businessResult = await query(
          `SELECT b.id, b.name, b.slug, b.schema_name
           FROM public.businesses b
           WHERE b.id = $1
             AND b.schema_name = $2
             AND b.is_active = TRUE
           LIMIT 1`,
          [selectedBusinessId, schema]
        );
      } else {
        businessResult = await query(
          `SELECT b.id, b.name, b.slug, b.schema_name,
                  bu.is_owner, r.code AS role_code, r.name AS role_name
           FROM public.business_users bu
           JOIN public.businesses b ON b.id = bu.business_id
           LEFT JOIN public.roles r ON r.id = bu.role_id
           WHERE bu.user_id = $1
             AND bu.business_id = $2
             AND bu.is_active = TRUE
             AND b.is_active = TRUE
           LIMIT 1`,
          [userId, selectedBusinessId]
        );
      }

      const businessRow = businessResult.rows[0];
      if (!businessRow) {
        const { rows: inactiveMemberships } = await query(
          `SELECT 1
           FROM public.business_users
           WHERE user_id = $1
             AND business_id = $2
             AND is_active = FALSE
           LIMIT 1`,
          [userId, selectedBusinessId]
        );
        if (inactiveMemberships.length > 0) {
          const error = createInactiveUserError();
          return res.status(error.status).json({
            ...errorResponse(error.message, error.status),
            code: error.code,
          });
        }
        return res.status(403).json({ ok: false, message: 'Business access denied' });
      }

      business = {
        id: businessRow.id,
        name: businessRow.name,
        slug: businessRow.slug,
        schemaName: businessRow.schema_name,
        schema_name: businessRow.schema_name,
        isOwner: businessRow.is_owner ?? false,
        roleCode: businessRow.role_code || null,
        roleName: businessRow.role_name || null
      };

      if (typeof businessRow.schema_name === 'string' && businessRow.schema_name) {
        branches = await listBusinessBranches({
          schemaName: business.schemaName,
          userId,
          isOwner: business.isOwner === true,
        });
      }
    }

    const tokenBranchId = decoded.branchId ?? null;
    const branchId = branches.some(branch => String(branch.id) === String(tokenBranchId))
      ? tokenBranchId
      : null;
    const emissionPointId = decoded.emissionPointId ?? null;
    let emissionPoints = [];
    let emissionPoint = null;

    if (branchId && business?.schemaName) {
      const tenantSchema = `"${business.schemaName.replace(/"/g, '""')}"`;
      const pointsResult = await query(
        `SELECT ep.id, ep.code, ep.description, ep.is_default, ep.active,
                NOT EXISTS (
                  SELECT 1
                  FROM ${tenantSchema}.cash_register_sessions crs
                  WHERE crs.emission_point_id = ep.id
                    AND crs.status = 'open'
                    AND crs.opened_by <> $2
                ) AS available
         FROM ${tenantSchema}.emission_points ep
         WHERE ep.branch_id = $1 AND ep.active = TRUE
         ORDER BY ep.is_default DESC, ep.id ASC`,
        [branchId, userId]
      );
      emissionPoints = pointsResult.rows;
      emissionPoint = emissionPoints.find(point =>
        String(point.id) === String(emissionPointId)
      ) || null;
    }

    res.json({
      ok: true,
      data: {
        ...profile,
        businessId: business?.id || null,
        schemaName: business?.schemaName || schema || null,
        business,
        branches,
        branchId,
        emissionPointId,
        emissionPoints,
        emissionPoint,
        roleName: profile.role_name || business?.roleName || null,
        roleCode: decoded.roleCode || decoded.role || business?.roleCode || null,
        userType,
        isOwner: decoded.isOwner === true || business?.isOwner === true,
      }
    });
  } catch (e) { 
    next(e); 
  }
});

// ── GET /api/auth/businesses ──────────────────────────────────────────
router.get('/businesses', authMiddleware, async (req, res, next) => {
  const decoded = req.auth;
  const userId = decoded.userId || decoded.id;

  try {
    const { rows } = await query(
      `SELECT 
        b.id, 
        b.name, 
        b.slug, 
        b.schema_name,
        COALESCE((
          SELECT ARRAY_AGG(DISTINCT m.code ORDER BY m.code)
          FROM public.business_modules bm
          JOIN public.modules m ON m.id = bm.module_id
          WHERE bm.business_id = b.id
            AND bm.is_active = TRUE
            AND m.is_active = TRUE
        ), ARRAY[]::TEXT[]) AS module_codes,
        COALESCE((
          SELECT JSONB_AGG(DISTINCT JSONB_BUILD_OBJECT(
            'code', f.code,
            'name', f.name,
            'is_premium', f.is_premium
          ))
          FROM public.business_features bf
          JOIN public.features f ON f.id = bf.feature_id
          JOIN public.business_modules bm
            ON bm.business_id = bf.business_id
           AND bm.module_id = f.module_id
           AND bm.is_active = TRUE
          JOIN public.modules m ON m.id = bm.module_id AND m.is_active = TRUE
          WHERE bf.business_id = b.id
            AND bf.is_active = TRUE
            AND f.is_active = TRUE
        ), '[]'::JSONB) AS feature_details
       FROM public.businesses b
       JOIN public.business_users bu ON bu.business_id = b.id
       WHERE bu.user_id = $1
       ORDER BY b.name`,
      [userId]
    );
    
    res.json({ ok: true, data: rows });
  } catch (e) {
    next(e);
  }
});

// ── PUT /api/auth/me ──────────────────────────────────────────
router.put('/me', authMiddleware, async (req, res, next) => {
  const decoded = req.auth;
  const userId   = decoded.userId || decoded.id;
  const userType = decoded.userType;
  const schema   = decoded.schemaName;
  const { firstName, lastName, phone } = req.body;
  if (!firstName || !lastName) return res.status(400).json({ ok: false, message: 'Nombre y apellido requeridos' });

  try {
    let updated = null;
    if (userType === 'admin_idon') {
      const { rows } = await query(
        `UPDATE public.admin_users SET first_name=$1, last_name=$2, updated_at=NOW() WHERE id=$3
         RETURNING id, email, first_name, last_name`,
        [firstName, lastName, userId]
      );
      updated = rows[0];
    } else if (userType === 'schema_employee' && schema) {
      const { rows } = await query(
        `UPDATE "${schema}".users SET first_name=$1, last_name=$2, updated_at=NOW() WHERE id=$3
         RETURNING id, email, first_name, last_name`,
        [firstName, lastName, userId]
      );
      updated = rows[0];
    } else {
      const { rows } = await query(
        `UPDATE public.users SET first_name=$1, last_name=$2, phone=$3 WHERE id=$4
         RETURNING id, email, first_name, last_name, phone`,
        [firstName, lastName, phone || null, userId]
      );
      updated = rows[0];
    }
    if (!updated) return res.status(404).json({ ok: false, message: 'Usuario no encontrado' });
    res.json({ ok: true, data: updated });
  } catch (e) { 
    next(e); 
  }
});

// ── PUT /api/auth/change-password ─────────────────────────────
router.put('/change-password', authMiddleware, async (req, res, next) => {
  const decoded = req.auth;
  const userId   = decoded.userId || decoded.id;
  const userType = decoded.userType;
  const schema   = decoded.schemaName;
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword)
    return res.status(400).json({ ok: false, message: 'Contraseña actual y nueva requeridas' });
  if (newPassword.length < 6)
    return res.status(400).json({ ok: false, message: 'La nueva contraseña debe tener al menos 6 caracteres' });

  try {
    let hashRow = null;
    if (userType === 'admin_idon') {
      const { rows } = await query(`SELECT password_hash FROM public.admin_users WHERE id=$1`, [userId]);
      hashRow = rows[0];
    } else if (userType === 'schema_employee' && schema) {
      const { rows } = await query(`SELECT password_hash FROM "${schema}".users WHERE id=$1`, [userId]);
      hashRow = rows[0];
    } else {
      const { rows } = await query(`SELECT password_hash FROM public.users WHERE id=$1`, [userId]);
      hashRow = rows[0];
    }
    if (!hashRow) return res.status(404).json({ ok: false, message: 'Usuario no encontrado' });

    const match = await bcrypt.compare(currentPassword, hashRow.password_hash);
    if (!match) return res.status(401).json({ ok: false, message: 'Contraseña actual incorrecta' });

    const newHash = await bcrypt.hash(newPassword, 10);
    if (userType === 'admin_idon') {
      await query(`UPDATE public.admin_users SET password_hash=$1, updated_at=NOW() WHERE id=$2`, [newHash, userId]);
    } else if (userType === 'schema_employee' && schema) {
      await query(`UPDATE "${schema}".users SET password_hash=$1, updated_at=NOW() WHERE id=$2`, [newHash, userId]);
    } else {
      await query(`UPDATE public.users SET password_hash=$1 WHERE id=$2`, [newHash, userId]);
    }
    res.json({ ok: true, message: 'Contraseña actualizada correctamente' });
  } catch (e) { 
    next(e); 
  }
});

// ── POST /api/auth/validate-jefe-caja ────────────────────────
router.post('/validate-jefe-caja', authMiddleware, businessContextMiddleware, async (req, res) => {
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: 'Faltan datos' });
  }

  try {
    if (!await enforceAuthRateLimit(
      req,
      res,
      'cash-drawer',
      req.user?.email || req.user?.userId,
      5,
      15 * 60
    )) {
      return;
    }
    const schemaName = await getSchemaName(req);
    const schema = quoteTenantSchema(schemaName);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    const sql = `
      SELECT u.first_name, u.last_name, u.password_hash
      FROM ${schema}.users u
      JOIN ${schema}.roles r ON u.role_id = r.id
      WHERE r.name = $1 AND u.is_active = true
      LIMIT 1
    `;
    const result = await query(sql, ['Jefe/a de Caja']);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No existe Jefe/a de Caja activo' });
    }

    const user = result.rows[0];
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Clave incorrecta' });

    const nombre = `${user.first_name} ${user.last_name}`.trim();
    const authorizationToken = jwt.sign({
      purpose: 'cash_drawer_action',
      jti: randomUUID(),
      userId: req.user?.userId,
      businessId: req.businessId || req.user?.businessId,
      managerName: nombre,
    }, env.jwt.secret, { expiresIn: '3m' });

    return res.json({
      ok: true,
      jefe: {
        nombre
      },
      authorizationToken,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error interno' });
  }
});

const handleForgotPassword = async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json(errorResponse('Email es requerido', 400));
    }
    if (!await enforceAuthRateLimit(
      req,
      res,
      'password-reset',
      email,
      PASSWORD_RESET_LIMIT,
      PASSWORD_RESET_WINDOW_SECONDS
    )) {
      return;
    }

    const result = await authService.requestPasswordReset(email);
    res.json(successResponse(result, 'Se ha enviado un enlace de recuperación a tu correo'));
  } catch (error) {
    logger.error(`[FORGOT-PASSWORD] Error:`, error.message);
    if (error.message === 'Usuario no encontrado') {
      // Por seguridad, siempre respondemos igual aunque no exista el usuario
      return res.json(successResponse(
        { message: 'Se ha enviado un enlace de recuperación a tu correo' },
        'Se ha enviado un enlace de recuperación a tu correo'
      ));
    }
    next(error);
  }
};

// ── POST /api/auth/forgot-password ────────────────────────────
router.post('/forgot-password', handleForgotPassword);
router.post('/request-password-reset', handleForgotPassword);

// ── POST /api/auth/validate-reset-token ───────────────────────
router.post('/validate-reset-token', async (req, res, next) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json(errorResponse('Token es requerido', 400));
    }

    const result = await authService.validateResetToken(token);
    res.json(successResponse(result, 'Token válido'));
  } catch (error) {
    logger.error(`[VALIDATE-RESET-TOKEN] Error:`, error.message);
    
    // ✅ Manejar errores específicos
    if (error.message === 'Token ya utilizado') {
      return res.status(400).json(errorResponse('El enlace de recuperación ya ha sido utilizado', 400));
    }
    if (error.message === 'Token expirado') {
      return res.status(400).json(errorResponse('El enlace de recuperación ha expirado', 400));
    }
    if (error.message === 'Token inválido o expirado') {
      return res.status(400).json(errorResponse('El enlace de recuperación ha expirado o es inválido', 400));
    }
    next(error);
  }
});

// ── POST /api/auth/reset-password ─────────────────────────────
router.post('/reset-password', async (req, res, next) => {
  try {
    const { token, password, confirmPassword } = req.body;
    
    if (!token || !password || !confirmPassword) {
      return res.status(400).json(errorResponse('Todos los campos son requeridos', 400));
    }
    
    if (password !== confirmPassword) {
      return res.status(400).json(errorResponse('Las contraseñas no coinciden', 400));
    }
    
    if (password.length < 6) {
      return res.status(400).json(errorResponse('La contraseña debe tener al menos 6 caracteres', 400));
    }

    const result = await authService.resetPassword(token, password);
    res.json(successResponse(result, 'Contraseña actualizada exitosamente'));
  } catch (error) {
    logger.error(`[RESET-PASSWORD] Error:`, error.message);
    
    // ✅ Manejar errores específicos
    if (error.message === 'Token ya utilizado') {
      return res.status(400).json(errorResponse('El enlace de recuperación ya ha sido utilizado', 400));
    }
    if (error.message === 'Token expirado') {
      return res.status(400).json(errorResponse('El enlace de recuperación ha expirado', 400));
    }
    if (error.message === 'Token inválido o expirado') {
      return res.status(400).json(errorResponse('El enlace de recuperación ha expirado o es inválido', 400));
    }
    next(error);
  }
});

export default router;