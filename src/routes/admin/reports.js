import express from 'express';
import * as adminReportsService from '../../services/adminReportsService.js';

const router = express.Router();

router.get('/reports', async (req, res, next) => {
  try {
    res.json({ ok: true, data: await adminReportsService.listAdminReports() });
  } catch (error) {
    next(error);
  }
});

router.post('/reports/generate', async (req, res, next) => {
  try {
    const report = await adminReportsService.generateAdminReport(req.body, req.user?.id);
    res.status(201).json({ ok: true, data: report });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ ok: false, message: error.message });
    }
    next(error);
  }
});

router.get('/reports/:id/download', async (req, res, next) => {
  try {
    const file = await adminReportsService.getAdminReportFile(req.params.id);
    if (!file) return res.status(404).json({ ok: false, message: 'Reporte no encontrado.' });
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.buffer);
  } catch (error) {
    next(error);
  }
});

router.delete('/reports/:id', async (req, res, next) => {
  try {
    const deleted = await adminReportsService.deleteAdminReport(req.params.id);
    if (!deleted) return res.status(404).json({ ok: false, message: 'Reporte no encontrado.' });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

export default router;
