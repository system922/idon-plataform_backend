# Regresión integral de firma electrónica — IDON Control

Fecha de ejecución: 2026-12-21

## Dictamen

**APROBADO**

Los cuatro comprobantes evaluados:

- generaron XML mediante los generadores reales de IDON;
- fueron firmados con el firmador real `osodreamer-sri-xml-signer`;
- superaron la verificación criptográfica de `SignatureValue`;
- validaron contra el XSD oficial correspondiente.

Esta aprobación se limita a la firma electrónica local y a la compatibilidad estructural. No demuestra aceptación por el SRI ni transmisión real.

## Alcance y restricciones

Se verificaron:

- Factura electrónica.
- Nota de crédito.
- Nota de débito.
- Guía de remisión.

No se modificó código fuente, dependencias, archivos de bloqueo, certificados, configuraciones de producción, módulos tributarios ni el firmador compartido. No se ejecutó SQL, migraciones, Git, emisión al SRI, correo real ni transmisión.

## Archivos inspeccionados

- `src/services/einvoicingService.js`
  - Generadores reales de factura, nota de crédito y nota de débito.
- `src/services/remissionXml.js`
  - Generador real de Guía de remisión.
- `test/remission-signature.test.js`
  - Prueba de firma criptográfica de Guía.
- `test/remission-xsd.test.js`
  - Validación XSD de Guía.
- `test/credit-note-sri.test.js`
  - Regresión de clave de acceso y XML de Nota de crédito.
- `test/debitNoteIvaCatalog.test.js`
  - Regresión de catálogo y cálculos de Nota de débito.
- `test/einvoicing-number.test.js`
  - Regresión de numeración y clave de acceso de factura.
- `scripts/patch-osodreamer.js`
  - Corrección de compatibilidad ESM del firmador compartido.
- `test/fixtures/sri/test-signing.p12`
  - Certificado P12 aislado de prueba.

## XSD oficiales utilizados

Se descargaron los ZIP oficiales publicados por el SRI y se extrajeron sus XSD:

| Comprobante | Versión XSD | Procedencia oficial |
|---|---:|---|
| Factura | 1.1.0 | ZIP `XML y XSD Factura`, UUID `05546998-6f29-4870-be3b-62650f312a6c` |
| Nota de crédito | 1.1.0 | ZIP `XML y XSD Nota de Crédito`, UUID `dfc944cd-5f18-4433-a626-3cc64cfc4549` |
| Nota de débito | 1.0.0 | ZIP `XML y XSD Nota de Débito`, UUID `ccc3913a-879e-41b6-82b7-11b627b7d1d8` |
| Guía de remisión | 1.1.0 | Fixture oficial ya incorporado en `test/fixtures/sri/GuiaRemision_V1.1.0.xsd` |

La validación XSD de los cuatro XML se realizó con `xmllint-wasm@5.3.0`. Para la estructura de firma se cargó el esquema `xmldsig-core-schema.xsd`.

Los XSD oficiales de factura, NC y ND fueron descargados a almacenamiento temporal de sesión y no se copiaron al repositorio.

## Método de prueba

Se preparó una prueba temporal fuera del repositorio que:

1. invocó `generateXmlInvoice` del firmador real para factura;
2. invocó `buildCreditNoteXml` para Nota de crédito;
3. invocó `buildDebitNoteXml` para Nota de débito;
4. invocó `buildRemissionXml` para Guía;
5. firmó cada XML con `signXml` y el P12 de prueba;
6. extrajo `SignedInfo`, `SignatureValue` y `X509Certificate`;
7. aplicó canonicalización XML C14N al `SignedInfo`;
8. verificó la firma con `crypto.verify` y la clave pública del certificado;
9. validó el XML firmado contra el XSD oficial correspondiente.

La contraseña del P12 no se registró en este documento.

## Resultado integral

| Comprobante | Generación XML | Firma | Verificación criptográfica | XSD | Resultado |
|---|---|---|---|---|---|
| Factura | Aprobada | Aprobada | Aprobada | Aprobada (`factura_V1.1.0.xsd`) | APROBADO |
| Nota de crédito | Aprobada | Aprobada | Aprobada | Aprobada (`NotaCredito_V1.1.0.xsd`) | APROBADO |
| Nota de débito | Aprobada | Aprobada | Aprobada | Aprobada (`NotaDebito_V1.0.0.xsd`) | APROBADO |
| Guía de remisión | Aprobada | Aprobada | Aprobada | Aprobada (`GuiaRemision_V1.1.0.xsd`) | APROBADO |

### Evidencia de resultados

La ejecución temporal produjo:

- Factura: `invoice.xml validates`.
- Nota de crédito: `credit.xml validates`.
- Nota de débito: `debit.xml validates`.
- Guía de remisión: `guide.xml validates`.

Las cuatro firmas fueron verificadas con `RSA-SHA1` contra la clave pública extraída del certificado utilizado.

El XML firmado conservó:

- la estructura tributaria del comprobante;
- la clave de acceso;
- la firma digital;
- el certificado X509;
- el `SignedInfo` esperado.

## Pruebas de regresión existentes

Comando ejecutado:

```text
node --test test\credit-note-sri.test.js test\debitNoteIvaCatalog.test.js test\remission-signature.test.js test\remission-xsd.test.js test\einvoicing-number.test.js
```

Resultado:

- 21 pruebas ejecutadas.
- 21 aprobadas.
- 0 fallos.
- 0 omitidas.

Estas pruebas cubrieron:

- clave de acceso de factura y nota de crédito;
- generación de Nota de crédito;
- catálogo IVA y cálculos de Nota de débito;
- numeración y clave de acceso de factura;
- firma criptográfica de Guía;
- validación XSD de Guía;
- casos inválidos y campos obligatorios de Guía.

## Errores encontrados

No se detectaron regresiones ni firmas inválidas durante esta auditoría.

Las advertencias de `xmllint-wasm` sobre versión XML `1.1` en los XSD de Nota de crédito y Guía no impidieron la validación y no se consideran errores de estructura.

## Riesgos pendientes

- No se realizó una transmisión real al ambiente de pruebas del SRI.
- No se obtuvo respuesta de recepción ni autorización del SRI.
- No se utilizó un certificado de producción.
- No se verificó el flujo de autorización posterior a la firma.
- No se probaron todos los escenarios tributarios posibles de cada comprobante.

## Confirmación de no modificación

La auditoría no modificó:

- `scripts/patch-osodreamer.js`;
- `osodreamer-sri-xml-signer`;
- el firmador compartido;
- los módulos de factura, Nota de crédito, Nota de débito o Guía;
- dependencias ni archivos de bloqueo;
- certificados ni contraseñas.

La prueba temporal se mantuvo fuera del repositorio y se utilizó únicamente para la verificación solicitada.
