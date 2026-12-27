import { Router } from 'express';
import * as ctrl from '../controllers/roleController.js';
import {
  requireFeatureAction,
  requireTenantRoleAdmin,
} from '../middleware/requireFeatureAction.js';

const router = Router();

router.use(requireTenantRoleAdmin);
router.get('/', requireFeatureAction('core.roles', 'read'), ctrl.getAll);
router.get('/:id', requireFeatureAction('core.roles', 'read'), ctrl.getById);
router.post('/', requireFeatureAction('core.roles', 'create'), ctrl.create);
router.put('/:id', requireFeatureAction('core.roles', 'update'), ctrl.update);
router.delete('/:id', requireFeatureAction('core.roles', 'delete'), ctrl.remove);

export default router;