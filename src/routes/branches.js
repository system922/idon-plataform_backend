import { Router } from 'express';
import { businessOwnerMiddleware } from '../middleware/businessOwner.js';
import {
  createBranch,
  createEmissionPoint,
  deactivateBranch,
  deactivateEmissionPoint,
  listBranches,
  listEmissionPointSequences,
  listEmissionPoints,
  updateBranch,
  updateEmissionPointSequence,
  updateEmissionPoint
} from '../controllers/branchesController.js';

const router = Router();

router.use(businessOwnerMiddleware);

router.get('/', listBranches);
router.post('/', createBranch);
router.put('/:id', updateBranch);
router.delete('/:id', deactivateBranch);

router.get('/:branchId/emission-points', listEmissionPoints);
router.get('/:branchId/emission-points/:id/sequences', listEmissionPointSequences);
router.put('/:branchId/emission-points/:id/sequences/:sequenceId', updateEmissionPointSequence);
router.post('/:branchId/emission-points', createEmissionPoint);
router.put('/:branchId/emission-points/:id', updateEmissionPoint);
router.delete('/:branchId/emission-points/:id', deactivateEmissionPoint);

export default router;
