import { query } from '../config/database.js';
import { emitPlatformInvoice } from './platformEinvoicingService.js';

const SRI_IDENTIFICATION_TYPES = {
  cedula: '05',
  ruc: '04',
  pasaporte: '06',
  consumidor_final: '07',
};

const SRI_PAYMENT_METHODS = {
  efectivo: '01',
  transferencia: '20',
  tarjeta: '19',
  otros: '20',
};

export async function issuePlatformPaymentInvoice(billingHistoryId) {
  const { rows } = await query(`
    SELECT bh.*,
           s.billing_period
      FROM public.billing_history bh
      JOIN public.subscriptions s ON s.id = bh.subscription_id
     WHERE bh.id = $1 AND bh.status = 'paid'
  `, [billingHistoryId]);

  const payment = rows[0];
  if (!payment) throw new Error('Pago confirmado no encontrado');

  const { rows: existingRows } = await query(
    'SELECT id, invoice_number, status, customer_email, sri_message FROM public.platform_einvoices WHERE billing_history_id = $1',
    [billingHistoryId]
  );
  if (existingRows[0]) {
    if (existingRows[0].status === 'pendiente') {
      await query(`
        UPDATE public.billing_history
           SET invoice_number = $1, invoice_status = 'pendiente', invoice_error = NULL
         WHERE id = $2
      `, [existingRows[0].invoice_number, billingHistoryId]);
      return existingRows[0];
    }
    if (existingRows[0].status !== 'autorizada') {
      throw new Error(
        `La factura ${existingRows[0].invoice_number || ''} no pudo ser autorizada por el SRI: ${existingRows[0].sri_message || existingRows[0].status}`
      );
    }
    await query(`
      UPDATE public.billing_history
         SET invoice_number = $1, invoice_status = $2, invoice_error = NULL
       WHERE id = $3
    `, [existingRows[0].invoice_number, existingRows[0].status, billingHistoryId]);
    return existingRows[0];
  }

  const customerName = payment.customer_name?.trim();
  const customerEmail = payment.customer_email?.trim();
  const requestedDocumentType = (payment.customer_document_type || '').toLowerCase();
  const documentType = requestedDocumentType === 'passport' ? 'pasaporte' : requestedDocumentType;
  const documentNumber = (payment.customer_document_number || '').trim();
  const identificationCode = SRI_IDENTIFICATION_TYPES[documentType];

  if (!customerName) throw new Error('El nombre del cliente de la factura es obligatorio');
  if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    throw new Error('Ingrese un correo válido para enviar la factura');
  }
  if (!identificationCode || !documentNumber) {
    throw new Error('Complete el tipo y número de identificación del cliente para emitir la factura');
  }
  if (documentType === 'cedula' && !/^\d{10}$/.test(documentNumber)) {
    throw new Error('La cédula del cliente debe tener 10 dígitos');
  }
  if (documentType === 'ruc' && !/^\d{13}$/.test(documentNumber)) {
    throw new Error('El RUC del cliente debe tener 13 dígitos');
  }
  if (documentType === 'pasaporte' && documentNumber.length > 20) {
    throw new Error('El número de pasaporte del cliente no puede exceder 20 caracteres');
  }
  if (documentType === 'consumidor_final' && documentNumber !== '9999999999999') {
    throw new Error('La identificación de consumidor final no es válida');
  }

  const amount = Number(payment.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('El monto del pago debe ser mayor a cero para emitir la factura');
  }
  const { rows: taxRows } = await query(
    'SELECT iva_rate FROM public.fiscal_config WHERE is_active = TRUE ORDER BY updated_at DESC LIMIT 1'
  );
  const ivaRate = Number(taxRows[0]?.iva_rate);
  if (!Number.isFinite(ivaRate) || ivaRate < 0) {
    throw new Error('No existe una tasa de IVA fiscal activa para emitir la factura');
  }

  const total = Number(amount.toFixed(2));
  const subtotal = Number((total / (1 + ivaRate / 100)).toFixed(2));
  const ivaAmount = Number((total - subtotal).toFixed(2));
  const monthsPaid = Number(payment.months_paid) || 1;
  const description = 'Suscripción IDON';
  const invoice = await emitPlatformInvoice({
    billing_history_id: billingHistoryId,
    customer: {
      tipo_identificacion: identificationCode,
      ruc: documentNumber,
      name: customerName,
      email: customerEmail,
    },
    items: [{
      code: '00123',
      description,
      qty: monthsPaid,
      unit_price: subtotal / monthsPaid,
      subtotal,
      iva_rate_pct: ivaRate,
      iva_amount: ivaAmount,
    }],
    subtotal,
    iva_amount: ivaAmount,
    total,
    forma_pago: SRI_PAYMENT_METHODS[payment.payment_method] || '20',
  });
  if (invoice.status === 'pendiente') {
    await query(`
      UPDATE public.billing_history
         SET invoice_number = $1, invoice_status = 'pendiente', invoice_error = NULL
       WHERE id = $2
    `, [invoice.invoice_number, billingHistoryId]);
    return invoice;
  }

  if (invoice.status !== 'autorizada') {
    throw new Error(
      `El SRI no autorizó la factura ${invoice.invoice_number || ''}: ${invoice.sri_message || invoice.status || 'estado desconocido'}`
    );
  }

  await query(`
    UPDATE public.billing_history
       SET invoice_number = $1, invoice_status = $2, invoice_error = NULL
     WHERE id = $3
  `, [invoice.invoice_number, invoice.status, billingHistoryId]);

  return invoice;
}
