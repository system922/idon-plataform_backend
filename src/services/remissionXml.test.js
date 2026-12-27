import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertValidRemissionPayload,
  buildRemissionXml,
  validateRemissionPayload,
} from './remissionXml.js';

const validPayload = {
  idempotency_key: '11111111-1111-4111-8111-111111111111',
  emission_point_id: 1,
  branch_id: '1',
  issue_date: '2026-12-21',
  start_transport_date: '2026-12-21',
  end_transport_date: '2026-12-22',
  departure_address: 'Av. Principal 123',
  carrier: {
    identification_type: '04',
    identification: '1234567890001',
    name: 'Transportes Ejemplo',
    plate: 'ABC-1234',
  },
  recipients: [{
    identification_type: '05',
    identification: '1234567890',
    name: 'Cliente Ejemplo',
    destination_address: 'Av. Destino 456',
    reason: 'Venta',
    route: 'Ruta principal',
    destination_establishment: '001',
    customs_document: '1234567890123',
    support_document: {
      document_type: '01',
      document_number: '001-001-000000001',
      authorization_number: '1234567890123456789012345678901234567890123456789',
      issue_date: '2026-12-20',
    },
    items: [{
      code: 'P-001',
      additional_code: 'P-001-A',
      description: 'Producto ejemplo',
      quantity: 2,
      additional_details: [{ name: 'Lote', value: 'A1' }],
    }],
  }],
  additional_info: [{ name: 'Observación', value: 'Entrega programada' }],
};

test('buildRemissionXml creates guide 06 XML with recipients and details', () => {
  assert.deepEqual(validateRemissionPayload(validPayload), []);
  assert.equal(assertValidRemissionPayload(validPayload), validPayload);
  const xml = buildRemissionXml({
    payload: validPayload,
    config: {
      ruc: '1234567890001',
      razon_social: 'Empresa Ejemplo',
      nombre_comercial: 'Empresa',
      direccion_matriz: 'Av. Matriz 100',
      direccion_establecimiento: 'Av. Principal 123',
      obligado_contabilidad: 'SI',
      contribuyente_especial: '1234',
      ambiente: '1',
    },
    numbering: {
      estab: '001',
      ptoEmi: '001',
      secuencial: '000000001',
    },
    accessKey: '2102202606123456789000110010010000000011234567810',
    environment: '1',
  });

  assert.match(xml, /<guiaRemision id="comprobante" version="1\.1\.0">/);
  assert.match(xml, /<codDoc>06<\/codDoc>/);
  assert.match(xml, /<tipoIdentificacionTransportista>04<\/tipoIdentificacionTransportista>/);
  assert.match(xml, /<identificacionDestinatario>1234567890<\/identificacionDestinatario>/);
  assert.match(xml, /<codigoInterno>P-001<\/codigoInterno>/);
  assert.match(xml, /<cantidad>2\.000000<\/cantidad>/);
  assert.match(xml, /<campoAdicional nombre="Observación">Entrega programada<\/campoAdicional>/);
  assert.ok(xml.indexOf('<obligadoContabilidad>SI</obligadoContabilidad>') <
    xml.indexOf('<contribuyenteEspecial>1234</contribuyenteEspecial>'));
});

test('validateRemissionPayload rejects missing carrier and invalid recipient item', () => {
  const invalid = {
    ...validPayload,
    carrier: { ...validPayload.carrier, plate: '' },
    recipients: [{
      ...validPayload.recipients[0],
      items: [{ ...validPayload.recipients[0].items[0], quantity: 0 }],
    }],
  };
  const errors = validateRemissionPayload(invalid);
  assert.ok(errors.some(error => error.field === 'carrier.plate'));
  assert.ok(errors.some(error => error.field === 'recipients[0].items[0].quantity'));
});

test('validateRemissionPayload accepts carrier identification types 07 and 08', () => {
  for (const identificationType of ['07', '08']) {
    const payload = {
      ...validPayload,
      carrier: {
        ...validPayload.carrier,
        identification_type: identificationType,
        identification: 'EXTERIOR-001',
      },
    };
    assert.deepEqual(validateRemissionPayload(payload), []);
  }
});

test('validateRemissionPayload rejects incomplete additional information', () => {
  const errors = validateRemissionPayload({
    ...validPayload,
    additional_info: [{ name: '', value: '' }],
  });
  assert.ok(errors.some(error => error.field === 'additional_info[0]'));
});
