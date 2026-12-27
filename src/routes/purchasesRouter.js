import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';

const router = express.Router();

router.get('/by-day',
  authMiddleware,
  requireFeatureAction('purchases.orders', 'read'),
  async (req, res) => {
    const schema = await getSchemaName(req);
    const result = await query(
      `SELECT to_char(created_at, 'Dy') as day, SUM(total)::float as total
       FROM "${schema}".purchase_orders
       GROUP BY day
       ORDER BY MIN(created_at)`
    );
    res.json(result.rows);
  }
);

router.get('/',
  authMiddleware,
  requireFeatureAction('purchases.orders', 'read'),
  async (req, res) => {
    const schema = await getSchemaName(req);
    const result = await query(
      `SELECT * FROM "${schema}".purchase_orders ORDER BY created_at DESC`
    );
    res.json(result.rows);
  }
);

router.post('/',
  authMiddleware,
  requireFeatureAction('purchases.orders', 'create'),
  async (req, res) => {
    const schema = await getSchemaName(req);
    const {
      order_number,
      supplier_id,
      status = 'draft',
      subtotal,
      tax_amount,
      total,
      expected_at,
      received_at,
      notes
    } = req.body;
    const result = await query(
      `INSERT INTO "${schema}".purchase_orders
       (order_number, supplier_id, status, subtotal, tax_amount, total,
        expected_at, received_at, notes, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) RETURNING *`,
      [
        order_number,
        supplier_id,
        status,
        subtotal,
        tax_amount,
        total,
        expected_at,
        received_at,
        notes
      ]
    );
    res.json(result.rows[0]);
  }
);

router.get('/:id',
  authMiddleware,
  requireFeatureAction('purchases.orders', 'read'),
  async (req, res) => {
    const schema = await getSchemaName(req);
    const result = await query(
      `SELECT * FROM "${schema}".purchase_orders WHERE id=$1`,
      [req.params.id]
    );
    res.json(result.rows[0]);
  }
);

router.put('/:id',
  authMiddleware,
  requireFeatureAction('purchases.orders', 'update'),
  async (req, res) => {
    const schema = await getSchemaName(req);
    const { status, subtotal, tax_amount, total, expected_at, received_at, notes } = req.body;
    await query(
      `UPDATE "${schema}".purchase_orders
       SET status=$1, subtotal=$2, tax_amount=$3, total=$4,
           expected_at=$5, received_at=$6, notes=$7, updated_at=NOW()
       WHERE id=$8`,
      [
        status,
        subtotal,
        tax_amount,
        total,
        expected_at,
        received_at,
        notes,
        req.params.id
      ]
    );
    res.json({ success: true });
  }
);

router.delete('/:id',
  authMiddleware,
  requireFeatureAction('purchases.orders', 'delete'),
  async (req, res) => {
    const schema = await getSchemaName(req);
    await query(
      `DELETE FROM "${schema}".purchase_orders WHERE id=$1`,
      [req.params.id]
    );
    res.json({ success: true });
  }
);

export default router;
