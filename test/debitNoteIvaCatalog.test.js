import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SRI_IVA_CATALOG,
  calculateSriIva
} from '../src/services/einvoicingService.js';

test('catalogo IVA usa los codigos oficiales para ND', () => {
  assert.equal(SRI_IVA_CATALOG.IVA_0.code, 0);
  assert.equal(SRI_IVA_CATALOG.IVA_12_HISTORICO.code, 2);
  assert.equal(SRI_IVA_CATALOG.IVA_14_HISTORICO.code, 3);
  assert.equal(SRI_IVA_CATALOG.IVA_15.code, 4);
  assert.equal(SRI_IVA_CATALOG.IVA_5.code, 5);
  assert.equal(SRI_IVA_CATALOG.NO_OBJETO.code, 6);
  assert.equal(SRI_IVA_CATALOG.EXENTO.code, 7);
  assert.equal(SRI_IVA_CATALOG.IVA_8_DIFERENCIADO.code, 8);
  assert.equal(SRI_IVA_CATALOG.IVA_13.code, 10);
});

test('IVA 15% base 100 calcula 15', () => {
  const result = calculateSriIva(100, SRI_IVA_CATALOG.IVA_15);
  assert.deepEqual({ code: result.code, iva: result.iva, total: result.total }, { code: 4, iva: 15, total: 115 });
});

test('IVA 0% base 100 calcula 0', () => {
  const result = calculateSriIva(100, SRI_IVA_CATALOG.IVA_0);
  assert.deepEqual({ code: result.code, iva: result.iva, total: result.total }, { code: 0, iva: 0, total: 100 });
});

test('No objeto base 100 usa codigo 6 y IVA 0', () => {
  const result = calculateSriIva(100, SRI_IVA_CATALOG.NO_OBJETO);
  assert.deepEqual({ code: result.code, iva: result.iva, total: result.total }, { code: 6, iva: 0, total: 100 });
});

test('Exento base 100 usa codigo 7 y IVA 0', () => {
  const result = calculateSriIva(100, SRI_IVA_CATALOG.EXENTO);
  assert.deepEqual({ code: result.code, iva: result.iva, total: result.total }, { code: 7, iva: 0, total: 100 });
});

test('IVA diferenciado 8% base 100 calcula 8', () => {
  const result = calculateSriIva(100, SRI_IVA_CATALOG.IVA_8_DIFERENCIADO);
  assert.deepEqual({ code: result.code, iva: result.iva, total: result.total }, { code: 8, iva: 8, total: 108 });
});

test('ND mixta mantiene grupos separados', () => {
  const groups = [
    calculateSriIva(100, SRI_IVA_CATALOG.IVA_15),
    calculateSriIva(50, SRI_IVA_CATALOG.IVA_0),
    calculateSriIva(30, SRI_IVA_CATALOG.NO_OBJETO),
    calculateSriIva(20, SRI_IVA_CATALOG.EXENTO)
  ];
  assert.deepEqual(groups.map(item => [item.code, item.base, item.iva]), [
    [4, 100, 15],
    [0, 50, 0],
    [6, 30, 0],
    [7, 20, 0]
  ]);
  assert.equal(groups.reduce((sum, item) => sum + item.baseCents, 0), 20000);
  assert.equal(groups.reduce((sum, item) => sum + item.ivaCents, 0), 1500);
});
