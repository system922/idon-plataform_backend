// ========== backend/services/authService.js ==========
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { sendPasswordResetEmail, sendPasswordResetConfirmationEmail } from '../services/crmEmailService.js';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../config/database.js';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import { hashSecurityValue } from './securityEventService.js';
import { ensureRefreshBranchContext } from '../utils/branchContext.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { runInTransaction } from '../utils/transaction.js';
import {
  createInactiveUserError,
  INACTIVE_USER_CODE,
} from '../utils/authState.js';

const SALT_ROUNDS = 10;
export const NO_BRANCH_ASSIGNED_CODE = 'NO_BRANCH_ASSIGNED';
export const NO_BRANCH_ASSIGNED_MESSAGE =
  'Sin sucursal asignada. Contacta con el administrador.';
export const INVALID_REFRESH_TOKEN_CODE = 'INVALID_REFRESH_TOKEN';
export const REVOKED_REFRESH_TOKEN_CODE = 'REFRESH_TOKEN_REVOKED';

const createNoBranchAssignedError = () => {
  const error = new Error(NO_BRANCH_ASSIGNED_MESSAGE);
  error.statusCode = 403;
  error.code = NO_BRANCH_ASSIGNED_CODE;
  return error;
};

const findActiveAssignedBranch = async (schemaName, userId) => {
  const tenantSchema = quoteTenantSchema(schemaName);
  if (!tenantSchema) {
    throw new Error('Invalid tenant schema');
  }

  const { rows } = await query(
    `SELECT b.id
     FROM ${tenantSchema}.user_branch_assignments uba
     JOIN ${tenantSchema}.branches b ON b.id = uba.branch_id
     WHERE uba.user_id = $1
       AND b.active = TRUE
     ORDER BY b.id
     LIMIT 1`,
    [userId]
  );
  return rows[0]?.id ?? null;
};

const findActiveAssignedBranches = async (schemaName, userId) => {
  const tenantSchema = quoteTenantSchema(schemaName);
  if (!tenantSchema) {
    throw new Error('Invalid tenant schema');
  }

  const { rows } = await query(
    `SELECT b.id
     FROM ${tenantSchema}.user_branch_assignments uba
     JOIN ${tenantSchema}.branches b ON b.id = uba.branch_id
     WHERE uba.user_id = $1
       AND b.active = TRUE
     ORDER BY b.id`,
    [userId]
  );
  return rows;
};

export const assertActiveBranchAssignment = async (schemaName, userId) => {
  const branchId = await findActiveAssignedBranch(schemaName, userId);
  if (branchId === null) throw createNoBranchAssignedError();
  return branchId;
};

// ════════════════════════════════════════════════════════════════
// RECUPERACIÓN DE CONTRASEÑA
// ════════════════════════════════════════════════════════════════

// ─── Solicitar recuperación de contraseña ─────────────────────
export const requestPasswordReset = async (email) => {
  logger.info(`[PASSWORD-RESET] Solicitando recuperación para: ${email}`);

  // 1. Buscar usuario en todas las fuentes
  let user = null;
  let userSource = null;
  let schemaName = null;
  let businessName = null;

  // ─── Buscar en admin_users ──────────────────────────────────────
  const adminResult = await query(
    `SELECT id, email, first_name, last_name, 'admin' as user_type 
     FROM public.admin_users 
     WHERE email = $1 AND is_active = true`,
    [email]
  );
  if (adminResult.rows.length > 0) {
    user = adminResult.rows[0];
    userSource = 'admin_idon';
    businessName = 'IDON Admin';
    logger.info(`[PASSWORD-RESET] Usuario encontrado en admin_users: ${email}`);
  }

  // ─── Buscar en public.users (dueños de negocio) ────────────────
  if (!user) {
    // Primero obtenemos el usuario
    const userResult = await query(
      `SELECT u.id, u.email, u.first_name, u.last_name, 'user' as user_type,
              bo.id as owner_id
       FROM public.users u
       LEFT JOIN public.business_owners bo ON u.id = bo.user_id
       WHERE u.email = $1 AND u.is_active = true
       LIMIT 1`,
      [email]
    );
    
    if (userResult.rows.length > 0) {
      user = userResult.rows[0];
      userSource = 'public';
      
      // Buscar el nombre del negocio desde business_registration_requests
      // (la tabla tiene business_name directamente, no business_id)
      if (user.owner_id) {
        const bizReqResult = await query(
          `SELECT business_name 
           FROM public.business_registration_requests 
           WHERE business_owner_id = $1 
             AND status IN ('pending', 'approved')
           ORDER BY created_at DESC 
           LIMIT 1`,
          [user.owner_id]
        );
        if (bizReqResult.rows.length > 0) {
          businessName = bizReqResult.rows[0].business_name;
        }
      }
      
      // Si no tiene negocio, usar nombre genérico
      if (!businessName) {
        businessName = 'IDON';
      }
      
      logger.info(`[PASSWORD-RESET] Usuario encontrado en public.users: ${email}, negocio: ${businessName}`);
    }
  }

  // ─── Buscar en schemas de negocios (empleados) ────────────────
  if (!user) {
    const businesses = await query(
      `SELECT b.id, b.schema_name, b.name 
       FROM public.businesses b 
       WHERE b.is_active = true`
    );

    for (const biz of businesses.rows) {
      try {
        const schemaUser = await query(
          `SELECT id, email, first_name, last_name 
           FROM "${biz.schema_name}".users 
           WHERE email = $1 AND is_active = true`,
          [email]
        );
        if (schemaUser.rows.length > 0) {
          user = schemaUser.rows[0];
          userSource = 'schema';
          schemaName = biz.schema_name;
          businessName = biz.name;
          logger.info(`[PASSWORD-RESET] Usuario encontrado en schema: ${biz.schema_name}, email: ${email}`);
          break;
        }
      } catch (e) {
        // Schema no existe o error, continuar
        continue;
      }
    }
  }

  // ─── Si no se encontró en ninguna fuente ──────────────────────
  if (!user) {
    logger.warn(`[PASSWORD-RESET] Usuario no encontrado: ${email}`);
    throw new Error('Usuario no encontrado');
  }

  // 2. Generar token de recuperación
  const resetToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hora

  // 3. Guardar token en la tabla password_resets
  await query(
    `INSERT INTO public.password_resets 
     (user_id, user_source, schema_name, token_hash, expires_at, email)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [user.id, userSource, schemaName, tokenHash, expiresAt, email]
  );

  // 4. Construir URL de recuperación
  const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:3000'}reset-password?token=${resetToken}`;
  
  // 5. Enviar email con Resend
  try {
    await sendPasswordResetEmail(
      email,
      resetUrl,
      businessName || 'IDON'
    );
    logger.info(`[PASSWORD-RESET] Email enviado a: ${email}`);
  } catch (emailError) {
    logger.error(`[PASSWORD-RESET] Error enviando email:`, emailError);
    // No lanzamos error para no exponer que el usuario existe
  }

  logger.info(`[PASSWORD-RESET] Token generado para: ${email}`);
  
  return {
    message: 'Se ha enviado un enlace de recuperación a tu correo',
    // En desarrollo, devolver el token para pruebas
    ...(process.env.NODE_ENV === 'development' && { resetToken })
  };
};


// ─── Validar token de recuperación ─────────────────────────────
export const validateResetToken = async (token) => {
  logger.info(`[VALIDATE-RESET] Token recibido: ${token?.substring(0, 30)}...`);
  
  if (!token) {
    logger.warn('[VALIDATE-RESET] Token vacío');
    throw new Error('Token inválido o expirado');
  }

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  logger.info(`[VALIDATE-RESET] Hash calculado: ${tokenHash.substring(0, 30)}...`);
  
  // PRIMERO: Verificar si el token existe en la tabla
  const checkResult = await query(
    `SELECT * FROM public.password_resets WHERE token_hash = $1`,
    [tokenHash]
  );
  
  if (checkResult.rows.length === 0) {
    logger.warn('[VALIDATE-RESET] Token no encontrado en la base de datos');
    throw new Error('Token inválido o expirado');
  }

  const tokenData = checkResult.rows[0];
  
  // LOGS PARA DEPURACIÓN
  logger.info(`[VALIDATE-RESET] Token encontrado:`);
  logger.info(`  - user_id: ${tokenData.user_id}`);
  logger.info(`  - user_source: ${tokenData.user_source}`);
  logger.info(`  - email: ${tokenData.email}`);
  logger.info(`  - used: ${tokenData.used}`);
  logger.info(`  - expires_at: ${tokenData.expires_at}`);
  logger.info(`  - NOW(): ${new Date().toISOString()}`);
  
  // VERIFICAR SI EXPIRÓ
  const now = new Date();
  const expiresAt = new Date(tokenData.expires_at);
  const isExpired = expiresAt < now;
  
  if (tokenData.used) {
    logger.warn('[VALIDATE-RESET] Token ya utilizado');
    throw new Error('Token ya utilizado');
  }
  
  if (isExpired) {
    logger.warn(`[VALIDATE-RESET] Token expirado: expires_at=${expiresAt.toISOString()}, now=${now.toISOString()}`);
    throw new Error('Token expirado');
  }
  
  // OBTENER DATOS DEL USUARIO (opcional)
  let firstName = null;
  let email = tokenData.email;
  
  if (tokenData.user_source === 'public') {
    try {
      const userResult = await query(
        `SELECT first_name, email FROM public.users WHERE id = $1`,
        [tokenData.user_id]
      );
      if (userResult.rows.length > 0) {
        firstName = userResult.rows[0].first_name;
        email = userResult.rows[0].email;
      }
    } catch (e) {
      logger.warn(`[VALIDATE-RESET] Error obteniendo usuario: ${e.message}`);
    }
  } else if (tokenData.user_source === 'admin_idon') {
    try {
      const userResult = await query(
        `SELECT first_name, email FROM public.admin_users WHERE id = $1`,
        [tokenData.user_id]
      );
      if (userResult.rows.length > 0) {
        firstName = userResult.rows[0].first_name;
        email = userResult.rows[0].email;
      }
    } catch (e) {
      logger.warn(`[VALIDATE-RESET] Error obteniendo admin: ${e.message}`);
    }
  } else if (tokenData.user_source === 'schema' && tokenData.schema_name) {
    try {
      const userResult = await query(
        `SELECT first_name, email FROM "${tokenData.schema_name}".users WHERE id = $1`,
        [tokenData.user_id]
      );
      if (userResult.rows.length > 0) {
        firstName = userResult.rows[0].first_name;
        email = userResult.rows[0].email;
      }
    } catch (e) {
      logger.warn(`[VALIDATE-RESET] Error obteniendo usuario schema: ${e.message}`);
    }
  }

  logger.info(`[VALIDATE-RESET] Token válido para: ${email}`);

  return {
    valid: true,
    email: email,
    firstName: firstName || 'Usuario'
  };
};

// ─── Resetear contraseña ──────────────────────────────────────
export const resetPassword = async (token, newPassword) => {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  
  // Verificar token
  const tokenResult = await query(
    `SELECT pr.* 
     FROM public.password_resets pr
     WHERE pr.token_hash = $1 AND pr.used = false AND pr.expires_at > NOW()`,
    [tokenHash]
  );

  if (tokenResult.rows.length === 0) {
    // Verificar si el token expiró
    const expiredResult = await query(
      `SELECT pr.*, pr.expires_at, pr.used 
       FROM public.password_resets pr
       WHERE pr.token_hash = $1`,
      [tokenHash]
    );
    if (expiredResult.rows.length > 0) {
      const row = expiredResult.rows[0];
      if (row.used) throw new Error('Token ya utilizado');
      if (new Date(row.expires_at) < new Date()) throw new Error('Token expirado');
    }
    throw new Error('Token inválido o expirado');
  }

  const resetData = tokenResult.rows[0];
  const passwordHash = await bcrypt.hash(newPassword, 10);
  
  // Obtener datos del usuario ANTES de actualizar
  let userEmail = resetData.email; // Usar email del token como fallback
  let firstName = null;

  if (resetData.user_source === 'admin_idon') {
    const userResult = await query(
      `SELECT first_name, email FROM public.admin_users WHERE id = $1`,
      [resetData.user_id]
    );
    if (userResult.rows.length > 0) {
      firstName = userResult.rows[0].first_name;
      userEmail = userResult.rows[0].email;
    }
  } else if (resetData.user_source === 'public') {
    const userResult = await query(
      `SELECT first_name, email FROM public.users WHERE id = $1`,
      [resetData.user_id]
    );
    if (userResult.rows.length > 0) {
      firstName = userResult.rows[0].first_name;
      userEmail = userResult.rows[0].email;
    }
  } else if (resetData.user_source === 'schema' && resetData.schema_name) {
    try {
      const userResult = await query(
        `SELECT first_name, email FROM "${resetData.schema_name}".users WHERE id = $1`,
        [resetData.user_id]
      );
      if (userResult.rows.length > 0) {
        firstName = userResult.rows[0].first_name;
        userEmail = userResult.rows[0].email;
      }
    } catch (e) {
      logger.warn(`[RESET-PASSWORD] Error obteniendo usuario schema: ${e.message}`);
    }
  }

  // Actualizar contraseña según la fuente del usuario
  if (resetData.user_source === 'admin_idon') {
    await query(
      `UPDATE public.admin_users SET password_hash = $1 WHERE id = $2`,
      [passwordHash, resetData.user_id]
    );
  } else if (resetData.user_source === 'public') {
    await query(
      `UPDATE public.users SET password_hash = $1 WHERE id = $2`,
      [passwordHash, resetData.user_id]
    );
  } else if (resetData.user_source === 'schema' && resetData.schema_name) {
    await query(
      `UPDATE "${resetData.schema_name}".users SET password_hash = $1 WHERE id = $2`,
      [passwordHash, resetData.user_id]
    );
  }

  // Marcar token como usado
  await query(
    `UPDATE public.password_resets SET used = true, used_at = NOW() WHERE id = $1`,
    [resetData.id]
  );

  // Invalidar todos los refresh tokens del usuario por seguridad
  await invalidateAllUserRefreshTokens(resetData.user_id, resetData.user_source);

  logger.info(`[RESET-PASSWORD] Contraseña actualizada para usuario: ${resetData.user_id}`);

  // ENVIAR CORREO DE CONFIRMACIÓN (usando userEmail que ya está definido)
  try {
    if (userEmail) {
      await sendPasswordResetConfirmationEmail(
        userEmail,
        firstName || 'usuario',
        'IDON CONTROL'
      );
      logger.info(`[RESET-PASSWORD] Email de confirmación enviado a: ${userEmail}`);
    } else {
      logger.warn(`[RESET-PASSWORD] No se pudo enviar email de confirmación: email no disponible`);
    }
  } catch (emailError) {
    logger.error(`[RESET-PASSWORD] Error enviando email de confirmación:`, emailError);
    // No lanzamos error para no bloquear el reset
  }
  
  return { success: true };
};

// ----------------------
// Register
// ----------------------
export const register = async (data) => {
  const { email, firstName, lastName, password, documentNumber } = data;

  const existing = await query('SELECT id FROM public.users WHERE email = $1', [email]);
  if (existing.rows.length > 0) {
    throw new Error('User already exists');
  }

  if (documentNumber) {
    const docExists = await query('SELECT id FROM public.users WHERE document_number = $1', [documentNumber]);
    if (docExists.rows.length > 0) {
      throw new Error('Document number already registered');
    }
  }

  const userId = uuidv4();
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const result = await query(
    `INSERT INTO public.users (id, email, first_name, last_name, password_hash, document_number, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, email, first_name, last_name`,
    [userId, email, firstName, lastName, passwordHash, documentNumber, true]
  );

  return result.rows[0];
};

// ═══════════════════════════════════════════════════════════
// Verificar estado de MÚLTIPLES negocios
// ═══════════════════════════════════════════════════════════
export const checkMultipleBusinessStatus = async (businessIds) => {
  if (!businessIds || businessIds.length === 0) {
    return [];
  }

  try {
    const result = await query(
      `SELECT DISTINCT ON (s.business_id)
              s.id as subscription_id,
              s.business_id,
              s.status as subscription_status,
              s.suspended_at,
              s.next_billing_at,
              s.activated_at,
              s.billing_period,
              s.total_amount,
              b.id, b.slug, b.name, b.is_active, b.is_verified,
              (SELECT COUNT(*) FROM public.billing_history bh
               WHERE bh.subscription_id = s.id
                 AND bh.status = 'pending'
                 AND bh.billing_date <= NOW()) as pending_payments_count
       FROM public.subscriptions s
       RIGHT JOIN public.businesses b ON s.business_id = b.id
       WHERE b.id = ANY($1)
       ORDER BY s.business_id, s.created_at DESC`,
      [businessIds]
    );

    if (result.rows.length === 0) {
      return businessIds.map(id => ({
        id: id,
        status: 'active',
        subscriptionStatus: 'no_subscription',
        isActive: true,
        isVerified: true,
        hasPendingPayment: false,
        pendingPaymentsCount: 0
      }));
    }

    return result.rows.map(business => {
      const hasPendingPayment = parseInt(business.pending_payments_count || '0') > 0;
      const subStatus = business.subscription_status || 'no_subscription';
      
      let status = 'active';
      if (subStatus === 'suspended' || subStatus === 'inactive') {
        status = 'suspended';
      } else if (hasPendingPayment) {
        status = 'payment_pending';
      } else if (subStatus === 'pending_activation' && !business.is_verified) {
        status = 'pending';
      }

      return {
        id: business.id,
        slug: business.slug,
        name: business.name,
        status: status,
        subscriptionStatus: subStatus,
        subscriptionId: business.subscription_id,
        isActive: business.is_active !== false,
        isVerified: business.is_verified !== false,
        suspendedAt: business.suspended_at,
        hasPendingPayment: hasPendingPayment,
        pendingPaymentsCount: parseInt(business.pending_payments_count || '0'),
        activatedAt: business.activated_at,
        nextBillingAt: business.next_billing_at
      };
    });
  } catch (error) {
    logger.error('Error checking multiple business status:', error);
    return [];
  }
};

// ═══════════════════════════════════════════════════════════
// Verificar estado de UN negocio
// ═══════════════════════════════════════════════════════════
export const checkBusinessStatus = async (businessId) => {
  try {
    const result = await query(
      `SELECT s.id, s.business_id, s.status, s.suspended_at, s.next_billing_at, 
              s.activated_at, s.billing_period, s.total_amount,
              s.amount_monthly, s.amount_annual, s.discount_percentage,
              b.is_active, b.is_verified, b.slug, b.name
       FROM public.subscriptions s
       JOIN public.businesses b ON s.business_id = b.id
       WHERE s.business_id = $1
       ORDER BY s.created_at DESC
       LIMIT 1`,
      [businessId]
    );

    if (result.rows.length === 0) {
      return { 
        status: 'active', 
        message: 'Business has no subscription, treating as active',
        isActive: true
      };
    }

    const sub = result.rows[0];
    const subscriptionStatus = sub.status || 'pending_activation';
    
    if (subscriptionStatus === 'suspended') {
      return {
        status: 'suspended',
        message: 'Business is suspended',
        suspendedAt: sub.suspended_at,
        businessId: sub.business_id,
        subscriptionStatus: subscriptionStatus
      };
    }

    if (subscriptionStatus === 'inactive' || !sub.is_active) {
      return {
        status: 'suspended',
        message: 'Business is inactive',
        businessId: sub.business_id,
        subscriptionStatus: subscriptionStatus
      };
    }

    const paymentResult = await query(
      `SELECT COUNT(*) as pending_count
       FROM public.billing_history bh
       WHERE bh.subscription_id = $1
         AND bh.status = 'pending'
         AND bh.billing_date <= NOW()`,
      [sub.id]
    );

    const hasPendingPayment = parseInt(paymentResult.rows[0].pending_count) > 0;

    if (hasPendingPayment) {
      return {
        status: 'payment_pending',
        message: 'Business has pending payments',
        businessId: sub.business_id,
        subscriptionStatus: subscriptionStatus,
        pendingPayments: parseInt(paymentResult.rows[0].pending_count)
      };
    }

    if (subscriptionStatus === 'pending_activation' || !sub.is_verified) {
      return {
        status: 'pending',
        message: 'Business pending activation',
        businessId: sub.business_id,
        subscriptionStatus: subscriptionStatus
      };
    }

    return {
      status: 'active',
      message: 'Business is active',
      businessId: sub.business_id,
      subscriptionStatus: subscriptionStatus,
      activatedAt: sub.activated_at,
      nextBillingAt: sub.next_billing_at
    };
  } catch (error) {
    logger.error('Error checking business status:', error);
    return {
      status: 'error',
      message: 'Error checking business status'
    };
  }
};

// ----------------------
// Login - COMPLETO CON VERIFICACIÓN DE MÚLTIPLES NEGOCIOS
// ----------------------
export const login = async (email, password) => {
  logger.info(`[LOGIN] Intentando login para identidad ${hashSecurityValue(email)}`);
  
  // 1. Admin y usuario público son búsquedas independientes.
  const [adminResult, userResult] = await Promise.all([
    query(
      `SELECT id, email, password_hash, first_name, last_name, role, is_active
       FROM public.admin_users
       WHERE email = $1
       LIMIT 1`,
      [email]
    ),
    query(
      `SELECT u.id, u.email, u.password_hash, u.first_name, u.last_name, u.is_active,
              (
                EXISTS (
                  SELECT 1
                  FROM public.business_owners bo
                  WHERE bo.user_id = u.id OR bo.email = u.email
                )
                OR EXISTS (
                  SELECT 1
                  FROM public.business_users bu
                  WHERE bu.user_id = u.id
                    AND bu.is_owner = TRUE
                    AND bu.is_active = TRUE
                )
              ) AS is_owner
       FROM public.users u
       WHERE u.email = $1
       LIMIT 1`,
      [email]
    ),
  ]);
  if (adminResult.rows.length > 0) {
    const admin = adminResult.rows[0];
    logger.info('[LOGIN] Usuario admin encontrado');

    if (!admin.is_active) {
      logger.warn('[LOGIN] Usuario admin inactivo');
      throw new Error('User is inactive');
    }

    const passwordMatch = await bcrypt.compare(password, admin.password_hash);
    if (!passwordMatch) {
      logger.warn('[LOGIN] Credenciales inválidas para admin');
      throw new Error('Invalid credentials');
    }

    await query(
      'UPDATE public.admin_users SET last_login_at = NOW() WHERE id = $1',
      [admin.id]
    );

    const token = jwt.sign(
      {
        userId: admin.id,
        email: admin.email,
        firstName: admin.first_name,
        lastName: admin.last_name,
        userType: 'admin_idon',
        role: admin.role,
        roleCode: admin.role || 'admin',
      },
      env.jwt.secret,
      { expiresIn: env.jwt.expiresIn }
    );

    logger.info('[LOGIN] Login exitoso como admin.');

    const refreshToken = await generateRefreshToken(admin.id, 'admin_idon');

    return {
      token,
      refreshToken, 
      user: {
        id: admin.id,
        email: admin.email,
        firstName: admin.first_name,
        lastName: admin.last_name,
        userType: 'admin_idon',
        role: admin.role,
        requiresBusinessSelection: false,
      },
      businesses: [], // ✅ Admin no tiene negocios
      requiresBusinessSelection: false,
    };
  }

  const publicUser = userResult.rows[0] || null;
  let isBusinessOwner = publicUser?.is_owner === true;

  if (publicUser && isBusinessOwner) {
    const user = publicUser;
    if (!user.is_active) {
      logger.warn('[LOGIN] Usuario inactivo en public.users');
      throw new Error('User is inactive');
    }
    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      logger.warn('[LOGIN] Credenciales inválidas para usuario en public.users');
      throw new Error('Invalid credentials');
    }
    await query('UPDATE public.users SET last_login_at = NOW() WHERE id = $1', [user.id]);

    const bizResult = await query(
      `SELECT DISTINCT ON (b.id)
              b.id, b.slug, b.name, b.schema_name, b.is_active, b.is_verified,
              bt.name AS business_type, bt.code AS business_type_code,
              bu.is_owner, r.code AS role_code, r.name AS role_name,
              COALESCE(s.status, 'no_subscription') as subscription_status,
              s.suspended_at, s.next_billing_at, s.activated_at,
              s.id as subscription_id,
              (SELECT COUNT(*)
                 FROM public.billing_history bh
                WHERE bh.subscription_id = s.id
                  AND bh.status = 'pending'
                  AND bh.billing_date <= NOW()) AS pending_payments_count
       FROM public.business_users bu
       JOIN public.businesses b ON bu.business_id = b.id
       LEFT JOIN public.business_types bt ON b.business_type_id = bt.id
       LEFT JOIN public.roles r ON bu.role_id = r.id
       LEFT JOIN public.subscriptions s ON b.id = s.business_id
       WHERE bu.user_id = $1
         AND bu.is_active = TRUE
         AND bu.is_owner = TRUE
       ORDER BY b.id, s.created_at DESC`,
      [user.id]
    );
    const allBusinesses = bizResult.rows;

    const userType = isBusinessOwner ? 'owner' : (allBusinesses.length > 0 ? 'employee' : 'business_user');
    logger.info(`[LOGIN] Usuario encontrado en public.users — userType: ${userType}, negocios: ${allBusinesses.length}`);

    const businessStatuses = allBusinesses.map(business => {
      const pendingPaymentsCount = parseInt(business.pending_payments_count || '0', 10);
      const subscriptionStatus = business.subscription_status || 'no_subscription';
      let status = 'active';
      if (
        business.is_active === false ||
        subscriptionStatus === 'suspended' ||
        subscriptionStatus === 'inactive'
      ) {
        status = 'suspended';
      } else if (pendingPaymentsCount > 0) {
        status = 'payment_pending';
      } else if (subscriptionStatus === 'pending_activation' && !business.is_verified) {
        status = 'pending';
      }
      return {
        id: business.id,
        status,
        subscriptionStatus,
        hasPendingPayment: pendingPaymentsCount > 0,
        pendingPaymentsCount,
        suspendedAt: business.suspended_at || null,
      };
    });

    const activeBusinesses = [];
    const suspendedBusinesses = [];

    for (const biz of allBusinesses) {
      const status = businessStatuses.find(s => s.id === biz.id);
      
      if (status && (status.status === 'active' || status.status === 'pending')) {
        activeBusinesses.push({
          ...biz,
          businessStatus: status.status,
          subscriptionStatus: status.subscriptionStatus,
          hasPendingPayment: status.hasPendingPayment
        });
      } else if (status) {
        suspendedBusinesses.push({
          ...biz,
          businessStatus: status.status,
          subscriptionStatus: status.subscriptionStatus,
          suspensionReason: status.suspensionReason || status.message,
          suspendedAt: status.suspendedAt,
          hasPendingPayment: status.hasPendingPayment
        });
      }
    }

    logger.info(`[LOGIN] Negocios activos: ${activeBusinesses.length}, suspendidos: ${suspendedBusinesses.length}`);

    // Caso 1: Tiene negocios activos
    if (activeBusinesses.length > 0) {
      logger.info(`[LOGIN] Usuario tiene ${activeBusinesses.length} negocios activos, ${suspendedBusinesses.length} suspendidos`);

      // ✅ Si tiene exactamente 1 negocio activo
      if (activeBusinesses.length === 1) {
        const biz = activeBusinesses[0];
        const isOwnerOfBusiness = biz.is_owner === true;
        const businessUserType = isOwnerOfBusiness ? 'owner' : 'employee';
        const businessRoleCode = isOwnerOfBusiness
          ? 'owner'
          : (biz.role_code || 'employee');
        const token = jwt.sign(
          {
            userId: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: businessUserType,
            role: isOwnerOfBusiness ? 'owner' : businessRoleCode,
            roleCode: businessRoleCode,
            isOwner: isOwnerOfBusiness,
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            businessStatus: biz.businessStatus || 'active',
            subscriptionStatus: biz.subscriptionStatus || 'active'
          },
          env.jwt.secret,
          { expiresIn: env.jwt.expiresIn }
        );

        const refreshToken = await generateRefreshToken(
          user.id,
          'public',
          null,
          null,
          null,
          biz.id
        );

        // ✅ Mapear negocios para la respuesta
        const mappedBusinesses = activeBusinesses.map(b => ({
          id: b.id,
          name: b.name,
          slug: b.slug,
          schema_name: b.schema_name,
          business_type: b.business_type || 'Negocio',
          business_type_code: b.business_type_code,
          is_owner: b.is_owner,
          role_code: b.is_owner === true ? 'owner' : (b.role_code || 'employee'),
          subscription_status: b.subscription_status || 'active',
          businessStatus: b.businessStatus || 'active'
        }));

        return {
          token,
          refreshToken,
          type: businessUserType,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: businessUserType,
            role: isOwnerOfBusiness ? 'owner' : businessRoleCode,
            roleCode: businessRoleCode,
            isOwner: isOwnerOfBusiness,
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            businessStatus: biz.businessStatus || 'active',
            subscriptionStatus: biz.subscriptionStatus || 'active',
            requiresBusinessSelection: false,
          },
          businesses: mappedBusinesses,
          allBusinesses: allBusinesses,
          suspendedBusinesses: suspendedBusinesses,
          requiresBusinessSelection: false,
          hasSuspendedBusinesses: suspendedBusinesses.length > 0
        };
      }

      // ✅ Tiene múltiples negocios activos - REQUIERE SELECCIÓN
      const token = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType,
          ...(isBusinessOwner && { businessStatus: 'active' }),
          ...(isBusinessOwner && { role: 'owner', isOwner: true }),
        },
        env.jwt.secret,
        { expiresIn: env.jwt.expiresIn }
      );

      const refreshToken = await generateRefreshToken(user.id, 'public');

      // ✅ Mapear negocios para la respuesta
      const mappedBusinesses = activeBusinesses.map(b => ({
        id: b.id,
        name: b.name,
        slug: b.slug,
        schema_name: b.schema_name,
        business_type: b.business_type || 'Negocio',
        business_type_code: b.business_type_code,
        is_owner: b.is_owner,
        role_code: b.is_owner === true ? 'owner' : (b.role_code || 'employee'),
        subscription_status: b.subscription_status || 'active',
        businessStatus: b.businessStatus || 'active'
      }));

      logger.info(`[LOGIN] Múltiples negocios activos: ${mappedBusinesses.length}`);
      logger.info(`[LOGIN] mappedBusinesses: ${JSON.stringify(mappedBusinesses.map(b => ({ id: b.id, name: b.name })))}`);

      return {
        token,
        refreshToken, 
        type: userType,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType,
          ...(isBusinessOwner && { role: 'owner', isOwner: true }),
          ...(isBusinessOwner && { businessStatus: 'active' }),
          requiresBusinessSelection: true, // ✅ IMPORTANTE
        },
        businesses: mappedBusinesses, // ✅ LISTA COMPLETA DE NEGOCIOS
        allBusinesses: allBusinesses,
        suspendedBusinesses: suspendedBusinesses,
        requiresBusinessSelection: true,
        hasSuspendedBusinesses: suspendedBusinesses.length > 0,
        warnings: {
          hasSuspended: suspendedBusinesses.length > 0,
          suspendedCount: suspendedBusinesses.length
        }
      };
    }

    // Caso 2: No tiene negocios activos (todos suspendidos)
    if (suspendedBusinesses.length > 0) {
      const allSuspended = suspendedBusinesses.every(b => b.businessStatus === 'suspended');
      const allPaymentPending = suspendedBusinesses.every(b => b.businessStatus === 'payment_pending');
      
      logger.info(`[LOGIN] suspendedBusinesses details: ${JSON.stringify(suspendedBusinesses.map(b => ({ 
        id: b.id, 
        name: b.name, 
        businessStatus: b.businessStatus,
        subscriptionStatus: b.subscriptionStatus
      })))}`);
      
      if (allSuspended) {
        const biz = suspendedBusinesses[0];
        const token = jwt.sign(
          {
            userId: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: 'owner',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode: biz.role_code || 'owner',
            businessStatus: 'suspended',
            subscriptionStatus: biz.subscriptionStatus || 'suspended'
          },
          env.jwt.secret,
          { expiresIn: env.jwt.expiresIn }
        );

        logger.info(`[LOGIN] Login exitoso pero negocio suspendido: ${biz.name}`);

        const refreshToken = await generateRefreshToken(
          user.id,
          'public',
          null,
          null,
          null,
          biz.id
        );

        return {
          token,
          refreshToken, 
          type: 'owner',
          user: {
            id: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: 'owner',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode: biz.role_code || 'owner',
            businessStatus: 'suspended',
            subscriptionStatus: biz.subscriptionStatus || 'suspended',
            requiresBusinessSelection: false,
          },
          businesses: [],
          allBusinesses: allBusinesses,
          suspendedBusinesses: suspendedBusinesses,
          requiresBusinessSelection: false,
          hasSuspendedBusinesses: true,
          businessStatus: 'suspended'
        };
      } else if (allPaymentPending) {
        const biz = suspendedBusinesses[0];
        const token = jwt.sign(
          {
            userId: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: 'owner',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode: biz.role_code || 'owner',
            businessStatus: 'payment_pending',
            subscriptionStatus: biz.subscriptionStatus || 'payment_pending'
          },
          env.jwt.secret,
          { expiresIn: env.jwt.expiresIn }
        );

        const refreshToken = await generateRefreshToken(
          user.id,
          'public',
          null,
          null,
          null,
          biz.id
        );

        return {
          token,
          refreshToken,
          type: 'owner',
          user: {
            id: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: 'owner',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode: biz.role_code || 'owner',
            businessStatus: 'payment_pending',
            subscriptionStatus: biz.subscription_status || 'payment_pending',
            requiresBusinessSelection: false,
          },
          businesses: [],
          allBusinesses: allBusinesses,
          suspendedBusinesses: suspendedBusinesses,
          requiresBusinessSelection: false,
          hasSuspendedBusinesses: true,
          businessStatus: 'payment_pending'
        };
      } else {
        const biz = suspendedBusinesses[0];
        const token = jwt.sign(
          {
            userId: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: 'owner',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode: biz.role_code || 'owner',
            businessStatus: 'suspended',
            subscriptionStatus: biz.subscription_status || 'suspended'
          },
          env.jwt.secret,
          { expiresIn: env.jwt.expiresIn }
        );

        const refreshToken = await generateRefreshToken(
          user.id,
          'public',
          null,
          null,
          null,
          biz.id
        );

        return {
          token,
          refreshToken, 
          type: 'owner',
          user: {
            id: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            userType: 'owner',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode: biz.role_code || 'owner',
            businessStatus: 'suspended',
            subscriptionStatus: biz.subscription_status || 'suspended',
            requiresBusinessSelection: false,
          },
          businesses: [],
          allBusinesses: allBusinesses,
          suspendedBusinesses: suspendedBusinesses,
          requiresBusinessSelection: false,
          hasSuspendedBusinesses: true,
          businessStatus: 'suspended'
        };
      }
    }

    // Caso 3: No tiene ningún negocio
    if (isBusinessOwner) {
      const token = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType: 'owner',
          role: 'owner',
          roleCode: 'owner',
          isOwner: true,
        },
        env.jwt.secret,
        { expiresIn: env.jwt.expiresIn }
      );
      const refreshToken = await generateRefreshToken(user.id, 'public');
      return {
        token,
        refreshToken,
        type: 'owner',
        user: {
          id: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType: 'owner',
          role: 'owner',
          roleCode: 'owner',
          isOwner: true,
          requiresBusinessSelection: true
        },
        businesses: [],
        requiresBusinessSelection: true
      };
    }

    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        userType: 'business_user',
      },
      env.jwt.secret,
      { expiresIn: env.jwt.expiresIn }
    );
    logger.info('[LOGIN] Login exitoso como usuario sin negocio activo.');

    const refreshToken = await generateRefreshToken(user.id, 'public');

    return {
      token,
      refreshToken, 
      type: 'business_user',
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        userType: 'business_user',
        requiresBusinessSelection: false,
      },
      businesses: [],
      requiresBusinessSelection: false,
    };
  }

  // 3. Empleado operativo: autenticar con tenant.users, no con public.users.
  logger.info('[LOGIN] No es owner — buscando usuario tenant en negocios disponibles...');
  const tenantBusinessesQuery = await query(
    `SELECT b.id, b.slug, b.name, b.schema_name, b.is_active,
            COALESCE(s.status, 'no_subscription') as subscription_status,
            s.suspended_at,
            bu.is_active AS membership_is_active
     FROM public.businesses b
     LEFT JOIN public.business_users bu
       ON bu.business_id = b.id
      AND bu.user_id = $1
     LEFT JOIN LATERAL (
       SELECT status, suspended_at
       FROM public.subscriptions
       WHERE business_id = b.id
       ORDER BY created_at DESC
       LIMIT 1
     ) s ON TRUE
     WHERE b.is_active = TRUE
        OR (b.is_active = FALSE AND b.is_verified = TRUE)
     ORDER BY (bu.user_id IS NULL), b.name`,
    [publicUser?.id || null]
  );

  const tenantCandidates = await Promise.all(
    tenantBusinessesQuery.rows.map(async biz => {
      try {
        const isSuspendedBusiness = biz.subscription_status === 'suspended';
        const isBusinessInactive = biz.is_active !== true ||
          biz.subscription_status === 'inactive';
        const isBusinessUnavailable = isSuspendedBusiness || isBusinessInactive;

        const tenantSchema = quoteTenantSchema(biz.schema_name);
        if (!tenantSchema) {
          logger.warn(`[LOGIN] Schema inválido para negocio ${biz.id}`);
          return { kind: 'skip' };
        }

        const schemaUserResult = await query(
          `SELECT id, email, password_hash, first_name, last_name, is_active, role_id
           FROM ${tenantSchema}.users
           WHERE email = $1
           LIMIT 1`,
          [email]
        );
        if (schemaUserResult.rows.length === 0) return { kind: 'skip' };

        const schemaUser = schemaUserResult.rows[0];
        if (!schemaUser.is_active) return { kind: 'inactive' };
        if (!await bcrypt.compare(password, schemaUser.password_hash)) {
          return { kind: 'skip' };
        }
        if (biz.membership_is_active === false) return { kind: 'inactive' };

        const assignedBranches = await findActiveAssignedBranches(
          biz.schema_name,
          schemaUser.id
        );
        if (assignedBranches.length === 0) throw createNoBranchAssignedError();

        if (!isBusinessUnavailable) {
          const subIdResult = await query(
            `SELECT id FROM public.subscriptions WHERE business_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [biz.id]
          );
          if (subIdResult.rows.length > 0) {
            const paymentResult = await query(
              `SELECT COUNT(*) as pending_count
               FROM public.billing_history bh
               WHERE bh.subscription_id = $1
                 AND bh.status = 'pending'
                 AND bh.billing_date <= NOW()`,
              [subIdResult.rows[0].id]
            );
            if (parseInt(paymentResult.rows[0].pending_count) > 0) {
              const error = new Error(`El negocio "${biz.name}" tiene pagos pendientes. Por favor realiza el pago.`);
              error.statusCode = 403;
              throw error;
            }
          }
        }

        let roleCode = 'employee';
        let roleName = '';
        let permissions = [];
        const roleResult = await query(
          `SELECT r.name AS role_name, r.permissions
           FROM ${tenantSchema}.roles r
           WHERE r.id = $1
           LIMIT 1`,
          [schemaUser.role_id]
        );
        if (roleResult.rows.length > 0) {
          roleName = roleResult.rows[0].role_name || '';
          roleCode = roleName.toLowerCase() || 'employee';
          permissions = roleResult.rows[0].permissions || [];
        }
        if (roleCode.trim() === 'owner') {
          logger.warn(`[LOGIN] Se rechazó el rol owner almacenado en ${biz.schema_name}.roles`);
          return { kind: 'skip' };
        }

        if (isBusinessUnavailable) {
          const error = new Error(
            isSuspendedBusiness
              ? `El negocio "${biz.name}" se encuentra suspendido. Para recuperar el acceso, comunícate con IDON Control.`
              : `El negocio "${biz.name}" se encuentra inactivo. Comunícate con IDON Control para más información.`
          );
          error.statusCode = 403;
          error.code = isSuspendedBusiness ? 'BUSINESS_SUSPENDED' : 'BUSINESS_INACTIVE';
          throw error;
        }

        const branchId = assignedBranches.length === 1
          ? assignedBranches[0].id
          : null;
        const token = jwt.sign(
          {
            userId: schemaUser.id,
            email: schemaUser.email,
            firstName: schemaUser.first_name,
            lastName: schemaUser.last_name,
            userType: 'schema_employee',
            businessId: biz.id,
            businessSlug: biz.slug,
            schemaName: biz.schema_name,
            roleCode,
            branchId,
            isOwner: false,
            businessStatus: 'active',
            subscriptionStatus: biz.subscription_status || 'active'
          },
          env.jwt.secret,
          { expiresIn: env.jwt.expiresIn }
        );
        logger.info(`[LOGIN] Login exitoso como empleado del schema ${biz.schema_name}`);
        const refreshToken = await generateRefreshToken(schemaUser.id, 'schema', biz.schema_name);
        const mappedBusinesses = [{
          id: biz.id,
          name: biz.name,
          slug: biz.slug,
          schema_name: biz.schema_name,
          business_type: biz.business_type || 'Negocio',
          business_type_code: biz.business_type_code,
          is_owner: false,
          role_code: roleCode,
          branchId,
          subscription_status: biz.subscription_status || 'active',
          businessStatus: 'active'
        }];
        return {
          kind: 'success',
          result: {
            token,
            refreshToken,
            type: 'schema_employee',
            user: {
              id: schemaUser.id,
              email: schemaUser.email,
              firstName: schemaUser.first_name,
              lastName: schemaUser.last_name,
              userType: 'schema_employee',
              businessId: biz.id,
              businessSlug: biz.slug,
              schemaName: biz.schema_name,
              roleCode,
              branchId,
              isOwner: false,
              roleName,
              permissions,
              businessStatus: 'active',
              subscriptionStatus: biz.subscription_status || 'active',
              requiresBusinessSelection: false,
            },
            businesses: mappedBusinesses,
            requiresBusinessSelection: false,
          },
        };
      } catch (err) {
        if (err.code === NO_BRANCH_ASSIGNED_CODE) {
          return { kind: 'no_branch', error: err };
        }
        if (err.statusCode === 403) {
          return { kind: 'business_status', error: err };
        }
        logger.debug(`[LOGIN] Schema ${biz.schema_name} error: ${err.message}`);
        return { kind: 'skip' };
      }
    })
  );
  const tenantSuccess = tenantCandidates.find(candidate => candidate.kind === 'success');
  if (tenantSuccess) return tenantSuccess.result;

  const noBranchCandidate = tenantCandidates.find(candidate => candidate.kind === 'no_branch');
  if (noBranchCandidate) throw noBranchCandidate.error;

  const businessStatusCandidate = tenantCandidates.find(candidate => candidate.kind === 'business_status');
  if (businessStatusCandidate) throw businessStatusCandidate.error;

  const inactiveTenantAccountFound = tenantCandidates.some(candidate => candidate.kind === 'inactive');

  if (inactiveTenantAccountFound) {
    const error = new Error('User is inactive');
    error.code = 'BUSINESS_USER_INACTIVE';
    throw error;
  }
  if (publicUser?.is_active) {
    const publicPasswordMatches = await bcrypt.compare(password, publicUser.password_hash);
    if (publicPasswordMatches) {
      const inactiveMembership = await query(
        `SELECT 1
         FROM public.business_users
         WHERE user_id = $1
           AND is_active = FALSE
         LIMIT 1`,
        [publicUser.id]
      );
      if (inactiveMembership.rows.length > 0) {
        const error = new Error('User is inactive');
        error.code = 'BUSINESS_USER_INACTIVE';
        throw error;
      }

      const token = jwt.sign({
        userId: publicUser.id,
        email: publicUser.email,
        firstName: publicUser.first_name,
        lastName: publicUser.last_name,
        userType: 'business_user'
      }, env.jwt.secret, { expiresIn: env.jwt.expiresIn });
      const refreshToken = await generateRefreshToken(publicUser.id, 'public');
      return {
        token,
        refreshToken,
        type: 'business_user',
        user: {
          id: publicUser.id,
          email: publicUser.email,
          firstName: publicUser.first_name,
          lastName: publicUser.last_name,
          userType: 'business_user',
          requiresBusinessSelection: false
        },
        businesses: [],
        requiresBusinessSelection: false
      };
    }
    throw new Error('Invalid credentials');
  }

  logger.warn('[LOGIN] Usuario no encontrado en ninguna fuente');
  if (inactiveTenantAccountFound) throw new Error('User is inactive');
  throw new Error('Usuario no registrado');
};

// ----------------------
// Seleccionar business tras login
// ----------------------
export const selectBusiness = async (userId, businessId) => {
  const statusCheck = await checkBusinessStatus(businessId);
  if (statusCheck.status === 'suspended') {
    const error = new Error('Este negocio está suspendido. Contacta a soporte.');
    error.statusCode = 403;
    throw error;
  }
  if (statusCheck.status === 'payment_pending') {
    const error = new Error('Este negocio tiene pagos pendientes. Por favor realiza el pago.');
    error.statusCode = 403;
    throw error;
  }

  const result = await query(
    `SELECT b.id, b.slug, b.name, b.schema_name, b.is_active,
            COALESCE(s.status, 'no_subscription') as subscription_status,
            bt.name AS business_type, bt.code AS business_type_code,
            bu.is_owner, r.code AS role_code,
            u.email, u.first_name, u.last_name
    FROM public.business_users bu
    JOIN public.businesses b ON bu.business_id = b.id
    LEFT JOIN public.business_types bt ON b.business_type_id = bt.id
    LEFT JOIN public.roles r ON bu.role_id = r.id
    LEFT JOIN public.subscriptions s ON b.id = s.business_id
    JOIN public.users u ON bu.user_id = u.id
    WHERE bu.user_id = $1 AND b.id = $2
      AND bu.is_active = TRUE AND b.is_active = TRUE
    ORDER BY s.created_at DESC
    LIMIT 1`,
    [userId, businessId]
  );

  if (result.rows.length === 0) {
    throw new Error('Business not found or access denied');
  }

  const row = result.rows[0];

  if (row.subscription_status === 'suspended' || 
    row.subscription_status === 'inactive') {
    const error = new Error('Este negocio está suspendido.');
    error.statusCode = 403;
    throw error;
  }

  const isBusinessOwner = row.is_owner === true;
  if (!isBusinessOwner) {
    await assertActiveBranchAssignment(row.schema_name, userId);
  }
  const userType = isBusinessOwner ? 'owner' : 'employee';
  const roleCode = row.role_code || (isBusinessOwner ? 'owner' : 'employee');
  const roleName = row.role_name || roleCode;

  const token = jwt.sign(
    {
      userId,
      email: row.email,
      firstName: row.first_name,
      lastName: row.last_name,
      userType,
      role: isBusinessOwner ? 'owner' : roleCode,
      businessId: row.id,
      businessSlug: row.slug,
      schemaName: row.schema_name,
      roleCode,
      roleName,
      isOwner: isBusinessOwner,
      businessStatus: 'active',
      subscriptionStatus: row.subscription_status || 'active'
    },
    env.jwt.secret,
    { expiresIn: env.jwt.expiresIn }
  );

  const refreshToken = await generateRefreshToken(
    userId,
    'public',
    null,
    null,
    null,
    row.id
  );

  return {
    token,
    refreshToken, 
    type: userType,
    user: {
      id:           userId,
      email:        row.email,
      firstName:    row.first_name,
      lastName:     row.last_name,
      userType,
      role: isBusinessOwner ? 'owner' : roleCode,
      businessId:   row.id,
      businessSlug: row.slug,
      schemaName:   row.schema_name,
      roleCode,
      roleName,
      isOwner:      isBusinessOwner,
      businessStatus: 'active',
      requiresBusinessSelection: false,
    },
  };
};

// ----------------------
// Token helpers
// ----------------------
export const verifyToken = (token) => {
  try {
    const decoded = jwt.verify(token, env.jwt.secret);
    return decoded;
  } catch (error) {
    throw new Error('Invalid token');
  }
};

export const refreshToken = (token) => {
  const decoded = verifyToken(token);
  const newToken = jwt.sign(
    {
      userId: decoded.userId,
      email: decoded.email,
      firstName: decoded.firstName,
      lastName: decoded.lastName,
      ...(decoded.businessId && { businessId: decoded.businessId }),
      ...(decoded.businessSlug && { businessSlug: decoded.businessSlug }),
      ...(decoded.roleCode && { roleCode: decoded.roleCode }),
      ...(decoded.businessStatus && { businessStatus: decoded.businessStatus }),
      ...(decoded.subscriptionStatus && { subscriptionStatus: decoded.subscriptionStatus }),
    },
    env.jwt.secret,
    { expiresIn: env.jwt.expiresIn }
  );

  return { token: newToken };
};

// ----------------------
// Registro de negocio
// ----------------------
export const registerBusiness = async (data) => {
  const {
    businessName,
    businessType,
    businessSlug,
    ownerFirstName,
    ownerLastName,
    ownerEmail,
    ownerPhone,
    ownerDocumentNumber,
    password,
  } = data;

  const existingEmail = await query('SELECT id FROM public.users WHERE email = $1', [ownerEmail]);
  if (existingEmail.rows.length > 0) {
    throw new Error('Email already registered');
  }

  const existingSlug = await query('SELECT id FROM public.business_registration_requests WHERE slug = $1', [businessSlug]);
  if (existingSlug.rows.length > 0) {
    throw new Error('Business slug already registered');
  }

  const existingDoc = await query(
    'SELECT id FROM public.business_registration_requests WHERE owner_document_number = $1',
    [ownerDocumentNumber]
  );
  if (existingDoc.rows.length > 0) {
    throw new Error('Document already registered');
  }

  const typeResult = await query('SELECT id FROM public.business_types WHERE code = $1', [businessType]);
  if (typeResult.rows.length === 0) {
    throw new Error('Invalid business type');
  }
  const businessTypeId = typeResult.rows[0].id;

  const userId = uuidv4();
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  await query(
    `INSERT INTO public.users (id, email, first_name, last_name, phone, document_number, password_hash, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [userId, ownerEmail, ownerFirstName, ownerLastName, ownerPhone, ownerDocumentNumber, passwordHash, true]
  );

  const requestResult = await query(
    `INSERT INTO public.business_registration_requests 
     (slug, business_name, business_type_id, owner_first_name, owner_last_name, owner_email, owner_phone, owner_document_number, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
     RETURNING id, slug, business_name, status, requested_at`,
    [businessSlug, businessName, businessTypeId, ownerFirstName, ownerLastName, ownerEmail, ownerPhone, ownerDocumentNumber]
  );

  const request = requestResult.rows[0];

  const token = jwt.sign(
    {
      userId: userId,
      email: ownerEmail,
      firstName: ownerFirstName,
      lastName: ownerLastName,
    },
    env.jwt.secret,
    { expiresIn: env.jwt.expiresIn }
  );

  return {
    token,
    user: {
      id: userId,
      email: ownerEmail,
      firstName: ownerFirstName,
      lastName: ownerLastName,
    },
    registration: {
      id: request.id,
      businessName: request.business_name,
      businessSlug: request.slug,
      status: request.status,
      requestedAt: request.requested_at,
      message: 'Registration request created. Please wait for admin approval.',
    },
  };
};

// ================================================================
// ========== FUNCIONES DE REFRESH TOKEN ==========================
// ================================================================

const REFRESH_ROTATION_GRACE_MS = 60 * 1000;
const refreshAccessEncryptionKey = crypto.createHash('sha256')
  .update(`${env.jwt.secret}:refresh-family-access-token`)
  .digest();

const createRefreshTokenError = (
  message = 'Refresh token inválido',
  code = INVALID_REFRESH_TOKEN_CODE
) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

const hashRefreshToken = refreshToken => crypto
  .createHmac('sha256', env.jwt.secret)
  .update(refreshToken)
  .digest('hex');

const encryptCurrentAccessToken = token => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    refreshAccessEncryptionKey,
    iv
  );
  const encrypted = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);

  return [
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join('.');
};

const decryptCurrentAccessToken = value => {
  const [ivValue, authTagValue, encryptedValue] = value.split('.');
  if (!ivValue || !authTagValue || !encryptedValue) {
    throw new Error('Stored refresh-family access token is malformed');
  }

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    refreshAccessEncryptionKey,
    Buffer.from(ivValue, 'base64')
  );
  decipher.setAuthTag(Buffer.from(authTagValue, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, 'base64')),
    decipher.final(),
  ]).toString('utf8');
};

const signRefreshToken = (
  userId,
  userSource,
  schemaName,
  branchId,
  emissionPointId,
  businessId
) => jwt.sign(
  {
    userId,
    userSource,
    schemaName,
    branchId,
    emissionPointId,
    businessId,
    type: 'refresh',
    jti: uuidv4(),
  },
  env.jwt.secret,
  { expiresIn: '7d' }
);

const logRevokedRefreshToken = (reason, familyId) => {
  if (reason === 'logout') {
    logger.info(`Refresh token revocado por logout (familia ${familyId})`);
  } else if (reason === 'reuse') {
    logger.warn(`Refresh token revocado por reuso (familia ${familyId})`);
  } else {
    logger.info(
      `Refresh token revocado (${reason || 'motivo no especificado'}, familia ${familyId})`
    );
  }
};

const revokeRefreshFamily = async (familyId, reason) => {
  const { rows } = await query(
    `UPDATE public.refresh_token_families
     SET revoked = TRUE,
         revoked_at = NOW(),
         revocation_reason = $2
     WHERE family_id = $1
       AND revoked = FALSE
     RETURNING user_id, user_source, current_refresh_token`,
    [familyId, reason]
  );
  const family = rows[0];
  if (!family) return false;

  await query(
    `UPDATE public.refresh_tokens
     SET revoked = TRUE, revoked_at = NOW()
     WHERE user_id = $1
       AND user_source = $2
       AND token = $3`,
    [family.user_id, family.user_source, family.current_refresh_token]
  );
  return true;
};

export const generateRefreshToken = async (
  userId,
  userSource,
  schemaName = null,
  branchId = null,
  emissionPointId = null,
  businessId = null
) => {
  try {
    const refreshToken = signRefreshToken(
      userId,
      userSource,
      schemaName,
      branchId,
      emissionPointId,
      businessId
    );
    const familyId = uuidv4();

    await runInTransaction(async client => {
      await client.query(
        `UPDATE public.refresh_token_families
         SET revoked = TRUE,
             revoked_at = NOW(),
             revocation_reason = 'replaced'
         WHERE user_id = $1
           AND user_source = $2
           AND revoked = FALSE`,
        [userId, userSource]
      );
      await client.query(
        `INSERT INTO public.refresh_token_families
           (family_id, user_id, user_source, schema_name,
            current_refresh_token, expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '7 days')`,
        [familyId, userId, userSource, schemaName, refreshToken]
      );
      await client.query(
        `INSERT INTO public.refresh_tokens
           (user_id, user_source, schema_name, token, expires_at)
         VALUES ($1, $2, $3, $4, NOW() + INTERVAL '7 days')
         ON CONFLICT (user_id, user_source)
         DO UPDATE SET
           token = EXCLUDED.token,
           expires_at = EXCLUDED.expires_at,
           revoked = FALSE,
           revoked_at = NULL`,
        [userId, userSource, schemaName, refreshToken]
      );
    });

    return refreshToken;
  } catch (error) {
    logger.error('Error generating refresh token:', error);
    throw error;
  }
};

export const verifyRefreshToken = async (refreshToken) => {
  const currentResult = await query(
    `SELECT family_id, user_id, user_source, schema_name,
            current_refresh_token, current_access_token, expires_at,
            revoked, revocation_reason
     FROM public.refresh_token_families
     WHERE current_refresh_token = $1
     LIMIT 1`,
    [refreshToken]
  );

  if (currentResult.rows.length > 0) {
    const tokenData = currentResult.rows[0];
    if (tokenData.revoked) {
      logRevokedRefreshToken(tokenData.revocation_reason, tokenData.family_id);
      throw createRefreshTokenError(
        'Refresh token revocado',
        REVOKED_REFRESH_TOKEN_CODE
      );
    }
    if (new Date(tokenData.expires_at) <= new Date()) {
      throw createRefreshTokenError('Refresh token expirado');
    }
    return tokenData;
  }

  const historyResult = await query(
    `SELECT f.family_id, f.user_id, f.user_source, f.schema_name,
            f.current_refresh_token, f.current_access_token, f.expires_at,
            f.revoked, f.revocation_reason, h.rotated_at,
            (h.rotated_at >= NOW() - ($2 * INTERVAL '1 millisecond')) AS within_grace
     FROM public.refresh_token_history h
     JOIN public.refresh_token_families f ON f.family_id = h.family_id
     WHERE h.token_hash = $1
     LIMIT 1`,
    [hashRefreshToken(refreshToken), REFRESH_ROTATION_GRACE_MS]
  );
  const tokenData = historyResult.rows[0];
  if (!tokenData) {
    throw createRefreshTokenError('Refresh token no encontrado');
  }
  if (tokenData.revoked) {
    logRevokedRefreshToken(tokenData.revocation_reason, tokenData.family_id);
    throw createRefreshTokenError(
      'Refresh token revocado',
      REVOKED_REFRESH_TOKEN_CODE
    );
  }
  if (new Date(tokenData.expires_at) <= new Date()) {
    throw createRefreshTokenError('Refresh token expirado');
  }

  if (tokenData.within_grace && tokenData.current_access_token) {
    logger.info(
      `Refresh token revocado por rotación reciente (familia ${tokenData.family_id})`
    );
    return {
      ...tokenData,
      current_access_token: decryptCurrentAccessToken(
        tokenData.current_access_token
      ),
      isReplay: true,
    };
  }

  await revokeRefreshFamily(tokenData.family_id, 'reuse');
  logger.warn(
    `Refresh token revocado por reuso fuera de gracia (familia ${tokenData.family_id})`
  );
  throw createRefreshTokenError(
    'Refresh token revocado',
    REVOKED_REFRESH_TOKEN_CODE
  );
};

export const invalidateRefreshToken = async (
  refreshToken,
  { strict = false, reason = 'logout' } = {}
) => {
  try {
    const tokenHash = hashRefreshToken(refreshToken);
    const { rows } = await query(
      `SELECT family_id
       FROM public.refresh_token_families
       WHERE current_refresh_token = $1
       UNION ALL
       SELECT family_id
       FROM public.refresh_token_history
       WHERE token_hash = $2
       LIMIT 1`,
      [refreshToken, tokenHash]
    );
    const familyId = rows[0]?.family_id;
    if (familyId) {
      if (await revokeRefreshFamily(familyId, reason)) {
        logRevokedRefreshToken(reason, familyId);
      }
      return;
    }

    await query(
      `UPDATE public.refresh_tokens
       SET revoked = TRUE, revoked_at = NOW()
       WHERE token = $1`,
      [refreshToken]
    );
  } catch (error) {
    logger.error('Error invalidating refresh token:', error);
    if (strict) throw error;
  }
};

export const invalidateAllUserRefreshTokens = async (userId, userSource) => {
  try {
    await query(
      `UPDATE public.refresh_token_families
       SET revoked = TRUE,
           revoked_at = NOW(),
           revocation_reason = 'all_user_sessions'
       WHERE user_id = $1
         AND user_source = $2
         AND revoked = FALSE`,
      [userId, userSource]
    );
    await query(
      `UPDATE public.refresh_tokens 
       SET revoked = TRUE, revoked_at = NOW()
       WHERE user_id = $1 AND user_source = $2 AND revoked = FALSE`,
      [userId, userSource]
    );
  } catch (error) {
    logger.error('Error invalidating user refresh tokens:', error);
  }
};

const rotateRefreshToken = async (
  oldRefreshToken,
  tokenData,
  accessToken,
  newRefreshToken
) => {
  const expiresAt = new Date(jwt.decode(newRefreshToken).exp * 1000);
  const encryptedAccessToken = encryptCurrentAccessToken(accessToken);
  const { rows } = await query(
    `WITH rotated AS (
       UPDATE public.refresh_token_families
       SET current_refresh_token = $2,
           current_access_token = $3,
           expires_at = $4,
           rotated_at = NOW()
       WHERE family_id = $5
         AND current_refresh_token = $1
         AND revoked = FALSE
         AND expires_at > NOW()
       RETURNING family_id
     ),
     history_inserted AS (
       INSERT INTO public.refresh_token_history
         (token_hash, family_id, rotated_at)
       SELECT $6, family_id, NOW()
       FROM rotated
       ON CONFLICT (token_hash) DO NOTHING
       RETURNING family_id
     ),
     legacy_updated AS (
       UPDATE public.refresh_tokens rt
       SET token = $2,
           expires_at = $4,
           revoked = FALSE,
           revoked_at = NULL
       FROM rotated
       WHERE rt.token = $1
       RETURNING rt.user_id
     )
     SELECT family_id
     FROM rotated
     WHERE EXISTS (SELECT 1 FROM history_inserted)`,
    [
      oldRefreshToken,
      newRefreshToken,
      encryptedAccessToken,
      expiresAt,
      tokenData.family_id,
      hashRefreshToken(oldRefreshToken),
    ]
  );

  if (rows.length > 0) {
    return { token: accessToken, refreshToken: newRefreshToken };
  }

  const replayedToken = await verifyRefreshToken(oldRefreshToken);
  if (replayedToken.isReplay) {
    return {
      token: replayedToken.current_access_token,
      refreshToken: replayedToken.current_refresh_token,
    };
  }
  throw createRefreshTokenError();
};

export const refreshAccessToken = async (refreshToken, req) => {
  try {
    const refreshTokenPayload = jwt.verify(refreshToken, env.jwt.secret, {
      ignoreExpiration: true,
    });
    if (refreshTokenPayload.userSource === 'schema') {
      const tenantSchema = quoteTenantSchema(refreshTokenPayload.schemaName);
      if (tenantSchema) {
        const { rows } = await query(
          `SELECT is_active
           FROM ${tenantSchema}.users
           WHERE id = $1
           LIMIT 1`,
          [refreshTokenPayload.userId]
        );
        if (rows.length === 0 || rows[0].is_active !== true) {
          throw createInactiveUserError();
        }
      }
    }

    const tokenData = await verifyRefreshToken(refreshToken);
    if (tokenData.isReplay) {
      return {
        token: tokenData.current_access_token,
        refreshToken: tokenData.current_refresh_token,
      };
    }
    const hasBranchClaim = refreshTokenPayload.branchId !== null &&
      refreshTokenPayload.branchId !== undefined;
    const branchId = Number.isSafeInteger(refreshTokenPayload.branchId) && refreshTokenPayload.branchId > 0
      ? refreshTokenPayload.branchId
      : null;
    const hasEmissionPointClaim = refreshTokenPayload.emissionPointId !== null &&
      refreshTokenPayload.emissionPointId !== undefined;
    const emissionPointId = Number.isSafeInteger(refreshTokenPayload.emissionPointId) &&
      refreshTokenPayload.emissionPointId > 0
      ? refreshTokenPayload.emissionPointId
      : null;
    const hasBusinessClaim = refreshTokenPayload.businessId !== null &&
      refreshTokenPayload.businessId !== undefined;
    const requestedBusinessId = hasBusinessClaim
      ? refreshTokenPayload.businessId
      : null;

    let user = null;
    let newToken = null;
    let business = null;

    const rejectStaleContext = async message => {
      await invalidateRefreshToken(refreshToken, {
        strict: true,
        reason: 'stale_context',
      });
      const error = new Error(message);
      error.code = 'STALE_REFRESH_CONTEXT';
      throw error;
    };

    if (
      (hasBranchClaim && branchId === null) ||
      (hasEmissionPointClaim && emissionPointId === null) ||
      (hasBusinessClaim &&
        (typeof requestedBusinessId !== 'string' || !requestedBusinessId.trim()))
    ) {
      await rejectStaleContext('Invalid refresh context');
    }

    const validateRefreshBranch = async context => {
      try {
        await ensureRefreshBranchContext(context);
      } catch (error) {
        if (error.code === 'STALE_REFRESH_CONTEXT') {
          await invalidateRefreshToken(refreshToken, {
            strict: true,
            reason: 'stale_context',
          });
        }
        throw error;
      }
    };

    if (tokenData.user_source === 'public') {
      const result = await query(
        `SELECT u.id, u.email, u.first_name, u.last_name, u.is_active
         FROM public.users u
         WHERE u.id = $1`,
        [tokenData.user_id]
      );
      
      if (result.rows.length === 0 || result.rows[0].is_active !== true) {
        throw createInactiveUserError();
      }

      const membershipResult = await query(
        `SELECT b.id, b.slug, b.schema_name, bu.is_owner, r.code AS role_code
         FROM public.business_users bu
         JOIN public.businesses b ON b.id = bu.business_id
         LEFT JOIN public.roles r ON r.id = bu.role_id
         WHERE bu.user_id = $1
           AND bu.is_active = true
           AND b.is_active = true
         ORDER BY bu.is_owner DESC, b.name ASC`,
        [tokenData.user_id]
      );
      const memberships = membershipResult.rows;
      business = requestedBusinessId
        ? memberships.find(membership =>
          String(membership.id) === requestedBusinessId
        ) || null
        : memberships.length === 1
          ? memberships[0]
          : null;

      if (hasBusinessClaim && !business) {
        const inactiveMembership = await query(
          `SELECT 1
           FROM public.business_users
           WHERE user_id = $1
             AND business_id = $2
             AND is_active = FALSE
           LIMIT 1`,
          [tokenData.user_id, requestedBusinessId]
        );
        if (inactiveMembership.rows.length > 0) {
          throw createInactiveUserError();
        }
        await rejectStaleContext('Business membership is no longer active');
      }
      if ((branchId || emissionPointId) && !business) {
        await rejectStaleContext('Business context is required for branch refresh');
      }

      const isBusinessOwner = business
        ? business.is_owner === true
        : memberships.some(membership => membership.is_owner === true);
      if (business && !isBusinessOwner) {
        await assertActiveBranchAssignment(
          business.schema_name,
          tokenData.user_id
        );
      }

      if (branchId && business) {
        await validateRefreshBranch({
          userId: tokenData.user_id,
          businessId: business.id,
          schemaName: business.schema_name,
          branchId,
          emissionPointId,
          userType: business.is_owner ? 'owner' : 'employee',
        });
      } else if (emissionPointId) {
        await rejectStaleContext('Emission point context requires a branch');
      }

      const userType = isBusinessOwner
        ? 'owner'
        : (business ? 'employee' : (memberships.length > 0 ? 'employee' : 'business_user'));
      const roleCode = business?.role_code || (isBusinessOwner ? 'owner' : 'employee');
      user = result.rows[0];
      
      newToken = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType,
          role: isBusinessOwner ? 'owner' : business?.role_code,
          roleCode,
          ...(isBusinessOwner && { isOwner: true }),
          businessId: business?.id,
          businessSlug: business?.slug,
          schemaName: business?.schema_name,
          userSource: 'public',
          branchId,
          emissionPointId
        },
        env.jwt.secret,
        { expiresIn: '8h' }
      );

    } else if (tokenData.user_source === 'admin_idon') {
      const result = await query(
        `SELECT id, email, first_name, last_name, role, is_active
         FROM public.admin_users
         WHERE id = $1`,
        [tokenData.user_id]
      );

      if (result.rows.length === 0 || result.rows[0].is_active !== true) {
        throw createInactiveUserError();
      }

      user = result.rows[0];
      newToken = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType: 'admin_idon',
          role: user.role,
          roleCode: user.role || 'admin',
        },
        env.jwt.secret,
        { expiresIn: '8h' }
      );

    } else if (tokenData.user_source === 'schema') {
      if (!tokenData.schema_name) {
        throw new Error('Schema name requerido para usuario de schema');
      }

      const tenantSchema = quoteTenantSchema(tokenData.schema_name);
      if (!tenantSchema) {
        throw new Error('Schema name inválido para usuario de schema');
      }

      const result = await query(
        `SELECT id, email, first_name, last_name, is_active
         FROM ${tenantSchema}.users
         WHERE id = $1`,
        [tokenData.user_id]
      );
      
      if (result.rows.length === 0 || result.rows[0].is_active !== true) {
        throw createInactiveUserError();
      }
      
      user = result.rows[0];

      const businessResult = await query(
        `SELECT b.id, b.slug, b.name, b.schema_name
         FROM public.businesses b
         WHERE b.schema_name = $1 AND b.is_active = true`,
        [tokenData.schema_name]
      );

      business = businessResult.rows[0] || null;
      if (
        !business ||
        (hasBusinessClaim && String(business.id) !== requestedBusinessId)
      ) {
        await rejectStaleContext('Business membership is no longer active');
      }

      await assertActiveBranchAssignment(
        tokenData.schema_name,
        tokenData.user_id
      );

      if (branchId) {
        await validateRefreshBranch({
          userId: tokenData.user_id,
          businessId: business.id,
          schemaName: tokenData.schema_name,
          branchId,
          emissionPointId,
          userType: 'schema_employee',
        });
      } else if (emissionPointId) {
        await rejectStaleContext('Emission point context requires a branch');
      }

      newToken = jwt.sign(
        {
          userId: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          userType: 'schema_employee',
          businessId: business?.id,
          businessSlug: business?.slug,
          schemaName: tokenData.schema_name,
          userSource: 'schema',
          branchId,
          emissionPointId
        },
        env.jwt.secret,
        { expiresIn: '8h' }
      );

    } else {
      throw new Error('Fuente de usuario no soportada');
    }

    const newRefreshToken = signRefreshToken(
      tokenData.user_id,
      tokenData.user_source,
      tokenData.schema_name,
      branchId,
      emissionPointId,
      business?.id || null
    );

    return await rotateRefreshToken(
      refreshToken,
      tokenData,
      newToken,
      newRefreshToken
    );

  } catch (error) {
    if (
      error.code === INVALID_REFRESH_TOKEN_CODE ||
      error.code === REVOKED_REFRESH_TOKEN_CODE
    ) {
      throw error;
    }
    if (error.code === INACTIVE_USER_CODE) {
      await invalidateRefreshToken(refreshToken, { reason: 'inactive_user' });
      throw error;
    }
    if (error.code === NO_BRANCH_ASSIGNED_CODE) {
      await invalidateRefreshToken(refreshToken, {
        strict: true,
        reason: 'no_branch_assigned',
      });
      throw error;
    }
    if (error.code === 'STALE_REFRESH_CONTEXT') {
      throw error;
    }
    if (
      error.name === 'TokenExpiredError' ||
      error.name === 'JsonWebTokenError'
    ) {
      throw createRefreshTokenError(
        error.name === 'TokenExpiredError'
          ? 'Refresh token expirado'
          : 'Refresh token inválido'
      );
    }

    logger.error('Refresh access token error:', error);
    throw error;
  }
};