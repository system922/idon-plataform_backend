import { Router } from 'express';
import { businessOwnerMiddleware } from '../middleware/businessOwner.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import {
  createBusinessUser,
  listBusinessUsers,
  updateUserBranches
} from '../controllers/businessUsersController.js';

const router = Router();

router.get('/', businessOwnerMiddleware, listBusinessUsers);
router.post('/', businessOwnerMiddleware, createBusinessUser);
router.put('/:id/branches', requireFeatureAction('core.users', 'update'), updateUserBranches);

export default router;
