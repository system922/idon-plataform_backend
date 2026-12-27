import forge from 'node-forge';

function getBags(p12, bagType) {
  return p12.getBags({ bagType })[bagType] || [];
}

export function getPkcs12CertificateValidUntil(p12Buffer, password) {
  if (!Buffer.isBuffer(p12Buffer) || p12Buffer.length === 0) {
    const error = new TypeError('Se requiere un archivo PKCS#12 válido.');
    error.statusCode = 400;
    throw error;
  }

  let p12;
  try {
    const p12Asn1 = forge.asn1.fromDer(
      forge.util.createBuffer(p12Buffer.toString('binary'))
    );
    p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, password || '');
  } catch {
    const error = new Error(
      'No se pudo validar el certificado .p12; verifica el archivo y la contraseña.'
    );
    error.statusCode = 400;
    throw error;
  }
  const certBags = getBags(p12, forge.pki.oids.certBag);
  const keyBags = [
    ...getBags(p12, forge.pki.oids.keyBag),
    ...getBags(p12, forge.pki.oids.pkcs8ShroudedKeyBag),
  ];
  const localKeyId = keyBags[0]?.attributes?.localKeyId?.[0];
  const matchingCertBag = localKeyId
    ? certBags.find(bag => bag.attributes?.localKeyId?.[0] === localKeyId)
    : null;
  const certificate = matchingCertBag?.cert || certBags[0]?.cert;
  const validUntil = certificate?.validity?.notAfter;

  if (!(validUntil instanceof Date) || Number.isNaN(validUntil.getTime())) {
    const error = new Error(
      'El archivo PKCS#12 no contiene un certificado con fecha de expiración.'
    );
    error.statusCode = 400;
    throw error;
  }

  return validUntil.toISOString().slice(0, 10);
}
