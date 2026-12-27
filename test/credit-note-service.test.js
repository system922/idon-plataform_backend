import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import {
  applyPhysicalReturn,
  createCreditNote,
  applyCreditNote,
  createRefundRequest,
  transitionRefundRequest
} from '../src/services/creditNoteService.js';

test('createCreditNote locks support invoice and stores immutable snapshots', async () => {
  const statements = [];
  let insertedParams;
  const client = {
    async query(sql, params = []) {
      statements.push(sql);
      if (sql.includes('FROM "') && sql.includes('.einvoices') && sql.includes('FOR UPDATE')) {
        return { rows: [{
          id: '00000000-0000-0000-0000-000000000001',
          order_id: '00000000-0000-0000-0000-000000000002',
          invoice_number: '001-001-000000001',
          access_key: 'key',
          auth_number: null,
          branch_id: 10,
          emission_point_id: 20,
          customer_id: '00000000-0000-0000-0000-000000000003',
          customer_name: 'Cliente',
          customer_ruc: '1234567890',
          customer_email: 'cliente@example.com',
          subtotal: 100,
          iva_amount: 15,
          discount_amount: 0,
          total: 115,
          credited_amount: 0,
          items: [{
            quantity: 1,
            unit_price: 20,
            subtotal: 20,
            iva_amount: 3,
            iva_rate_pct: 15,
            productId: '00000000-0000-0000-0000-000000000020'
          }],
          status: 'autorizada',
          emission_date: new Date()
        }] };
      }
      if (sql.includes('.credit_notes') && sql.includes('FOR SHARE')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO "') && sql.includes('.credit_notes')) {
        insertedParams = params;
        return { rows: [{ id: 1, remaining_balance: params[12], invoice_snapshot: params[4], fiscal_snapshot: params[5] }] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.einvoices')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };

  const result = await createCreditNote({
    schemaName: 'tenant_test',
    businessId: 1,
    userId: '00000000-0000-0000-0000-000000000004',
    invoiceId: '00000000-0000-0000-0000-000000000001',
    reason: 'Devolución',
    items: [{ quantity: 1 }],
    subtotal: 20,
    ivaAmount: 3,
    discountAmount: 0,
    total: 23,
    customerName: 'Cliente',
    customerRuc: '1234567890',
    client
  });

  assert.equal(result.creditNote.remaining_balance, 23);
  assert.equal(JSON.parse(insertedParams[3])[0].product_id, '00000000-0000-0000-0000-000000000020');
  assert.equal(
    JSON.parse(insertedParams[4]).items[0].product_id,
    '00000000-0000-0000-0000-000000000020'
  );
  assert.ok(statements.some(sql => sql.includes('FOR UPDATE')));
  assert.ok(statements.some(sql => sql.includes('credit_notes')));
  assert.ok(statements.every(sql => !sql.includes('inventory_movements')));
});

test('createCreditNote rejects Consumer Final support invoices', async () => {
  const support = {
    id: '00000000-0000-0000-0000-000000000001',
    status: 'autorizada',
    customer_name: 'Consumidor Final',
    customer_ruc: '9999999999999',
    emission_date: new Date(),
    total: 100,
    credited_amount: 0
  };
  const client = {
    async query(sql) {
      if (sql.includes('.einvoices') && sql.includes('FOR UPDATE')) return { rows: [support] };
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };

  await assert.rejects(createCreditNote({
    schemaName: 'tenant_test',
    invoiceId: support.id,
    reason: 'Devolución',
    items: [{ quantity: 1, subtotal: 10 }],
    subtotal: 10,
    ivaAmount: 0,
    total: 10,
    client
  }), /Consumidor Final/);
});

test('createCreditNote rejects support invoices older than twelve months', async () => {
  const issueDate = new Date();
  issueDate.setUTCFullYear(issueDate.getUTCFullYear() - 2);
  const support = {
    id: '00000000-0000-0000-0000-000000000001',
    status: 'autorizada',
    customer_name: 'Cliente',
    customer_ruc: '1234567890',
    emission_date: issueDate,
    total: 100,
    credited_amount: 0
  };
  const client = {
    async query(sql) {
      if (sql.includes('.einvoices') && sql.includes('FOR UPDATE')) return { rows: [support] };
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };

  await assert.rejects(createCreditNote({
    schemaName: 'tenant_test',
    invoiceId: support.id,
    reason: 'Devolución',
    items: [{ quantity: 1, subtotal: 10 }],
    subtotal: 10,
    ivaAmount: 0,
    total: 10,
    client
  }), /12 meses/);
});

test('credit note application is idempotent for the same key and payload', async () => {
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify({
    creditNoteId: 1,
    amount: 20,
    receivableId: 7
  })).digest('hex');
  const snapshot = JSON.stringify({ payloadHash });
  const client = {
    async query(sql, params = []) {
      if (sql.includes('FROM "') && sql.includes('.credit_note_applications') &&
          sql.includes('idempotency_key')) {
        return { rows: [{
          id: 'application-1',
          invoice_snapshot: snapshot,
          receivable_id: 7,
          amount: 20
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };
  client._payloadSnapshot = snapshot;

  const result = await applyCreditNote({
      schemaName: 'tenant_test',
      creditNoteId: 1,
      amount: 20,
      receivableId: 7,
      idempotencyKey: 'same-key',
      client
  });
  assert.equal(result.idempotent, true);
});

test('excess credit remains in credit balance and no reembolso is automatic', async () => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      statements.push(sql);
      if (sql.includes('.credit_note_applications') && sql.includes('idempotency_key')) {
        return { rows: [] };
      }
      if (sql.includes('FROM "') && sql.includes('.credit_notes') && sql.includes('FOR UPDATE')) {
        return { rows: [{
          id: 1,
          invoice_id: null,
          remaining_balance: 100,
          customer_name: 'Cliente',
          customer_ruc: '123',
          fiscal_snapshot: {},
          status: 'emitida'
        }] };
      }
      if (sql.includes('INSERT INTO "') && sql.includes('.credit_note_applications')) {
        return { rows: [{ id: 'application-1', amount: params[2] }] };
      }
      if (sql.includes('FROM "') && sql.includes('.customers') && sql.includes('document_number')) {
        return { rows: [{ id: '00000000-0000-0000-0000-000000000010' }] };
      }
      if (sql.includes('INSERT INTO "') && sql.includes('.credit_note_balances')) {
        return { rows: [] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.credit_notes')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };

  const result = await applyCreditNote({
    schemaName: 'tenant_test',
    creditNoteId: 1,
    amount: 40,
    receivableId: null,
    idempotencyKey: 'nc-excess',
    userId: '00000000-0000-0000-0000-000000000011',
    client
  });

  assert.equal(result.appliedToDebt, 0);
  assert.equal(result.balanceToCredit, 40);
  assert.ok(!statements.some(sql => sql.includes('refund_requests')));
});

test('physical return updates stock only for apto_venta', async () => {
  const movements = [];
  const client = {
    async query(sql, params = []) {
      if (sql.includes('.warehouses') && sql.includes('WHERE id = $1')) {
        return { rows: [{ id: params[0], type: 'SUCURSAL', branch_id: 10, active: true }] };
      }
      if (sql.includes('SELECT id, stock, unit_cost, name')) {
        return { rows: [{ id: params[0], stock: 5, unit_cost: 2, name: 'Producto' }] };
      }
      if (sql.includes('SELECT warehouse_id, quantity') && sql.includes('.product_stock')) {
        return { rows: [{ warehouse_id: 3, quantity: 5 }] };
      }
      if (sql.includes('INSERT INTO "') && sql.includes('.product_stock')) {
        return { rows: [] };
      }
      if (sql.includes('SUM(quantity)') && sql.includes('.product_stock')) {
        return { rows: [{ quantity: 7 }] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.products')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO') && sql.includes('.inventory_movements')) {
        movements.push(params);
        return { rows: [{ id: 1 }] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };

  const applied = await applyPhysicalReturn({
    client,
    schemaName: 'tenant_test',
    classification: 'apto_venta',
    productId: '00000000-0000-0000-0000-000000000020',
    warehouseId: 3,
    branchId: 10,
    quantity: 2,
    referenceId: 'return-1',
    userId: '00000000-0000-0000-0000-000000000021'
  });
  assert.equal(applied.applied, true);
  assert.equal(movements.length, 1);

  for (const classification of ['cuarentena', 'dañada_no_apta', 'rechazada']) {
    const blocked = await applyPhysicalReturn({
      client,
      schemaName: 'tenant_test',
      classification,
      productId: '00000000-0000-0000-0000-000000000020',
      warehouseId: 3,
      branchId: 10,
      quantity: 2
    });
    assert.equal(blocked.applied, false);
  }
  assert.equal(movements.length, 1);
});

test('refund request and role-separated transitions are enforced', async () => {
  const client = {
    async query(sql, params = []) {
      if (sql.includes('SELECT') && sql.includes('.refund_requests') &&
          sql.includes('idempotency_key')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO "') && sql.includes('.refund_requests')) {
        return { rows: [{ id: 'refund-1', status: 'solicitado', requested_by: params[6], evidence: params[5] }] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };
  const created = await createRefundRequest({
    schemaName: 'tenant_test',
    creditNoteId: 1,
    amount: 25,
    method: 'bank',
    evidence: { reference: 'bank-1' },
    requestedBy: '00000000-0000-0000-0000-000000000030',
    idempotencyKey: 'refund-1',
    client
  });
  assert.equal(created.refund.status, 'solicitado');

  const transitionClient = {
    async query(sql, params = []) {
      if (sql.includes('FROM "') && sql.includes('.refund_requests') && sql.includes('FOR UPDATE')) {
        return { rows: [{
          id: 'refund-1',
          status: 'solicitado',
          requested_by: '00000000-0000-0000-0000-000000000030',
          approved_by: null,
          executed_by: null,
          evidence: {}
        }] };
      }
      if (sql.includes('UPDATE "') && sql.includes('.refund_requests')) {
        return { rows: [{ id: 'refund-1', status: params[0] }] };
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
    }
  };
  await assert.rejects(
    transitionRefundRequest({
      schemaName: 'tenant_test',
      refundId: 'refund-1',
      targetStatus: 'aprobado',
      actorUserId: '00000000-0000-0000-0000-000000000030',
      client: transitionClient
    }),
    error => error.status === 403
  );
});
