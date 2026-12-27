import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { validateUniqueEmail } from '../middleware/validateUserUniqueness.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import * as userController from '../controllers/userController.js';

const router = Router();

// GET    /api/core/users
router.get('/', authMiddleware, requireFeatureAction('core.users', 'read'), userController.getUsers);

// GET    /api/core/users/:id
router.get('/:id', authMiddleware, requireFeatureAction('core.users', 'read'), userController.getUser);

// POST   /api/core/users - CON VALIDACIÓN DE EMAIL
router.post('/', authMiddleware, requireFeatureAction('core.users', 'create'), validateUniqueEmail, userController.createUser);

// PUT    /api/core/users/:id - CON VALIDACIÓN DE EMAIL
router.put('/:id', authMiddleware, requireFeatureAction('core.users', 'update'), validateUniqueEmail, userController.updateUser);

// DELETE /api/core/users/:id
router.delete('/:id', authMiddleware, requireFeatureAction('core.users', 'delete'), userController.deleteUser);

export default router;