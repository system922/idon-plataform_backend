import { query } from '../config/database.js';
import { errorResponse, successResponse } from '../utils/response.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';

export async function getOwnerTree(req, res, next) {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json(errorResponse('Authentication required', 401));
  }

  const hasOwnerIdentity = req.user?.isOwner === true ||
    [req.user?.roleCode, req.user?.role, req.user?.userType]
      .some(role => typeof role === 'string' && role.toLowerCase() === 'owner');

  try {
    const { rows: businesses } = await query(
      `SELECT
         b.id,
         b.name,
         b.slug,
         b.schema_name,
         b.is_active,
         latest_subscription.status AS subscription_status,
         latest_subscription.suspended_at AS subscription_suspended_at
       FROM public.business_users bu
       JOIN public.businesses b ON b.id = bu.business_id
       LEFT JOIN LATERAL (
         SELECT s.status, s.suspended_at
         FROM public.subscriptions s
         WHERE s.business_id = b.id
         ORDER BY s.created_at DESC
         LIMIT 1
       ) latest_subscription ON TRUE
       WHERE bu.user_id = $1
         AND bu.is_owner = TRUE
         AND bu.is_active = TRUE
       ORDER BY b.name`,
      [userId]
    );

    if (businesses.length === 0) {
      if (!hasOwnerIdentity) {
        return res.status(403).json(errorResponse('Owner access required', 403));
      }
      return res.json(successResponse([], 'Owner business tree listed'));
    }

    const tree = await Promise.all(businesses.map(async business => {
      const isSuspended =
        business.subscription_status === 'suspended' ||
        business.subscription_status === 'inactive';
      const isInactive = business.is_active === false;
      if (!business.schema_name || isSuspended || isInactive) {
        return {
          id: business.id,
          name: business.name,
          slug: business.slug,
          schemaName: null,
          businessStatus: isSuspended ? 'suspended' : isInactive ? 'inactive' : 'active',
          subscriptionStatus: business.subscription_status,
          isSuspended,
          isAccessBlocked: isSuspended || isInactive,
          suspensionReason: null,
          suspendedAt: business.subscription_suspended_at || null,
          branches: [],
        };
      }

      const schema = quoteTenantSchema(business.schema_name);
      if (!schema) {
        throw new Error(`Invalid tenant schema for business ${business.id}`);
      }

      const { rows: branches } = await query(
        `SELECT
           b.id,
           b.code,
           b.name,
           COALESCE(
             jsonb_agg(
               jsonb_build_object(
                 'id', ep.id,
                 'code', ep.code,
                 'description', ep.description,
                 'is_default', ep.is_default
               )
               ORDER BY ep.code
             ) FILTER (WHERE ep.id IS NOT NULL),
             '[]'::jsonb
           ) AS emission_points
         FROM ${schema}.branches b
         LEFT JOIN ${schema}.emission_points ep
           ON ep.branch_id = b.id
          AND ep.active = TRUE
         WHERE b.active = TRUE
         GROUP BY b.id, b.code, b.name
         ORDER BY b.name`,
        []
      );

      return {
        id: business.id,
        name: business.name,
        slug: business.slug,
        schemaName: business.schema_name,
        businessStatus: isSuspended ? 'suspended' : isInactive ? 'inactive' : 'active',
        subscriptionStatus: business.subscription_status,
        isSuspended,
        isAccessBlocked: isSuspended || isInactive,
        suspensionReason: null,
        suspendedAt: business.subscription_suspended_at || null,
        branches: branches.map(branch => {
          const { emission_points: emissionPoints, ...branchData } = branch;
          return { ...branchData, emissionPoints };
        })
      };
    }));

    const response = successResponse(tree, 'Owner business tree listed');
    return res.json(response);
  } catch (error) {
    return next(error);
  }
}

