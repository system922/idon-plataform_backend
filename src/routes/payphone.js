import express from 'express';
import axios from 'axios';
import { randomBytes } from 'crypto';
import { getClient, query } from '../config/database.js';
import { authMiddleware, adminMiddleware } from '../middleware/auth.js';
import { sendGenericEmail } from '../services/crmEmailService.js';
import { acquireLock, releaseLock } from '../utils/rateLimit.js';

const router = express.Router();

const payphoneResponse = (res, response, errorCode) =>
  res.status(200).json({ Response: response, ErrorCode: errorCode });

const addMonthsClamped = (date, months) => {
  const source = new Date(date);
  const target = new Date(source.getFullYear(), source.getMonth() + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(source.getDate(), lastDay));
  target.setHours(
    source.getHours(),
    source.getMinutes(),
    source.getSeconds(),
    source.getMilliseconds()
  );
  return target;
};

const extractSubscriptionId = (clientTransactionId) => {
  const value = typeof clientTransactionId === 'string' || typeof clientTransactionId === 'number'
    ? String(clientTransactionId).trim()
    : '';
  const uuidMatch = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/i.exec(value);
  if (uuidMatch) return uuidMatch[0];

  const compactMatch = /^S([a-f\d]{32})-\d{13}$/i.exec(value);
  if (!compactMatch) return null;

  const compactUuid = compactMatch[1];
  return [
    compactUuid.slice(0, 8),
    compactUuid.slice(8, 12),
    compactUuid.slice(12, 16),
    compactUuid.slice(16, 20),
    compactUuid.slice(20),
  ].join('-');
};

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const validatePaymentUrl = (paymentUrl) => {
  const parsedPaymentUrl = new URL(paymentUrl);
  const trustedDomains = ['payphonetodoesposible.com', 'payphone.app', 'ppls.me'];
  const isTrustedDomain = trustedDomains.some(
    (domain) =>
      parsedPaymentUrl.hostname === domain ||
      parsedPaymentUrl.hostname.endsWith(`.${domain}`)
  );
  if (parsedPaymentUrl.protocol !== 'https:' || !isTrustedDomain) {
    throw new Error(
      `PayPhone devolvió un enlace no válido (protocolo: ${parsedPaymentUrl.protocol}, dominio: ${parsedPaymentUrl.hostname})`
    );
  }
  return parsedPaymentUrl;
};

router.post('/enviar-link-email', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { amount, subscriptionId, businessId, email, businessName } = req.body;

    const recipientEmail = typeof email === 'string' ? email.trim() : '';
    if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
      return res.status(400).json({ error: 'El correo del cliente no es válido' });
    }

    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'El monto debe ser mayor a cero' });
    }
    if (subscriptionId === undefined || subscriptionId === null || String(subscriptionId).trim() === '') {
      return res.status(400).json({ error: 'La suscripción es obligatoria' });
    }
    if (typeof businessId !== 'string' || !businessId.trim()) {
      return res.status(400).json({ error: 'El negocio es obligatorio' });
    }

    const { rows: subscriptions } = await query(
      `SELECT s.total_amount, b.name AS business_name
       FROM public.subscriptions s
       JOIN public.businesses b ON b.id = s.business_id
       WHERE s.id = $1 AND s.business_id = $2
       LIMIT 1`,
      [subscriptionId, businessId]
    );
    if (!subscriptions.length) {
      return res.status(404).json({ error: 'La suscripción no existe para el negocio indicado' });
    }

    const subscription = subscriptions[0];
    const amountInCents = Math.round(parsedAmount * 100);
    const storedAmountInCents = Math.round(Number(subscription.total_amount) * 100);
    if (!Number.isFinite(storedAmountInCents) || storedAmountInCents <= 0) {
      throw new Error('La suscripción tiene un monto inválido');
    }
    if (amountInCents !== storedAmountInCents) {
      return res.status(409).json({ error: 'El monto enviado no coincide con el monto de la suscripción' });
    }

    if (!process.env.PAYPHONE_TOKEN || !process.env.PAYPHONE_STORE_ID) {
      throw new Error('Falta configurar PAYPHONE_TOKEN o PAYPHONE_STORE_ID');
    }

    const clientTransactionId = randomBytes(8).toString('hex').slice(0, 15);
    const paymentReference = `Suscripción ${subscription.business_name || businessName || ''}`
      .trim()
      .slice(0, 100);
    const response = await axios.post(
      'https://pay.payphonetodoesposible.com/api/Links',
      {
        amount: amountInCents,
        amountWithoutTax: amountInCents,
        clientTransactionId,
        currency: 'USD',
        storeId: process.env.PAYPHONE_STORE_ID,
        reference: paymentReference,
        oneTime: true,
        expireIn: 24,
        isAmountEditable: false,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYPHONE_TOKEN}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );

    const paymentUrl = typeof response.data === 'string' ? response.data.trim() : '';
    if (!paymentUrl) {
      throw new Error('PayPhone no devolvió un enlace de pago');
    }

    const validatedPaymentUrl = validatePaymentUrl(paymentUrl);
    await query(
      `INSERT INTO public.payphone_payment_links
         (client_transaction_id, subscription_id, amount, payment_url)
       VALUES ($1, $2, $3, $4)`,
      [clientTransactionId, subscriptionId, amountInCents, validatedPaymentUrl.toString()]
    );

    const safeBusinessName = escapeHtml(subscription.business_name || businessName || 'tu negocio');
    const safePaymentUrl = escapeHtml(validatedPaymentUrl.toString());
    const html = `
      <!DOCTYPE html>
      <html lang="es">
        <body style="font-family:Arial,sans-serif;color:#222;line-height:1.6;max-width:600px;margin:0 auto;padding:24px;">
          <h2>Acción requerida: link de pago para tu suscripción</h2>
          <p>Hola,</p>
          <p>La suscripción de <strong>${safeBusinessName}</strong> tiene un pago pendiente.</p>
          <p><strong>Monto a pagar:</strong> $${(storedAmountInCents / 100).toFixed(2)} USD</p>
          <p style="text-align:center;margin:32px 0;">
            <a href="${safePaymentUrl}" style="display:inline-block;background:#2563eb;color:#fff;padding:16px 32px;border-radius:8px;text-decoration:none;font-weight:bold;">
              Pagar ahora
            </a>
          </p>
          <p>Este enlace vence en 24 horas.</p>
          <p style="font-size:12px;color:#666;">Si el botón no funciona, copia y pega este enlace en tu navegador: <a href="${safePaymentUrl}">${safePaymentUrl}</a></p>
        </body>
      </html>
    `;

    await sendGenericEmail({
      to: recipientEmail,
      subject: 'Acción requerida: Link de pago para tu suscripción',
      html,
      businessName: 'IDON PLATAFORM',
    });

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('--- ERROR REAL DE PAYPHONE ---');
    if (error.response?.data) {
      console.error('Mensaje:', error.response.data.message);
      if (error.response.data.errors) {
        console.error(
          'Detalle de validaciones:',
          JSON.stringify(error.response.data.errors, null, 2)
        );
      }
    } else {
      console.error(error.message);
    }
    console.error('-------------------------------');
    return res.status(500).json({ error: 'No se pudo generar el link o enviar el correo' });
  }
});

router.post('/confirmar', async (req, res) => {
  let client;
  let transactionOpen = false;
  let lock;
  let transactionId;

  try {
    const {
      Amount,
      TransactionId,
      ClientTransactionId,
      StatusCode,
      TransactionStatus,
      StoreId,
    } = req.body || {};
    transactionId = typeof TransactionId === 'string' || typeof TransactionId === 'number'
      ? String(TransactionId).trim()
      : '';
    const statusCode = Number(StatusCode);
    const approved = statusCode === 3;
    const amountInCents = Number(Amount);

    if (!process.env.PAYPHONE_STORE_ID ||
        String(StoreId) !== String(process.env.PAYPHONE_STORE_ID)) {
      throw new Error('Webhook PayPhone recibido con un StoreId inválido');
    }
    if (!transactionId) {
      throw new Error('TransactionId no está presente en la notificación de PayPhone');
    }
    if (!Number.isSafeInteger(amountInCents) || amountInCents < 0) {
      throw new Error('Amount inválido en la notificación de PayPhone');
    }

    const lockKey = `lock:payphone:callback:${transactionId}`;
    lock = await acquireLock(lockKey, 120);
    if (!lock.acquired) {
      return res.status(409).json({
        Response: false,
        ErrorCode: '222',
        message: 'El callback de pago está en curso',
      });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionOpen = true;

    const clientTransactionId = typeof ClientTransactionId === 'string'
      ? ClientTransactionId.trim()
      : '';
    let subscriptionId = null;
    let linkedAmountInCents = null;
    if (clientTransactionId) {
      const { rows: paymentLinks } = await client.query(
        `SELECT subscription_id, amount
         FROM public.payphone_payment_links
         WHERE client_transaction_id = $1
         FOR UPDATE`,
        [clientTransactionId]
      );
      if (paymentLinks.length) {
        subscriptionId = paymentLinks[0].subscription_id;
        linkedAmountInCents = Number(paymentLinks[0].amount);
      } else {
        subscriptionId = extractSubscriptionId(clientTransactionId);
      }
    }
    if (approved && !subscriptionId) {
      throw new Error('ClientTransactionId no identifica una suscripción válida');
    }

    let subscription = null;
    if (subscriptionId) {
      let rows;
      try {
        ({ rows } = await client.query(
          `SELECT id, business_id, total_amount, next_billing_at
           FROM public.subscriptions
           WHERE id = $1${approved ? ' FOR UPDATE' : ''}`,
          [subscriptionId]
        ));
      } catch (error) {
        console.error('Error consultando suscripción PayPhone. UUID buscado:', subscriptionId);
        throw error;
      }
      if (!rows.length && approved) {
        console.error('Suscripción PayPhone no encontrada. UUID buscado:', subscriptionId);
        throw new Error(`No se encontró la suscripción ${subscriptionId}`);
      }
      subscription = rows[0] || null;
      if (!subscription) subscriptionId = null;
    }

    let expectedAmountInCents = null;
    if (approved) {
      expectedAmountInCents = Math.round(Number(subscription.total_amount) * 100);
      if (linkedAmountInCents !== null && amountInCents !== linkedAmountInCents) {
        throw new Error(`El Amount recibido no coincide con el link de pago ${clientTransactionId}`);
      }
      if (amountInCents !== expectedAmountInCents) {
        throw new Error(`El Amount recibido no coincide con la suscripción ${subscriptionId}`);
      }
    }

    const paymentStatus = typeof TransactionStatus === 'string' && TransactionStatus.trim()
      ? TransactionStatus.trim()
      : (approved ? 'Approved' : 'Unknown');
    const { rows: insertedPayments } = await client.query(
      `INSERT INTO public.payments
         (transaction_id, client_transaction_id, subscription_id, amount, status,
          status_code, transaction_status, store_id, raw_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (transaction_id) DO NOTHING
       RETURNING id`,
      [
        transactionId,
        clientTransactionId || null,
        subscriptionId,
        amountInCents,
        paymentStatus,
        Number.isInteger(statusCode) ? statusCode : null,
        TransactionStatus ? String(TransactionStatus) : null,
        String(StoreId),
        JSON.stringify(req.body),
      ]
    );

    if (!insertedPayments.length) {
      await client.query('COMMIT');
      transactionOpen = false;
      return payphoneResponse(res, true, '000');
    }

    if (approved) {
      const now = new Date();
      const dueDate = subscription.next_billing_at
        ? new Date(subscription.next_billing_at)
        : now;
      const baseDate = dueDate > now ? dueDate : now;
      const nextBillingAt = addMonthsClamped(baseDate, 1);
      const paymentReference = `PayPhone transaction ${transactionId}`;

      await client.query(
        `INSERT INTO public.billing_history
           (subscription_id, billing_date, due_date, amount, status, notes)
         VALUES ($1, NOW(), $2, $3, 'paid', $4)`,
        [subscriptionId, dueDate, expectedAmountInCents / 100, paymentReference]
      );
      await client.query(
        `UPDATE public.subscriptions
         SET status = 'active',
             activated_at = COALESCE(activated_at, NOW()),
             next_billing_at = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [nextBillingAt, subscriptionId]
      );
      await client.query(
        `UPDATE public.businesses
         SET is_active = TRUE, updated_at = NOW()
         WHERE id = $1`,
        [subscription.business_id]
      );
    }

    await client.query('COMMIT');
    transactionOpen = false;
    return payphoneResponse(res, true, '000');
  } catch (error) {
    if (client && transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Error al revertir la transacción del webhook PayPhone:', rollbackError);
      }
    }
    console.error('Error procesando confirmación PayPhone:', error);
    return payphoneResponse(res, false, '222');
  } finally {
    client?.release();
    if (lock?.acquired && lock.redisAvailable) {
      await releaseLock(`lock:payphone:callback:${transactionId}`, lock.ownerId);
    }
  }
});

export default router;
