import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateInvoicePdfSubtotalBeforeDiscount,
  resolveInvoicePdfItems,
} from '../src/services/einvoicingService.js';

test('invoice PDF subtotal before discount sums quantity times unit price', () => {
  const items = [
    { cantidad: 20, unitPrice: 2.2, descuento: 15.84, lineTotal: 28.16 },
    { cantidad: 6, unitPrice: 17.47, descuento: 37.64, lineTotal: 67.18 },
  ];

  assert.equal(calculateInvoicePdfSubtotalBeforeDiscount(items), 148.82);
});

test('invoice PDF restores a line discount from stored net item subtotal', () => {
  const [item] = resolveInvoicePdfItems([{
    codigoPrincipal: 'P1',
    cantidad: 1,
    unitPrice: 100,
    descuento: 0,
    lineTotal: 90,
    ivaRate: 15,
    ivaValue: 13.5,
  }], [{
    qty: 1,
    unit_price: 100,
    subtotal: '90.00',
    iva_amount: '13.50',
  }], 10);

  assert.equal(item.descuento, 10);
  assert.equal(item.lineTotal, 90);
});

test('invoice PDF uses stored explicit line discounts if XML item data is incomplete', () => {
  const [item] = resolveInvoicePdfItems([{
    codigoPrincipal: 'P1',
    cantidad: 1,
    unitPrice: 100,
    descuento: 0,
    lineTotal: 0,
    ivaRate: 15,
    ivaValue: 0,
  }], [{
    qty: 1,
    unit_price: 100,
    subtotal: '100.00',
    discount_amount: '10.00',
    iva_amount: '15.00',
  }], 10);

  assert.equal(item.descuento, 10);
  assert.equal(item.lineTotal, 90);
  assert.equal(item.ivaValue, 13.5);
});

test('invoice PDF allocates total discount to items when stored details are unavailable', () => {
  const items = resolveInvoicePdfItems([
    { cantidad: 1, unitPrice: 50, descuento: 0, lineTotal: 0 },
    { cantidad: 1, unitPrice: 50, descuento: 0, lineTotal: 0 },
  ], [], 10);

  assert.deepEqual(items.map(item => item.descuento), [5, 5]);
  assert.deepEqual(items.map(item => item.lineTotal), [45, 45]);
});
