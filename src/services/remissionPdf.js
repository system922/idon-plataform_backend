import PDFDocument from 'pdfkit';

function safeText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleDateString('es-EC', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

async function generateBarcode(text) {
  try {
    const bwipjs = await import('bwip-js');
    const fn = bwipjs.default?.toBuffer || bwipjs.toBuffer;
    return await fn({
      bcid: 'code128',
      text,
      scale: 2,
      height: 10,
      includetext: false,
      backgroundcolor: 'ffffff',
    });
  } catch {
    return null;
  }
}

function writeSectionTitle(doc, title, y) {
  doc.fillColor('#334155').font('Helvetica-Bold').fontSize(11).text(title, 42, y);
  doc.moveTo(42, y + 15).lineTo(553, y + 15).strokeColor('#e2e8f0').stroke();
}

export async function createRemissionPdf(remission, config) {
  const data = remission?.data || {};
  const carrier = data.carrier || {};
  const recipients = Array.isArray(data.recipients) ? data.recipients : [];
  const barcode = data.access_key ? await generateBarcode(data.access_key) : null;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(18)
      .text(safeText(config?.nombre_comercial || config?.razon_social || 'Empresa'), 42, 42);
    doc.fillColor('#475569').font('Helvetica').fontSize(9)
      .text(`RUC ${safeText(config?.ruc || '—')}`, 42, 66)
      .text(safeText(config?.direccion_matriz || ''), 42, 80);

    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(16)
      .text('GUÍA DE REMISIÓN', 360, 42, { width: 193, align: 'right' });
    doc.fillColor('#334155').font('Helvetica').fontSize(10)
      .text(`N° ${safeText(remission?.number || 'BORRADOR')}`, 360, 67, { width: 193, align: 'right' })
      .text(`Fecha emisión: ${formatDate(data.issue_date || remission?.emission_date)}`, 360, 83, {
        width: 193,
        align: 'right',
      })
      .text(`Fecha autorización: ${formatDate(data.auth_date)}`, 360, 99, {
        width: 193,
        align: 'right',
      });

    if (barcode) {
      doc.image(barcode, 360, 105, { width: 193, height: 46 });
    }
    doc.fillColor('#64748b').font('Helvetica').fontSize(7)
      .text(safeText(data.access_key || ''), 360, 154, { width: 193, align: 'center' });

    writeSectionTitle(doc, 'Información del traslado', 190);
    doc.fillColor('#334155').font('Helvetica').fontSize(9);
    doc.text(`Inicio: ${formatDate(data.start_transport_date)}`, 42, 215);
    doc.text(`Fin: ${formatDate(data.end_transport_date)}`, 220, 215);
    doc.text(`Dirección de partida: ${safeText(data.departure_address)}`, 42, 234, { width: 511 });
    doc.text(`Transportista: ${safeText(carrier.name)}`, 42, 255, { width: 511 });
    doc.text(`Identificación: ${safeText(carrier.identification)}`, 42, 274);
    doc.text(`Placa: ${safeText(carrier.plate)}`, 220, 274);

    let y = 305;
    recipients.forEach((recipient, recipientIndex) => {
      if (y > 690) {
        doc.addPage();
        y = 42;
      }
      writeSectionTitle(doc, `Destinatario ${recipientIndex + 1}`, y);
      y += 25;
      doc.fillColor('#334155').font('Helvetica').fontSize(9);
      doc.text(`Identificación: ${safeText(recipient.identification)}`, 42, y);
      doc.text(`Nombre: ${safeText(recipient.name)}`, 220, y);
      y += 18;
      doc.text(`Destino: ${safeText(recipient.destination_address)}`, 42, y, { width: 511 });
      y += 18;
      doc.text(`Motivo: ${safeText(recipient.reason)}`, 42, y, { width: 511 });
      y += 18;
      doc.text(`Ruta: ${safeText(recipient.route)}`, 42, y, { width: 511 });
      y += 18;
      doc.text(`Establecimiento destino: ${safeText(recipient.destination_establishment)}`, 42, y);
      doc.text(`Documento aduanero: ${safeText(recipient.customs_document)}`, 220, y);
      y += 18;
      const support = recipient.support_document || {};
      doc.text(`Documento sustento: ${safeText(support.document_type)} ${safeText(support.document_number)}`, 42, y, {
        width: 511,
      });
      y += 18;
      doc.text(`Clave sustento: ${safeText(support.authorization_number)}`, 42, y, { width: 511 });
      y += 18;
      doc.text(`Fecha sustento: ${formatDate(support.issue_date)}`, 42, y);
      y += 22;

      const items = Array.isArray(recipient.items) ? recipient.items : [];
      doc.font('Helvetica-Bold').text('Producto', 42, y);
      doc.text('Cantidad', 430, y, { width: 123, align: 'right' });
      y += 16;
      doc.font('Helvetica').fontSize(8);
      items.forEach(item => {
        if (y > 730) {
          doc.addPage();
          y = 42;
        }
        doc.text(safeText(item.description), 42, y, { width: 360 });
        doc.text(Number(item.quantity || 0).toFixed(6), 430, y, { width: 123, align: 'right' });
        y += 18;
      });
      y += 10;
    });

    if (Array.isArray(data.additional_info) && data.additional_info.length > 0) {
      if (y > 690) {
        doc.addPage();
        y = 42;
      }
      writeSectionTitle(doc, 'Información adicional', y);
      y += 25;
      data.additional_info.forEach(field => {
        doc.fillColor('#334155').font('Helvetica').fontSize(9);
        doc.text(`${safeText(field.name)}: ${safeText(field.value)}`, 42, y, { width: 511 });
        y += 18;
      });
    }

    doc.fillColor('#64748b').font('Helvetica').fontSize(8);
    doc.text(`Estado SRI: ${safeText(remission?.status || data.status || 'pendiente')}`, 42, 752);
    doc.text(`Autorización: ${safeText(data.auth_number || '—')}`, 220, 752);
    doc.text('Documento generado por IDON Control', 42, 770, { width: 511, align: 'center' });
    doc.end();
  });
}
