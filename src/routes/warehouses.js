import { Router } from 'express';
import { businessOwnerMiddleware } from '../middleware/businessOwner.js';
import {
  createWarehouse,
  getCentralWarehouse,
  getWarehouse,
  listWarehouses,
  setWarehouseStatus,
  updateWarehouse
} from '../controllers/warehousesController.js';

const router = Router();

router.use(businessOwnerMiddleware);

router.get('/', listWarehouses);
router.get('/central', getCentralWarehouse);
router.post('/', createWarehouse);
router.get('/:id', getWarehouse);
router.put('/:id', updateWarehouse);
router.patch('/:id/status', setWarehouseStatus);

export default router;
