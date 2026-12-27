import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  calculateVoucherSaleRemainder,
  formatCreditNoteReturnHistoryEntry,
  generateCustomerCreditVoucherCode,
  hashCustomerCreditVoucherCode,
  regenerateCustomerCreditVoucherCode,
  redeemCustomerCreditVoucher
} from './customerCreditVoucherService.js';

test('voucher can cover the full sale or a smaller sale with no balance', () => {
  assert.equal(calculateVoucherSaleRemainder(25, 25), 0);
  assert.equal(calculateVoucherSaleRemainder(30, 25), 5);
  assert.equal(calculateVoucherSaleRemainder(10.01, 10), 0.01);
});

test('voucher larger than the sale is rejected', () => {
  assert.throws(
    () => calculateVoucherSaleRemainder(24.99, 25),
    error => error.status === 409
  );
});

test('voucher codes are reproducible and stored as one-way hashes', () => {
  const secret = 'a-test-secret-with-at-least-thirty-two-bytes';
  const voucherId = '4d9b404b-0f3e-4e77-8f04-6386f7431120';
  const code = generateCustomerCreditVoucherCode(voucherId, secret);

  assert.match(code, /^[A-Z0-9]{6}$/);
  assert.equal(generateCustomerCreditVoucherCode(voucherId, secret), code);
  assert.equal(hashCustomerCreditVoucherCode(code.toLowerCase()), hashCustomerCreditVoucherCode(code));
  assert.match(hashCustomerCreditVoucherCode(code), /^[a-f0-9]{64}$/);
  assert.match(hashCustomerCreditVoucherCode('0123456789ABCDEF0123456789ABCDEF'), /^[a-f0-9]{64}$/);
  assert.throws(() => hashCustomerCreditVoucherCode('invalid'));
});

test('legacy 32-character voucher codes remain available for historical returns', () => {
  const secret = 'a-test-secret-with-at-least-thirty-two-bytes';
  const previousSecret = process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
  const voucherId = '4d9b404b-0f3e-4e77-8f04-6386f7431120';
  const legacyCode = createHmac('sha256', secret)
    .update(`customer-credit-voucher:${voucherId}`)
    .digest('hex')
    .slice(0, 32)
    .toUpperCase();
  process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = secret;

  try {
    const entry = formatCreditNoteReturnHistoryEntry({
      return_id: 'return-id',
      credit_note_id: 'credit-note-id',
      invoice_id: 'invoice-id',
      return_total: '10.00',
      return_status: 'completed',
      voucher_id: voucherId,
      voucher_amount: '10.00',
      voucher_status: 'active',
      code_hash: hashCustomerCreditVoucherCode(legacyCode)
    });
    assert.equal(entry.voucher.code, legacyCode);
  } finally {
    if (previousSecret === undefined) delete process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
    else process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = previousSecret;
  }
});

test('rotated voucher codes are returned from history using their persisted version', () => {
  const secret = 'a-test-secret-with-at-least-thirty-two-bytes';
  const previousSecret = process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
  const voucherId = '4d9b404b-0f3e-4e77-8f04-6386f7431120';
  process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = secret;

  try {
    const code = generateCustomerCreditVoucherCode(voucherId, secret, 2);
    const entry = formatCreditNoteReturnHistoryEntry({
      return_id: 'return-id',
      credit_note_id: 'credit-note-id',
      invoice_id: 'invoice-id',
      return_total: '10.00',
      return_status: 'completed',
      voucher_id: voucherId,
      voucher_amount: '10.00',
      voucher_status: 'active',
      code_hash: hashCustomerCreditVoucherCode(code),
      code_version: 2
    });

    assert.equal(entry.voucher.code, code);
  } finally {
    if (previousSecret === undefined) delete process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
    else process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = previousSecret;
  }
});

test('rotating an active voucher invalidates the previous code', async () => {
  const secret = 'a-test-secret-with-at-least-thirty-two-bytes';
  const previousSecret = process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
  process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = secret;
  const voucher = {
    id: '4d9b404b-0f3e-4e77-8f04-6386f7431120',
    amount: '10.00',
    status: 'active',
    code_version: 0
  };
  const client = {
    async query(sql, values) {
      if (sql.includes('FROM "tenant_test".customer_returns')) {
        return {
          rows: [{
            return_id: 'return-id',
            credit_note_id: 12,
            invoice_id: 'invoice-id',
            return_total: '10.00',
            return_status: 'completed',
            branch_id: 1,
            voucher_id: voucher.id,
            voucher_amount: voucher.amount,
            voucher_status: voucher.status,
            code_hash: voucher.code_hash,
            code_version: voucher.code_version
          }]
        };
      }
      if (sql.includes('FROM "tenant_test".branches')) return { rows: [{ id: 1 }] };
      if (sql.includes('UPDATE "tenant_test".customer_credit_vouchers')) {
        if (voucher.status !== 'active' || values[3] !== voucher.code_version) {
          return { rows: [] };
        }
        voucher.code_hash = values[0];
        voucher.code_version = values[1];
        return { rows: [{ ...voucher }] };
      }
      return { rows: [] };
    }
  };

  try {
    const previousCode = generateCustomerCreditVoucherCode(voucher.id, secret);
    voucher.code_hash = hashCustomerCreditVoucherCode(previousCode);
    const result = await regenerateCustomerCreditVoucherCode({
      schemaName: 'tenant_test',
      returnId: 'return-id',
      user: { isOwner: true },
      client
    });

    assert.match(result.voucher.code, /^[A-Z0-9]{6}$/);
    assert.notEqual(result.voucher.code, previousCode);
    assert.equal(voucher.code_hash, hashCustomerCreditVoucherCode(result.voucher.code));
    assert.notEqual(voucher.code_hash, hashCustomerCreditVoucherCode(previousCode));
    assert.equal(voucher.code_version, 1);
  } finally {
    if (previousSecret === undefined) delete process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
    else process.env.CUSTOMER_CREDIT_VOUCHER_SECRET = previousSecret;
  }
});

test('used vouchers cannot be rotated', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('FROM "tenant_test".customer_returns')) {
        return {
          rows: [{
            return_id: 'return-id',
            return_status: 'completed',
            voucher_status: 'used'
          }]
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  await assert.rejects(
    regenerateCustomerCreditVoucherCode({
      schemaName: 'tenant_test',
      returnId: 'return-id',
      user: { isOwner: true },
      client
    }),
    error => error.status === 409 && /utilizado o anulado/.test(error.message)
  );
});

test('concurrent redemption allows one sale and preserves same-request idempotency', async () => {
  const code = 'A1B2C3';
  const voucher = {
    id: 'voucher-id',
    code_hash: hashCustomerCreditVoucherCode(code),
    amount: '10.00',
    status: 'active',
    customer_document_number: '0912345678',
    customer_id: null,
    expires_at: null,
    redeemed_order_id: null,
    redemption_idempotency_key: null,
    redemption_payload_hash: null
  };
  const client = {
    async query(sql, values) {
      if (sql.includes('SELECT * FROM') && sql.includes('customer_credit_vouchers')) {
        return { rows: [{ ...voucher }] };
      }
      if (sql.includes('UPDATE') && sql.includes('customer_credit_vouchers')) {
        if (voucher.status !== 'active') return { rows: [] };
        [
          voucher.redeemed_order_id,
          voucher.redemption_idempotency_key,
          voucher.redemption_payload_hash
        ] = values.slice(0, 3);
        voucher.status = 'used';
        return { rows: [{ id: voucher.id, amount: voucher.amount }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
  const payment = {
    schemaName: 'tenant_test',
    code,
    saleTotal: 10,
    customerDocumentNumber: '0912345678',
    sessionId: 'session-id',
    client
  };
  const attempts = await Promise.allSettled([
    redeemCustomerCreditVoucher({
      ...payment,
      orderId: 'order-a',
      idempotencyKey: 'attempt-a',
      payloadHash: 'a'.repeat(64)
    }),
    redeemCustomerCreditVoucher({
      ...payment,
      orderId: 'order-b',
      idempotencyKey: 'attempt-b',
      payloadHash: 'b'.repeat(64)
    })
  ]);

  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(result => result.status === 'rejected').length, 1);
  const successfulPayment = attempts.find(result => result.status === 'fulfilled').value;
  const retry = await redeemCustomerCreditVoucher({
    ...payment,
    orderId: successfulPayment.order_id,
    idempotencyKey: successfulPayment.order_id === 'order-a' ? 'attempt-a' : 'attempt-b',
    payloadHash: successfulPayment.order_id === 'order-a' ? 'a'.repeat(64) : 'b'.repeat(64)
  });
  assert.equal(retry.idempotent, true);
});
