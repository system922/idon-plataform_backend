/**
 * Socket.IO rooms are derived from validated tenant and branch context.
 * Branch and emission-point ids are tenant-local, so their room names include
 * the validated business id to prevent collisions between tenants.
 */

import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import { query } from './config/database.js';
import { verifyToken } from './services/authService.js';
import env from './config/env.js';
import { resolveTenantContext } from './utils/tenantHelper.js';
import { validateBranchContext } from './utils/branchContext.js';
import logger from './utils/logger.js';
import { realtimeEntities, realtimeEventName } from './config/realtimeCatalog.js';

let io = null;

const userRoom = userId => `user:${userId}`;
const businessRoom = businessId => `business:${businessId}`;
const businessUserRoom = (businessId, userId) => `business-user:${businessId}:${userId}`;
const branchRoom = (businessId, branchId) => `branch:${businessId}:${branchId}`;
const cashRoom = (businessId, emissionPointId) => `cash:${businessId}:${emissionPointId}`;

function parseContextId(value) {
  if (value === undefined || value === null) return { present: false, value: null };
  const parsed = Number(value);
  return {
    present: true,
    value: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null,
  };
}

function attachEventId(payload) {
  const eventId = payload?.eventId || randomUUID();
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...payload, eventId }
    : { data: payload, eventId };
}

function readCookie(cookieHeader, cookieName) {
  for (const part of String(cookieHeader || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== cookieName) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function createSocketAuthMiddleware({
  tokenVerifier = verifyToken,
  tenantResolver = resolveTenantContext,
  branchValidator = validateBranchContext,
  activeUserValidator = async (userId, userType) => {
    const { rows } = await query(
      `SELECT is_active
       FROM public.users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );
    if (rows.length) return rows[0].is_active === true;
    return userType === 'schema_employee';
  },
} = {}) {
  return async (socket, next) => {
  const bearerToken = socket.handshake.auth?.token;
  const cookieToken = readCookie(
    socket.handshake.headers?.cookie,
    'idon_access_token'
  );
  const token = typeof bearerToken === 'string' && bearerToken
    ? bearerToken
    : cookieToken;
    if (typeof token !== 'string' || !token) {
    return next(new Error('Token de sesión requerido'));
    }

    let decoded;
    try {
      decoded = tokenVerifier(token);
    } catch {
      return next(new Error('Token inválido'));
    }

    const userId = decoded.userId || decoded.id;
    const tokenBusinessId = decoded.businessId || decoded.business_id;
    if (!userId || !tokenBusinessId) {
      return next(new Error('Contexto de negocio requerido'));
    }

    const businessId = tokenBusinessId;

    try {
      const tenantContext = await tenantResolver({
        user: {
          userId,
          businessId: tokenBusinessId,
          userType: decoded.userType,
          isOwner: decoded.isOwner === true,
          schemaName: decoded.schemaName || null,
        },
        headers: {},
      });

      if (!await activeUserValidator(userId, decoded.userType)) {
        return next(new Error('Usuario inactivo'));
      }

      const branchClaim = parseContextId(decoded.branchId);
      const emissionPointClaim = parseContextId(decoded.emissionPointId);

      if (
        (branchClaim.present && branchClaim.value === null) ||
        (emissionPointClaim.present && emissionPointClaim.value === null) ||
        (emissionPointClaim.value !== null && branchClaim.value === null)
      ) {
        return next(new Error('Contexto de sucursal o caja inválido'));
      }

      let validatedBranchId = null;
      let validatedEmissionPointId = null;
      if (branchClaim.value !== null) {
        const validation = await branchValidator({
          userId,
          businessId: tenantContext.businessId,
          schemaName: tenantContext.schemaName,
          branchId: branchClaim.value,
          emissionPointId: emissionPointClaim.value,
          userType: decoded.userType,
        });
        if (!validation.valid) {
          return next(new Error('Acceso a sucursal o caja denegado'));
        }
        validatedBranchId = validation.branchId;
        validatedEmissionPointId = validation.emissionPointId;
      }

      socket.user = decoded;
      socket.userId = userId;
      socket.businessId = tenantContext.businessId;
      socket.branchId = validatedBranchId;
      socket.emissionPointId = validatedEmissionPointId;
      next();
    } catch (error) {
      if (error.status === 403) {
        return next(new Error('Acceso al negocio denegado'));
      }

      logger.error(
        { userId, businessId, err: error },
        '[SOCKET] No se pudo validar el contexto del negocio'
      );
      next(new Error('No se pudo validar el acceso al negocio'));
    }
  };
}

export function getAuthorizedSocketRooms({ userId, businessId, branchId, emissionPointId }) {
  if (!userId || !businessId) {
    throw new Error('Socket requires a validated user and business context');
  }
  if (
    branchId != null &&
    (!Number.isSafeInteger(Number(branchId)) || Number(branchId) <= 0)
  ) {
    throw new Error('Socket requires a valid branch context');
  }
  if (
    emissionPointId != null &&
    (!Number.isSafeInteger(Number(emissionPointId)) || Number(emissionPointId) <= 0)
  ) {
    throw new Error('Socket requires a valid emission-point context');
  }

  const rooms = [
    userRoom(userId),
    businessUserRoom(businessId, userId),
    businessRoom(businessId),
  ];
  if (branchId !== null && branchId !== undefined) {
    rooms.push(branchRoom(businessId, Number(branchId)));
  }
  if (emissionPointId !== null && emissionPointId !== undefined) {
    if (branchId === null || branchId === undefined) {
      throw new Error('Emission-point room requires a validated branch');
    }
    rooms.push(cashRoom(businessId, Number(emissionPointId)));
  }
  return rooms;
}

export function joinAuthorizedSocketRooms(socket) {
  const rooms = getAuthorizedSocketRooms(socket);
  for (const room of rooms) socket.join(room);
  return rooms;
}

function emitToRoom(room, event, payload) {
  if (!io) return;
  io.to(room).emit(event, attachEventId(payload));
}

export function initSocket(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        return env.corsOrigin.includes(origin)
          ? callback(null, true)
          : callback(new Error(`CORS socket: origen ${origin} no permitido`));
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  io.use(createSocketAuthMiddleware());

  io.on('connection', socket => {
    const rooms = joinAuthorizedSocketRooms(socket);
    logger.info(
      { socketId: socket.id, rooms },
      '[SOCKET] Cliente conectado a rooms autorizadas'
    );

    socket.on('disconnect', reason => {
      logger.info({ socketId: socket.id, reason }, '[SOCKET] Cliente desconectado');
    });
  });

  logger.info('[SOCKET] Socket.io inicializado');
  return io;
}

export function disconnectUserSockets(userId, businessId = null) {
  if (!io || !userId) return;
  io.in(businessId ? businessUserRoom(businessId, userId) : userRoom(userId))
    .disconnectSockets(true);
}

export function disconnectBranchSockets(businessId, branchId) {
  const normalizedBranchId = Number(branchId);
  if (!io || !businessId || !Number.isSafeInteger(normalizedBranchId) || normalizedBranchId <= 0) return;
  io.in(branchRoom(businessId, normalizedBranchId)).disconnectSockets(true);
}

export function disconnectEmissionPointSockets(businessId, emissionPointId) {
  const normalizedEmissionPointId = Number(emissionPointId);
  if (
    !io ||
    !businessId ||
    !Number.isSafeInteger(normalizedEmissionPointId) ||
    normalizedEmissionPointId <= 0
  ) return;
  io.in(cashRoom(businessId, normalizedEmissionPointId)).disconnectSockets(true);
}

/** Returns the singleton (null if Socket.IO has not been initialized). */
export function getIO() {
  return io;
}

/** Emits a minimal/deduplicatable event to all validated sockets in a business. */
export function emitToBusiness(businessId, event, payload) {
  if (!businessId) {
    logger.warn({ event }, '[SOCKET] Se omitió un evento sin businessId');
    return;
  }
  emitToRoom(businessRoom(businessId), event, payload);
}

/** Emits to one authenticated user within a validated business room. */
export function emitToBusinessUser(businessId, userId, event, payload) {
  if (!businessId || !userId) {
    logger.warn({ event }, '[SOCKET] Se omitió un evento sin businessId o userId');
    return;
  }
  emitToRoom(businessUserRoom(businessId, userId), event, payload);
}

/** Emits to a tenant-qualified branch room; callers must use validated context. */
export function emitToBranch(businessId, branchId, event, payload) {
  const normalizedBranchId = Number(branchId);
  if (!businessId || !Number.isSafeInteger(normalizedBranchId) || normalizedBranchId <= 0) {
    logger.warn({ businessId, branchId, event }, '[SOCKET] Se omitió un evento sin sucursal válida');
    return;
  }
  emitToRoom(branchRoom(businessId, normalizedBranchId), event, payload);
}

/** Emits to a tenant-qualified cash/emission-point room. */
export function emitToEmissionPoint(businessId, emissionPointId, event, payload) {
  const normalizedEmissionPointId = Number(emissionPointId);
  if (
    !businessId ||
    !Number.isSafeInteger(normalizedEmissionPointId) ||
    normalizedEmissionPointId <= 0
  ) {
    logger.warn(
      { businessId, emissionPointId, event },
      '[SOCKET] Se omitió un evento sin punto de emisión válido'
    );
    return;
  }
  emitToRoom(cashRoom(businessId, normalizedEmissionPointId), event, payload);
}

export function emitRealtimeOperation({
  businessId,
  branchId = null,
  branchIds = [],
  emissionPointId = null,
  operation,
  action,
  entities = null,
  context = {},
  eventId: suppliedEventId = null
}) {
  if (!businessId) return;
  const operationEntities = entities && Array.isArray(entities)
    ? entities
    : realtimeEntities(operation);
  const eventId = suppliedEventId || randomUUID();
  const normalizedBranchIds = [...new Set([
    ...(branchId == null ? [] : [branchId]),
    ...(Array.isArray(branchIds) ? branchIds : []),
  ].map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];

  operationEntities.forEach(entity => {
    const payload = {
      eventId,
      entity,
      action,
      branchId: branchId == null ? undefined : Number(branchId),
      emissionPointId: emissionPointId == null ? undefined : Number(emissionPointId),
      ...context
    };
    emitToBusiness(businessId, 'data_changed', payload);
    normalizedBranchIds.forEach(id => emitToBranch(businessId, id, 'data_changed', payload));
    if (emissionPointId) {
      emitToEmissionPoint(businessId, emissionPointId, 'data_changed', payload);
    }
  });
  const eventName = realtimeEventName(operation);
  if (eventName) {
    const payload = {
      ...context,
      eventId,
      businessId,
      action,
      branchIds: normalizedBranchIds,
    };
    emitToBusiness(businessId, eventName, payload);
    normalizedBranchIds.forEach(id => emitToBranch(businessId, id, eventName, payload));
  }
  return eventId;
}
