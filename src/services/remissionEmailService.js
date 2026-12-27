import { Resend } from 'resend';
import logger from '../utils/logger.js';

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM = process.env.FROM_EMAIL || 'Facturación <onboarding@resend.dev>';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

export async function sendRemissionEmail({
  remission,
  pdfBuf,
  to,
  businessName,
  userId,
}) {
  if (remission?.status !== 'autorizada' ||
      !remission?.data?.signed_xml ||
      !remission?.data?.access_key) {
    throw new Error('Solo se pueden enviar guías autorizadas con XML firmado');
  }
  if (!Buffer.isBuffer(pdfBuf) || pdfBuf.length === 0) {
    throw new Error('El PDF autorizado no está disponible');
  }

  const safeEmail = String(to || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeEmail)) {
    throw new Error('Correo electrónico inválido');
  }

  const safeNumber = String(remission.number || remission.id).replace(/[\\/:*?"<>|]/g, '_');
  const safeBusinessName = escapeHtml(businessName || 'Empresa');
  const safeSubjectBusinessName = String(businessName || 'Empresa')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
  const xmlBuffer = Buffer.from(remission.data.signed_xml, 'utf8');

  const { data, error } = await resend.emails.send({
    from: FROM,
    to: [safeEmail],
    subject: `Guía de Remisión ${safeNumber} — ${safeSubjectBusinessName}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1e293b">
        <h2>${safeBusinessName}</h2>
        <p>Se adjuntan el PDF y el XML firmado de la guía de remisión autorizada por el SRI.</p>
        <p><strong>Número:</strong> ${escapeHtml(safeNumber)}<br>
        <strong>Clave de acceso:</strong> ${escapeHtml(remission.data.access_key)}</p>
      </div>`,
    attachments: [
      {
        filename: `GUIA-REMISION-${safeNumber}.pdf`,
        content: pdfBuf.toString('base64'),
        content_type: 'application/pdf',
      },
      {
        filename: `GUIA-REMISION-${safeNumber}.xml`,
        content: xmlBuffer.toString('base64'),
        content_type: 'application/xml',
      },
    ],
  });

  if (error) {
    logger.error({ err: error, remissionId: remission.id, userId }, 'Remission email error');
    throw new Error(error.message || 'Error al enviar correo');
  }

  logger.info({
    emailId: data?.id,
    to: safeEmail,
    remissionId: remission.id,
    remissionNumber: safeNumber,
    userId,
  }, 'Remission email sent');
  return data;
}
