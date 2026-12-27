import express from 'express';
import * as accountingController from '../controllers/accountingReceivable.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';

const router = express.Router();

// ─── Rutas legacy (ordenes) ─────────────────────────────────
router.get('/receivable',
  requireFeatureAction('accounting.receivable', 'read'),
  accountingController.getReceivableListLegacy);
router.get('/receivable/:id',
  requireFeatureAction('accounting.receivable', 'read'),
  accountingController.getReceivableDetailLegacy);
router.post('/receivable/:id/register-payment',
  requireFeatureAction('accounting.receivable', 'update'),
  accountingController.registerPaymentLegacy);

// ─── Crear cuenta por cobrar desde orden ─────────────
router.post('/create-from-order',
  requireFeatureAction('accounting.receivable', 'create'),
  accountingController.createReceivableFromOrder);

// ─── Rutas para accounts_receivable (usadas por AccountingReceivablePage) ──
router.get('/receivables',
  requireFeatureAction('accounting.receivable', 'read'),
  accountingController.listReceivables);
router.get('/receivables/export',
  requireFeatureAction('accounting.receivable', 'read'),
  accountingController.exportReceivablesCSV);
router.post('/receivables',
  requireFeatureAction('accounting.receivable', 'create'),
  accountingController.createReceivable);
router.put('/receivables/:id',
  requireFeatureAction('accounting.receivable', 'update'),
  accountingController.updateReceivable);
router.delete('/receivables/:id',
  requireFeatureAction('accounting.receivable', 'delete'),
  accountingController.deleteReceivable);
router.get('/receivables/:id/payments',
  requireFeatureAction('accounting.receivable', 'read'),
  accountingController.getReceivablePayments);
router.post('/receivables/:id/payments',
  requireFeatureAction('accounting.receivable', 'update'),
  accountingController.addPaymentToReceivableCommon);

// ─── Clientes para el módulo de contabilidad ─────────────────
router.get('/customers',
  requireFeatureAction('accounting.receivable', 'read'),
  accountingController.listAccountingCustomers);
router.post('/customers',
  requireFeatureAction('accounting.receivable', 'create'),
  accountingController.createAccountingCustomer);
router.put('/customers/:id',
  requireFeatureAction('accounting.receivable', 'update'),
  accountingController.updateAccountingCustomer);
router.delete('/customers/:id',
  requireFeatureAction('accounting.receivable', 'delete'),
  accountingController.deleteAccountingCustomer);

export default router;