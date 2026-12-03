import { Resend } from 'resend';
import logger from '../utils/logger.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_FROM = 'Cobranzas <onboarding@resend.dev>';
const RECEIVABLES_URL = '/app/accounting/accounting.receivable';

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function formatMoney(value) {
  const amount = Number(value);
  return `$${(Number.isFinite(amount) ? amount : 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDate(value) {
  if (!value) return '—';
  const dateOnly = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (dateOnly) return `${dateOnly[3]}/${dateOnly[2]}/${dateOnly[1]}`;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'America/Guayaquil',
  }).format(date);
}

function formatPaymentMethod(value) {
  const method = String(value || '').trim();
  const translations = {
    cash: 'Efectivo',
    card: 'Tarjeta',
    transfer: 'Transferencia',
    legacy: 'Pago histórico',
  };
  return translations[method.toLowerCase()] || method || '—';
}

function makeAccountUrl(frontendUrl) {
  return `${frontendUrl.replace(/\/+$/, '')}${RECEIVABLES_URL}`;
}

function emailLayout(businessName, content) {
  return `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1f2937">
      <header style="padding:20px;background:#2563eb;color:#fff">
        <h1 style="margin:0;font-size:22px">${escapeHtml(businessName)}</h1>
      </header>
      <main style="padding:24px;border:1px solid #e5e7eb">${content}</main>
      <footer style="padding:16px;text-align:center;color:#6b7280;font-size:12px">
        ${escapeHtml(businessName)}
      </footer>
    </div>`;
}

function accountButton(frontendUrl) {
  const url = escapeHtml(makeAccountUrl(frontendUrl));
  return `<p style="margin:24px 0"><a href="${url}" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#fff;text-decoration:none;border-radius:4px">Ver cuenta</a></p>`;
}

function buildReceivableCreatedHtml({
  customerName,
  businessName,
  receivableId,
  accountNumber,
  customerDocument,
  amount,
  paidAmount,
  pendingBalance,
  dueDate,
  description,
}) {
  const settled = Number.isFinite(Number(pendingBalance)) && Number(pendingBalance) <= 0;
  const content = `
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1e293b">
      <div style="background:#ff8c42;padding:24px 28px;border-radius:10px 10px 0 0">
        <h2 style="color:#fff;margin:0;font-size:20px">${escapeHtml(businessName)}</h2>
        <p style="color:#e0d9ff;margin:4px 0 0;font-size:13px">Cuenta por cobrar registrada</p>
      </div>
      <div style="background:#f8fafc;padding:24px 28px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 10px 10px">
        <p style="margin:0 0 8px">Estimado/a <strong>${escapeHtml(customerName || 'cliente')}</strong>,</p>
        <p style="margin:0 0 20px;color:#475569;font-size:14px">
          Se registró una cuenta por cobrar a tu nombre. Aquí tienes el detalle:
        </p>
        <table style="width:100%;font-size:13px;border-collapse:collapse">
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">N° Cuenta / Orden</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700;color:#6842fe">${escapeHtml(accountNumber || receivableId || '—')}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">RUC / CI</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${escapeHtml(customerDocument || '—')}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Monto total</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:800;color:#059669">${formatMoney(amount)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Abono inicial</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${formatMoney(paidAmount)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Saldo pendiente</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700">${formatMoney(pendingBalance)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Fecha de vencimiento</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${formatDate(dueDate)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Descripción</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0">${escapeHtml(description || 'Cuenta por cobrar')}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Estado</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;font-weight:700;color:${settled ? '#15803d' : '#b45309'}">${settled ? '✓ Saldada' : 'Pendiente'}</td>
          </tr>
        </table>
      </div>
    </div>`;
  return content;
}

function buildPaymentRegisteredHtml({
  customerName,
  businessName,
  receivableId,
  accountNumber,
  customerDocument,
  totalAmount,
  amountPaid,
  paidAt,
  paymentMethod,
  referenceNumber,
  pendingBalance,
  recentPayments,
}) {
  const paymentRows = Array.isArray(recentPayments) ? recentPayments.slice(0, 5) : [];
  const settled = Number.isFinite(Number(pendingBalance)) && Number(pendingBalance) <= 0;
  const paymentTable = paymentRows.length
    ? `<h3 style="margin:22px 0 10px;font-size:14px;color:#1e293b">Últimos pagos</h3>
      <table style="width:100%;font-size:12px;border-collapse:collapse">
        <thead><tr>
          <th style="padding:7px 8px;text-align:left;background:#fff;border:1px solid #e2e8f0;color:#64748b">Fecha</th>
          <th style="padding:7px 8px;text-align:right;background:#fff;border:1px solid #e2e8f0;color:#64748b">Monto</th>
          <th style="padding:7px 8px;text-align:left;background:#fff;border:1px solid #e2e8f0;color:#64748b">Método</th>
          <th style="padding:7px 8px;text-align:left;background:#fff;border:1px solid #e2e8f0;color:#64748b">Referencia</th>
        </tr></thead>
        <tbody>${paymentRows.map((payment, index) => `
          <tr>
            <td style="padding:7px 8px;background:${index % 2 ? '#f8fafc' : '#fff'};border:1px solid #e2e8f0">${formatDate(payment.paid_at)}</td>
            <td style="padding:7px 8px;text-align:right;background:${index % 2 ? '#f8fafc' : '#fff'};border:1px solid #e2e8f0">${formatMoney(payment.amount)}</td>
            <td style="padding:7px 8px;background:${index % 2 ? '#f8fafc' : '#fff'};border:1px solid #e2e8f0">${escapeHtml(formatPaymentMethod(payment.payment_method))}</td>
            <td style="padding:7px 8px;background:${index % 2 ? '#f8fafc' : '#fff'};border:1px solid #e2e8f0">${escapeHtml(payment.reference_number || '—')}</td>
          </tr>`).join('')}
        </tbody>
      </table>`
    : '';
  const referenceRow = referenceNumber
    ? `<tr>
        <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Referencia</td>
        <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${escapeHtml(referenceNumber)}</td>
      </tr>`
    : '';

  return `
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1e293b">
      <div style="background:#ff8c42;padding:24px 28px;border-radius:10px 10px 0 0">
        <h2 style="color:#fff;margin:0;font-size:20px">${escapeHtml(businessName)}</h2>
        <p style="color:#e0d9ff;margin:4px 0 0;font-size:13px">Comprobante de pago recibido</p>
      </div>
      <div style="background:#f8fafc;padding:24px 28px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 10px 10px">
        <p style="margin:0 0 8px">Estimado/a <strong>${escapeHtml(customerName || 'cliente')}</strong>,</p>
        <p style="margin:0 0 20px;color:#475569;font-size:14px">
          Confirmamos el pago registrado para tu cuenta por cobrar.
        </p>
        <table style="width:100%;font-size:13px;border-collapse:collapse">
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Comprobante</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700;color:#6842fe">REC-${escapeHtml(receivableId || '—')}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">N° Cuenta / Orden</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${escapeHtml(accountNumber || receivableId || '—')}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">RUC / CI</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0">${escapeHtml(customerDocument || '—')}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Total de la cuenta</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;font-weight:700">${formatMoney(totalAmount)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Pago recibido</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:800;color:#059669">${formatMoney(amountPaid)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Fecha de pago</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${formatDate(paidAt)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Método de pago</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0">${escapeHtml(formatPaymentMethod(paymentMethod))}</td>
          </tr>
          ${referenceRow}
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Saldo pendiente</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;font-weight:700;color:${settled ? '#15803d' : '#1e293b'}">${formatMoney(pendingBalance)}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Estado de la cuenta</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700;color:${settled ? '#15803d' : '#b45309'}">${settled ? '✓ Saldada' : 'Pendiente'}</td>
          </tr>
        </table>
        ${paymentTable}
        <p style="margin:20px 0 0;font-size:12px;color:#94a3b8">
          Este comprobante confirma el pago registrado en ${escapeHtml(businessName)}.
        </p>
      </div>
    </div>`;
}

function buildDebtSettledHtml({ customerName, businessName, totalPaid, frontendUrl }) {
  const content = `
    <h2>Hola ${escapeHtml(customerName || 'cliente')}</h2>
    <p>Tu cuenta está saldada. El total pagado fue <strong>${formatMoney(totalPaid)}</strong>.</p>
    <p>Gracias por tu pago.</p>
    ${accountButton(frontendUrl)}`;
  return emailLayout(businessName, content);
}

export function createReceivableEmailService({
  apiKey,
  from,
  frontendUrl,
  loggerInstance = logger,
  resendFactory = key => new Resend(key),
} = {}) {
  let resendClient;
  let warnedMissingKey = false;

  function getResendClient() {
    const configuredKey = apiKey ?? process.env.RESEND_API_KEY;
    const key = typeof configuredKey === 'string' ? configuredKey.trim() : '';
    if (!key) return null;
    if (!resendClient) resendClient = resendFactory(key);
    return resendClient;
  }

  function getFromAddress() {
    return from || process.env.FROM_EMAIL || DEFAULT_FROM;
  }

  function getFrontendUrl() {
    return frontendUrl || process.env.FRONTEND_URL || 'http://localhost:3000';
  }

  function getSubjectBusinessName(value) {
    return String(value || 'IDON').replace(/[\r\n]+/g, ' ').trim();
  }

  async function send({ to, subject, html }) {
    if (typeof to !== 'string' || !EMAIL_PATTERN.test(to.trim())) {
      loggerInstance.warn({}, 'Receivable email skipped: invalid recipient');
      return false;
    }

    try {
      const client = getResendClient();
      if (!client) {
        if (!warnedMissingKey) {
          loggerInstance.warn({}, 'Receivable email skipped: RESEND_API_KEY is not configured');
          warnedMissingKey = true;
        }
        return false;
      }

      const { data, error } = await client.emails.send({
        from: getFromAddress(),
        to: [to.trim()],
        subject,
        html,
      });
      if (error) {
        loggerInstance.warn({ err: error }, 'Receivable email could not be sent');
        return false;
      }
      if (!data?.id) {
        loggerInstance.warn({}, 'Receivable email response did not contain an email id');
        return false;
      }

      loggerInstance.info({ emailId: data.id }, 'Receivable email sent');
      return true;
    } catch (error) {
      loggerInstance.warn({ err: error }, 'Receivable email request failed');
      return false;
    }
  }

  return {
    sendReceivableCreatedEmail(data) {
      const businessName = data.businessName || 'IDON';
      const subjectBusinessName = getSubjectBusinessName(businessName);
      const number = data.receivableId ? ` #${data.receivableId}` : '';
      return send({
        to: data.to,
        subject: `Nueva cuenta por cobrar${number} - ${subjectBusinessName}`,
        html: buildReceivableCreatedHtml({ ...data, businessName }),
      });
    },
    sendReceivablePaymentEmail(data) {
      const businessName = data.businessName || 'IDON';
      const subjectBusinessName = getSubjectBusinessName(businessName);
      const number = data.receivableId ? ` #${data.receivableId}` : '';
      return send({
        to: data.to,
        subject: `Pago recibido${number} - ${subjectBusinessName}`,
        html: buildPaymentRegisteredHtml({ ...data, businessName }),
      });
    },
    sendReceivableSettledEmail(data) {
      const businessName = data.businessName || 'IDON';
      const subjectBusinessName = getSubjectBusinessName(businessName);
      const number = data.receivableId ? ` #${data.receivableId}` : '';
      return send({
        to: data.to,
        subject: `Cuenta saldada${number} - ${subjectBusinessName}`,
        html: buildDebtSettledHtml({ ...data, businessName, frontendUrl: getFrontendUrl() }),
      });
    },
  };
}

const receivableEmailService = createReceivableEmailService();

export const sendReceivableCreatedEmail = data =>
  receivableEmailService.sendReceivableCreatedEmail(data);
export const sendReceivablePaymentEmail = data =>
  receivableEmailService.sendReceivablePaymentEmail(data);
export const sendReceivableSettledEmail = data =>
  receivableEmailService.sendReceivableSettledEmail(data);
