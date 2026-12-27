import { Router } from 'express';
import { getOwnerTree } from '../controllers/ownerTreeController.js';
import {
  downloadOwnerPlatformInvoicePdf,
  downloadOwnerPlatformInvoiceXml,
  getOwnerProfile,
  getOwnerBusinessAccount,
  listOwnerBusinesses
} from '../controllers/ownerAccountController.js';

const router = Router();

router.get('/tree', getOwnerTree);
router.get('/profile', getOwnerProfile);
router.get('/businesses', listOwnerBusinesses);
router.get('/businesses/:businessId/account', getOwnerBusinessAccount);
router.get(
  '/businesses/:businessId/billing/:billingHistoryId/invoice/pdf',
  downloadOwnerPlatformInvoicePdf
);
router.get(
  '/businesses/:businessId/billing/:billingHistoryId/invoice/xml',
  downloadOwnerPlatformInvoiceXml
);

export default router;
