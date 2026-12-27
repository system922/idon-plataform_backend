export const INACTIVE_USER_CODE = 'BUSINESS_USER_INACTIVE';
export const INACTIVE_USER_MESSAGE =
  'Tu usuario está inhabilitado por el momento y no podrá iniciar sesión. Contacta al administrador para reactivar tu acceso.';

export function createInactiveUserError() {
  const error = new Error(INACTIVE_USER_MESSAGE);
  error.code = INACTIVE_USER_CODE;
  error.status = 403;
  error.statusCode = 403;
  return error;
}
