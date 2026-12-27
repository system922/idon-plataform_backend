import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSriAccessKeyMatchesInvoiceNumber,
  formatSriInvoiceNumber,
  getEmissionPointForInvoice,
  getInvoiceIssuerFields,
  parseFacturaFromXml
} from '../src/services/einvoicingService.js';

test('formats SRI invoice number with the selected establishment and emission point', () => {
  assert.deepEqual(
    formatSriInvoiceNumber('1', '3', 1),
    {
      estab: '001',
      ptoEmi: '003',
      secuencial: '000000001',
      invoiceNumber: '001-003-000000001'
    }
  );
});

test('rejects invalid codes and sequences outside the SRI widths', () => {
  assert.throws(() => formatSriInvoiceNumber('', '3', 1), /Establishment code/);
  assert.throws(() => formatSriInvoiceNumber('1', '1000', 1), /Emission point code/);
  assert.throws(() => formatSriInvoiceNumber('1', '3', 1000000000), /9-digit range/);
});

test('validates that the generated 49-digit access key contains the invoice series and sequence', () => {
  const { estab, ptoEmi, secuencial } = formatSriInvoiceNumber('1', '3', 1);
  const accessKey = `1701202601` +
    `1234567890123` +
    `1${estab}${ptoEmi}${secuencial}1234567810`;

  assert.equal(accessKey.length, 49);
  assert.equal(
    assertSriAccessKeyMatchesInvoiceNumber(accessKey, { estab, ptoEmi, secuencial }),
    accessKey
  );
  assert.throws(
    () => assertSriAccessKeyMatchesInvoiceNumber(
      `${accessKey.slice(0, 27)}004${accessKey.slice(30)}`,
      { estab, ptoEmi, secuencial }
    ),
    /does not match/
  );
});

test('builds invoice issuer fields from the matrix and selected branch records', () => {
  assert.deepEqual(
    getInvoiceIssuerFields(
      {
        direccion_matriz: 'Matriz configurada',
        direccion_establecimiento: 'Sucursal configurada',
        obligado_contabilidad: true
      },
      {
        matrix_address: 'Dirección matriz',
        branch_address: 'Dirección sucursal'
      }
    ),
    {
      dirMatriz: 'Dirección matriz',
      dirEstablecimiento: 'Dirección sucursal',
      obligadoContabilidad: 'SI'
    }
  );

  assert.deepEqual(
    getInvoiceIssuerFields(
      { direccion_matriz: 'Matriz configurada', obligado_contabilidad: false },
      {}
    ),
    {
      dirMatriz: 'Matriz configurada',
      dirEstablecimiento: 'Matriz configurada',
      obligadoContabilidad: 'NO'
    }
  );
});

test('parses the issuer addresses and accounting obligation from signed invoice XML', async () => {
  const invoice = await parseFacturaFromXml(
    '<factura><infoTributaria>' +
      '<dirMatriz>Dirección matriz</dirMatriz>' +
      '</infoTributaria><infoFactura>' +
      '<dirEstablecimiento>Dirección sucursal</dirEstablecimiento>' +
      '<obligadoContabilidad>NO</obligadoContabilidad>' +
      '</infoFactura></factura>'
  );

  assert.equal(invoice.dirMatriz, 'Dirección matriz');
  assert.equal(invoice.dirEstab, 'Dirección sucursal');
  assert.equal(invoice.obligadoContabilidad, 'NO');
});

test('resolves invoice emission point from the order instead of a default or request value', async () => {
  const statements = [];
  const client = {
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes('.pos_orders')) {
        return { rows: [{ branch_id: 1, emission_point_id: 3 }] };
      }
      if (sql.includes('.emission_points')) {
        return {
          rows: [{
            id: 3,
            branch_id: 1,
            code: '003',
            sri_environment: '1',
            branch_name: 'Principal',
            sri_establishment_code: '001',
            matrix_address: 'Dirección matriz',
            branch_address: 'Dirección sucursal'
          }]
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };

  const point = await getEmissionPointForInvoice(client, 'tenant_test', {
    order_id: 'order-1',
    emission_point_id: 1,
    authenticated_branch_id: 1
  });

  assert.equal(point.id, 3);
  assert.equal(point.code, '003');
  assert.equal(point.matrix_address, 'Dirección matriz');
  assert.equal(point.branch_address, 'Dirección sucursal');
  assert.equal(statements[1].params[0], 3);
  assert.equal(statements[1].params[1], 1);
  assert.equal(statements.some(({ sql }) => /ORDER BY ep\.is_default/.test(sql)), false);
});
