import assert from 'node:assert/strict';
import test from 'node:test';
import { createReceivableEmailService } from './receivableEmailService.js';
import { validatePaymentEntries } from './receivablePaymentUtils.js';

function createLogger() {
  const warnings = [];
  return {
    warnings,
    warn: (...args) => warnings.push(args),
    info: () => {},
  };
}

test('validates and preserves every payment in a mixed payment breakdown', () => {
  const entries = [
    { method: 'cash', amount: '12.50', reference_number: 'cash-ref' },
    { method: 'card', amount: 25, reference_number: 'card-ref' },
    { method: 'transfer', amount: 7.5, reference_number: 'transfer-ref' },
  ];

  assert.deepEqual(validatePaymentEntries(entries, 45), [
    { method: 'cash', amount: 12.5, reference_number: 'cash-ref' },
    { method: 'card', amount: 25, reference_number: 'card-ref' },
    { method: 'transfer', amount: 7.5, reference_number: 'transfer-ref' },
  ]);
  assert.equal(validatePaymentEntries([{ method: 'cash', amount: 44 }], 45), null);
  assert.equal(validatePaymentEntries([{ method: 'crypto', amount: 45 }], 45), null);
});

test('skips email sending without initializing Resend when the API key is empty', async () => {
  const loggerInstance = createLogger();
  let factoryCalls = 0;
  const service = createReceivableEmailService({
    apiKey: ' ',
    loggerInstance,
    resendFactory: () => {
      factoryCalls += 1;
      throw new Error('Resend must not initialize without an API key');
    },
  });

  assert.equal(await service.sendReceivableCreatedEmail({ to: 'client@example.com' }), false);
  assert.equal(factoryCalls, 0);
  assert.equal(loggerInstance.warnings.length, 1);
});

test('treats a Resend result error as a failed best-effort send', async () => {
  const loggerInstance = createLogger();
  const service = createReceivableEmailService({
    apiKey: 'test-key',
    loggerInstance,
    resendFactory: () => ({
      emails: { send: async () => ({ data: null, error: new Error('rejected') }) },
    }),
  });

  assert.equal(await service.sendReceivablePaymentEmail({ to: 'client@example.com' }), false);
  assert.equal(loggerInstance.warnings.length, 1);
});

test('escapes dynamic HTML and limits payment email history to five rows', async () => {
  const payloads = [];
  const service = createReceivableEmailService({
    apiKey: 'test-key',
    frontendUrl: 'https://example.test/?x=" onmouseover="evil',
    loggerInstance: createLogger(),
    resendFactory: () => ({
      emails: {
        send: async payload => {
          payloads.push(payload);
          return { data: { id: `email-${payloads.length}` }, error: null };
        },
      },
    }),
  });

  await service.sendReceivableCreatedEmail({
    to: 'client@example.com',
    customerName: '<script>alert(1)</script>',
    businessName: 'A & B',
    receivableId: 24,
    accountNumber: 'ORDER-24',
    customerDocument: '1234567890',
    amount: 125,
    paidAmount: 0,
    pendingBalance: 125,
    dueDate: '2025-02-03',
    description: '<img src=x onerror=alert(1)>',
  });
  await service.sendReceivablePaymentEmail({
    to: 'client@example.com',
    customerName: '"<script>client</script>',
    businessName: 'A & B',
    receivableId: 23,
    accountNumber: 'ORDER-23',
    customerDocument: '1234567890',
    totalAmount: 100,
    amountPaid: 10,
    paymentMethod: 'card',
    referenceNumber: 'REF-001',
    pendingBalance: 90,
    recentPayments: Array.from({ length: 6 }, (_, index) => ({
      amount: index + 1,
      paid_at: '2025-02-03',
      payment_method: index === 0 ? 'cash' : `<script>method-${index + 1}</script>`,
    })),
  });
  await service.sendReceivableSettledEmail({
    to: 'client@example.com',
    customerName: "'<script>client</script>",
    businessName: 'A & B',
    totalPaid: 100,
  });

  assert.equal(payloads.length, 3);
  assert.match(payloads[0].html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(payloads[0].html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(payloads[0].html, /A &amp; B/);
  assert.match(payloads[0].html, /background:#ff8c42/);
  assert.match(payloads[0].html, /Cuenta por cobrar registrada/);
  assert.match(payloads[0].html, /ORDER-24/);
  assert.match(payloads[0].html, /1234567890/);
  assert.match(payloads[0].html, /Saldo pendiente/);
  assert.doesNotMatch(payloads[0].html, /href=|Ver cuenta|https:\/\//);
  assert.doesNotMatch(payloads[0].html, /<script>|<img src=x/);
  assert.match(payloads[2].html, /&quot; onmouseover=&quot;evil/);
  assert.match(payloads[1].html, /&lt;script&gt;method-5&lt;\/script&gt;/);
  assert.match(payloads[1].html, /Efectivo/);
  assert.match(payloads[1].html, /Tarjeta/);
  assert.doesNotMatch(payloads[1].html, />cash<|>card</);
  assert.match(payloads[1].html, /background:#ff8c42/);
  assert.match(payloads[1].html, /Comprobante de pago recibido/);
  assert.match(payloads[1].html, /ORDER-23/);
  assert.match(payloads[1].html, /1234567890/);
  assert.match(payloads[1].html, /Total de la cuenta/);
  assert.match(payloads[1].html, /Método de pago/);
  assert.match(payloads[1].html, /REF-001/);
  assert.match(payloads[1].html, /Pago recibido<\/td>[\s\S]*?\$10\.00/);
  assert.match(payloads[1].html, /Saldo pendiente<\/td>[\s\S]*?\$90\.00/);
  assert.doesNotMatch(payloads[1].html, /href=|Ver cuenta|https:\/\//);
  assert.doesNotMatch(payloads[1].html, /method-6/);
  assert.doesNotMatch(payloads[1].html, /<script>/);
  assert.doesNotMatch(payloads[2].html, /<script>/);
});
