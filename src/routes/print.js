import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { requirePrintAccess } from '../middleware/requirePrintAccess.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();
router.use(requirePrintAccess);
const CERTIFICATE_RETRY_AFTER_SECONDS = 300;

export function normalizePemCertificate(rawCertificate) {
  if (typeof rawCertificate !== 'string' || !rawCertificate.trim()) {
    throw new Error('El certificado QZ está vacío');
  }

  const pem = rawCertificate
    .trim()
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n');

  const match = pem.match(
    /^-----BEGIN CERTIFICATE-----\n([\s\S]*?)\n-----END CERTIFICATE-----$/
  );
  if (!match) {
    throw new Error('El certificado QZ no contiene un bloque PEM completo');
  }

  const base64 = match[1].replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) {
    throw new Error('El contenido base64 del certificado QZ es inválido');
  }

  const formattedBody = base64.match(/.{1,64}/g).join('\n');
  const normalized = [
    '-----BEGIN CERTIFICATE-----',
    formattedBody,
    '-----END CERTIFICATE-----',
  ].join('\n');

  try {
    new crypto.X509Certificate(normalized);
  } catch (error) {
    throw new Error(`El certificado QZ no es válido: ${error.message}`);
  }

  return normalized;
}

// Obtener certificado desde archivo o variable
export const getCert = () => {
  try {
    const CERT_PATH = process.env.QZ_CERT_PATH || path.resolve(__dirname, '../credentials/override.crt');
    if (!fs.existsSync(CERT_PATH)) {
      console.error('[QZ] ❌ El archivo NO existe en:', CERT_PATH);
      throw new Error(`Archivo no encontrado: ${CERT_PATH}`);
    }

    const cert = fs.readFileSync(CERT_PATH, 'utf8');
    const pinnedCertificate = normalizePemCertificate(cert);

    const envCertificate = process.env.QZ_CERT;
    if (!envCertificate) {
      return pinnedCertificate;
    }

    try {
      const envNormalized = normalizePemCertificate(envCertificate);
      const pinned = new crypto.X509Certificate(pinnedCertificate);
      const fromEnvironment = new crypto.X509Certificate(envNormalized);

      if (pinned.fingerprint256 === fromEnvironment.fingerprint256) {
        return pinnedCertificate;
      }

      console.warn(
        '[QZ] ⚠️ QZ_CERT no coincide con el certificado aprobado; se usará override.crt:',
        fromEnvironment.fingerprint256
      );
    } catch (error) {
      console.warn('[QZ] ⚠️ QZ_CERT inválido; se usará override.crt:', error.message);
    }

    return pinnedCertificate;
  } catch (e) {
    console.error('[QZ] ❌ Error en getCert:', e.message);
    throw e;
  }
};

const getPrivateKey = () => {
  try {
    const cert = new crypto.X509Certificate(getCert());
    const publicKeyDer = cert.publicKey.export({ type: 'spki', format: 'der' });
    const privateKeyMatchesCertificate = (privateKey) =>
      crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).equals(publicKeyDer);

    if (process.env.QZ_KEY) {
      const envKey = normalizePemPrivateKey(process.env.QZ_KEY);
      if (privateKeyMatchesCertificate(envKey)) {
        return envKey;
      }
      console.warn('[QZ] ⚠️ QZ_KEY no corresponde al certificado aprobado; se usará server.key');
    }

    const KEY_PATH = process.env.QZ_KEY_PATH || path.resolve(__dirname, '../credentials/server.key');

    if (!fs.existsSync(KEY_PATH)) {
      console.error('[QZ] ❌ El archivo NO existe en:', KEY_PATH);
      throw new Error(`Archivo no encontrado: ${KEY_PATH}`);
    }

    const key = fs.readFileSync(KEY_PATH, 'utf8');
    const pinnedKey = normalizePemPrivateKey(key);
    if (!privateKeyMatchesCertificate(pinnedKey)) {
      throw new Error('La clave privada server.key no corresponde al certificado QZ aprobado');
    }
    return pinnedKey;
  } catch (e) {
    console.error('[QZ] ❌ Error en getPrivateKey:', e.message);
    throw e;
  }
};

export function normalizePemPrivateKey(rawPrivateKey) {
  if (typeof rawPrivateKey !== 'string' || !rawPrivateKey.trim()) {
    throw new Error('La clave privada QZ está vacía');
  }

  const pem = rawPrivateKey
    .trim()
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n');

  try {
    return crypto.createPrivateKey(pem);
  } catch {
    throw new Error(
      'La clave privada QZ no se pudo decodificar. Verifique que QZ_KEY o QZ_KEY_PATH contenga una clave privada PEM sin contraseña y con saltos de línea válidos.'
    );
  }
}

router.get('/cert', (req, res) => {
  try {
    const cert = getCert();
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
    res.type('text/plain').send(cert);
  } catch (e) {
    console.error('[QZ] ❌ Error en /cert:', e.message);
    res.set({
      'Cache-Control': 'no-store',
      'Retry-After': String(CERTIFICATE_RETRY_AFTER_SECONDS),
    });
    res.status(503).json({
      error: 'Certificado QZ no disponible',
      code: 'QZ_CERTIFICATE_UNAVAILABLE',
      retryAfterSeconds: CERTIFICATE_RETRY_AFTER_SECONDS,
      message: 'El certificado configurado es inválido o está incompleto. Reintente después del intervalo indicado.',
    });
  }
});

router.post('/sign', (req, res) => {
  try {
    const data = req.body.data;
    if (!data) {
      return res.status(400).json({ error: 'Missing data to sign' });
    }

    const privateKey = getPrivateKey();

    const cert = new crypto.X509Certificate(getCert());
    const publicKey = cert.publicKey;
    const sign = crypto.createSign('SHA512');
    sign.update(data);
    sign.end();
    const signature = sign.sign(privateKey, 'base64');

    const verify = crypto.createVerify('SHA512');
    verify.update(data);
    verify.end();
    const valid = verify.verify(publicKey, signature, 'base64');
    if (!valid) {
      return res.status(500).json({ error: 'La firma no coincide con el certificado QZ configurado' });
    }

    res.json({ signature });
  } catch (e) {
    console.error('[QZ] ❌ Error al firmar:', e.message);
    res.status(500).json({ error: e.message });
  }
});

export default router;