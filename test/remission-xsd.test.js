import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validateXML } from 'xmllint-wasm';
import {
  buildRemissionXml,
  validateRemissionPayload,
} from '../src/services/remissionXml.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(TEST_DIR, 'fixtures', 'sri');

const CONFIG = {
  ruc: '1234567890001',
  razon_social: 'Empresa Ejemplo',
  nombre_comercial: 'Empresa',
  direccion_matriz: 'Av. Matriz 100',
  direccion_establecimiento: 'Av. Principal 123',
  obligado_contabilidad: 'SI',
  contribuyente_especial: '1234',
  ambiente: '1',
};

const NUMBERING = {
  estab: '001',
  ptoEmi: '001',
  secuencial: '000000001',
};

const ACCESS_KEY = '2102202606123456789000110010010000000011234567810';

function basePayload() {
  return {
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
        description: 'Producto & especial <uno>',
        quantity: 2,
        additional_details: [{ name: 'Lote', value: 'A&1' }],
      }],
    }],
    additional_info: [{ name: 'Observación', value: 'Entrega & especial' }],
  };
}

function build(payload = basePayload()) {
  return buildRemissionXml({
    payload,
    config: CONFIG,
    numbering: NUMBERING,
    accessKey: ACCESS_KEY,
    environment: '1',
  });
}

async function validateAgainstOfficialXsd(xml) {
  const [xsd, xmldsig] = await Promise.all([
    readFile(path.join(FIXTURE_DIR, 'GuiaRemision_V1.1.0.xsd'), 'utf8'),
    readFile(path.join(FIXTURE_DIR, 'xmldsig-core-schema.xsd'), 'utf8'),
  ]);

  return validateXML({
    xml: [{ fileName: 'idon-guia-remision.xml', contents: xml }],
    schema: [{
      fileName: 'GuiaRemision_V1.1.0.xsd',
      contents: xsd,
    }],
    preload: [{
      fileName: 'xmldsig-core-schema.xsd',
      contents: xmldsig,
    }],
  });
}

test('official SRI XSD validates a guide with one recipient and special characters', async () => {
  const result = await validateAgainstOfficialXsd(build());
  assert.equal(result.valid, true, result.rawOutput);
});

test('official SRI example XML validates against the official guide XSD', async () => {
  const exampleXml = await readFile(
    path.join(FIXTURE_DIR, 'GuiaRemision_V1.1.0.xml'),
    'utf8'
  );
  const result = await validateAgainstOfficialXsd(exampleXml);
  assert.equal(result.valid, true, result.rawOutput);
});

test('official SRI XSD validates multiple recipients and multiple products', async () => {
  const payload = basePayload();
  payload.recipients.push({
    ...payload.recipients[0],
    identification_type: '04',
    identification: '9876543210001',
    name: 'Cliente Dos',
    destination_address: 'Segundo destino',
    reason: 'Traslado',
    support_document: {},
    items: [
      ...payload.recipients[0].items,
      {
        code: 'P-002',
        description: 'Segundo producto',
        quantity: 3,
      },
    ],
  });
  payload.recipients[0].items.push({
    code: 'P-003',
    description: 'Tercer producto',
    quantity: 1,
  });

  const result = await validateAgainstOfficialXsd(build(payload));
  assert.equal(result.valid, true, result.rawOutput);
});

test('official SRI XSD validates carrier types 04-08', async () => {
  for (const carrierType of ['04', '05', '06', '07', '08']) {
    const payload = basePayload();
    payload.carrier.identification_type = carrierType;
    payload.carrier.identification = carrierType === '04'
      ? '1234567890001'
      : carrierType === '05'
        ? '1234567890'
        : carrierType === '07'
          ? '9999999999999'
          : carrierType === '06'
            ? 'PASAPORTE1234567'
            : 'EXTERIOR-001';
    const result = await validateAgainstOfficialXsd(build(payload));
    assert.equal(result.valid, true, `${carrierType}: ${result.rawOutput}`);
  }
});

test('official SRI XSD rejects incorrect obligated-accounting order', async () => {
  const xml = build().replace(
    '<obligadoContabilidad>SI</obligadoContabilidad>\n    <contribuyenteEspecial>1234</contribuyenteEspecial>',
    '<contribuyenteEspecial>1234</contribuyenteEspecial>\n    <obligadoContabilidad>SI</obligadoContabilidad>'
  );
  const result = await validateAgainstOfficialXsd(xml);
  assert.equal(result.valid, false);
  assert.match(result.rawOutput, /obligadoContabilidad|contribuyenteEspecial/i);
});

test('invalid payload produces clear field errors', () => {
  const payload = basePayload();
  payload.issue_date = '21/12/2026';
  payload.carrier.plate = '';
  payload.recipients[0].items[0].quantity = 0;
  payload.additional_info = [{ name: '', value: '' }];
  const errors = validateRemissionPayload(payload);
  assert.ok(errors.some(error => error.field === 'issue_date'));
  assert.ok(errors.some(error => error.field === 'carrier.plate'));
  assert.ok(errors.some(error => error.field === 'recipients[0].items[0].quantity'));
  assert.ok(errors.some(error => error.field === 'additional_info[0]'));
});

test('missing required fields are rejected before XML generation', () => {
  const payload = basePayload();
  payload.departure_address = '';
  payload.recipients[0].destination_address = '';
  assert.throws(
    () => build(payload),
    error => error.errors?.some(item => item.field === 'departure_address') &&
      error.errors?.some(item => item.field === 'recipients[0].destination_address')
  );
});
