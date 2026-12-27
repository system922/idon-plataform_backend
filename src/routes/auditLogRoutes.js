import { Router } from 'express';
import * as auditLogController from '../controllers/auditLogController.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';

const router = Router();

router.post('/', auditLogController.createAuditLog);
router.get('/', requireFeatureAction('core.audit_log', 'read'), auditLogController.listAuditLogs);

export default router;