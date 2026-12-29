import { Router } from 'express';
import {
  createContainer,
  adjustDistributorBalance,
  collectRoute,
  createRoute,
  createSale,
  deactivateContainer,
  getDistributorBonusHistory,
  getDistributorBonusSettings,
  getOverview,
  getRouteOptions,
  getRouteDetails,
  getRouteCheckout,
  getOrCreateContainerForProduct,
  getCustomerBalance,
  getSettings,
  listBalances,
  listBalanceAdjustmentOptions,
  listDistributorBonuses,
  listContainers,
  listRoutes,
  listRouteDeliveries,
  listRouteWarehouses,
  returnContainers,
  settleRoute,
  redeemDistributorBonus,
  updateContainer,
  updateRouteDelivery,
  updateSettings,
  updateDistributorBonusSettings,
  writeOffContainers
} from '../controllers/waterDistributionController.js';
import { branchContextMiddleware } from '../middleware/auth.js';
import { cashContextMiddleware } from '../middleware/cashContext.js';
import {
  requireAnyFeatureAction,
  requireFeatureAction
} from '../middleware/requireFeatureAction.js';

const router = Router();

function branchContextOrOwner(req, res, next) {
  const branchId = Number(req.user?.branchId);
  if (Number.isSafeInteger(branchId) && branchId > 0) {
    return branchContextMiddleware(req, res, next);
  }

  const role = req.user?.roleCode || req.user?.role || req.user?.userType || '';
  if (
    req.user?.isOwner === true ||
    req.user?.is_owner === true ||
    String(role).toLowerCase() === 'owner'
  ) {
    return next();
  }

  return branchContextMiddleware(req, res, next);
}

router.get(
  '/overview',
  branchContextOrOwner,
  requireFeatureAction('core.dashboardactivos_retornables', 'read'),
  getOverview
);

router.use(branchContextMiddleware);

router.get(
  '/settings',
  requireAnyFeatureAction(['core.dashboardactivos_retornables', 'activos_retornables.rutas'], 'read'),
  getSettings
);
router.get(
  '/route-options',
  requireFeatureAction('activos_retornables.rutas', 'read'),
  getRouteOptions
);
router.put(
  '/settings',
  requireAnyFeatureAction(['core.dashboardactivos_retornables', 'activos_retornables.rutas'], 'update'),
  updateSettings
);

router.get(
  '/containers',
  requireAnyFeatureAction(['inventory.products', 'activos_retornables.rutas'], 'read'),
  listContainers
);
router.get(
  '/warehouses',
  requireAnyFeatureAction(['inventory.products', 'activos_retornables.rutas'], 'read'),
  listRouteWarehouses
);
router.post('/containers/from-product', requireFeatureAction('inventory.products', 'create'), getOrCreateContainerForProduct);
router.post('/containers', requireFeatureAction('inventory.products', 'create'), createContainer);
router.put('/containers/:id', requireFeatureAction('inventory.products', 'update'), updateContainer);
router.delete('/containers/:id', requireFeatureAction('inventory.products', 'delete'), deactivateContainer);

router.get('/balances', requireFeatureAction('accounting.receivable', 'read'), listBalances);
router.get(
  '/balances/adjustment-options',
  requireFeatureAction('accounting.receivable', 'read'),
  listBalanceAdjustmentOptions
);
router.get('/balances/:customerId', requireFeatureAction('accounting.receivable', 'read'), getCustomerBalance);
router.post(
  '/balances/:customerId/adjustment',
  requireFeatureAction('accounting.receivable', 'update'),
  adjustDistributorBalance
);
router.post('/balances/:customerId/return', requireFeatureAction('accounting.receivable', 'update'), returnContainers);
router.post('/balances/:customerId/write-off', requireFeatureAction('accounting.receivable', 'update'), writeOffContainers);

router.get('/bonuses/settings', getDistributorBonusSettings);
router.put('/bonuses/settings', updateDistributorBonusSettings);
router.get('/bonuses', listDistributorBonuses);
router.get('/bonuses/:customerId/history', getDistributorBonusHistory);
router.post('/bonuses/:customerId/redeem', redeemDistributorBonus);

router.get(
  '/routes',
  requireAnyFeatureAction(['routes.planning', 'activos_retornables.rutas'], 'read'),
  listRoutes
);
router.post(
  '/routes',
  requireAnyFeatureAction(['routes.planning', 'activos_retornables.rutas'], 'create'),
  createRoute
);
router.get(
  '/routes/:routeId/deliveries',
  requireAnyFeatureAction(['routes.history', 'activos_retornables.rutas'], 'read'),
  listRouteDeliveries
);
router.put(
  '/routes/:routeId/deliveries/:deliveryId',
  requireAnyFeatureAction(['routes.history', 'activos_retornables.rutas'], 'update'),
  updateRouteDelivery
);
router.get(
  '/routes/:routeId/details',
  requireAnyFeatureAction(['routes.history', 'activos_retornables.rutas'], 'read'),
  getRouteDetails
);
router.get(
  '/routes/:routeId/checkout',
  requireAnyFeatureAction(['pos.sales', 'activos_retornables.rutas'], 'read'),
  getRouteCheckout
);
router.post(
  '/routes/:routeId/settle',
  requireAnyFeatureAction(['routes.history', 'activos_retornables.rutas'], 'update'),
  settleRoute
);
router.post(
  '/routes/:routeId/collect',
  cashContextMiddleware,
  requireAnyFeatureAction(['pos.sales', 'activos_retornables.rutas'], 'create'),
  collectRoute
);
router.post(
  '/sales',
  cashContextMiddleware,
  requireAnyFeatureAction(['pos.sales', 'activos_retornables.rutas'], 'create'),
  createSale
);

export default router;
