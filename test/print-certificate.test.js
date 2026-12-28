import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getCert,
  normalizePemCertificate,
  normalizePemPrivateKey,
} from '../src/routes/print.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test('the configured QZ certificate file is a complete valid PEM', () => {
  const certificatePath = path.resolve(__dirname, '../src/credentials/override.crt');
  const certificate = fs.readFileSync(certificatePath, 'utf8');

  assert.match(certificate, /^-----BEGIN CERTIFICATE-----\r?\n/);
  assert.match(certificate, /\r?\n-----END CERTIFICATE-----\r?\n?$/);
  assert.equal((certificate.match(/-----BEGIN CERTIFICATE-----/g) || []).length, 1);
  assert.equal((certificate.match(/-----END CERTIFICATE-----/g) || []).length, 1);

  const normalized = normalizePemCertificate(certificate);
  assert.match(normalized, /^-----BEGIN CERTIFICATE-----\n(?:.{64}\n)*.{1,64}\n-----END CERTIFICATE-----$/);
});

test('rejects incomplete or malformed QZ certificates', () => {
  assert.throws(
    () => normalizePemCertificate('-----BEGIN CERTIFICATE-----'),
    /bloque PEM completo/
  );
  assert.throws(
    () => normalizePemCertificate(
      '-----BEGIN CERTIFICATE-----\nnot-base64!\n-----END CERTIFICATE-----'
    ),
    /contenido base64/
  );
});

test('normalizes escaped newlines and decodes a QZ private key', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const escapedPem = pem.replace(/\n/g, '\\n');

  const normalized = normalizePemPrivateKey(escapedPem);

  assert.equal(normalized.type, 'private');
  assert.equal(normalized.asymmetricKeyType, 'rsa');
});

test('rejects an undecodable QZ private key with a configuration error', () => {
  assert.throws(
    () => normalizePemPrivateKey('not a private key'),
    /QZ_KEY o QZ_KEY_PATH/
  );
});

test('falls back to the valid certificate file when QZ_CERT is truncated', () => {
  const previousCertificate = process.env.QZ_CERT;
  process.env.QZ_CERT = '-----BEGIN CERTIFICATE-----';

  try {
    const certificate = getCert();
    assert.doesNotThrow(() => normalizePemCertificate(certificate));
  } finally {
    if (previousCertificate === undefined) {
      delete process.env.QZ_CERT;
    } else {
      process.env.QZ_CERT = previousCertificate;
    }
  }
});

