import assert from 'node:assert/strict';
import test from 'node:test';
import { generateXmlInvoice } from 'osodreamer-sri-xml-signer';
import {
  buildCreditNoteXml,
  generateSriAccessKey
} from '../src/services/einvoicingService.js';

const emissionDate = new Date(2025, 0, 15, 12);
const issuerRuc = '0991234567001';
const customerRuc = '0991234567001';

test('credit-note access key follows the invoice generator format and uses document type 04', async () => {
  const invoice = {
    infoTributaria: {
      ruc: issuerRuc,
      ambiente: 1,
      tipoEmision: '1',
      dirMatriz: 'Quito',
      estab: '001',
      ptoEmi: '003',
      secuencial: '000000007',
      razonSocial: 'Emisor'
    },
    infoFactura: {
      fechaEmision: emissionDate,
      dirEstablecimiento: 'Quito',
      tipoIdentificacionComprador: '04',
      razonSocialComprador: 'Cliente',
      identificacionComprador: customerRuc,
      totalSinImpuestos: 100,
      totalDescuento: 0,
      propina: 0,
      importeTotal: 115,
      moneda: 'USD',
      totalConImpuestos: {
        totalImpuesto: [{
          codigo: 2,
          codigoPorcentaje: 4,
          baseImponible: 100,
          valor: 15
        }]
      },
      pagos: { pago: [{ formaPago: '01', total: 115 }] }
    },
    detalles: {
      detalle: [{
        codigoPrincipal: 'P1',
        codigoAuxiliar: '',
        descripcion: 'Producto',
        cantidad: 1,
        precioUnitario: 100,
        descuento: 0,
        precioTotalSinImpuesto: 100,
        impuestos: {
          impuesto: [{
            codigo: 2,
            codigoPorcentaje: 4,
            tarifa: 15,
            baseImponible: 100,
            valor: 15
          }]
        }
      }]
    }
  };
  const { generatedXml } = await generateXmlInvoice(invoice).catch(error => {
    throw new Error(JSON.stringify(error.errors || error.message));
  });
  const invoiceKey = generatedXml.match(/<claveAcceso>(\d+)<\/claveAcceso>/)?.[1];
  const ourInvoiceKey = generateSriAccessKey({
    date: emissionDate,
    documentType: '01',
    ruc: issuerRuc,
    environment: '1',
    establishment: '001',
    emissionPoint: '003',
    sequence: 7
  });
  assert.equal(ourInvoiceKey, invoiceKey);

  const creditNoteKey = generateSriAccessKey({
    date: emissionDate,
    documentType: '04',
    ruc: issuerRuc,
    environment: '1',
    establishment: '001',
    emissionPoint: '003',
    sequence: 7
  });
  assert.equal(creditNoteKey.length, 49);
  assert.equal(creditNoteKey.slice(8, 10), '04');
  assert.equal(generateSriAccessKey({
    date: emissionDate,
    documentType: '04',
    ruc: ` ${issuerRuc} `,
    environment: '1',
    establishment: '001',
    emissionPoint: '003',
    sequence: 7
  }), creditNoteKey);
});

test('buildCreditNoteXml creates a SRI 1.1.0 document with original tax and support data', () => {
  const note = {
    reason: 'Devolución parcial',
    subtotal: 100,
    iva_amount: 15,
    discount_amount: 0,
    total: 115,
    emission_date: emissionDate,
    items: [{
      product_id: 'p1',
      quantity: 1,
      unit_price: 100,
      subtotal: 100
    }],
    invoice_snapshot: {
      invoiceNumber: '001-003-000000007',
      customerName: 'Cliente & Asociado',
      customerRuc,
      items: [{
        product_id: 'p1',
        quantity: 1,
        unit_price: 100,
        subtotal: 100,
        iva_rate_pct: 15,
        code: 'P1',
        description: 'Producto <A>'
      }]
    },
    fiscal_snapshot: {
      emissionDate: new Date(2025, 0, 10, 12),
      ivaAmount: 15
    },
    support_signed_xml: '<factura><infoFactura><tipoIdentificacionComprador>04</tipoIdentificacionComprador></infoFactura></factura>'
  };
  const config = {
    ruc: issuerRuc,
    razon_social: 'Emisor & compañía',
    ambiente: '1',
    sri_environment: '1',
    serie_estab: '001',
    serie_pto_emision: '003',
    sri_establishment_code: '001',
    sri_emission_point_code: '003',
    direccion_matriz: 'Quito',
    direccion_establecimiento: 'Quito',
    obligado_contabilidad: true
  };
  const key = generateSriAccessKey({
    date: emissionDate,
    documentType: '04',
    ruc: issuerRuc,
    environment: '1',
    establishment: '001',
    emissionPoint: '003',
    sequence: 7
  });
  const xml = buildCreditNoteXml(note, config, 7, key);

  assert.match(xml, /<notaCredito id="comprobante" version="1\.1\.0">/);
  assert.match(xml, /<codDoc>04<\/codDoc>/);
  assert.match(xml, /<codDocModificado>01<\/codDocModificado>/);
  assert.match(xml, /<numDocModificado>001-003-000000007<\/numDocModificado>/);
  assert.match(xml, /<codigoPorcentaje>4<\/codigoPorcentaje>/);
  assert.match(xml, /<descripcion>Producto &lt;A&gt;<\/descripcion>/);
  assert.match(xml, /<razonSocialComprador>Cliente &amp; Asociado<\/razonSocialComprador>/);
  assert.match(xml, /<motivo>Devolución parcial<\/motivo>/);
});
