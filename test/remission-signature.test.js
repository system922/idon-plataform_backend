import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { verify, X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { signXml } from 'osodreamer-sri-xml-signer';
import { validateXML } from 'xmllint-wasm';
import { buildRemissionXml } from '../src/services/remissionXml.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(TEST_DIR, 'fixtures', 'sri');

function buildGuideXml() {
  return buildRemissionXml({
    payload: {
      emission_point_id: 1,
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
        items: [{
          description: 'Producto',
          quantity: 1,
        }],
      }],
    },
    config: {
      ruc: '1234567890001',
      razon_social: 'Empresa Ejemplo',
      nombre_comercial: 'Empresa',
      direccion_matriz: 'Av. Matriz 100',
      direccion_establecimiento: 'Av. Principal 123',
      obligado_contabilidad: 'SI',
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
}

async function validateAgainstOfficialXsd(xml) {
  const [xsd, xmldsig] = await Promise.all([
    readFile(path.join(FIXTURE_DIR, 'GuiaRemision_V1.1.0.xsd'), 'utf8'),
    readFile(path.join(FIXTURE_DIR, 'xmldsig-core-schema.xsd'), 'utf8'),
  ]);
  return validateXML({
    xml: [{ fileName: 'signed-guide.xml', contents: xml }],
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

function extractSignedInfo(xml) {
  const match = xml.match(/<ds:SignedInfo[\s\S]*?<\/ds:SignedInfo>/);
  assert.ok(match, 'No se encontró ds:SignedInfo');
  return match[0];
}

function extractSignatureValue(xml) {
  const match = xml.match(/<ds:SignatureValue[^>]*>([\s\S]*?)<\/ds:SignatureValue>/);
  assert.ok(match, 'No se encontró ds:SignatureValue');
  return Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
}

function extractCertificate(xml) {
  const match = xml.match(/<ds:X509Certificate>([\s\S]*?)<\/ds:X509Certificate>/);
  assert.ok(match, 'No se encontró ds:X509Certificate');
  return Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
}

test('guide XML signs with the existing signer and verifies cryptographically', async () => {
  const [xml, p12] = await Promise.all([
    Promise.resolve(buildGuideXml()),
    readFile(path.join(FIXTURE_DIR, 'test-signing.p12')),
  ]);

  const signed = await signXml({
    p12Buffer: new Uint8Array(p12),
    password: 'test',
    xmlBuffer: new TextEncoder().encode(xml),
  });
  const signedXml = typeof signed === 'string'
    ? signed
    : new TextDecoder().decode(signed);

  assert.match(signedXml, /<ds:Signature\b/);
  assert.match(signedXml, /<ds:SignedInfo\b/);
  assert.match(signedXml, /<ds:SignatureValue\b/);

  const signedInfo = extractSignedInfo(signedXml);
  const canonicalized = await validateXML({
    xml: [{ fileName: 'signedinfo.xml', contents: signedInfo }],
    normalization: 'c14n',
  });
  assert.equal(canonicalized.valid, true, canonicalized.rawOutput);

  const certificateDer = extractCertificate(signedXml);
  const certificate = new X509Certificate(certificateDer);
  const publicKey = certificate.publicKey;
  const signature = extractSignatureValue(signedXml);
  const canonicalSignedInfo = canonicalized.normalized.replace(/\n$/, '');
  const verified = verify(
    'RSA-SHA1',
    Buffer.from(canonicalSignedInfo),
    publicKey,
    signature
  );

  assert.equal(verified, true);

  const xsdResult = await validateAgainstOfficialXsd(signedXml);
  assert.equal(xsdResult.valid, true, xsdResult.rawOutput);
});
