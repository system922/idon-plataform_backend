import express from 'express';
import * as expenseController from '../controllers/expenseController.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireAnyFeatureAction } from '../middleware/requireFeatureAction.js';

const router = express.Router();
const expenseActionByMethod = {
  GET: 'read',
  HEAD: 'read',
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete'
};
router.use(authMiddleware, (req, res, next) =>
  requireAnyFeatureAction(
    ['accounting.expenses', 'purchases.history'],
    expenseActionByMethod[req.method] || 'read'
  )(req, res, next)
);

router.get('/',          expenseController.getAllExpenses);      // soporta fechas, categoría, sucursal y punto de emisión
router.get('/filter-options', expenseController.getExpenseFilterOptions);
router.get('/date/:date', expenseController.getExpensesByDate);
router.get('/purchases-by-day', expenseController.getPurchasesTotalByDay);
router.get('/dashboard/summary', expenseController.getExpensesSummaryForDashboard);
router.post('/',         expenseController.createExpense);
router.put('/:id',       expenseController.updateExpense);
router.delete('/:id',    expenseController.deleteExpense);

export default router;