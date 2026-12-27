import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getPkcs12CertificateValidUntil } from '../src/utils/pkcs12Certificate.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(TEST_DIR, 'fixtures', 'sri');

test('extracts the expiration date from a PKCS#12 signing certificate', async () => {
  const p12Buffer = await readFile(path.join(FIXTURE_DIR, 'test-signing.p12'));
  const validUntil = getPkcs12CertificateValidUntil(p12Buffer, 'test');

  assert.match(validUntil, /^\d{4}-\d{2}-\d{2}$/);
});

test('rejects a PKCS#12 file when its password is incorrect', async () => {
  const p12Buffer = await readFile(path.join(FIXTURE_DIR, 'test-signing.p12'));

  assert.throws(
    () => getPkcs12CertificateValidUntil(p12Buffer, 'incorrect-password')
  );
});
