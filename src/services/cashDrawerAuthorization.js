import jwt from 'jsonwebtoken';

export function verifyCashDrawerAuthorization(token, {
  secret,
  userId,
  businessId,
}) {
  let grant;
  try {
    grant = jwt.verify(token || '', secret);
  } catch {
    const error = new Error('Vuelve a validar la autorización del jefe de caja');
    error.status = 403;
    throw error;
  }

  if (
    typeof userId !== 'string' ||
    !userId ||
    typeof businessId !== 'string' ||
    !businessId ||
    grant?.purpose !== 'cash_drawer_action' ||
    typeof grant.jti !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(grant.jti) ||
    grant.userId !== userId ||
    grant.businessId !== businessId
  ) {
    const error = new Error('Autorización de cajón inválida para esta sesión');
    error.status = 403;
    throw error;
  }

  return grant;
}
