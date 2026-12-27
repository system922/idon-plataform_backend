import env from '../config/env.js';
import { errorResponse } from '../utils/response.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function cookieCsrfMiddleware(req, res, next) {
  if (
    env.authCookie.sameSite !== 'none' ||
    SAFE_METHODS.has(req.method.toUpperCase())
  ) {
    return next();
  }

  if (req.get('x-idon-request') === '1') {
    return next();
  }

  return res.status(403).json(errorResponse(
    'Falta el encabezado de protección CSRF',
    403
  ));
}
