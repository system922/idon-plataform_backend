import { query } from '../config/database.js';
import { errorResponse } from '../utils/response.js';

export function createBusinessOwnerMiddleware(dbQuery = query) {
  return async function businessOwnerMiddleware(req, res, next) {
    const userId = req.user?.userId;
    const businessId = req.businessId;

    if (!userId) {
      return res.status(401).json(errorResponse('Authentication required', 401));
    }
    if (!businessId) {
      return res.status(403).json(errorResponse('Business context required', 403));
    }

    try {
      const { rows } = await dbQuery(
        `SELECT 1
         FROM public.business_users
         WHERE user_id = $1
           AND business_id = $2
           AND is_owner = TRUE
           AND is_active = TRUE
         LIMIT 1`,
        [userId, businessId]
      );

      if (rows.length === 0) {
        return res.status(403).json(errorResponse('Business owner access required', 403));
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export const businessOwnerMiddleware = createBusinessOwnerMiddleware();
