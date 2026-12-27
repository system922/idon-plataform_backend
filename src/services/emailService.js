import { Resend } from 'resend';
import logger from '../utils/logger.js';

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM   = process.env.FROM_EMAIL || 'Facturación <onboarding@resend.dev>';

/**
 * Envía el RIDE (PDF) y el XML firmado de una factura autorizada al cliente.
 * @param {object} inv   - Fila de einvoices, incluyendo signed_xml
 * @param {Buffer} pdfBuf - PDF generado por generateInvoicePdf
 * @param {string} to     - Email destino
 * @param {string} businessName - Nombre comercial del emisor
 */
export async function sendInvoiceEmail(inv, pdfBuf, to, businessName) {
  if (!inv.signed_xml) {
    throw new Error('No se puede enviar la factura sin el XML firmado');
  }

  const subject = `Factura Electrónica ${inv.invoice_number} — ${businessName}`;
  const total   = parseFloat(inv.total || 0).toFixed(2);
  const xmlBuf = Buffer.isBuffer(inv.signed_xml)
    ? inv.signed_xml
    : Buffer.from(inv.signed_xml, 'utf8');

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1e293b">
      <div style="background:#ff8c42;padding:24px 28px;border-radius:10px 10px 0 0">
        <h2 style="color:#fff;margin:0;font-size:20px">${businessName}</h2>
        <p style="color:#e0d9ff;margin:4px 0 0;font-size:13px">Factura Electrónica Autorizada</p>
      </div>
      <div style="background:#f8fafc;padding:24px 28px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 10px 10px">
        <p style="margin:0 0 8px">Estimado/a <strong>${inv.customer_name}</strong>,</p>
        <p style="margin:0 0 20px;color:#475569;font-size:14px">
          Se adjuntan el PDF y el XML de su factura electrónica autorizada por el SRI.
        </p>
        <table style="width:100%;font-size:13px;border-collapse:collapse">
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">N° Factura</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700;color:#6842fe">${inv.invoice_number}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">RUC / CI</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0">${inv.customer_ruc || '—'}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Total</td>
            <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:800;color:#059669">$${total}</td>
          </tr>
          <tr>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Estado SRI</td>
            <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#15803d;font-weight:700">✓ Autorizada</td>
          </tr>
        </table>
        <p style="margin:20px 0 4px;font-size:12px;color:#94a3b8">
          El archivo PDF adjunto es el Comprobante de Retención / RIDE oficial.
        </p>
        <p style="margin:0;font-size:11px;color:#cbd5e1">
          Clave de acceso: ${inv.access_key || inv.auth_number || '—'}
        </p>
      </div>
    </div>`;

  const { data, error } = await resend.emails.send({
    from:        FROM,
    to:          [to],
    subject,
    html,
    attachments: [
      {
        filename: `FACTURA-${inv.invoice_number}.pdf`,
        content: pdfBuf.toString('base64'),
        content_type: 'application/pdf',
      },
      {
        filename: `FACTURA-${inv.invoice_number}.xml`,
        content: xmlBuf.toString('base64'),
        content_type: 'application/xml',
      },
    ],
  });

  if (error) {
    logger.error({ err: error }, 'Resend email error');
    throw new Error(error.message || 'Error al enviar correo');
  }

  logger.info({ emailId: data?.id, to, invoice: inv.invoice_number }, 'Invoice email sent');
  return data;
}

export async function sendCreditDebitNoteEmail({
  note,
  pdfBuf,
  to,
  businessName,
  documentType,
  userId,
}) {
  const isCreditNote = documentType === 'credit_note';
  if (!isCreditNote && documentType !== 'debit_note') {
    throw new Error('Tipo de comprobante no soportado');
  }
  if (note?.status !== 'autorizada' || !note?.signed_xml || !note?.access_key) {
    throw new Error('Solo se pueden enviar comprobantes autorizados con XML firmado');
  }
  if (!Buffer.isBuffer(pdfBuf) || pdfBuf.length === 0) {
    throw new Error('El PDF autorizado no está disponible');
  }

  const label = isCreditNote ? 'Nota de Crédito' : 'Nota de Débito';
  const number = isCreditNote ? note.credit_note_number : note.debit_note_number;
  const safeNumber = String(number || note.id).replace(/[\\/:*?"<>|]/g, '_');
  const safeBusinessName = escapeHtml(businessName || 'Empresa');
  const safeSubjectBusinessName = String(businessName || 'Empresa')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
  const safeCustomerName = escapeHtml(note.customer_name || 'Cliente');
  const safeEmail = String(to || '').trim();
  const xmlBuf = Buffer.isBuffer(note.signed_xml)
    ? note.signed_xml
    : Buffer.from(note.signed_xml, 'utf8');

  const { data, error } = await resend.emails.send({
    from: FROM,
    to: [safeEmail],
    subject: `${label} Electrónica ${safeNumber} — ${safeSubjectBusinessName}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1e293b">
        <h2>${safeBusinessName}</h2>
        <p>Estimado/a <strong>${safeCustomerName}</strong>:</p>
        <p>Se adjuntan el PDF y el XML firmado de su ${label.toLowerCase()} autorizada por el SRI.</p>
        <p><strong>Número:</strong> ${escapeHtml(safeNumber)}<br>
        <strong>Clave de acceso:</strong> ${escapeHtml(note.access_key)}<br>
        <strong>Total:</strong> $${Number(note.total || 0).toFixed(2)}</p>
      </div>`,
    attachments: [
      {
        filename: `${isCreditNote ? 'NOTA-CREDITO' : 'NOTA-DEBITO'}-${safeNumber}.pdf`,
        content: pdfBuf.toString('base64'),
        content_type: 'application/pdf',
      },
      {
        filename: `${isCreditNote ? 'NOTA-CREDITO' : 'NOTA-DEBITO'}-${safeNumber}.xml`,
        content: xmlBuf.toString('base64'),
        content_type: 'application/xml',
      },
    ],
  });

  if (error) {
    logger.error({ err: error, documentType, documentId: note.id, userId }, 'Electronic document email error');
    throw new Error(error.message || 'Error al enviar correo');
  }

  logger.info({
    emailId: data?.id,
    to: safeEmail,
    documentType,
    documentId: note.id,
    documentNumber: safeNumber,
    userId,
  }, 'Authorized electronic document email sent');
  return data;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

/**
 * Envía un correo a múltiples destinatarios (campañas / notificaciones programadas).
 * @param {{ recipients: string[], subject: string, html: string }} opts
 */
export async function sendCampaign({ recipients, subject, html }) {
  if (!recipients?.length) return { sent: 0 };
  const { data, error } = await resend.emails.send({
    from:    FROM,
    to:      recipients,
    subject,
    html,
  });
  if (error) {
    logger.error({ err: error }, 'Resend campaign error');
    throw new Error(error.message || 'Error al enviar campaña');
  }
  logger.info({ emailId: data?.id, count: recipients.length }, 'Campaign sent');
  return data;
}
