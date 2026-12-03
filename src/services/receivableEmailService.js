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

function buildReceivableCreatedHtml({ customerName, businessName, amount, dueDate, description, frontendUrl }) {
  const content = `
    <h2>Hola ${escapeHtml(customerName || 'cliente')}</h2>
    <p>Se creó una cuenta por cobrar a tu nombre.</p>
    <p><strong>Monto total:</strong> ${formatMoney(amount)}</p>
    <p><strong>Fecha de vencimiento:</strong> ${formatDate(dueDate)}</p>
    <p><strong>Descripción:</strong> ${escapeHtml(description || 'Cuenta por cobrar')}</p>
    ${accountButton(frontendUrl)}`;
  return emailLayout(businessName, content);
}

function buildPaymentRegisteredHtml({
  customerName,
  businessName,
  amountPaid,
  paidAt,
  pendingBalance,
  recentPayments,
  frontendUrl,
}) {
  const paymentRows = Array.isArray(recentPayments) ? recentPayments.slice(0, 5) : [];
  const paymentTable = paymentRows.length
    ? `<h3>Últimos pagos</h3>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr><th style="text-align:left">Fecha</th><th style="text-align:right">Monto</th><th style="text-align:left">Método</th></tr></thead>
        <tbody>${paymentRows.map(payment => `
          <tr>
            <td>${formatDate(payment.paid_at)}</td>
            <td style="text-align:right">${formatMoney(payment.amount)}</td>
            <td>${escapeHtml(payment.payment_method || '—')}</td>
          </tr>`).join('')}
        </tbody>
      </table>`
    : '';
  const content = `
    <h2>Hola ${escapeHtml(customerName || 'cliente')}</h2>
    <p>Registramos tu pago de <strong>${formatMoney(amountPaid)}</strong>.</p>
    <p><strong>Fecha:</strong> ${formatDate(paidAt)}</p>
    <p><strong>Saldo pendiente:</strong> ${formatMoney(pendingBalance)}</p>
    ${paymentTable}
    ${accountButton(frontendUrl)}`;
  return emailLayout(businessName, content);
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
        html: buildReceivableCreatedHtml({ ...data, businessName, frontendUrl: getFrontendUrl() }),
      });
    },
    sendReceivablePaymentEmail(data) {
      const businessName = data.businessName || 'IDON';
      const subjectBusinessName = getSubjectBusinessName(businessName);
      const number = data.receivableId ? ` #${data.receivableId}` : '';
      return send({
        to: data.to,
        subject: `Pago recibido${number} - ${subjectBusinessName}`,
        html: buildPaymentRegisteredHtml({ ...data, businessName, frontendUrl: getFrontendUrl() }),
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
