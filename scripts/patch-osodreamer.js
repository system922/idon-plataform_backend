/**
 * patch-osodreamer.js
 * Corrige bugs en osodreamer-sri-xml-signer cuando se usa con Node.js ESM.
 *
 * Bug A: `import * as forge from "node-forge"` en ESM devuelve namespace
 *        con solo { default: ... } — forge.md es undefined.
 *        Fix: var forge = _forgeImport.default || _forgeImport;
 *
 * Bug B: Mismo problema para la variable forge2 en HashProviderImplement.
 *
 * Bug C: Agrega soporte para certificados FirmaSegura/ICERT-EC que no están
 *        cubiertos por las estrategias incluidas en la librería.
 *
 * Se ejecuta automáticamente vía "postinstall" después de npm install.
 */
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(__dirname, '../node_modules/osodreamer-sri-xml-signer/dist/index.mjs');
const firmaSeguraMarker = '// FirmaSegura certificate fallback';
const strategyMethodPattern = /^  getStrategy\(friendlyName\) \{[\s\S]*?^  \}/m;

const original = readFileSync(target, 'utf8');

let patched = original
  // Bug A: ForgeRsaSha1Signer — forge.md.sha1 undefined en ESM
  .replace(
    '// src/sign-xml/infrastructure/forge-rsa-sha1-signer.implementation.ts\nimport * as forge from "node-forge";',
    '// src/sign-xml/infrastructure/forge-rsa-sha1-signer.implementation.ts\nimport * as _forgeImport from "node-forge";\nvar forge = _forgeImport.default || _forgeImport;'
  )
  // Bug B: HashProviderImplement — forge2.md.sha1 undefined en ESM
  .replace(
    '// src/sign-xml/infrastructure/hash/hash-provider.implement.ts\nimport * as forge2 from "node-forge";',
    '// src/sign-xml/infrastructure/hash/hash-provider.implement.ts\nimport * as _forge2Import from "node-forge";\nvar forge2 = _forge2Import.default || _forge2Import;'
  );

if (!patched.includes(firmaSeguraMarker)) {
  if (!strategyMethodPattern.test(patched)) {
    throw new Error(
      '[patch-osodreamer] No se encontró getStrategy(friendlyName); no se aplicó el soporte FirmaSegura.'
    );
  }

  patched = patched.replace(
    strategyMethodPattern,
    `  getStrategy(friendlyName) {
    const strategy = this.strategies.find((s) => s.supports(friendlyName));
    ${firmaSeguraMarker}
    if (
      !strategy &&
      typeof friendlyName === "string" &&
      /ENTIDAD DE CERTIFICACION DE INFORMACION|ICERT-EC|FirmaSegura/i.test(friendlyName)
    ) {
      return {
        getPrivateKey(bags) {
          const bagWithKey = bags.find((bag) => bag && bag.key);
          if (!bagWithKey) {
            throw new SigningKeyNotFoundError("FirmaSegura");
          }
          return bagWithKey.key;
        }
      };
    }
    if (!strategy) {
      throw new UnknownSignStrategyError(friendlyName);
    }
    return strategy;
  }`
  );
}

if (patched === original) {
  console.log('[patch-osodreamer] Ya está parcheado, nada que hacer.');
} else {
  writeFileSync(target, patched, 'utf8');
  console.log('[patch-osodreamer] Parche aplicado correctamente (2 correcciones ESM forge y soporte FirmaSegura).');
}
