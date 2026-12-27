import { Router } from 'express';
import * as ctrl from '../controllers/productosController.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';

const router = Router();

router.get('/', authMiddleware, requireFeatureAction('inventory.products', 'read'), ctrl.getAll);
router.get('/fiscal-rates', authMiddleware, requireFeatureAction('inventory.products', 'read'), ctrl.getFiscalRates);
router.get('/next-code', authMiddleware, requireFeatureAction('inventory.products', 'read'), ctrl.getNextCode);
router.get('/:id', authMiddleware, requireFeatureAction('inventory.products', 'read'), ctrl.getById);
router.post('/', authMiddleware, requireFeatureAction('inventory.products', 'create'), ctrl.create);
router.put('/:id', authMiddleware, requireFeatureAction('inventory.products', 'update'), ctrl.update);
router.delete('/:id', authMiddleware, requireFeatureAction('inventory.products', 'delete'), ctrl.remove);

export default router;