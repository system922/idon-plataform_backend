import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeCreditNoteReturnItems,
  formatCreditNoteReturnHistoryEntry,
  generateCustomerCreditVoucherCode,
  hashCustomerCreditVoucherCode,
  resolveProductIdByBarcode
} from '../src/services/customerCreditVoucherService.js';

test('return items recover product_id from the original invoice snapshot', () => {
  const items = normalizeCreditNoteReturnItems({
    items: JSON.stringify([{ source_index: 1, description: 'Producto devuelto' }]),
    invoice_snapshot: JSON.stringify({
      items: [{ product_id: 'other-product' }, { productId: 'original-product' }]
    })
  });

  assert.equal(items[0].product_id, 'original-product');
});

test('return items prefer an existing product id in the credit note', () => {
  const items = normalizeCreditNoteReturnItems({
    items: [{ productId: 'credit-note-product', source_index: 0 }],
    invoice_snapshot: { items: [{ product_id: 'invoice-product' }] }
  });

  assert.equal(items[0].product_id, 'credit-note-product');
});

test('return history returns a printable code without exposing its stored hash', () => {
  const secret = 'test-secret-for-credit-voucher-history-0001';
  const previousSecret = process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
  process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = secret;
  const voucherId = '4d9b404b-0f3e-4e77-8f04-6386f7431120';
  const code = generateCustomerCreditVoucherCode(voucherId, secret);

  try {
    const entry = formatCreditNoteReturnHistoryEntry({
      return_id: 'return-id',
      credit_note_id: 12,
      invoice_id: 'invoice-id',
      return_total: '5.00',
      return_status: 'completed',
      reason: 'Producto devuelto',
      created_at: '2026-12-26T10:00:00.000Z',
      warehouse_id: 4,
      warehouse_name: 'Bodega principal',
      voucher_id: voucherId,
      voucher_amount: '5.00',
      voucher_status: 'active',
      code_hash: hashCustomerCreditVoucherCode(code),
      items: JSON.stringify([{ description: 'Producto', quantity: '1' }])
    });

    assert.equal(entry.return.id, 'return-id');
    assert.equal(entry.voucher.code, code);
    assert.equal(entry.items[0].description, 'Producto');
    assert.equal(Object.hasOwn(entry.voucher, 'code_hash'), false);
  } finally {
    if (previousSecret === undefined) delete process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
    else process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = previousSecret;
  }
});

test('barcode resolution requires one exact active product match', async () => {
  const client = {
    async query(sql, params) {
      assert.match(sql, /WHERE barcode = \$1 AND is_active = TRUE/);
      assert.match(sql, /LIMIT 2/);
      assert.deepEqual(params, ['8655575507663']);
      return { rows: [{ id: 'inventory-product-id' }] };
    }
  };

  assert.equal(
    await resolveProductIdByBarcode(client, 'tenant_test', '8655575507663'),
    'inventory-product-id'
  );
});

test('barcode resolution rejects missing and ambiguous matches', async () => {
  const missingClient = { query: async () => ({ rows: [] }) };
  const ambiguousClient = { query: async () => ({ rows: [{ id: 'one' }, { id: 'two' }] }) };

  await assert.rejects(
    resolveProductIdByBarcode(missingClient, 'tenant_test', '8655575507663'),
    /No existe un producto activo/
  );
  await assert.rejects(
    resolveProductIdByBarcode(ambiguousClient, 'tenant_test', '8655575507663'),
    /asociado a varios productos/
  );
});
